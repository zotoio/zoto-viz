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
  followHoldS: 14,
  /** Long critically-damped target-switch / overview↔follow blend (3–4 s). */
  transitionS: 3.5,
  userCooldownS: 18,
  userResumeS: 3.2,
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
 * Shot FOV presets — orbit azimuth is continuous; these only vary FOV / lead flavour.
 */
export const FOLLOW_SHOTS: readonly FollowShotSpec[] = [
  { kind: "rear-quarter", back: 1, side: 0, up: 0.18, lead: 0.45, fov: 42 },
  { kind: "high-wingman", back: 1, side: 0, up: 0.22, lead: 0.4, fov: 40 },
  { kind: "nose-three-quarter", back: 1, side: 0, up: 0.16, lead: 0.45, fov: 41 },
  { kind: "low-flank", back: 1, side: 0, up: 0.12, lead: 0.4, fov: 43 },
];

/** Settled follow eye spring ω (rad/s) — ~2 s converge (critically damped). */
export const FOLLOW_CAM_EYE_OMEGA = 2.0;
/** Settled follow aim spring ω (rad/s). */
export const FOLLOW_CAM_AIM_OMEGA = 2.4;
/** Target-switch / to-follow eye spring ω — ~3.5–4 s calm blend, no whip. */
export const FOLLOW_SWITCH_EYE_OMEGA = 1.05;
export const FOLLOW_SWITCH_AIM_OMEGA = 1.25;

/** Soft lower multiple of silhouette extent (near-plane / fill floor helper). */
export const FOLLOW_CHASE_DIST_MIN_MUL = 1.15;
/** Soft upper multiple of silhouette extent (not a hard framing driver). */
export const FOLLOW_CHASE_DIST_MAX_MUL = 8.0;
/** Mid target for projected silhouette height fill (band 0.28–0.40). */
export const FOLLOW_CHASE_TARGET_FILL = 0.34;
export const FOLLOW_CHASE_FILL_MIN = 0.28;
export const FOLLOW_CHASE_FILL_MAX = 0.4;
/** Hard cap — projected silhouette must never exceed this fraction of viewport height. */
export const FOLLOW_CHASE_FILL_HARD_MAX = 0.6;
/** @deprecated Silhouette now uses max(length, wingspan); retained for callers. */
export const FOLLOW_SILHOUETTE_HEIGHT_FRAC = 1.0;
/** Follow-cam terrain clearance above DEM (~50 m). */
export const FOLLOW_TERRAIN_CLEARANCE_WU = 0.8;
/** Desired aircraft screen-Y band (fraction from bottom). */
export const FOLLOW_SCREEN_Y_MIN = 0.4;
export const FOLLOW_SCREEN_Y_MAX = 0.6;

/** Full orbit period around the followed aircraft (60–90 s). */
export const FOLLOW_ORBIT_PERIOD_S = 75;
/** Base elevation above the aircraft (degrees). */
export const FOLLOW_ORBIT_ELEV_BASE_DEG = 14;
/** Gentle elevation drift amplitude (degrees). */
export const FOLLOW_ORBIT_ELEV_DRIFT_DEG = 4;
/** Seconds to ease orbit rate in after follow start / target switch. */
export const FOLLOW_ORBIT_EASE_IN_S = 3.5;
/** Minimum elevation when near terrain (degrees). */
export const FOLLOW_LOW_ALT_ELEV_MIN_DEG = 18;

/** Characteristic aircraft size in world units from visual scale × model length. */
export function followCharacteristicSizeWu(
  visualScale: number,
  modelExtent: number = MODEL_JET_LENGTH,
): number {
  const s = Number.isFinite(visualScale) && visualScale > 0 ? visualScale : 0.12;
  const ext = Number.isFinite(modelExtent) && modelExtent > 0 ? modelExtent : MODEL_JET_LENGTH;
  return Math.max(0.12, s * ext);
}

/**
 * Projected silhouette extent: larger of model length / wingspan × visual scale.
 * Used every frame so width-dominant or length-dominant views stay in the height band.
 */
