/**
 * Filmic auto-camera director for rtl-sdr-airspace (pure SDK helper, zero Three.js dependency).
 * Alternates smoothly between full-airspace Overview and close-up Aircraft Follow tracking shots,
 * cycling through active aircraft and varied air-to-air shot angles while yielding gracefully to
 * manual user orbit/zoom interaction.
 */

import {
  distanceAwareAircraftScale as physicalDistanceAwareAircraftScale,
  MODEL_JET_LENGTH,
} from "./rtl-sdr-airspace-scale";

/** Meta slot index for camera mode (`0 = auto`, `1 = overview`, `2 = follow`). */
export const RS_META_CAMERA_MODE = 21;

export type AirspaceCameraMode = "auto" | "overview" | "follow";

export type CameraDirectorPhase =
  | "overview"
  | "to-follow"
  | "follow"
  | "to-overview"
  | "user-yield"
  | "user-resume";

export type FollowShotKind =
  | "rear-quarter"
  | "high-wingman"
  | "nose-three-quarter"
  | "low-flank";

export type TrackedAircraft = {
  hash: number;
  x: number;
  y: number;
  z: number;
  heading: number;
  pitch: number;
  roll: number;
  rssi: number;
  lifecycle: number;
  /** Current visual model scale (world units) for proportion-aware framing. */
  visualScale: number;
};

export type CameraDirectorConfig = {
  /** Hold duration in Airspace Overview before transitioning to Follow (seconds). */
  overviewHoldS: number;
  /** Hold duration in Aircraft Follow before returning to Overview / cycling (seconds). */
  followHoldS: number;
  /** Smooth transition duration between Overview and Follow (seconds). */
  transitionS: number;
  /** Cooldown duration after manual user orbit/zoom before auto-director gently resumes (seconds). */
  userCooldownS: number;
  /** Gentle ease-back duration when resuming after user cooldown (seconds). */
  userResumeS: number;
  /** Timing multiplier when reducedMotion is enabled (> 1 means calmer/longer). */
  reducedMotionTimeScale: number;
  /** Minimum camera altitude above y = 0 so follow shots never clip terrain. */
  minCamAltY: number;
};

export const DEFAULT_DIRECTOR_CONFIG: Readonly<CameraDirectorConfig> = {
  overviewHoldS: 16,
  followHoldS: 12,
  transitionS: 2.5,
  userCooldownS: 18,
  userResumeS: 2.8,
  reducedMotionTimeScale: 1.35,
  /** ~25 m above sea-level origin; scenery also clamps against DEM. */
  minCamAltY: 0.4,
};

export type CameraDirectorInput = {
  dt: number;
  /** 0 = ADS-B airspace, 1 = spectrum ridge. */
  mode: number;
  cameraMode: AirspaceCameraMode;
  reducedMotion: boolean;
  /** Slow overview orbit azimuth (radians). */
  yaw: number;
  /** Viewport width / height. */
  aspect: number;
  /** Continuous smoothed active aircraft poses. */
  aircraft: readonly TrackedAircraft[];
  /** True while user pointer drag, wheel burst, or OrbitControls damping is active. */
  userActive: boolean;
  /** Monotonic counter incremented only on manual user camera input. */
  userInputSeq: number;
  /** Monotonic counter incremented on explicit camera reset (e.g., double-click). */
  userResetSeq: number;
  /** Current live camera pose (used as seamless handoff origin after user interaction). */
  liveCameraPosition?: readonly [number, number, number];
  liveCameraTarget?: readonly [number, number, number];
  liveCameraFov?: number;
  /** Optional pinned aircraft hash (`trackHash01`) to focus in follow mode (from UI or MCP). */
  focusHash?: number | null;
  /** Optional curved terrain height lookup `(worldX, worldZ) => worldY` so follow-cam stays above ground. */
  groundSurfaceY?: (x: number, z: number) => number;
};

export type CameraDirectorPose = {
  position: [number, number, number];
  target: [number, number, number];
  fov: number;
  near: number;
  /** Far clip plane extended for curved planetary Earth horizon. */
  far?: number;
  /** True while user owns the camera (drag/zoom or post-interaction cooldown). */
  userYielded: boolean;
  phase: CameraDirectorPhase;
  followedHash: number | null;
  shotKind: FollowShotKind;
  /** 0 = overview, 1 = close-up follow. */
  followWeight: number;
};

