/**
 * Filmic auto-camera director for rtl-sdr-airspace (pure SDK helper, zero Three.js dependency).
 * Alternates smoothly between full-airspace Overview and close-up Aircraft Follow tracking shots,
 * cycling through active aircraft and varied air-to-air shot angles while yielding gracefully to
 * manual user orbit/zoom interaction.
 */

import {
  distanceAwareAircraftScale as physicalDistanceAwareAircraftScale,
  MODEL_JET_LENGTH,
  MODEL_JET_WINGSPAN,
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
  /**
   * Chase offsets as fractions of {@link followChaseDistanceWu} along back / side / up.
   * Positive `back` = behind the tail; positive `side` = starboard.
   */
  back: number;
  side: number;
  up: number;
  /** LookAt lead ahead of the nose, as a fraction of characteristic size. */
  lead: number;
  /** Vertical FOV in degrees for this shot. */
  fov: number;
};

/**
 * Close chase-cam variants: slightly behind & above, distance from
 * {@link followChaseDistanceWu} (~1.2–3× aircraft size, ~25–40% viewport height
 * for the airframe silhouette). Offsets flatten for low-altitude traffic.
 */
export const FOLLOW_SHOTS: readonly FollowShotSpec[] = [
  { kind: "rear-quarter", back: 0.95, side: 0.18, up: 0.16, lead: 0.5, fov: 42 },
  { kind: "high-wingman", back: 0.86, side: -0.34, up: 0.22, lead: 0.45, fov: 40 },
  { kind: "nose-three-quarter", back: 0.84, side: 0.28, up: 0.14, lead: 0.5, fov: 41 },
  { kind: "low-flank", back: 0.92, side: -0.32, up: 0.08, lead: 0.45, fov: 43 },
];

/** Critically-damped follow eye spring ω (rad/s) — calm lag, not bolted-on. */
export const FOLLOW_CAM_EYE_OMEGA = 2.4;
/** Critically-damped follow aim spring ω (rad/s). */
export const FOLLOW_CAM_AIM_OMEGA = 3.0;

/**
 * Minimum chase stand-off as a multiple of characteristic aircraft size.
 * Enforced on the live eye during follow *and* transitions (never under-shoot).
 */
export const FOLLOW_CHASE_DIST_MIN_MUL = 1.2;
/** Maximum chase stand-off as a multiple of characteristic aircraft size. */
export const FOLLOW_CHASE_DIST_MAX_MUL = 3.0;
/**
 * Target fill of the airframe silhouette along viewport **height** (25–40%).
 * Ideal chase distance is solved from vertical FOV, then clamped.
 */
export const FOLLOW_CHASE_TARGET_FILL = 0.32;
/**
 * Vertical silhouette vs characteristic length (fuselage + fin ≈ half the length).
 * Used so height-fill targeting matches on-screen aircraft height, not wing length.
 */
export const FOLLOW_SILHOUETTE_HEIGHT_FRAC = 0.5;
/**
 * Follow-cam terrain clearance above DEM (~50 m). Replaces the old overview-era
 * `ground + 26` wu floor that shoved low traffic to 16–40× stand-off.
 */
export const FOLLOW_TERRAIN_CLEARANCE_WU = 0.8;
/** Desired aircraft screen-Y band (fraction from bottom): middle 40–60%. */
export const FOLLOW_SCREEN_Y_MIN = 0.4;
export const FOLLOW_SCREEN_Y_MAX = 0.6;

/** Characteristic aircraft size in world units from visual scale × model length. */
export function followCharacteristicSizeWu(
  visualScale: number,
  modelExtent: number = MODEL_JET_LENGTH,
): number {
  const s = Number.isFinite(visualScale) && visualScale > 0 ? visualScale : 0.12;
  const ext = Number.isFinite(modelExtent) && modelExtent > 0 ? modelExtent : MODEL_JET_LENGTH;
  return Math.max(0.12, s * ext);
}

/** Size-aware follow near clip (world units) — must stay below chase stand-off. */
export function followNearPlaneWu(sizeWu: number): number {
  const size = Math.max(1e-4, Number.isFinite(sizeWu) ? sizeWu : 1e-4);
  return Math.max(0.04, Math.min(0.8, size * 0.2));
}