export function followSilhouetteExtentWu(visualScale: number): number {
  const s = Number.isFinite(visualScale) && visualScale > 0 ? visualScale : 0.12;
  return Math.max(1e-4, s * Math.max(MODEL_JET_LENGTH, MODEL_JET_WINGSPAN));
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
  extentWu: number,
  distWu: number,
  fovDeg: number = 42,
): number {
  return followChaseFillFractions(extentWu, distWu, fovDeg, 1).height;
}

/**
 * Chase stand-off from vertical FOV so silhouette height fill sits near
 * {@link FOLLOW_CHASE_TARGET_FILL}, never exceeding {@link FOLLOW_CHASE_FILL_HARD_MAX}.
 */
export function followChaseDistanceWu(
  extentOrSizeWu: number,
  fovDeg: number = 42,
  _aspect: number = 16 / 9,
): number {
  const extent = Math.max(1e-4, Number.isFinite(extentOrSizeWu) ? extentOrSizeWu : 1e-4);
  const fov = Math.max(1, Number.isFinite(fovDeg) ? fovDeg : 42);
  const vHalf = Math.tan(((fov * Math.PI) / 180) * 0.5);
  const target = Math.max(FOLLOW_CHASE_FILL_MIN, Math.min(FOLLOW_CHASE_FILL_MAX, FOLLOW_CHASE_TARGET_FILL));
  const ideal = extent / (2 * vHalf * target);
  // Hard upper fill bound → minimum distance (never cut off at top).
  const minForHard = extent / (2 * vHalf * FOLLOW_CHASE_FILL_HARD_MAX);
  const nearClearance = followNearPlaneWu(extent) * 3;
  const lo = Math.max(extent * FOLLOW_CHASE_DIST_MIN_MUL, nearClearance, minForHard);
  const hi = Math.max(lo, extent * FOLLOW_CHASE_DIST_MAX_MUL);
  return Math.max(lo, Math.min(hi, ideal));
}

/** Full orbit period in seconds (scaled up under reduced motion). */
export function followOrbitPeriodS(reducedMotion: boolean = false): number {
  return Math.max(60, FOLLOW_ORBIT_PERIOD_S) * (reducedMotion ? 1.35 : 1);
}

/** Instantaneous orbit rate in deg/s after ease-in (0 at switch → full rate when settled). */
export function followOrbitRateDegPerS(orbitEase01: number = 1, reducedMotion: boolean = false): number {
  const ease = Math.max(0, Math.min(1, Number.isFinite(orbitEase01) ? orbitEase01 : 1));
  return (360 / followOrbitPeriodS(reducedMotion)) * ease;
}

/**
 * Farthest chase distance that still keeps silhouette height fill ≥ {@link FOLLOW_CHASE_FILL_MIN}.
 * Used to cap follow→follow pull-back during target switches.
 */
export function followFillBandMaxDistanceWu(extentWu: number, fovDeg: number = 42): number {
  const extent = Math.max(1e-4, Number.isFinite(extentWu) ? extentWu : 1e-4);
  const fov = Math.max(1, Number.isFinite(fovDeg) ? fovDeg : 42);
  const vHalf = Math.tan(((fov * Math.PI) / 180) * 0.5);
  return extent / (2 * vHalf * FOLLOW_CHASE_FILL_MIN);
}

/**
 * Fraction of the target-switch duration by which stand-off length should reach the
 * settled chase distance so most of the move sits in the 0.28–0.40 fill band.
 */
export const FOLLOW_SWITCH_LENGTH_SETTLE_BY = 0.4;

/**
 * Shallow-arc eye goal for follow→follow retargets: nlerp offset direction around the
 * new subject while shrinking length from the switch-start stand-off to the settled
 * chase length. Length settles by {@link FOLLOW_SWITCH_LENGTH_SETTLE_BY} so the new
 * plane is framed for most of the 3–4 s blend (no mid-path zoom-out to 180–380 wu).
 */