type FollowShotSpec = {
  kind: FollowShotKind;
  /** Stand-off behind aircraft along flight path, in body-lengths (negative = ahead). */
  back: number;
  /** Lateral starboard (+right) / port (−left) stand-off, in body-lengths. */
  side: number;
  /** Vertical offset relative to aircraft, in body-lengths. */
  up: number;
  /** LookAt lead ahead of nose, in body-lengths. */
  lead: number;
  /** Vertical FOV in degrees for this shot. */
  fov: number;
};

/**
 * Follow framing in aircraft body-lengths so true-scale models stay cinematic
 * (≈8–16 lengths ≈ 300–600 m for an A320).
 */
export const FOLLOW_SHOTS: readonly FollowShotSpec[] = [
  { kind: "rear-quarter", back: 14, side: 8.5, up: 4.4, lead: 3.4, fov: 41 },
  { kind: "high-wingman", back: 10, side: -12.5, up: 7.2, lead: 2.8, fov: 40 },
  { kind: "nose-three-quarter", back: -12.5, side: 11, up: 3.1, lead: -1.0, fov: 39 },
  { kind: "low-flank", back: 9, side: -13, up: -0.8, lead: 2.8, fov: 42 },
];

/** Critically-damped follow eye spring ω (rad/s) — calm lag, not bolted-on. */
export const FOLLOW_CAM_EYE_OMEGA = 2.4;
/** Critically-damped follow aim spring ω (rad/s). */
export const FOLLOW_CAM_AIM_OMEGA = 3.0;

export function encodeCameraMode(mode: AirspaceCameraMode): number {
  if (mode === "overview") return 1;
  if (mode === "follow") return 2;
  return 0;
}

export function decodeCameraMode(slotValue: number): AirspaceCameraMode {
  const v = Math.round(Number.isFinite(slotValue) ? slotValue : 0);
  if (v === 1) return "overview";
  if (v === 2) return "follow";
  return "auto";
}

/** Quintic smootherstep (C2 continuous: zero velocity and acceleration at endpoints). */
export function smootherstep(t: number): number {
  const x = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return x * x * x * (x * (x * 6 - 15) + 10);
}

/** Exact analytical step of a critically damped spring toward `to`. */
export function springStep(
  x: number,
  v: number,
  to: number,
  omega: number,
  dt: number,
): [number, number] {
  const h = Math.max(0, dt);
  if (h === 0 || omega <= 0) return [x, v];
  const d = x - to;
  const e = Math.exp(-omega * h);
  const c = v + omega * d;
  const nx = to + (d + c * h) * e;
  const nv = (v - omega * c * h) * e;
  return [nx, nv];
}

/**
 * World-space aircraft basis for compass heading (0° = North/-Z, 90° = East/+X)
 * and pitch (positive = nose up). Matches host aircraft Euler ("YZX") orientation.
 */
export function aircraftBasisFromHeading(
  headingDeg: number,
  pitchDeg: number,
): {
  fwdHoriz: [number, number, number];
  fwd3: [number, number, number];
  right: [number, number, number];
} {
  const h = (headingDeg * Math.PI) / 180;
  const p = (pitchDeg * Math.PI) / 180;
  const sh = Math.sin(h);
  const ch = Math.cos(h);
  const cp = Math.cos(p);
  const sp = Math.sin(p);
  return {
    fwdHoriz: [sh, 0, -ch],
    fwd3: [sh * cp, sp, -ch * cp],
    right: [ch, 0, sh],
  };
}

/**
 * Distance-aware aircraft visual scale: true wingspan scale up close, gentle screen-space
 * minimum far away so traffic stays a few pixels without ballooning.
 *
 * Re-exported from {@link ./rtl-sdr-airspace-scale} with a camera-module-friendly signature.
 */
export function distanceAwareAircraftScale(
  camDist: number,
  rssi: number,
  airframe: number,
  opts?: {
    aircraftType?: string | null;
    fovDeg?: number;
    viewportHeightPx?: number;
    horizMetres?: number;
  },
): number {
  return physicalDistanceAwareAircraftScale(camDist, rssi, airframe, opts);
}