/** Terrain / sea-level floor for the follow eye (DEM sample + clearance). */
export function followTerrainFloorY(
  groundY: number | undefined,
  fallbackMinY: number = DEFAULT_DIRECTOR_CONFIG.minCamAltY,
): number {
  const clearance = Math.max(0.15, FOLLOW_TERRAIN_CLEARANCE_WU);
  if (groundY !== undefined && Number.isFinite(groundY)) {
    return groundY + clearance;
  }
  return Math.max(fallbackMinY, clearance);
}

/**
 * Projected fill fractions (width / height / min) for a characteristic size at a
 * chase distance, given vertical FOV and viewport aspect.
 */
export function followChaseFillFractions(
  sizeWu: number,
  distWu: number,
  fovDeg: number = 42,
  aspect: number = 16 / 9,
): { width: number; height: number; min: number } {
  const size = Math.max(1e-4, Number.isFinite(sizeWu) ? sizeWu : 1e-4);
  const dist = Math.max(1e-6, Number.isFinite(distWu) ? distWu : 1e-6);
  const fov = Math.max(1, Number.isFinite(fovDeg) ? fovDeg : 42);
  const asp = aspect > 0.1 && Number.isFinite(aspect) ? aspect : 16 / 9;
  const vHalf = Math.tan(((fov * Math.PI) / 180) * 0.5);
  const hHalf = vHalf * asp;
  const height = size / (2 * dist * vHalf);
  const width = size / (2 * dist * hHalf);
  return { width, height, min: Math.min(width, height) };
}

/** Silhouette height fill (viewport height fraction) at a chase distance. */
export function followSilhouetteHeightFill(
  sizeWu: number,
  distWu: number,
  fovDeg: number = 42,
): number {
  return followChaseFillFractions(sizeWu * FOLLOW_SILHOUETTE_HEIGHT_FRAC, distWu, fovDeg, 1).height;
}

/**
 * Chase-camera stand-off (world units) so the airframe silhouette fills ~25–40% of
 * viewport **height** (vertical FOV), while also keeping the wingspan inside the
 * horizontal FOV on narrow/portrait panes. Clamped to
 * {@link FOLLOW_CHASE_DIST_MIN_MUL}–{@link FOLLOW_CHASE_DIST_MAX_MUL} × size.
 */
export function followChaseDistanceWu(
  sizeWu: number,
  fovDeg: number = 42,
  aspect: number = 16 / 9,
): number {
  const size = Math.max(1e-4, Number.isFinite(sizeWu) ? sizeWu : 1e-4);
  const fov = Math.max(1, Number.isFinite(fovDeg) ? fovDeg : 42);
  const asp = aspect > 0.1 && Number.isFinite(aspect) ? aspect : 16 / 9;
  const vHalf = Math.tan(((fov * Math.PI) / 180) * 0.5);
  const hHalf = vHalf * asp;
  const fill = Math.max(0.15, Math.min(0.5, FOLLOW_CHASE_TARGET_FILL));
  const silH = size * FOLLOW_SILHOUETTE_HEIGHT_FRAC;
  const idealH = silH / (2 * vHalf * fill);
  // Portrait / narrow: push back so the real wingspan stays within ~85% of width.
  const wingW = size * (MODEL_JET_WINGSPAN / MODEL_JET_LENGTH);
  const idealW = wingW / (2 * hHalf * 0.85);
  const ideal = Math.max(idealH, idealW);
  // Near-plane safety: keep stand-off beyond the follow near clip (~0.2× size).
  const nearClearance = followNearPlaneWu(size) * 3;
  const lo = Math.max(size * FOLLOW_CHASE_DIST_MIN_MUL, nearClearance);
  const hi = Math.max(lo, size * FOLLOW_CHASE_DIST_MAX_MUL);
  return Math.max(lo, Math.min(hi, ideal));
}

/**
 * Push / pull an eye point onto the chase stand-off band around an aircraft.
 * Always respects {@link FOLLOW_CHASE_DIST_MIN_MUL}; soft-caps the max band.
 */