export function computeFollowSwitchEyeGoal(
  target: Pick<TrackedAircraft, "x" | "y" | "z">,
  endEye: readonly [number, number, number],
  startOff: readonly [number, number, number],
  uRaw: number,
  lengthSettleBy: number = FOLLOW_SWITCH_LENGTH_SETTLE_BY,
): [number, number, number] {
  const uLin = Math.max(0, Math.min(1, Number.isFinite(uRaw) ? uRaw : 0));
  // Direction eases with smootherstep; length uses linear time so it fully reaches
  // chase stand-off by lengthSettleBy (double-smoothing left the plane undersized).
  const u = smootherstep(uLin);
  const endOff: [number, number, number] = [
    endEye[0] - target.x,
    endEye[1] - target.y,
    endEye[2] - target.z,
  ];
  const startLen = Math.max(1e-4, Math.hypot(startOff[0], startOff[1], startOff[2]));
  const endLen = Math.max(1e-4, Math.hypot(endOff[0], endOff[1], endOff[2]));
  const settle = Math.max(0.05, Math.min(1, Number.isFinite(lengthSettleBy) ? lengthSettleBy : 0.4));
  const lenU = smootherstep(Math.min(1, uLin / settle));
  const len = startLen + (endLen - startLen) * lenU;

  const sx = startOff[0] / startLen;
  const sy = startOff[1] / startLen;
  const sz = startOff[2] / startLen;
  const ex = endOff[0] / endLen;
  const ey = endOff[1] / endLen;
  const ez = endOff[2] / endLen;
  let dx = sx + (ex - sx) * u;
  let dy = sy + (ey - sy) * u;
  let dz = sz + (ez - sz) * u;
  const dl = Math.hypot(dx, dy, dz) || 1;
  dx = (dx / dl) * len;
  dy = (dy / dl) * len;
  dz = (dz / dl) * len;
  return [target.x + dx, target.y + dy, target.z + dz];
}

/**
 * Advance heading-relative orbit azimuth by integrating the eased rate.
 * Keeps angular velocity ≤ full cruise rate so target-switch easing never whips.
 */
export function stepFollowOrbitAzimuthDeg(
  azimuthDeg: number,
  dt: number,
  orbitEase01: number = 1,
  reducedMotion: boolean = false,
): number {
  const az = Number.isFinite(azimuthDeg) ? azimuthDeg : 0;
  const step = Math.max(0, Number.isFinite(dt) ? dt : 0) * followOrbitRateDegPerS(orbitEase01, reducedMotion);
  return az + step;
}

/**
 * Orbit elevation (with gentle drift) for a heading-relative azimuth.
 * Azimuth is degrees around the aircraft; one elev cycle per full revolution.
 */
export function followOrbitAnglesDeg(
  orbitAzimuthDeg: number,
  reducedMotion: boolean = false,
): { azimuthDeg: number; elevationDeg: number } {
  const az = ((Number.isFinite(orbitAzimuthDeg) ? orbitAzimuthDeg : 0) % 360 + 360) % 360;
  const elevDrift =
    Math.sin((az * Math.PI) / 180) * FOLLOW_ORBIT_ELEV_DRIFT_DEG * (reducedMotion ? 0.4 : 1);
  const elevationDeg = FOLLOW_ORBIT_ELEV_BASE_DEG + elevDrift;
  return { azimuthDeg: az, elevationDeg };
}

export type FollowFramingSolution = {
  distanceWu: number;
  azimuthDeg: number;
  elevationDeg: number;
  extentWu: number;
  heightFill: number;
  fovDeg: number;
};

/**
 * Per-frame framing solver: silhouette extent + vFOV → distance in the 0.28–0.40
 * height band (hard ≤0.6), with orbit azimuth/elevation. Low altitude raises
 * elevation to clear terrain instead of pushing distance out.
 */