/**
 * Full-airspace Overview camera pose that frames the 50 km satellite terrain, radar rings,
 * and every active aircraft with generous sky headroom across standard, ultrawide, and narrow panes.
 */
export function computeOverviewPose(
  yaw: number,
  viewAspect: number | undefined,
  aircraft: readonly Pick<TrackedAircraft, "x" | "y" | "z" | "lifecycle">[] = [],
  mode = 0,
): { position: [number, number, number]; target: [number, number, number]; fov: number; near: number } {
  const aspect =
    viewAspect !== undefined && Number.isFinite(viewAspect) && viewAspect > 0.1 ? viewAspect : 16 / 9;

  if (mode >= 0.5) {
    const fov = aspect > 2.2 ? 48 : aspect < 1.3 ? Math.min(62, 46 + (1.3 - Math.max(0.55, aspect)) * 20) : 46;
    const sway = Math.sin(yaw * 0.6) * 0.34;
    const dist = aspect < 1.3 ? 1620 : 1460;
    const tz = -140;
    return {
      position: [Math.sin(sway) * dist, 470, tz + Math.cos(sway) * dist],
      target: [0, 95, tz],
      fov,
      near: 2,
    };
  }

  let maxR = 760;
  let maxY = 270;
  for (const ac of aircraft) {
    if (ac.lifecycle <= 0.05) continue;
    const r = Math.hypot(ac.x, ac.z);
    if (r + 80 > maxR) maxR = Math.min(1020, r + 80);
    if (ac.y + 55 > maxY) maxY = Math.min(700, ac.y + 55);
  }

  const fov =
    aspect > 2.2
      ? 48
      : aspect < 1.35
        ? Math.min(62, 46 + (1.35 - Math.max(0.55, aspect)) * 20)
        : 46;
  const vTan = Math.tan((fov * Math.PI) / 360);
  const hTan = vTan * aspect;
  const targetY = Math.min(200, Math.max(105, maxY * 0.38));

  const elevRad = (22.5 * Math.PI) / 180;
  const cosE = Math.cos(elevRad);
  const sinE = Math.sin(elevRad);

  // Width constraint: near-side diagonal aircraft stay within ±82% horizontal frustum.
  const distW = (maxR * 0.88) / (0.82 * hTan) + maxR * 0.55 * cosE;

  // Top-edge headroom constraint: highest aircraft stays comfortably below +72% NDC.
  const dyTop = Math.max(0, maxY - targetY);
  const distTopFar = (dyTop * cosE + maxR * sinE) / (0.72 * vTan) - maxR * cosE + dyTop * sinE;
  const distTopMid = (dyTop * cosE) / (0.72 * vTan) + dyTop * sinE;
  const nearYc = dyTop * cosE - maxR * 0.85 * sinE;
  const distTopNear = nearYc > 0 ? nearYc / (0.72 * vTan) + maxR * 0.85 * cosE + dyTop * sinE : 0;

  // Bottom-edge terrain constraint: near 50 km edge fits cleanly without cropping low traffic.
  const distBot =
    (targetY * cosE + maxR * 0.9 * sinE) / (0.94 * vTan) + maxR * 0.9 * cosE - targetY * sinE;

  const dist = Math.min(2900, Math.max(1580, distW, distTopFar, distTopMid, distTopNear, distBot));
  const horizDist = dist * cosE;
  const camY = targetY + dist * sinE;

  return {
    position: [Math.sin(yaw) * horizDist, camY, Math.cos(yaw) * horizDist],
    target: [0, targetY, 0],
    fov,
    near: 2,
  };
}

/**
 * Desired close-up air-to-air tracking shot pose for a single smoothed aircraft.
 */