export function clampFollowEyeToStandOff(
  eye: [number, number, number],
  ac: Pick<TrackedAircraft, "x" | "y" | "z" | "visualScale">,
  floorY: number,
  maxMul: number = FOLLOW_CHASE_DIST_MAX_MUL,
): [number, number, number] {
  const size = followCharacteristicSizeWu(ac.visualScale);
  const minD = size * FOLLOW_CHASE_DIST_MIN_MUL;
  const maxD = Number.isFinite(maxMul)
    ? size * Math.max(FOLLOW_CHASE_DIST_MIN_MUL, maxMul)
    : Number.POSITIVE_INFINITY;
  let ex = eye[0];
  let ey = eye[1];
  let ez = eye[2];
  let dx = ex - ac.x;
  let dy = ey - ac.y;
  let dz = ez - ac.z;
  let dist = Math.hypot(dx, dy, dz);
  if (dist < 1e-6) {
    // Degenerate: place behind along -X.
    return [ac.x - minD, Math.max(floorY, ac.y + minD * 0.08), ac.z];
  }
  if (dist < minD) {
    const s = minD / dist;
    ex = ac.x + dx * s;
    ey = ac.y + dy * s;
    ez = ac.z + dz * s;
    dist = minD;
    dx = ex - ac.x;
    dy = ey - ac.y;
    dz = ez - ac.z;
  } else if (dist > maxD) {
    const s = maxD / dist;
    ex = ac.x + dx * s;
    ey = ac.y + dy * s;
    ez = ac.z + dz * s;
    dist = maxD;
    dx = ex - ac.x;
    dy = ey - ac.y;
    dz = ez - ac.z;
  }
  if (ey < floorY) {
    ey = floorY;
    dx = ex - ac.x;
    dy = ey - ac.y;
    dz = ez - ac.z;
    dist = Math.hypot(dx, dy, dz);
    // Floor lift can shrink horizontal radius — restore min stand-off in XZ.
    if (dist < minD) {
      const horiz = Math.hypot(dx, dz);
      const need = Math.sqrt(Math.max(1e-8, minD * minD - dy * dy));
      if (horiz < 1e-6) {
        ex = ac.x - need;
        ez = ac.z;
      } else {
        const s = need / horiz;
        ex = ac.x + dx * s;
        ez = ac.z + dz * s;
      }
    }
  }
  return [ex, ey, ez];
}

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
 * Desired close chase-cam pose for a single smoothed aircraft: slightly behind & above
 * (or rear/side-level when low), stand-off from {@link followChaseDistanceWu}, with the
 * aim ray through the airframe so it sits in the middle 40–60% of the frame.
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

  const sizeWu = followCharacteristicSizeWu(ac.visualScale);
  // Caller passes an absolute eye floor (director: DEM + {@link FOLLOW_TERRAIN_CLEARANCE_WU}).
  const eyeFloor = Number.isFinite(minCamAltY) ? minCamAltY : DEFAULT_DIRECTOR_CONFIG.minCamAltY;

  const narrowBoost = aspect < 1.35 ? Math.min(10, (1.35 - Math.max(0.55, aspect)) * 14) : 0;
  const fov = Math.min(52, spec.fov + narrowBoost);
  const chaseDist = followChaseDistanceWu(sizeWu, fov, aspect);

  // Low traffic: flatten elevation and bias to side/rear-level so the floor cannot
  // shove the eye 16–40× above the airframe.
  const room = ac.y - eyeFloor;
  const lowFactor = Math.max(0, Math.min(1, room / Math.max(sizeWu * 2.5, chaseDist * 0.55)));

  const breathScale = reducedMotion ? 0.15 : 1.0;
  const swayAngle = Math.sin(holdElapsed * 0.18) * 0.018 * breathScale * (0.4 + 0.6 * lowFactor);
  const vertFloat =
    Math.sin(holdElapsed * 0.24 + 0.7) * 0.025 * chaseDist * breathScale * lowFactor;
  const rollSympathy =
    ((ac.roll * Math.PI) / 180) * 0.06 * chaseDist * (reducedMotion ? 0.3 : 1.0) * lowFactor;

  const cosS = Math.cos(swayAngle);
  const sinS = Math.sin(swayAngle);
  const upFrac = spec.up * (0.12 + 0.88 * lowFactor);
  const sideFrac = spec.side * (1.0 + 0.35 * (1 - lowFactor));
  const rawBack = spec.back * chaseDist;
  const rawSide = sideFrac * chaseDist;
  const rotBack = rawBack * cosS - rawSide * sinS;
  const rotSide = rawBack * sinS + rawSide * cosS;
  const upOff = Math.max(0.02 * chaseDist, Math.min(0.22 * chaseDist, upFrac * chaseDist));

  const { fwdHoriz, fwd3, right } = aircraftBasisFromHeading(ac.heading, ac.pitch);

  let ex = ac.x - fwdHoriz[0] * rotBack + right[0] * rotSide;
  let ey = ac.y + upOff + vertFloat + Math.abs(rollSympathy) * 0.2;
  let ez = ac.z - fwdHoriz[2] * rotBack + right[2] * rotSide;
  [ex, ey, ez] = clampFollowEyeToStandOff([ex, ey, ez], ac, eyeFloor, FOLLOW_CHASE_DIST_MAX_MUL);

  // Aim through the aircraft along the eye→ac ray (keeps subject centred at ~50%
  // screen Y) with a small forward lead so the chase still reads motion.
  const lead = Math.max(0.25 * sizeWu, spec.lead * sizeWu);
  const toAcX = ac.x - ex;
  const toAcY = ac.y - ey;
  const toAcZ = ac.z - ez;
  const toAcDist = Math.max(1e-4, Math.hypot(toAcX, toAcY, toAcZ));
  const ahead = 1 + lead / toAcDist;
  const ax = ex + toAcX * ahead + fwdHoriz[0] * lead * 0.2;
  const ay = ey + toAcY * ahead;
  const az = ez + toAcZ * ahead + fwdHoriz[2] * lead * 0.2;

  return {
    position: [ex, ey, ez],
    target: [ax, ay, az],
    fov,
    near: followNearPlaneWu(sizeWu),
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

  /**
   * Blend overview vs size-aware follow near planes, and keep the clip behind the
   * followed subject so close ultrawide chases are not eaten by a 1.2 wu floor.
   */
  private resolveNear(
    overviewNear: number,
    followedAc: TrackedAircraft | undefined,
  ): number {
    const followNear =
      followedAc !== undefined
        ? followNearPlaneWu(followCharacteristicSizeWu(followedAc.visualScale))
        : 0.12;
    const w = Math.max(0, Math.min(1, this.followWeight));
    let near = lerp(overviewNear, followNear, w);
    if (followedAc && w > 0.05) {
      const subjectDist = Math.hypot(
        this.eye[0] - followedAc.x,
        this.eye[1] - followedAc.y,
        this.eye[2] - followedAc.z,
      );
      if (Number.isFinite(subjectDist) && subjectDist > 1e-4) {
        near = Math.min(near, Math.max(0.04, subjectDist * 0.25));
      }
    }
    return near;
  }

  /**
   * Keep the live eye outside {@link FOLLOW_CHASE_DIST_MIN_MUL}× size whenever a
   * subject is followed — including mid-transition / target-switch frames.
   * Does not apply a max clamp (that would teleport overview→follow blends).
   */
  private enforceFollowMinStandOff(followedAc: TrackedAircraft, floorY: number): void {
    const next = clampFollowEyeToStandOff(
      [this.eye[0], this.eye[1], this.eye[2]],
      followedAc,
      floorY,
      Number.POSITIVE_INFINITY,
    );
    const moved =
      next[0] !== this.eye[0] || next[1] !== this.eye[1] || next[2] !== this.eye[2];
    this.eye[0] = next[0];
    this.eye[1] = next[1];
    this.eye[2] = next[2];
    if (moved) {
      // Kill inward velocity so the spring cannot re-penetrate the min sphere.
      const inward =
        this.eyeV[0] * (followedAc.x - this.eye[0]) +
        this.eyeV[1] * (followedAc.y - this.eye[1]) +
        this.eyeV[2] * (followedAc.z - this.eye[2]);
      if (inward > 0) {
        this.eyeV[0] = 0;
        this.eyeV[1] = 0;
        this.eyeV[2] = 0;
      }
    }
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

    const yieldFollowed =
      this.followedHash !== null
        ? input.aircraft.find((c) => c.hash === this.followedHash)
        : undefined;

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
        near: this.resolveNear(overviewPose.near, yieldFollowed),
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
          near: this.resolveNear(overviewPose.near, yieldFollowed),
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
      input.groundSurfaceY
        ? followTerrainFloorY(input.groundSurfaceY(x, z), this.cfg.minCamAltY)
        : followTerrainFloorY(undefined, this.cfg.minCamAltY);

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
      if (wantFollow && followedAc) {
        this.enforceFollowMinStandOff(followedAc, minAltAt(this.eye[0], this.eye[2]));
      }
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
      this.enforceFollowMinStandOff(followedAc, minAltAt(this.eye[0], this.eye[2]));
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
      // Min only — springs pull toward the chase pose; never yank with a max clamp.
      this.enforceFollowMinStandOff(followedAc, floorY);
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
      near: this.resolveNear(overviewPose.near, followedAc),
      far: 32_000,
      userYielded: false,
      phase: this.phase,
      followedHash: this.followedHash,
      shotKind: this.currentShotKind,
      followWeight: this.followWeight,
    };
  }
}