export function solveFollowFraming(
  ac: Pick<TrackedAircraft, "y" | "visualScale">,
  shotKind: FollowShotKind,
  orbitAzimuthDeg: number,
  viewAspect: number | undefined,
  eyeFloorY: number,
  reducedMotion: boolean = false,
): FollowFramingSolution {
  const spec = FOLLOW_SHOTS.find((s) => s.kind === shotKind) ?? FOLLOW_SHOTS[0]!;
  const aspect =
    viewAspect !== undefined && Number.isFinite(viewAspect) && viewAspect > 0.1 ? viewAspect : 16 / 9;
  const narrowBoost = aspect < 1.35 ? Math.min(10, (1.35 - Math.max(0.55, aspect)) * 14) : 0;
  const fovDeg = Math.min(52, spec.fov + narrowBoost);
  const extentWu = followSilhouetteExtentWu(ac.visualScale);
  let distanceWu = followChaseDistanceWu(extentWu, fovDeg, aspect);
  const orbit = followOrbitAnglesDeg(orbitAzimuthDeg, reducedMotion);
  let elevationDeg = orbit.elevationDeg;

  // Near terrain: raise elevation angle so the eye clears the floor at the same distance.
  const sinNeed = (eyeFloorY - ac.y) / Math.max(distanceWu, 1e-4);
  if (sinNeed > Math.sin((FOLLOW_LOW_ALT_ELEV_MIN_DEG * Math.PI) / 180)) {
    const clamped = Math.max(-0.95, Math.min(0.95, sinNeed));
    elevationDeg = Math.max(elevationDeg, FOLLOW_LOW_ALT_ELEV_MIN_DEG, (Math.asin(clamped) * 180) / Math.PI);
  } else if (ac.y - eyeFloorY < distanceWu * 0.35) {
    elevationDeg = Math.max(elevationDeg, FOLLOW_LOW_ALT_ELEV_MIN_DEG);
  }

  // Recompute fill after distance; enforce hard max by pushing out if needed.
  let heightFill = followSilhouetteHeightFill(extentWu, distanceWu, fovDeg);
  if (heightFill > FOLLOW_CHASE_FILL_HARD_MAX) {
    distanceWu = extentWu / (2 * Math.tan(((fovDeg * Math.PI) / 180) * 0.5) * FOLLOW_CHASE_FILL_HARD_MAX);
    heightFill = followSilhouetteHeightFill(extentWu, distanceWu, fovDeg);
  }

  return {
    distanceWu,
    azimuthDeg: orbit.azimuthDeg,
    elevationDeg,
    extentWu,
    heightFill,
    fovDeg,
  };
}

/**
 * Soft stand-off clamp used by the director when springs overshoot the hard fill floor.
 */