export function computeFollowPose(
  ac: TrackedAircraft,
  shotKind: FollowShotKind,
  holdElapsed: number,
  reducedMotion: boolean,
  viewAspect: number | undefined,
  minCamAltY = DEFAULT_DIRECTOR_CONFIG.minCamAltY,
): { position: [number, number, number]; target: [number, number, number]; fov: number; near: number } {
  const spec = FOLLOW_SHOTS.find((s) => s.kind === shotKind) ?? FOLLOW_SHOTS[0]!;
  const aspect =
    viewAspect !== undefined && Number.isFinite(viewAspect) && viewAspect > 0.1 ? viewAspect : 16 / 9;

  // Body length in world units from current visual scale (true near camera, perceptually boosted far).
  const bodyLen = Math.max(
    0.2,
    (Number.isFinite(ac.visualScale) && ac.visualScale > 0 ? ac.visualScale : 0.12) * MODEL_JET_LENGTH,
  );

  // Subtle breathing so the aerial camera feels alive without injecting follow-cam jitter.
  const breathScale = reducedMotion ? 0.2 : 1.0;
  const swayAngle = Math.sin(holdElapsed * 0.2) * 0.055 * breathScale;
  const vertFloat = Math.sin(holdElapsed * 0.27 + 0.7) * 0.25 * bodyLen * breathScale;
  const rollSympathy = ((ac.roll * Math.PI) / 180) * 0.55 * bodyLen * (reducedMotion ? 0.35 : 1.0);

  const cosS = Math.cos(swayAngle);
  const sinS = Math.sin(swayAngle);
  const rawBack = spec.back * bodyLen;
  const rawSide = spec.side * bodyLen;
  const rotBack = rawBack * cosS - rawSide * sinS;
  const rotSide = rawBack * sinS + rawSide * cosS;

  const { fwdHoriz, fwd3, right } = aircraftBasisFromHeading(ac.heading, ac.pitch);

  const ex = ac.x - fwdHoriz[0] * rotBack + right[0] * rotSide;
  const ey = Math.max(minCamAltY, ac.y + spec.up * bodyLen + vertFloat + rollSympathy);
  const ez = ac.z - fwdHoriz[2] * rotBack + right[2] * rotSide;

  const lead = spec.lead * bodyLen;
  const ax = ac.x + fwd3[0] * lead;
  const ay = Math.max(minCamAltY * 0.5, ac.y + fwd3[1] * lead + 0.05 * bodyLen);
  const az = ac.z + fwd3[2] * lead;

  const narrowBoost = aspect < 1.35 ? Math.min(14, (1.35 - Math.max(0.55, aspect)) * 18) : 0;
  const fov = Math.min(54, spec.fov + narrowBoost);

  return {
    position: [ex, ey, ez],
    target: [ax, ay, az],
    fov,
    // Near plane tight enough for true-scale follow without z-fighting the airframe.
    near: Math.max(0.05, Math.min(1.2, bodyLen * 0.15)),
  };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

type PoseSnap = {
  eye: [number, number, number];
  aim: [number, number, number];
  fov: number;
};

/**
 * Stateful cinematic camera director for one rtl-sdr-airspace scene instance.
 */
export class AirspaceCameraDirector {
  private readonly cfg: CameraDirectorConfig;
  private phase: CameraDirectorPhase = "overview";
  private phaseElapsed = 0;
  private cooldownRemaining = 0;
  private followedHash: number | null = null;
  private lastFollowedHash: number | null = null;
  private shotIndex = 0;
  private followShotCount = 0;
  private readonly recentlyFollowed = new Set<number>();
  private initialised = false;

  private readonly eye: [number, number, number] = [0, 720, 1460];
  private readonly eyeV: [number, number, number] = [0, 0, 0];
  private readonly aim: [number, number, number] = [0, 115, 0];
  private readonly aimV: [number, number, number] = [0, 0, 0];
  private fov = 46;
  private fovV = 0;
  private followWeight = 0;

  private transFrom: PoseSnap = {
    eye: [0, 720, 1460],
    aim: [0, 115, 0],
    fov: 46,
  };
  private resumeTargetPhase: "overview" | "follow" = "overview";
  private lastUserInputSeq = 0;
  private lastUserResetSeq = 0;
  private overviewYawAccum = 0;

  constructor(config?: Partial<CameraDirectorConfig>) {
    this.cfg = { ...DEFAULT_DIRECTOR_CONFIG, ...config };
  }

  get currentPhase(): CameraDirectorPhase {
    return this.phase;
  }

  get currentFollowedHash(): number | null {
    return this.followedHash;
  }

  get currentShotKind(): FollowShotKind {
    return FOLLOW_SHOTS[this.shotIndex % FOLLOW_SHOTS.length]!.kind;
  }

  get currentCooldownRemaining(): number {
    return this.cooldownRemaining;
  }

  reset(): void {
    this.phase = "overview";
    this.phaseElapsed = 0;
    this.cooldownRemaining = 0;
    this.followedHash = null;
    this.lastFollowedHash = null;
    this.shotIndex = 0;
    this.followShotCount = 0;
    this.recentlyFollowed.clear();
    this.initialised = false;
    this.eyeV[0] = this.eyeV[1] = this.eyeV[2] = 0;
    this.aimV[0] = this.aimV[1] = this.aimV[2] = 0;
    this.fovV = 0;
    this.followWeight = 0;
    this.overviewYawAccum = 0;
  }

  private snapshotCurrent(): PoseSnap {
    return {
      eye: [this.eye[0], this.eye[1], this.eye[2]],
      aim: [this.aim[0], this.aim[1], this.aim[2]],
      fov: this.fov,
    };
  }

  private snapFromLive(input: CameraDirectorInput): PoseSnap {
    const p = input.liveCameraPosition ?? this.eye;
    const t = input.liveCameraTarget ?? this.aim;
    const f =
      input.liveCameraFov !== undefined && Number.isFinite(input.liveCameraFov)
        ? input.liveCameraFov
        : this.fov;
    return {
      eye: [p[0], p[1], p[2]],
      aim: [t[0], t[1], t[2]],
      fov: f,
    };
  }

  private setCurrentFromSnap(snap: PoseSnap): void {
    this.eye[0] = snap.eye[0];
    this.eye[1] = snap.eye[1];
    this.eye[2] = snap.eye[2];
    this.aim[0] = snap.aim[0];
    this.aim[1] = snap.aim[1];
    this.aim[2] = snap.aim[2];
    this.fov = snap.fov;
    this.eyeV[0] = this.eyeV[1] = this.eyeV[2] = 0;
    this.aimV[0] = this.aimV[1] = this.aimV[2] = 0;
    this.fovV = 0;
  }

  private eligibleAircraft(aircraft: readonly TrackedAircraft[]): TrackedAircraft[] {
    return aircraft.filter((a) => a.lifecycle >= 0.2);
  }

  private pickNextAircraft(candidates: readonly TrackedAircraft[], avoidHash: number | null): TrackedAircraft | null {
    if (candidates.length === 0) return null;
    // Prefer aircraft not yet featured in the current round-robin cycle.
    let pool = candidates.filter((c) => !this.recentlyFollowed.has(c.hash));
    if (pool.length === 0) {
      this.recentlyFollowed.clear();
      if (avoidHash !== null && candidates.length > 1) {
        this.recentlyFollowed.add(avoidHash);
        pool = candidates.filter((c) => c.hash !== avoidHash);
      } else {
        pool = [...candidates];
      }
    }
    pool.sort((a, b) => b.rssi - a.rssi || a.hash - b.hash);
    const chosen = pool[0]!;
    this.recentlyFollowed.add(chosen.hash);
    return chosen;
  }

  private enterToFollow(target: TrackedAircraft): void {
    this.transFrom = this.snapshotCurrent();
    if (this.followShotCount > 0) {
      this.shotIndex = (this.shotIndex + 1) % FOLLOW_SHOTS.length;
    }
    this.followShotCount += 1;
    this.followedHash = target.hash;
    this.lastFollowedHash = target.hash;
    this.phase = "to-follow";
    this.phaseElapsed = 0;
  }

  private enterToOverview(): void {
    this.transFrom = this.snapshotCurrent();
    this.followedHash = null;
    this.phase = "to-overview";
    this.phaseElapsed = 0;
  }

  private stepSprings(
    goalEye: readonly [number, number, number],
    goalAim: readonly [number, number, number],
    goalFov: number,
    eyeOmega: number,
    aimOmega: number,
    dt: number,
  ): void {
    for (let i = 0; i < 3; i++) {
      const [ne, nev] = springStep(this.eye[i]!, this.eyeV[i]!, goalEye[i]!, eyeOmega, dt);
      this.eye[i] = ne;
      this.eyeV[i] = nev;
      const [na, nav] = springStep(this.aim[i]!, this.aimV[i]!, goalAim[i]!, aimOmega, dt);
      this.aim[i] = na;
      this.aimV[i] = nav;
    }
    const [nf, nfv] = springStep(this.fov, this.fovV, goalFov, eyeOmega, dt);
    this.fov = nf;
    this.fovV = nfv;
  }

  step(input: CameraDirectorInput): CameraDirectorPose {
    const dt = Math.max(0, Math.min(0.1, Number.isFinite(input.dt) ? input.dt : 0));
    const timeScale = input.reducedMotion ? this.cfg.reducedMotionTimeScale : 1;
    const overviewHoldS = this.cfg.overviewHoldS * timeScale;
    const followHoldS = this.cfg.followHoldS * timeScale;
    const transitionS = this.cfg.transitionS * timeScale;
    const resumeS = this.cfg.userResumeS * timeScale;

    // Gentle overview orbit yaw (smoothly slows down under reducedMotion with no azimuth jump).
    if (!this.initialised) {
      this.overviewYawAccum = Number.isFinite(input.yaw) ? input.yaw : 0;
    } else if (dt > 0) {
      const orbitRate = input.reducedMotion ? 0.012 : 0.036;
      this.overviewYawAccum += dt * orbitRate;
    }
    const effectiveYaw = this.overviewYawAccum;

    const overviewPose = computeOverviewPose(effectiveYaw, input.aspect, input.aircraft, input.mode);

    if (!this.initialised) {
      this.initialised = true;
      this.lastUserInputSeq = input.userInputSeq;
      this.lastUserResetSeq = input.userResetSeq;
      this.setCurrentFromSnap({
        eye: overviewPose.position,
        aim: overviewPose.target,
        fov: overviewPose.fov,
      });
    }

    const userTouched = input.userActive || input.userInputSeq !== this.lastUserInputSeq;
    const userReset = input.userResetSeq !== this.lastUserResetSeq;
    this.lastUserInputSeq = input.userInputSeq;
    this.lastUserResetSeq = input.userResetSeq;

    const beginUserResume = (): void => {
      this.cooldownRemaining = 0;
      this.transFrom = this.snapFromLive(input);
      this.setCurrentFromSnap(this.transFrom);
      const canFollowNow =
        input.mode === 0 && input.cameraMode === "follow" && this.eligibleAircraft(input.aircraft).length > 0;
      if (canFollowNow) {
        const chosen = this.pickNextAircraft(this.eligibleAircraft(input.aircraft), this.lastFollowedHash);
        this.followedHash = chosen ? chosen.hash : null;
        if (chosen) {
          this.lastFollowedHash = chosen.hash;
          if (this.followShotCount > 0) {
            this.shotIndex = (this.shotIndex + 1) % FOLLOW_SHOTS.length;
          }
          this.followShotCount += 1;
        }
        this.resumeTargetPhase = chosen ? "follow" : "overview";
      } else {
        this.followedHash = null;
        this.resumeTargetPhase = "overview";
      }
      this.phase = "user-resume";
      this.phaseElapsed = 0;
    };

    // 1. Explicit camera reset (double-click) takes precedence over OrbitControls click start/end
    //    events that fire in the same frame and increment userInputSeq.
    if (userReset) {
      beginUserResume();
    } else if (userTouched) {
      // Manual user interaction immediately yields camera control.
      this.phase = "user-yield";
      this.phaseElapsed = 0;
      this.cooldownRemaining = this.cfg.userCooldownS;
      this.setCurrentFromSnap(this.snapFromLive(input));
      return {
        position: [this.eye[0], this.eye[1], this.eye[2]],
        target: [this.aim[0], this.aim[1], this.aim[2]],
        fov: this.fov,
        near: 1.5,
        far: 32_000,
        userYielded: true,
        phase: this.phase,
        followedHash: this.followedHash,
        shotKind: this.currentShotKind,
        followWeight: this.followWeight,
      };
    }

    // 2. While in user-yield cooldown, keep camera untouched until cooldown expires.
    if (this.phase === "user-yield") {
      this.setCurrentFromSnap(this.snapFromLive(input));
      this.cooldownRemaining = Math.max(0, this.cooldownRemaining - dt);
      if (this.cooldownRemaining > 0) {
        return {
          position: [this.eye[0], this.eye[1], this.eye[2]],
          target: [this.aim[0], this.aim[1], this.aim[2]],
          fov: this.fov,
          near: 1.5,
          far: 32_000,
          userYielded: true,
          phase: this.phase,
          followedHash: this.followedHash,
          shotKind: this.currentShotKind,
          followWeight: this.followWeight,
        };
      }
      // Cooldown finished: smoothly ease back from the user's parked camera pose.
      beginUserResume();
    }

    const candidates = input.mode === 0 ? this.eligibleAircraft(input.aircraft) : [];
    const pinnedAc =
      input.focusHash && input.focusHash > 0
        ? candidates.find((c) => Math.abs(c.hash - input.focusHash!) < 1e-4)
        : undefined;
    const allowFollow =
      input.mode === 0 && (input.cameraMode !== "overview" || pinnedAc !== undefined) && candidates.length > 0;

    // 3. Handle graceful exit from follow when mode switches to spectrum, overview-only, or traffic clears.
    if ((this.phase === "follow" || this.phase === "to-follow") && !allowFollow) {
      this.enterToOverview();
    }

    // If a specific aircraft is pinned via UI/MCP, transition cleanly to follow it.
    if (pinnedAc && this.followedHash !== pinnedAc.hash && allowFollow) {
      this.enterToFollow(pinnedAc);
    }

    // Check whether currently followed aircraft is still present.
    let followedAc: TrackedAircraft | undefined;
    if (this.followedHash !== null) {
      followedAc = candidates.find((c) => c.hash === this.followedHash);
      if (!followedAc && (this.phase === "follow" || this.phase === "to-follow")) {
        this.enterToOverview();
      }
    }

    const shotKind = this.currentShotKind;
    const motionDamp = input.reducedMotion ? 0.65 : 1.0;
    const minAltAt = (x: number, z: number): number =>
      input.groundSurfaceY ? input.groundSurfaceY(x, z) + 26 : this.cfg.minCamAltY;

    // 4. Advance active director phase.
    if (this.phase === "user-resume") {
      this.phaseElapsed += dt;
      const u = smootherstep(this.phaseElapsed / Math.max(0.05, resumeS));
      const wantFollow = this.resumeTargetPhase === "follow" && allowFollow && followedAc !== undefined;
      const goal = wantFollow
        ? computeFollowPose(
            followedAc!,
            shotKind,
            0,
            input.reducedMotion,
            input.aspect,
            minAltAt(followedAc!.x, followedAc!.z),
          )
        : overviewPose;
      const gx = lerp(this.transFrom.eye[0], goal.position[0], u);
      const gz = lerp(this.transFrom.eye[2], goal.position[2], u);
      const gy = Math.max(minAltAt(gx, gz), lerp(this.transFrom.eye[1], goal.position[1], u));
      const ax = lerp(this.transFrom.aim[0], goal.target[0], u);
      const ay = lerp(this.transFrom.aim[1], goal.target[1], u);
      const az = lerp(this.transFrom.aim[2], goal.target[2], u);
      const gf = lerp(this.transFrom.fov, goal.fov, u);
      // Spring-track the blended resume goal so velocities carry into follow/overview.
      this.stepSprings([gx, gy, gz], [ax, ay, az], gf, 2.4 * motionDamp, 2.8 * motionDamp, dt);
      this.followWeight = wantFollow ? u : 0;
      if (this.phaseElapsed >= resumeS) {
        this.phase = wantFollow ? "follow" : "overview";
        this.phaseElapsed = 0;
      }
    } else if (this.phase === "overview") {
      this.phaseElapsed += dt;
      this.followWeight = Math.max(0, this.followWeight - dt * 1.5);
      this.stepSprings(
        overviewPose.position,
        overviewPose.target,
        overviewPose.fov,
        1.55 * motionDamp,
        1.85 * motionDamp,
        dt,
      );
      if (allowFollow) {
        const shouldStartFollow =
          pinnedAc !== undefined || input.cameraMode === "follow" || this.phaseElapsed >= overviewHoldS;
        if (shouldStartFollow) {
          const next = pinnedAc ?? this.pickNextAircraft(candidates, this.lastFollowedHash);
          if (next) {
            this.enterToFollow(next);
          }
        }
      }
    } else if (this.phase === "to-follow" && followedAc) {
      this.phaseElapsed += dt;
      const u = smootherstep(this.phaseElapsed / Math.max(0.05, transitionS));
      const desired = computeFollowPose(
        followedAc,
        shotKind,
        0,
        input.reducedMotion,
        input.aspect,
        minAltAt(followedAc.x, followedAc.z),
      );
      const gx = lerp(this.transFrom.eye[0], desired.position[0], u);
      const gz = lerp(this.transFrom.eye[2], desired.position[2], u);
      const gy = Math.max(minAltAt(gx, gz), lerp(this.transFrom.eye[1], desired.position[1], u));
      const ax = lerp(this.transFrom.aim[0], desired.target[0], u);
      const ay = lerp(this.transFrom.aim[1], desired.target[1], u);
      const az = lerp(this.transFrom.aim[2], desired.target[2], u);
      const gf = lerp(this.transFrom.fov, desired.fov, u);
      // Critically-damped springs toward the moving blend — no hard snaps, velocities preserved into follow.
      this.stepSprings([gx, gy, gz], [ax, ay, az], gf, 2.6 * motionDamp, 3.0 * motionDamp, dt);
      this.followWeight = u;

      if (this.phaseElapsed >= transitionS) {
        this.phase = "follow";
        this.phaseElapsed = 0;
      }
    } else if (this.phase === "follow" && followedAc) {
      this.phaseElapsed += dt;
      this.followWeight = 1;
      const desired = computeFollowPose(
        followedAc,
        shotKind,
        this.phaseElapsed,
        input.reducedMotion,
        input.aspect,
        minAltAt(followedAc.x, followedAc.z),
      );
      // Soft critically-damped follow springs: calm lag, frame-rate independent.
      this.stepSprings(
        desired.position,
        desired.target,
        desired.fov,
        FOLLOW_CAM_EYE_OMEGA * motionDamp,
        FOLLOW_CAM_AIM_OMEGA * motionDamp,
        dt,
      );
      const floorY = minAltAt(this.eye[0], this.eye[2]);
      if (this.eye[1] < floorY) {
        this.eye[1] = floorY;
        if (this.eyeV[1] < 0) this.eyeV[1] = 0;
      }
      if (!pinnedAc && this.phaseElapsed >= followHoldS) {
        if (input.cameraMode === "follow") {
          const next = this.pickNextAircraft(candidates, this.followedHash);
          if (next) {
            this.enterToFollow(next);
          } else {
            this.enterToOverview();
          }
        } else {
          this.enterToOverview();
        }
      }
    } else if (this.phase === "to-overview") {
      this.phaseElapsed += dt;
      const u = smootherstep(this.phaseElapsed / Math.max(0.05, transitionS));
      const gx = lerp(this.transFrom.eye[0], overviewPose.position[0], u);
      const gz = lerp(this.transFrom.eye[2], overviewPose.position[2], u);
      const gy = Math.max(minAltAt(gx, gz), lerp(this.transFrom.eye[1], overviewPose.position[1], u));
      const ax = lerp(this.transFrom.aim[0], overviewPose.target[0], u);
      const ay = lerp(this.transFrom.aim[1], overviewPose.target[1], u);
      const az = lerp(this.transFrom.aim[2], overviewPose.target[2], u);
      const gf = lerp(this.transFrom.fov, overviewPose.fov, u);
      this.stepSprings([gx, gy, gz], [ax, ay, az], gf, 2.2 * motionDamp, 2.5 * motionDamp, dt);
      this.followWeight = 1 - u;

      if (this.phaseElapsed >= transitionS) {
        this.phase = "overview";
        this.phaseElapsed = 0;
      }
    }

    return {
      position: [this.eye[0], this.eye[1], this.eye[2]],
      target: [this.aim[0], this.aim[1], this.aim[2]],
      fov: this.fov,
      near: lerp(2.0, 1.2, this.followWeight),
      far: 32_000,
      userYielded: false,
      phase: this.phase,
      followedHash: this.followedHash,
      shotKind: this.currentShotKind,
      followWeight: this.followWeight,
    };
  }
}