export function clampFollowEyeToStandOff(
  eye: [number, number, number],
  ac: Pick<TrackedAircraft, "x" | "y" | "z" | "visualScale">,
  floorY: number,
  maxMul: number = FOLLOW_CHASE_DIST_MAX_MUL,
): [number, number, number] {
  const extent = followSilhouetteExtentWu(ac.visualScale);
  const minD = followChaseDistanceWu(extent, 42, 16 / 9) * 0.92;
  const maxD = Number.isFinite(maxMul) ? extent * Math.max(2, maxMul) : Number.POSITIVE_INFINITY;
  let ex = eye[0];
  let ey = eye[1];
  let ez = eye[2];
  let dx = ex - ac.x;
  let dy = ey - ac.y;
  let dz = ez - ac.z;
  let dist = Math.hypot(dx, dy, dz);
  if (dist < 1e-6) {
    return [ac.x - minD, Math.max(floorY, ac.y + minD * 0.15), ac.z];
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
 * Desired follow pose: continuous heading-relative orbit at framing distance,
 * elevation cleared for terrain, aim through the airframe (centred 40–60% screen Y).
 *
 * @param orbitAzimuthDeg Heading-relative orbit azimuth in degrees (director integrates rate).
 */
export function computeFollowPose(
  ac: TrackedAircraft,
  shotKind: FollowShotKind,
  orbitAzimuthDeg: number,
  reducedMotion: boolean,
  viewAspect: number | undefined,
  minCamAltY = DEFAULT_DIRECTOR_CONFIG.minCamAltY,
): { position: [number, number, number]; target: [number, number, number]; fov: number; near: number } {
  const spec = FOLLOW_SHOTS.find((s) => s.kind === shotKind) ?? FOLLOW_SHOTS[0]!;
  const eyeFloor = Number.isFinite(minCamAltY) ? minCamAltY : DEFAULT_DIRECTOR_CONFIG.minCamAltY;
  const framing = solveFollowFraming(
    ac,
    shotKind,
    orbitAzimuthDeg,
    viewAspect,
    eyeFloor,
    reducedMotion,
  );

  const { fwdHoriz } = aircraftBasisFromHeading(ac.heading, ac.pitch);
  // Orbit azimuth relative to heading: 0° = behind the tail, then continuous 360°.
  const elevRad = (framing.elevationDeg * Math.PI) / 180;
  const cosE = Math.cos(elevRad);
  const sinE = Math.sin(elevRad);
  const worldAz = ((ac.heading + 180 + framing.azimuthDeg) * Math.PI) / 180;
  const horizX = Math.sin(worldAz);
  const horizZ = -Math.cos(worldAz);

  let ex = ac.x + horizX * framing.distanceWu * cosE;
  let ey = ac.y + framing.distanceWu * sinE;
  let ez = ac.z + horizZ * framing.distanceWu * cosE;
  if (ey < eyeFloor) {
    ey = eyeFloor;
    // Keep distance: expand horizontal radius when elevation was forced by terrain.
    const dy = ey - ac.y;
    const horizNeed = Math.sqrt(Math.max(1e-8, framing.distanceWu * framing.distanceWu - dy * dy));
    ex = ac.x + horizX * horizNeed;
    ez = ac.z + horizZ * horizNeed;
  }

  // Aim through the aircraft for optical centre; slight lead along heading.
  const lead = Math.max(0.2 * framing.extentWu, spec.lead * framing.extentWu);
  const toAcX = ac.x - ex;
  const toAcY = ac.y - ey;
  const toAcZ = ac.z - ez;
  const toAcDist = Math.max(1e-4, Math.hypot(toAcX, toAcY, toAcZ));
  const ahead = 1 + lead / toAcDist;
  const ax = ex + toAcX * ahead + fwdHoriz[0] * lead * 0.15;
  const ay = ey + toAcY * ahead;
  const az = ez + toAcZ * ahead + fwdHoriz[2] * lead * 0.15;

  return {
    position: [ex, ey, ez],
    target: [ax, ay, az],
    fov: framing.fovDeg,
    near: followNearPlaneWu(framing.extentWu),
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
  /** Seconds since current follow target / shot became active (orbit ease-in). */
  private orbitEaseElapsed = 0;
  /** Heading-relative orbit azimuth (degrees), rate-integrated each follow frame. */
  private orbitAzimuthDeg = 0;
  /** Last followed aircraft world position — used to carry translation into eye/aim. */
  private followAnchor: [number, number, number] | null = null;
  /** True while to-follow is a follow→follow retarget (shallow-arc path, not overview dive). */
  private switchFromFollow = false;
  /** Eye−target offset at retarget start (world units); drives the shallow-arc length envelope. */
  private switchStartOff: [number, number, number] | null = null;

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
    this.orbitEaseElapsed = 0;
    this.orbitAzimuthDeg = 0;
    this.followAnchor = null;
    this.switchFromFollow = false;
    this.switchStartOff = null;
    this.overviewYawAccum = 0;
  }

  /** Integrate orbit azimuth for this frame (eased rate; no whip above cruise). */
  private advanceOrbit(dt: number, reducedMotion: boolean): void {
    this.orbitEaseElapsed += dt;
    this.orbitAzimuthDeg = stepFollowOrbitAzimuthDeg(
      this.orbitAzimuthDeg,
      dt,
      this.orbitEase01(),
      reducedMotion,
    );
  }

  /**
   * Carry aircraft translation into the live eye/aim before world-space springs.
   * Without this, independent eye/aim lag on a moving subject drifts the look
   * axis off the airframe (especially once the orbit sits alongside / ahead).
   */
  private carryFollowSubjectMotion(ac: TrackedAircraft): void {
    if (this.followAnchor) {
      const dx = ac.x - this.followAnchor[0];
      const dy = ac.y - this.followAnchor[1];
      const dz = ac.z - this.followAnchor[2];
      if (dx !== 0 || dy !== 0 || dz !== 0) {
        this.eye[0] += dx;
        this.eye[1] += dy;
        this.eye[2] += dz;
        this.aim[0] += dx;
        this.aim[1] += dy;
        this.aim[2] += dz;
      }
    }
    this.followAnchor = [ac.x, ac.y, ac.z];
  }

  /** Orbit rate ease 0→1 after follow start / target switch. */
  private orbitEase01(): number {
    return smootherstep(this.orbitEaseElapsed / Math.max(0.05, FOLLOW_ORBIT_EASE_IN_S));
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
        ? followNearPlaneWu(followSilhouetteExtentWu(followedAc.visualScale))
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
   * Soft hard-fill floor: if springs overshoot closer than the 0.6 height-fill
   * distance, ease the eye out without teleporting during far overview blends.
   */
  private enforceFollowFillFloor(followedAc: TrackedAircraft, floorY: number): void {
    const extent = followSilhouetteExtentWu(followedAc.visualScale);
    const minD = followChaseDistanceWu(extent, this.fov || 42, 16 / 9) * 0.9;
    const dist = Math.hypot(
      this.eye[0] - followedAc.x,
      this.eye[1] - followedAc.y,
      this.eye[2] - followedAc.z,
    );
    // Only engage when already near the chase sphere (avoid yanking overview→follow).
    if (dist > minD * 3 || dist >= minD) {
      if (this.eye[1] < floorY) {
        this.eye[1] = floorY;
        if (this.eyeV[1] < 0) this.eyeV[1] = 0;
      }
      return;
    }
    const next = clampFollowEyeToStandOff(
      [this.eye[0], this.eye[1], this.eye[2]],
      followedAc,
      floorY,
      Number.POSITIVE_INFINITY,
    );
    this.eye[0] = next[0];
    this.eye[1] = next[1];
    this.eye[2] = next[2];
    const inward =
      this.eyeV[0] * (followedAc.x - this.eye[0]) +
      this.eyeV[1] * (followedAc.y - this.eye[1]) +
      this.eyeV[2] * (followedAc.z - this.eye[2]);
    if (inward > 0) {
      this.eyeV[0] *= 0.3;
      this.eyeV[1] *= 0.3;
      this.eyeV[2] *= 0.3;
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

  private enterToFollow(target: TrackedAircraft, previousAc?: TrackedAircraft | null): void {
    this.transFrom = this.snapshotCurrent();
    // Callers pass previousAc only for follow→follow retargets (null from overview).
    const fromFollow = previousAc != null && previousAc.hash !== target.hash;
    this.switchFromFollow = fromFollow;
    if (fromFollow) {
      this.switchStartOff = [
        this.eye[0] - target.x,
        this.eye[1] - target.y,
        this.eye[2] - target.z,
      ];
      // Drop residual chase velocity so the arc does not fling outward before the cap runs.
      this.eyeV[0] = this.eyeV[1] = this.eyeV[2] = 0;
      this.aimV[0] = this.aimV[1] = this.aimV[2] = 0;
      this.fovV = 0;
    } else {
      this.switchStartOff = null;
    }
    if (this.followShotCount > 0) {
      this.shotIndex = (this.shotIndex + 1) % FOLLOW_SHOTS.length;
    }
    this.followShotCount += 1;
    this.followedHash = target.hash;
    this.lastFollowedHash = target.hash;
    this.phase = "to-follow";
    this.phaseElapsed = 0;
    this.orbitEaseElapsed = 0;
    // Fresh anchor — do not carry the previous subject's translation onto the new one.
    this.followAnchor = null;
  }

  /**
   * Soft radial cap so spring overshoot cannot zoom out past the shallow-arc envelope.
   */
  private enforceFollowSwitchDistanceCap(
    followedAc: TrackedAircraft,
    maxDist: number,
    floorY: number,
  ): void {
    const dx = this.eye[0] - followedAc.x;
    const dy = this.eye[1] - followedAc.y;
    const dz = this.eye[2] - followedAc.z;
    const dist = Math.hypot(dx, dy, dz);
    const cap = Math.max(1e-4, maxDist);
    if (dist > cap * 1.001) {
      const s = cap / dist;
      this.eye[0] = followedAc.x + dx * s;
      this.eye[1] = followedAc.y + dy * s;
      this.eye[2] = followedAc.z + dz * s;
      // Kill outward radial velocity so the spring does not immediately re-expand.
      const outward =
        this.eyeV[0] * dx + this.eyeV[1] * dy + this.eyeV[2] * dz;
      if (outward > 0) {
        this.eyeV[0] *= 0.25;
        this.eyeV[1] *= 0.25;
        this.eyeV[2] *= 0.25;
      }
    }
    if (this.eye[1] < floorY) {
      this.eye[1] = floorY;
      if (this.eyeV[1] < 0) this.eyeV[1] = 0;
    }
  }

  /**
   * After a shallow-arc eye move/cap, keep aim looking through the new subject.
   * Independent aim springs otherwise stay pointed at the previous aircraft and
   * the new plane ends up behind the camera for most of the blend.
   */
  private realignFollowSwitchAim(
    followedAc: TrackedAircraft,
    desiredAim: readonly [number, number, number],
  ): void {
    const toX = followedAc.x - this.eye[0];
    const toY = followedAc.y - this.eye[1];
    const toZ = followedAc.z - this.eye[2];
    const dist = Math.hypot(toX, toY, toZ);
    if (dist < 1e-4) {
      this.aim[0] = desiredAim[0];
      this.aim[1] = desiredAim[1];
      this.aim[2] = desiredAim[2];
    } else {
      const desiredDist = Math.hypot(
        desiredAim[0] - this.eye[0],
        desiredAim[1] - this.eye[1],
        desiredAim[2] - this.eye[2],
      );
      // Aim through the subject; prefer the settled chase aim depth when it still
      // points forward along eye→aircraft.
      const along = Math.max(dist * 0.92, Math.min(desiredDist > 1e-4 ? desiredDist : dist * 1.05, dist * 1.4));
      const s = along / dist;
      this.aim[0] = this.eye[0] + toX * s;
      this.aim[1] = this.eye[1] + toY * s;
      this.aim[2] = this.eye[2] + toZ * s;
    }
    this.aimV[0] = this.aimV[1] = this.aimV[2] = 0;
  }

  private enterToOverview(): void {
    this.transFrom = this.snapshotCurrent();
    this.followedHash = null;
    this.followAnchor = null;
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
        this.orbitEaseElapsed = 0;
        this.followAnchor = null;
      } else {
        this.followedHash = null;
        this.resumeTargetPhase = "overview";
        this.followAnchor = null;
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
      const prevPinned =
        this.followedHash !== null
          ? input.aircraft.find((c) => c.hash === this.followedHash)
          : undefined;
      this.enterToFollow(pinnedAc, prevPinned);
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
      const wantFollow = this.resumeTargetPhase === "follow" && allowFollow && followedAc !== undefined;
      if (wantFollow && followedAc) {
        this.advanceOrbit(dt, input.reducedMotion);
        this.carryFollowSubjectMotion(followedAc);
        const desired = computeFollowPose(
          followedAc,
          shotKind,
          this.orbitAzimuthDeg,
          input.reducedMotion,
          input.aspect,
          minAltAt(followedAc.x, followedAc.z),
        );
        this.stepSprings(
          desired.position,
          desired.target,
          desired.fov,
          FOLLOW_SWITCH_EYE_OMEGA * motionDamp,
          FOLLOW_SWITCH_AIM_OMEGA * motionDamp,
          dt,
        );
        this.enforceFollowFillFloor(followedAc, minAltAt(this.eye[0], this.eye[2]));
        this.followWeight = Math.min(1, this.phaseElapsed / Math.max(0.05, resumeS));
      } else {
        this.stepSprings(
          overviewPose.position,
          overviewPose.target,
          overviewPose.fov,
          FOLLOW_SWITCH_EYE_OMEGA * motionDamp,
          FOLLOW_SWITCH_AIM_OMEGA * motionDamp,
          dt,
        );
        this.followWeight = Math.max(0, 1 - this.phaseElapsed / Math.max(0.05, resumeS));
      }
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
            this.enterToFollow(next, null);
          }
        }
      }
    } else if (this.phase === "to-follow" && followedAc) {
      this.phaseElapsed += dt;
      this.advanceOrbit(dt, input.reducedMotion);
      this.carryFollowSubjectMotion(followedAc);
      const desired = computeFollowPose(
        followedAc,
        shotKind,
        this.orbitAzimuthDeg,
        input.reducedMotion,
        input.aspect,
        minAltAt(followedAc.x, followedAc.z),
      );
      const floorY = minAltAt(this.eye[0], this.eye[2]);
      if (this.switchFromFollow && this.switchStartOff) {
        // Follow→follow: shallow arc around the new subject (shrink stand-off, no mid zoom-out).
        const u = this.phaseElapsed / Math.max(0.05, transitionS);
        const eyeGoal = computeFollowSwitchEyeGoal(
          followedAc,
          desired.position,
          this.switchStartOff,
          u,
        );
        this.stepSprings(
          eyeGoal,
          desired.target,
          desired.fov,
          FOLLOW_SWITCH_EYE_OMEGA * motionDamp,
          FOLLOW_SWITCH_AIM_OMEGA * motionDamp,
          dt,
        );
        const startLen = Math.max(
          1e-4,
          Math.hypot(this.switchStartOff[0], this.switchStartOff[1], this.switchStartOff[2]),
        );
        const endLen = Math.max(
          1e-4,
          Math.hypot(
            desired.position[0] - followedAc.x,
            desired.position[1] - followedAc.y,
            desired.position[2] - followedAc.z,
          ),
        );
        const uLin = Math.max(0, Math.min(1, u));
        const lenU = smootherstep(
          Math.min(1, uLin / Math.max(0.05, FOLLOW_SWITCH_LENGTH_SETTLE_BY)),
        );
        const envelope = startLen + (endLen - startLen) * lenU;
        this.enforceFollowSwitchDistanceCap(followedAc, envelope, floorY);
        // Keep the hard-fill floor so the arc never collapses inside MIN stand-off.
        this.enforceFollowFillFloor(followedAc, floorY);
        this.realignFollowSwitchAim(followedAc, desired.target);
      } else {
        // Overview→follow: pure critically-damped blend toward the moving chase pose.
        this.stepSprings(
          desired.position,
          desired.target,
          desired.fov,
          FOLLOW_SWITCH_EYE_OMEGA * motionDamp,
          FOLLOW_SWITCH_AIM_OMEGA * motionDamp,
          dt,
        );
        this.enforceFollowFillFloor(followedAc, floorY);
      }
      this.followWeight = Math.min(1, this.phaseElapsed / Math.max(0.05, transitionS));

      if (this.phaseElapsed >= transitionS) {
        this.phase = "follow";
        this.phaseElapsed = 0;
        this.switchFromFollow = false;
        this.switchStartOff = null;
      }
    } else if (this.phase === "follow" && followedAc) {
      this.phaseElapsed += dt;
      this.advanceOrbit(dt, input.reducedMotion);
      this.carryFollowSubjectMotion(followedAc);
      this.followWeight = 1;
      const desired = computeFollowPose(
        followedAc,
        shotKind,
        this.orbitAzimuthDeg,
        input.reducedMotion,
        input.aspect,
        minAltAt(followedAc.x, followedAc.z),
      );
      this.stepSprings(
        desired.position,
        desired.target,
        desired.fov,
        FOLLOW_CAM_EYE_OMEGA * motionDamp,
        FOLLOW_CAM_AIM_OMEGA * motionDamp,
        dt,
      );
      this.enforceFollowFillFloor(followedAc, minAltAt(this.eye[0], this.eye[2]));
      if (!pinnedAc && this.phaseElapsed >= followHoldS) {
        if (input.cameraMode === "follow") {
          const next = this.pickNextAircraft(candidates, this.followedHash);
          if (next) {
            this.enterToFollow(next, followedAc);
          } else {
            this.enterToOverview();
          }
        } else {
          this.enterToOverview();
        }
      }
    } else if (this.phase === "to-overview") {
      this.phaseElapsed += dt;
      this.stepSprings(
        overviewPose.position,
        overviewPose.target,
        overviewPose.fov,
        FOLLOW_SWITCH_EYE_OMEGA * motionDamp,
        FOLLOW_SWITCH_AIM_OMEGA * motionDamp,
        dt,
      );
      this.followWeight = Math.max(0, 1 - this.phaseElapsed / Math.max(0.05, transitionS));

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
