/**
 * Per-aircraft ~30s playout buffer with normalised timeline, overshoot-safe Hermite tweening,
 * centered zero-phase trajectory smoothing, and airspeed-matched dead-reckoning tail.
 *
 * Works like a delayed media playout / NetEQ-style jitter buffer:
 *  - Keeps a rolling ~30s (configurable, adaptive up to ~60s on sparse feeds) sample history per
 *    aircraft from live ADS-B / virtual / demo feeds, with kinematic re-timing so irregular
 *    arrivals, duplicates, and micro-bursts do not stretch chord speed.
 *  - Fast-start ramp-in: `adaptiveDelayS` tracks available buffer span up to the configured target
 *    so newly seen aircraft appear immediately instead of waiting for a full 30s fill. Demo / sim
 *    tracks can seed synthetic history for an instantly silky sky.
 *  - Evaluates velocity-matched cubic Hermite splines, then a centered zero-phase Gaussian /
 *    local-polynomial low-pass over the buffered window around `playoutT` for (x,y,z). Heading
 *    follows the smoothed velocity tangent when moving, freezes when slow/ground, and never
 *    chases missing/null ADS-B track. Circular-arc dead-reckoning covers late packets.
 *  - Between reports the rendered pose dead-reckons from ground speed / track / vertical rate.
 *    Discontinuities (new poll vs prediction) blend linearly over ~one poll interval — never a
 *    critically-damped spring yank toward the raw fix (that was the visible rubber-band / jerk).
 *  - Spatial advance is horizontal (XZ) arc-length at a robust, slowly slewed cruise ground
 *    speed (≤ ~1.5 kt/s accel). Per-frame |v_horiz| is enforced at cruise so residual blends
 *    cannot reintroduce surge/stall (live VOZ876 CV ~74% → &lt;10%). pathS accumulates past the
 *    tip while dead-reckoning — never restart from the tip each frame (that froze then surged).
 *  - Altitude eases toward the buffer median (+ vert-rate), not raw path Y under the playhead.
 */

import {
  metresToWorldUnits as metresToWorldUnitsGeo,
  RS_FT_TO_METRES,
  RS_HORIZ_METRES,
  RS_METRES_PER_WORLD_UNIT,
  RS_VERTICAL_SCALE,
  RS_WORLD_SPAN,
} from "./rtl-sdr-airspace-geo";

export type MotionSample = {
  t: number;
  x: number;
  y: number;
  z: number;
  heading: number;
  vertRate: number;
  lifecycle: number;
  /** Optional groundspeed / airspeed in knots (drives Hermite tangents & dead-reckoning). */
  gsKt?: number;
};

export type BufferedTelemetrySample = {
  t: number;
  x: number;
  y: number;
  z: number;
  heading: number;
  /**
   * False when the knot was created without a confident ADS-B track (or before the first
   * confident heading arrived). Hermite endpoint velocity then uses the chord direction
   * instead of the placeholder heading (never treat missing track as 0° North).
   */
  headingKnown: boolean;
  gsKt: number;
  vertRateFpm: number;
  speedWorld: number;
  vx: number;
  vy: number;
  vz: number;
  lifecycle: number;
};

export type PlayoutMode = "warmup" | "interpolating" | "dead-reckoning";

export type TrackTelemetry = {
  adaptiveDelayMs: number;
  targetDelayMs: number;
  configuredTargetDelayMs: number;
  intervalMs: number;
  jitterMs: number;
  bufferedSamples: number;
  /** Milliseconds of buffered media span (newest − oldest). */
  bufferSpanMs: number;
  /** Milliseconds of buffered future ahead of current playoutTime (negative when dead-reckoning). */
  bufferHeadroomMs: number;
  playoutMode: PlayoutMode;
  airspeedKt: number;
};

export type MotionTelemetrySummary = {
  trackedCount: number;
  interpolatingCount: number;
  deadReckoningCount: number;
  warmupCount: number;
  avgDelayMs: number;
  maxDelayMs: number;
  avgTargetDelayMs: number;
  avgIntervalMs: number;
  avgJitterMs: number;
  avgBufferSpanMs: number;
  minHeadroomMs: number;
};

export type SmoothedPose = {
  x: number;
  y: number;
  z: number;
  heading: number;
  pitch: number;
  roll: number;
  lifecycle: number;
  vx: number;
  vy: number;
  vz: number;
  /** Groundspeed (knots) at the current playout sample — same timeline as pose. */
  gsKt?: number;
  /** Vertical rate (ft/min) at the current playout sample. */
  vertRateFpm?: number;
  playoutMode?: PlayoutMode;
  adaptiveDelayMs?: number;
  /** Configured playout target (ms). */
  targetDelayMs?: number;
  /** Buffered media span newest−oldest (ms). */
  bufferSpanMs?: number;
};

export type ContinuousTrackOptions = {
  /** Target playout delay in seconds (default {@link DEFAULT_PLAYOUT_BUFFER_S}). */
  targetDelayS?: number;
  /**
   * When > 0, seed synthetic history behind the first fix (demo / virtual fast-start) so the
   * track can begin interpolating at up to `min(targetDelayS, seedHistoryS)` immediately.
   */
  seedHistoryS?: number;
};

export type ContinuousTrackStepOptions = {
  /** Live override for configured playout target (seconds). */
  targetDelayS?: number;
};

export type ContinuousTrackState = {
  /** Ring buffer of distinct timestamped telemetry samples sorted ascending by `t`. */
  buffer: BufferedTelemetrySample[];
  /** EWMA estimate of inter-arrival sample interval (seconds). */
  ewmaIntervalS: number;
  /** EWMA estimate of inter-arrival jitter |dt - interval| (seconds). */
  ewmaJitterS: number;
  /** Operator-configured playout window (seconds), default {@link DEFAULT_PLAYOUT_BUFFER_S}. */
  configuredTargetDelayS: number;
  /** Active target delay = configured window + sparse/jitter extension (seconds). */
  targetDelayS: number;
  /** Slewing active playout delay (seconds); ramps with available span up to target. */
  adaptiveDelayS: number;
  /** Monotonic playout clock (`now - adaptiveDelayS`, guaranteed non-decreasing). */
  playoutT: number;
  /** Number of distinct inter-arrival intervals observed so far. */
  intervalCount: number;
  /** Current playout regime for telemetry/diagnostics. */
  playoutMode: PlayoutMode;
  /** Smoothed turn rate (deg/sec) for dead-reckoning tail & bank angle. */
  turnRateDegPerS: number;
  /** Smooth residual offset absorbed cleanly when transitioning between dead-reckoning and spline. */
  residualX: number;
  residualY: number;
  residualZ: number;
  /**
   * Seconds remaining in the linear residual blend window (~one poll interval).
   * Replaces critically-damped residual springs that rubber-banded toward each raw fix.
   */
  correctionBlendRemainingS: number;
  /** Full duration of the active residual blend window (seconds). */
  correctionBlendDurationS: number;
  /** Previous raw (pre-residual) pose for seamless transition offset computation. */
  lastBaseX: number;
  lastBaseY: number;
  lastBaseZ: number;
  hasLastBase: boolean;
  /** Last rendered pose (with residual applied). */
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  heading: number;
  pitch: number;
  roll: number;
  lifecycle: number;
  targetLifecycle: number;
  gsKt: number;
  vertRateFpm: number;
  lastUpdateT: number;
  /** Last accepted sample timeline time (seconds); rejects out-of-order / stale reports. */
  lastAcceptedSampleT: number;
  /** Last ADS-B `seenPos` accepted into the buffer (seconds); used for dedup. */
  lastSeenPos: number | null;
  /** True when the last confident heading came from a valid track or tangent. */
  headingConfident: boolean;
  /** Frozen heading while parked / slow taxi / missing track. */
  frozenHeading: number;
  /** True when the aircraft is reported on the ground. */
  onGround: boolean;
  /** Recent horizontal displacement (wu) over ~3s for slow-motion gating. */
  recentDisplaceWu: number;
  /** Timestamp of the displacement window start. */
  recentDisplaceT0: number;
  /** Position at the start of the recent-displacement window. */
  recentDisplaceX0: number;
  recentDisplaceZ0: number;
  /** Radar span (metres) used for world-unit thresholds & speed conversion. */
  horizMetres: number;
  /** Low-pass filtered rendered yaw rate (deg/s) driving bank angle. */
  yawRateDegPerS: number;
  /**
   * Slewed robust cruise ground speed (kt) from the capture buffer median.
   * Drives arc-length advancement — not instantaneous report-to-report deltas.
   */
  cruiseGsKt: number;
  /** Arc-length progress (world units) along the buffered path polyline. */
  pathS: number;
  /** Last buffer-oldest sample time — detects compaction so pathS can be rebased. */
  lastPathOldestT: number;
  /** Last built path total length — pairs with pathS to recover dead-reckon overshoot. */
  lastPathTotalS: number;
  /** Low-pass altitude reference (buffer median) for soft vertical correction. */
  altRefY: number;
};

/** Legacy helper default for {@link sampleDelayedPose}. */
export const DEFAULT_RENDER_DELAY_S = 1.4;
/** Default normalised playout window — Andrew's 30s tween buffer. */
export const DEFAULT_PLAYOUT_BUFFER_S = 30.0;
/** Hard floor while interpolating once ≥2 samples exist (warmup may sit at 0). */
export const MIN_PLAYOUT_DELAY_S = 0.35;
/** Absolute max configurable / adaptive playout delay (sparse-cadence extension). */
export const MAX_PLAYOUT_DELAY_S = 60.0;
export const MAX_EXTRAPOLATION_S = 6.0;
export const MAX_BANK_DEG = 22;

/** Sample count ceiling (~1 Hz × 60s + micro-burst headroom). */
const BUFFER_CAPACITY = 160;
/** Retain a few seconds past the target window for bracket stability + zero-phase half-window. */
const BUFFER_HISTORY_MARGIN_S = 10.0;
const TWO_PI = Math.PI * 2;
const KNOTS_TO_MPS = 0.514444;
const MAX_TURN_RATE_DEG_S = 3.6;
const INTERVAL_EWMA_ALPHA = 0.22;
const JITTER_EWMA_ALPHA = 0.2;
/** Steady-state fine expand once near the configured 30s target (must be ≤1 so clock stays synced). */
const DELAY_EXPAND_SLEW_PER_S = 0.2;
/**
 * Ramp-in delay growth rate (≤1). Capped well below realtime so playout still advances
 * (~0.5×) while the 30s window fills — and so advertised adaptiveDelayS stays equal to
 * actual `nowT - playoutT` (expand must never outrun the monotonic clock).
 */
const DELAY_RAMP_EXPAND_SLEW_PER_S = 0.5;
const DELAY_SHRINK_SLEW_PER_S = 0.08;
/**
 * Legacy residual-spring ω (rad/s). Kept exported for older tests/docs; motion no longer
 * springs corrections to the raw fix — see {@link correctionBlendDurationS}.
 */
export const RESIDUAL_SPRING_OMEGA = 4.0;
/** Legacy heading-spring ω (rad/s). Heading now rate-limits via {@link stepHeadingToward}. */
export const HEADING_SPRING_OMEGA = 3.2;
/** Attitude ease time-constant (seconds) for pitch / roll toward turn-rate bank. */
export const ATTITUDE_EASE_TAU_S = 0.28;
/** Hard cap on animation-frame dt — tab hide / hitch spikes must not teleport aircraft. */
export const MAX_MOTION_DT_S = 0.1;
/** Floor / ceiling for poll-interval correction blends (seconds). */
export const MIN_CORRECTION_BLEND_S = 0.85;
export const MAX_CORRECTION_BLEND_S = 4.0;
/** Max rendered yaw rate while airborne (deg/s) — gentle turns, no snap through 0/360. */
export const MAX_HEADING_RATE_DEG_S = 12;
/** Lifecycle fade time-constant (seconds) for appear / leave. */
export const LIFECYCLE_FADE_TAU_S = 0.55;
/**
 * Max cruise ground-speed slew for airliners (kt/s). ~1–2 kt/s keeps accel believable
 * while still tracking real ADS-B speed changes over the buffer.
 */
export const MAX_CRUISE_ACCEL_KT_S = 1.5;
/**
 * Hard cap on a single frame's spatial step vs cruise·dt.
 * Kept near 1× so residual / re-anchor corrections cannot reintroduce the live
 * VOZ876-style 0.2↔5.0 wu/s surge-stall (CV ≫ 10%).
 */
export const MAX_FRAME_SPEED_RATIO = 1.12;
/** Time-constant (s) for easing altitude toward the path / vert-rate target — kills bobbing. */
export const ALTITUDE_EASE_TAU_S = 2.6;

/** Mutable XYZ used by allocation-free residual decay. */
export type ResidualXYZ = { x: number; y: number; z: number };

/** Module scratch for residual decay — never allocate per animation frame. */
const _residualScratch: ResidualXYZ = { x: 0, y: 0, z: 0 };

/**
 * Exact critically-damped spring step (frame-rate independent).
 * Retained for camera / attitude helpers; aircraft position corrections use poll-interval blend.
 * Optional `out` avoids per-frame tuple allocation in hot paths.
 */
export function criticalSpringStep(
  x: number,
  v: number,
  to: number,
  omega: number,
  dt: number,
  out?: [number, number],
): [number, number] {
  const h = Math.max(0, Number.isFinite(dt) ? dt : 0);
  const w = Math.max(0, Number.isFinite(omega) ? omega : 0);
  let nx = x;
  let nv = v;
  if (h > 0 && w > 0) {
    const d = x - to;
    const e = Math.exp(-w * h);
    const c = v + w * d;
    nx = to + (d + c * h) * e;
    nv = (v - w * c * h) * e;
  }
  if (out) {
    out[0] = nx;
    out[1] = nv;
    return out;
  }
  return [nx, nv];
}

/** Clamp animation dt so a hidden-tab resume or frame spike cannot jump the sky. */
export function clampMotionDt(dt: number): number {
  return Math.max(0, Math.min(MAX_MOTION_DT_S, Number.isFinite(dt) ? dt : 1 / 60));
}

/** Blend window ≈ one poll interval (EWMA), clamped for sparse / bursty ADS-B. */
export function correctionBlendDurationS(pollIntervalS: number): number {
  const p = Number.isFinite(pollIntervalS) && pollIntervalS > 0 ? pollIntervalS : 1;
  return Math.max(MIN_CORRECTION_BLEND_S, Math.min(MAX_CORRECTION_BLEND_S, p));
}

/**
 * True when `sampleT` is older than the last accepted report (out-of-order / stale).
 * Non-finite sample times are treated as stale once a prior accept exists.
 */
export function isStaleTelemetryReport(
  sampleT: number,
  lastAcceptedT: number | null | undefined,
): boolean {
  if (lastAcceptedT == null || !Number.isFinite(lastAcceptedT)) return false;
  if (!Number.isFinite(sampleT)) return true;
  return sampleT < lastAcceptedT - 1e-6;
}

/**
 * Linearly decay a residual XYZ over the remaining blend window (mutates `residual`).
 * Returns the next remaining duration. Allocation-free — no per-frame objects.
 */
export function decayCorrectionResidual(
  residual: ResidualXYZ,
  remainingS: number,
  dt: number,
): number {
  // Do not apply MAX_MOTION_DT_S here — callers clamp animation frames; unit tests may step by 1s.
  const safeDt = Math.max(0, Number.isFinite(dt) ? dt : 0);
  if (!(remainingS > 1e-6) || !(safeDt > 0)) {
    residual.x = 0;
    residual.y = 0;
    residual.z = 0;
    return 0;
  }
  const nextRemaining = Math.max(0, remainingS - safeDt);
  if (!(nextRemaining > 1e-6)) {
    residual.x = 0;
    residual.y = 0;
    residual.z = 0;
    return 0;
  }
  const keep = nextRemaining / remainingS;
  residual.x *= keep;
  residual.y *= keep;
  residual.z *= keep;
  if (Math.abs(residual.x) < 1e-5) residual.x = 0;
  if (Math.abs(residual.y) < 1e-5) residual.y = 0;
  if (Math.abs(residual.z) < 1e-5) residual.z = 0;
  return nextRemaining;
}

/**
 * Dead-reckon world pose from ground speed (kt), track (deg), and vertical rate (fpm).
 * Optional turn rate integrates a gentle circular arc (same convention as playout DR).
 * Writes into optional `out` to avoid GC in the animation loop.
 */
export function extrapolateDeadReckon(
  x: number,
  y: number,
  z: number,
  headingDeg: number,
  gsKt: number,
  vertRateFpm: number,
  dt: number,
  horizMetres: number = RS_HORIZ_METRES,
  turnRateDegPerS = 0,
  out?: { x: number; y: number; z: number; heading: number },
): { x: number; y: number; z: number; heading: number } {
  const safeDt = Math.max(0, Math.min(MAX_EXTRAPOLATION_S, Number.isFinite(dt) ? dt : 0));
  const v = gsKtToWorldSpeed(gsKt, horizMetres);
  const vy = vertRateFpmToWorldVy(vertRateFpm, horizMetres);
  const h0 = normalizeHeadingDeg(headingDeg);
  const omegaRad = ((Number.isFinite(turnRateDegPerS) ? turnRateDegPerS : 0) * Math.PI) / 180;
  const h0Rad = (h0 * Math.PI) / 180;
  let dx = 0;
  let dz = 0;
  if (Math.abs(omegaRad) > 1e-4 && safeDt > 0) {
    const h1Rad = h0Rad + omegaRad * safeDt;
    dx = (v / omegaRad) * (Math.cos(h0Rad) - Math.cos(h1Rad));
    dz = (v / omegaRad) * (Math.sin(h0Rad) - Math.sin(h1Rad));
  } else {
    dx = Math.sin(h0Rad) * v * safeDt;
    dz = -Math.cos(h0Rad) * v * safeDt;
  }
  const heading = normalizeHeadingDeg(h0 + (Number.isFinite(turnRateDegPerS) ? turnRateDegPerS : 0) * safeDt);
  const nx = x + dx;
  const ny = Math.max(0, y + vy * safeDt);
  const nz = z + dz;
  if (out) {
    out.x = nx;
    out.y = ny;
    out.z = nz;
    out.heading = heading;
    return out;
  }
  return { x: nx, y: ny, z: nz, heading };
}

/**
 * Shortest-arc heading interpolation in degrees (handles 0/360 wrap).
 * Always returns a normalised [0, 360) heading (unlike raw {@link lerpHeadingDeg}).
 */
export function interpolateHeadingDeg(a: number, b: number, t: number): number {
  return normalizeHeadingDeg(lerpHeadingDeg(a, b, t));
}

/**
 * Rate-limited shortest-arc step toward a heading target — calm banking source, no spring kick.
 */
export function stepHeadingToward(
  currentDeg: number,
  targetDeg: number,
  dt: number,
  maxRateDegPerS: number = MAX_HEADING_RATE_DEG_S,
): number {
  const safeDt = clampMotionDt(dt);
  const delta = shortestHeadingDeltaDeg(targetDeg - currentDeg);
  const maxStep = Math.max(0, maxRateDegPerS) * safeDt;
  if (!(maxStep > 0) || !Number.isFinite(delta)) {
    return normalizeHeadingDeg(currentDeg);
  }
  const step = Math.abs(delta) <= maxStep ? delta : Math.sign(delta) * maxStep;
  return normalizeHeadingDeg(currentDeg + step);
}

/** Robust cruise target: median of positive finite ground speeds in the capture buffer. */
export function robustMedianGsKt(samples: readonly { gsKt: number }[]): number {
  const vals: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]!.gsKt;
    if (Number.isFinite(v) && v > 0) vals.push(v);
  }
  if (vals.length === 0) return 0;
  vals.sort((a, b) => a - b);
  const mid = Math.floor(vals.length / 2);
  return vals.length % 2 === 1 ? vals[mid]! : 0.5 * (vals[mid - 1]! + vals[mid]!);
}

/** Robust altitude target: median of finite buffer Y (ignores single-sample bobbing). */
export function robustMedianAltY(samples: readonly { y: number }[]): number {
  const vals: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]!.y;
    if (Number.isFinite(v)) vals.push(v);
  }
  if (vals.length === 0) return 0;
  vals.sort((a, b) => a - b);
  const mid = Math.floor(vals.length / 2);
  return vals.length % 2 === 1 ? vals[mid]! : 0.5 * (vals[mid - 1]! + vals[mid]!);
}

/** Slew cruise ground speed toward target with an airliner-realistic accel cap (kt/s). */
export function slewGroundSpeedKt(
  current: number,
  target: number,
  dt: number,
  maxAccelKtPerS: number = MAX_CRUISE_ACCEL_KT_S,
): number {
  const cur = Math.max(0, Number.isFinite(current) ? current : 0);
  const tgt = Math.max(0, Number.isFinite(target) ? target : 0);
  const safeDt = Math.max(0, Number.isFinite(dt) ? dt : 0);
  const maxStep = Math.max(0, maxAccelKtPerS) * safeDt;
  const delta = tgt - cur;
  if (Math.abs(delta) <= maxStep) return tgt;
  return Math.max(0, cur + Math.sign(delta) * maxStep);
}

export type ArcLengthPath = {
  /** Cumulative arc length at each buffer knot (world units); cumS[0] === 0. */
  cumS: number[];
  totalS: number;
};

/** True when the buffer has no usable *horizontal* extent for arc-length playback. */
export function pathIsDegenerate(buf: readonly BufferedTelemetrySample[]): boolean {
  if (buf.length < 2) return true;
  let span = 0;
  for (let i = 1; i < buf.length; i++) {
    const a = buf[i - 1]!;
    const b = buf[i]!;
    // Horizontal only — altitude noise must not invent path length (or steal cruise progress).
    span += Math.hypot(b.x - a.x, b.z - a.z);
    if (span > 1e-4) return false;
  }
  return true;
}

/**
 * Polyline arc-length table over buffered *horizontal* (XZ) positions.
 * Altitude is sampled / eased separately so vertical bobbing cannot modulate ground speed.
 */
export function buildArcLengthPath(buf: readonly BufferedTelemetrySample[]): ArcLengthPath {
  const n = buf.length;
  const cumS = new Array<number>(n);
  cumS[0] = 0;
  let total = 0;
  for (let i = 1; i < n; i++) {
    const a = buf[i - 1]!;
    const b = buf[i]!;
    total += Math.hypot(b.x - a.x, b.z - a.z);
    cumS[i] = total;
  }
  return { cumS, totalS: total };
}

export type ArcLengthSample = {
  x: number;
  y: number;
  z: number;
  heading: number;
  gsKt: number;
  vertRateFpm: number;
  t: number;
  lifecycle: number;
  /** Unit tangent in XZ (and vertical rate separately). */
  tx: number;
  ty: number;
  tz: number;
};

/** Module scratch for arc-length sampling — avoid per-frame object churn. */
const _arcSampleScratch: ArcLengthSample = {
  x: 0,
  y: 0,
  z: 0,
  heading: 0,
  gsKt: 0,
  vertRateFpm: 0,
  t: 0,
  lifecycle: 0,
  tx: 0,
  ty: 0,
  tz: 0,
};

/** Sample the buffered polyline at arc length `s` (clamped). Allocation-free via optional `out`. */
export function sampleArcLengthPath(
  buf: readonly BufferedTelemetrySample[],
  path: ArcLengthPath,
  s: number,
  out?: ArcLengthSample,
): ArcLengthSample {
  const n = buf.length;
  const result = out ?? {
    x: 0,
    y: 0,
    z: 0,
    heading: 0,
    gsKt: 0,
    vertRateFpm: 0,
    t: 0,
    lifecycle: 0,
    tx: 0,
    ty: 0,
    tz: 0,
  };
  if (n === 0) return result;
  if (n === 1 || path.totalS <= 1e-9) {
    const p = buf[n - 1]!;
    result.x = p.x;
    result.y = p.y;
    result.z = p.z;
    result.heading = p.heading;
    result.gsKt = p.gsKt;
    result.vertRateFpm = p.vertRateFpm;
    result.t = p.t;
    result.lifecycle = p.lifecycle;
    const [ux, uz] = headingToUnitXZ(p.heading);
    result.tx = ux;
    result.ty = 0;
    result.tz = uz;
    return result;
  }
  const target = Math.max(0, Math.min(path.totalS, s));
  let i = 0;
  for (; i < n - 2; i++) {
    if (path.cumS[i + 1]! >= target) break;
  }
  const s0 = path.cumS[i]!;
  const s1 = path.cumS[i + 1]!;
  const a = buf[i]!;
  const b = buf[i + 1]!;
  const span = Math.max(1e-9, s1 - s0);
  const u = (target - s0) / span;
  result.x = a.x + (b.x - a.x) * u;
  // Altitude along the segment (eased later in step — not part of arc-length speed).
  result.y = a.y + (b.y - a.y) * u;
  result.z = a.z + (b.z - a.z) * u;
  result.t = a.t + (b.t - a.t) * u;
  result.lifecycle = a.lifecycle + (b.lifecycle - a.lifecycle) * u;
  result.gsKt = a.gsKt + (b.gsKt - a.gsKt) * u;
  result.vertRateFpm = a.vertRateFpm + (b.vertRateFpm - a.vertRateFpm) * u;
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len = Math.hypot(dx, dz);
  if (len > 1e-9) {
    result.tx = dx / len;
    result.tz = dz / len;
    // Vertical rate is applied via vertRateFpm → vy, not via path tangent.
    result.ty = 0;
    result.heading = normalizeHeadingDeg((Math.atan2(result.tx, -result.tz) * 180) / Math.PI);
  } else {
    result.heading = lerpHeadingDeg(a.heading, b.heading, u);
    const [ux, uz] = headingToUnitXZ(result.heading);
    result.tx = ux;
    result.ty = 0;
    result.tz = uz;
  }
  return result;
}

/** Nearest arc length on the horizontal polyline to a world point (for buffer compaction re-anchor). */
export function nearestArcLengthOnPath(
  buf: readonly BufferedTelemetrySample[],
  path: ArcLengthPath,
  x: number,
  y: number,
  z: number,
): number {
  if (buf.length < 2 || path.totalS <= 1e-9) return 0;
  void y; // altitude intentionally ignored for ground-track arc length
  let bestS = 0;
  let bestD = Infinity;
  for (let i = 0; i < buf.length - 1; i++) {
    const a = buf[i]!;
    const b = buf[i + 1]!;
    const abx = b.x - a.x;
    const abz = b.z - a.z;
    const ab2 = abx * abx + abz * abz;
    let u = 0;
    if (ab2 > 1e-12) {
      u = Math.max(0, Math.min(1, ((x - a.x) * abx + (z - a.z) * abz) / ab2));
    }
    const px = a.x + abx * u;
    const pz = a.z + abz * u;
    const d = Math.hypot(x - px, z - pz);
    if (d < bestD) {
      bestD = d;
      bestS = path.cumS[i]! + Math.sqrt(ab2) * u;
    }
  }
  return bestS;
}

/**
 * Cap a proposed world-space step so a single frame cannot exceed {@link MAX_FRAME_SPEED_RATIO}×
 * cruise·dt (guards against 10–58× median speed spikes observed on live zoto).
 */
export function clampFrameStep(
  dx: number,
  dy: number,
  dz: number,
  cruiseWuPerS: number,
  dt: number,
): { dx: number; dy: number; dz: number } {
  const safeDt = Math.max(0, Number.isFinite(dt) ? dt : 0);
  const cruise = Math.max(0, Number.isFinite(cruiseWuPerS) ? cruiseWuPerS : 0);
  const maxStep = Math.max(1e-4, cruise * safeDt * MAX_FRAME_SPEED_RATIO);
  const step = Math.hypot(dx, dy, dz);
  if (!(step > maxStep) || step < 1e-12) return { dx, dy, dz };
  const k = maxStep / step;
  return { dx: dx * k, dy: dy * k, dz: dz * k };
}

/** ~4.5 m dead-band at the default 50 km radar span (see {@link positionDedupWu}). */
export const POSITION_DEDUP_WU = 4.5 / RS_METRES_PER_WORLD_UNIT;
/** Groundspeed below this → freeze heading / hold when also barely displacing. */
export const SLOW_GS_KT = 5.0;
/** Net displacement over {@link SLOW_DISPLACE_WINDOW_S} below this (~15 m) at default span. */
export const SLOW_DISPLACE_WU = 15.0 / RS_METRES_PER_WORLD_UNIT;
export const SLOW_DISPLACE_WINDOW_S = 3.0;
/** Bank deg per deg/s of filtered rendered yaw rate. */
const BANK_PER_YAW_RATE = 5.2;
/** Low-pass time constant for rendered yaw rate → bank (seconds). */
const YAW_RATE_FILTER_TAU_S = 1.2;

/** Convert a physical length (metres) into world units for the active radar span. */
export function metresToWorldUnits(metres: number, horizMetres: number = RS_HORIZ_METRES): number {
  return metresToWorldUnitsGeo(metres, horizMetres);
}

/** Position dedup dead-band in world units (~4.5 m), scaled to `horizMetres`. */
export function positionDedupWu(horizMetres: number = RS_HORIZ_METRES): number {
  return metresToWorldUnits(4.5, horizMetres);
}

/** Slow/taxi displacement threshold in world units (~15 m), scaled to `horizMetres`. */
export function slowDisplaceWu(horizMetres: number = RS_HORIZ_METRES): number {
  return metresToWorldUnits(15.0, horizMetres);
}
/** Prefer smoothed trajectory tangent heading above this airspeed (~18 kt). */
export const TANGENT_HEADING_MIN_KT = 18.0;
/** ADS-B interval above this triggers sparse capture-window extension. */
const SPARSE_INTERVAL_S = 2.6;
/** Half-width (seconds) of the centered zero-phase Gaussian smoother around playoutT. */
const ZERO_PHASE_HALF_WINDOW_S = 3.5;
/** Gaussian σ as a fraction of the half-window. */
const ZERO_PHASE_SIGMA_FRAC = 0.45;

export function wrapRadians(r: number): number {
  let a = r % TWO_PI;
  if (a > Math.PI) a -= TWO_PI;
  if (a < -Math.PI) a += TWO_PI;
  return a;
}

/** Shortest-arc signed delta in (−180, 180]; non-finite → 0. O(1) — never loops on huge inputs. */
export function shortestHeadingDeltaDeg(d: number): number {
  if (!Number.isFinite(d)) return 0;
  let x = d % 360;
  if (x > 180) x -= 360;
  else if (x < -180) x += 360;
  return x;
}

/**
 * Unwrap `b` onto the branch nearest `a` (shortest-arc). Non-finite inputs are guarded so
 * callers never hang on NaN / Infinity / enormous deltas.
 */
export function unwrapHeadingDeg(a: number, b: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    return Number.isFinite(a) ? a : 0;
  }
  return a + shortestHeadingDeltaDeg(b - a);
}

/** Shortest-path heading lerp in degrees. */
export function lerpHeadingDeg(a: number, b: number, t: number): number {
  const bUnwrapped = unwrapHeadingDeg(a, b);
  return a + (bUnwrapped - a) * t;
}

/** Classic smoothstep in [edge0, edge1] → [0, 1]. */
export function smoothstep(edge0: number, edge1: number, x: number): number {
  if (!(edge1 > edge0)) return x >= edge1 ? 1 : 0;
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Softly blend Hermite spline tangent heading into the ADS-B track heading.
 *
 * When the cubic overshoots and the instantaneous tangent reverses (~180° from track),
 * blending would yank the nose around even though position still advances along-track.
 * Weight ramps from full `blendWeight` at ≤35° delta down to 0 at `maxDeltaDeg` (default 70°)
 * via smoothstep — no discontinuous jump at the gate.
 */
export function blendTrackAndTangentHeading(
  interpHdg: number,
  tangentHdg: number,
  horizSpeed: number,
  blendWeight = 0.35,
  maxDeltaDeg = 70,
): number {
  const track = normalizeHeadingDeg(interpHdg);
  if (!(horizSpeed > 0.25)) return track;
  const delta = Math.abs(shortestHeadingDeltaDeg(tangentHdg - track));
  const fade = 1 - smoothstep(35, maxDeltaDeg, delta);
  const w = Math.max(0, Math.min(1, blendWeight)) * fade;
  if (!(w > 1e-6)) return track;
  return normalizeHeadingDeg(lerpHeadingDeg(track, tangentHdg, w));
}

/** Convert groundspeed / airspeed (knots) into world units per second for a given radar span. */
export function gsKtToWorldSpeed(gsKt: number, horizMetres: number = RS_HORIZ_METRES): number {
  const kt = Math.max(0, Number.isFinite(gsKt) ? gsKt : 0);
  const span = Math.max(10_000, Number.isFinite(horizMetres) ? horizMetres : RS_HORIZ_METRES);
  return kt * KNOTS_TO_MPS * (RS_WORLD_SPAN / span);
}

/**
 * Convert vertical rate (ft/min) into world Y units per second using the same
 * metres-per-world-unit × {@link RS_VERTICAL_SCALE} mapping as altitude.
 */
export function vertRateFpmToWorldVy(
  vertRateFpm: number,
  horizMetres: number = RS_HORIZ_METRES,
): number {
  const fpm = Number.isFinite(vertRateFpm) ? vertRateFpm : 0;
  const metresPerSec = (fpm * RS_FT_TO_METRES) / 60;
  return metresToWorldUnits(metresPerSec, horizMetres) * RS_VERTICAL_SCALE;
}

function headingToUnitXZ(headingDeg: number): [number, number] {
  const rad = (headingDeg * Math.PI) / 180;
  return [Math.sin(rad), -Math.cos(rad)];
}

function normalizeHeadingDeg(h: number): number {
  return ((h % 360) + 360) % 360;
}

/** Clamp a user/config playout buffer length into the supported range. */
export function clampPlayoutBufferS(raw: number | undefined, fallback = DEFAULT_PLAYOUT_BUFFER_S): number {
  const v = Number.isFinite(raw) ? Number(raw) : fallback;
  return Math.max(1, Math.min(MAX_PLAYOUT_DELAY_S, v));
}

/**
 * Target delay is the configured playout window (default 30s), plus a sparse-cadence extension
 * that ramps toward 45–60s when arrivals are infrequent so the zero-phase smoother always has
 * enough distinct knots. Interval/jitter EWMA still add a tiny cushion.
 */
function computeTargetPlayoutDelay(
  configuredTargetS: number,
  intervalS: number,
  jitterS: number,
  bufferSpanS = 0,
): number {
  const base = clampPlayoutBufferS(configuredTargetS);
  // Tiny jitter cushion (capped) — never the primary delay driver at 30s scale.
  const cushion = Math.min(2.5, Math.max(0, jitterS * 1.5 + Math.max(0, intervalS - 2) * 0.15));
  // Sparse feeds (virtual web ADS-B ~2.5–3.5s): extend capture so the centered smoother has room.
  let sparseExtra = 0;
  if (intervalS > SPARSE_INTERVAL_S) {
    const sparseWant = Math.min(
      MAX_PLAYOUT_DELAY_S,
      base + Math.min(30, (intervalS - SPARSE_INTERVAL_S) * 10),
    );
    // Only grow as real history accumulates — never claim a 60s window with 10s of samples.
    const spanCap = Math.max(base, bufferSpanS * 0.98);
    sparseExtra = Math.max(0, Math.min(sparseWant, spanCap) - base);
  }
  return Math.max(
    MIN_PLAYOUT_DELAY_S,
    Math.min(MAX_PLAYOUT_DELAY_S, base + cushion + sparseExtra),
  );
}

export type IngestTelemetrySample = {
  t: number;
  x: number;
  y: number;
  z: number;
  /** ADS-B track degrees; null/undefined = missing — never treated as 0° North. */
  heading?: number | null;
  gsKt: number;
  vertRateFpm: number;
  lifecycle: number;
  onGround?: boolean;
  seenPos?: number | null;
};

function hasValidHeading(heading: number | null | undefined): heading is number {
  return typeof heading === "number" && Number.isFinite(heading);
}

function buildBufferedSample(
  sample: {
    t: number;
    x: number;
    y: number;
    z: number;
    heading: number;
    headingKnown?: boolean;
    gsKt: number;
    vertRateFpm: number;
    lifecycle: number;
  },
  horizMetres: number,
): BufferedTelemetrySample {
  const gsKt = Math.max(0, Number.isFinite(sample.gsKt) ? sample.gsKt : 0);
  const vertRateFpm = Number.isFinite(sample.vertRateFpm) ? sample.vertRateFpm : 0;
  const headingKnown = sample.headingKnown !== false && Number.isFinite(sample.heading);
  const heading = headingKnown
    ? normalizeHeadingDeg(sample.heading)
    : normalizeHeadingDeg(Number.isFinite(sample.heading) ? sample.heading : 0);
  const speedWorld = gsKtToWorldSpeed(gsKt, horizMetres);
  const [ux, uz] = headingToUnitXZ(heading);
  const vy = vertRateFpmToWorldVy(vertRateFpm, horizMetres);
  return {
    t: sample.t,
    x: sample.x,
    y: sample.y,
    z: sample.z,
    heading,
    headingKnown,
    gsKt,
    vertRateFpm,
    speedWorld,
    vx: ux * speedWorld,
    vy,
    vz: uz * speedWorld,
    lifecycle: sample.lifecycle,
  };
}

/** Backfill preceding unknown-heading knots once the first confident ADS-B track arrives. */
function backfillUnknownHeadings(tr: ContinuousTrackState, headingDeg: number): void {
  const hdg = normalizeHeadingDeg(headingDeg);
  const [ux, uz] = headingToUnitXZ(hdg);
  for (const s of tr.buffer) {
    if (s.headingKnown) continue;
    s.heading = hdg;
    s.headingKnown = true;
    s.vx = ux * s.speedWorld;
    s.vz = uz * s.speedWorld;
  }
}

/** Create a per-aircraft timestamped telemetry playout buffer initialized with the first fix. */
export function createContinuousTrack(
  sample: IngestTelemetrySample,
  horizMetres: number = RS_HORIZ_METRES,
  opts?: ContinuousTrackOptions,
): ContinuousTrackState {
  const headingValid = hasValidHeading(sample.heading);
  const heading = headingValid ? normalizeHeadingDeg(Number(sample.heading)) : 0;
  const first = buildBufferedSample(
    {
      t: sample.t,
      x: sample.x,
      y: sample.y,
      z: sample.z,
      heading,
      headingKnown: headingValid,
      gsKt: sample.gsKt,
      vertRateFpm: sample.vertRateFpm,
      lifecycle: sample.lifecycle,
    },
    horizMetres,
  );
  const initInterval = 1.0;
  const initJitter = 0.04;
  const configured = clampPlayoutBufferS(opts?.targetDelayS);
  const targetDelayS = computeTargetPlayoutDelay(configured, initInterval, initJitter, 0);
  const onGround = Boolean(sample.onGround);
  const tr: ContinuousTrackState = {
    buffer: [first],
    ewmaIntervalS: initInterval,
    ewmaJitterS: initJitter,
    configuredTargetDelayS: configured,
    targetDelayS,
    // Start at zero effective lag on sample #1 and ramp toward the ~30s window as span grows
    // so new aircraft glide immediately instead of sitting invisible for a full buffer fill.
    adaptiveDelayS: 0,
    playoutT: sample.t,
    intervalCount: 0,
    playoutMode: "warmup",
    turnRateDegPerS: 0,
    residualX: 0,
    residualY: 0,
    residualZ: 0,
    correctionBlendRemainingS: 0,
    correctionBlendDurationS: correctionBlendDurationS(initInterval),
    lastBaseX: first.x,
    lastBaseY: first.y,
    lastBaseZ: first.z,
    hasLastBase: true,
    x: first.x,
    y: first.y,
    z: first.z,
    vx: first.vx,
    vy: first.vy,
    vz: first.vz,
    heading: first.heading,
    pitch: pitchFromPhysical(first.vertRateFpm, first.gsKt),
    roll: 0,
    lifecycle: first.lifecycle,
    targetLifecycle: first.lifecycle,
    gsKt: first.gsKt,
    vertRateFpm: first.vertRateFpm,
    lastUpdateT: sample.t,
    lastAcceptedSampleT: sample.t,
    lastSeenPos:
      sample.seenPos != null && Number.isFinite(sample.seenPos) ? Number(sample.seenPos) : null,
    headingConfident: headingValid,
    frozenHeading: first.heading,
    onGround,
    recentDisplaceWu: 0,
    recentDisplaceT0: sample.t,
    recentDisplaceX0: first.x,
    recentDisplaceZ0: first.z,
    horizMetres,
    yawRateDegPerS: 0,
    cruiseGsKt: Math.max(0, first.gsKt),
    pathS: 0,
    lastPathOldestT: first.t,
    lastPathTotalS: 0,
    altRefY: first.y,
  };
  const seedS = Math.max(0, Number.isFinite(opts?.seedHistoryS) ? Number(opts!.seedHistoryS) : 0);
  if (seedS > 0.5) {
    seedContinuousTrackHistory(tr, seedS, horizMetres);
  }
  return tr;
}

/**
 * Backfill synthetic history behind the newest fix along constant heading / airspeed / climb.
 * Used for demo & virtual fast-start so the sky is populated and Hermite-smooth immediately.
 *
 * After seeding, the rendered pose is snapped to the playout sample so the first animation
 * frame does not surge from the newest fix back to a 30s-lagged position.
 */
export function seedContinuousTrackHistory(
  tr: ContinuousTrackState,
  historyS: number,
  horizMetres: number = RS_HORIZ_METRES,
  stepS = 1.0,
): void {
  const newest = tr.buffer[tr.buffer.length - 1];
  if (!newest) return;
  const span = Math.max(0, Math.min(tr.targetDelayS + BUFFER_HISTORY_MARGIN_S, historyS));
  if (span < 0.5) return;
  const step = Math.max(0.5, Math.min(2.5, stepS));
  const steps = Math.max(1, Math.min(Math.floor(span / step), BUFFER_CAPACITY - 1));
  const seeded: BufferedTelemetrySample[] = [];
  // Mild circular arc using a tiny bounded turn rate keeps seeded chords closer to demo
  // elliptical orbits than a pure straight line (reduces first-live-sample Hermite shock).
  const turnRate = Math.max(-1.2, Math.min(1.2, tr.turnRateDegPerS || 0));
  for (let i = steps; i >= 1; i--) {
    const dtBack = i * step;
    const t = newest.t - dtBack;
    const hdg = normalizeHeadingDeg(newest.heading - turnRate * dtBack);
    const [ux, uz] = headingToUnitXZ(hdg);
    seeded.push(
      buildBufferedSample(
        {
          t,
          x: newest.x - ux * newest.speedWorld * dtBack,
          y: Math.max(0, newest.y - newest.vy * dtBack),
          z: newest.z - uz * newest.speedWorld * dtBack,
          heading: hdg,
          headingKnown: newest.headingKnown,
          gsKt: newest.gsKt,
          vertRateFpm: newest.vertRateFpm,
          lifecycle: newest.lifecycle,
        },
        horizMetres,
      ),
    );
  }
  tr.buffer = [...seeded, newest];
  tr.intervalCount = Math.max(tr.intervalCount, steps);
  const avail = Math.max(0, newest.t - tr.buffer[0]!.t);
  tr.adaptiveDelayS = Math.min(tr.targetDelayS, avail * 0.95);
  tr.playoutT = newest.t - tr.adaptiveDelayS;
  tr.playoutMode = tr.buffer.length >= 2 ? "interpolating" : "warmup";
  tr.ewmaIntervalS = step;

  // Sync rendered / residual state to the same evaluator step() will use — no startup surge.
  syncTrackPoseToPlayout(tr);
  const path = buildArcLengthPath(tr.buffer);
  tr.cruiseGsKt = Math.max(0, newest.gsKt);
  // Start behind the tip by the seeded adaptive delay so cruise advance keeps ~constant headroom.
  const behind = gsKtToWorldSpeed(tr.cruiseGsKt, horizMetres) * tr.adaptiveDelayS;
  tr.pathS = Math.max(0, path.totalS - behind);
  tr.lastPathOldestT = tr.buffer[0]!.t;
  tr.lastPathTotalS = path.totalS;
  tr.altRefY = newest.y;
}

/** Snap rendered state to the current playout sample (Hermite ± centered zero-phase). */
function syncTrackPoseToPlayout(tr: ContinuousTrackState): void {
  const buf = tr.buffer;
  if (buf.length < 2) {
    const s = buf[0];
    if (!s) return;
    tr.x = s.x;
    tr.y = s.y;
    tr.z = s.z;
    tr.vx = s.vx;
    tr.vy = s.vy;
    tr.vz = s.vz;
    tr.heading = s.heading;
    tr.frozenHeading = s.heading;
    tr.gsKt = s.gsKt;
    tr.vertRateFpm = s.vertRateFpm;
    tr.lastBaseX = s.x;
    tr.lastBaseY = s.y;
    tr.lastBaseZ = s.z;
    tr.hasLastBase = true;
    tr.residualX = 0;
    tr.residualY = 0;
    tr.residualZ = 0;
    tr.correctionBlendRemainingS = 0;
    return;
  }
  const [s0, s1] = findBracket(buf, tr.playoutT);
  let pose = evalHermiteInterval(s0, s1, tr.playoutT);
  const smooth = evalZeroPhaseTrajectory(buf, tr.playoutT);
  if (smooth && zeroPhaseWindowBalanced(buf, tr.playoutT)) {
    pose = {
      ...pose,
      x: smooth.x,
      y: smooth.y,
      z: smooth.z,
      vx: smooth.vx,
      vy: smooth.vy,
      vz: smooth.vz,
    };
  }
  tr.x = pose.x;
  tr.y = pose.y;
  tr.z = pose.z;
  tr.vx = pose.vx;
  tr.vy = pose.vy;
  tr.vz = pose.vz;
  tr.heading = pose.heading;
  tr.frozenHeading = pose.heading;
  tr.gsKt = pose.gsKt;
  tr.vertRateFpm = pose.vertRateFpm;
  tr.pitch = pitchFromPhysical(pose.vertRateFpm, pose.gsKt);
  tr.roll = 0;
  tr.yawRateDegPerS = 0;
  tr.lastBaseX = pose.x;
  tr.lastBaseY = pose.y;
  tr.lastBaseZ = pose.z;
  tr.hasLastBase = true;
  tr.residualX = 0;
  tr.residualY = 0;
  tr.residualZ = 0;
  tr.correctionBlendRemainingS = 0;
  tr.recentDisplaceX0 = pose.x;
  tr.recentDisplaceZ0 = pose.z;
  tr.recentDisplaceT0 = tr.playoutT;
  tr.recentDisplaceWu = 0;
  {
    const path = buildArcLengthPath(buf);
    tr.pathS = nearestArcLengthOnPath(buf, path, pose.x, pose.y, pose.z);
    tr.cruiseGsKt = robustMedianGsKt(buf) || pose.gsKt;
    tr.lastPathOldestT = buf[0]!.t;
    tr.lastPathTotalS = path.totalS;
    tr.altRefY = pose.y;
  }
}

/** True when the centered smoother has support on both sides of playoutT (avoids edge bias). */
function zeroPhaseWindowBalanced(
  buf: readonly BufferedTelemetrySample[],
  playoutT: number,
  halfWindowS: number = ZERO_PHASE_HALF_WINDOW_S,
): boolean {
  let past = false;
  let future = false;
  const minPast = playoutT - Math.min(1.2, halfWindowS * 0.35);
  const minFuture = playoutT + Math.min(1.2, halfWindowS * 0.35);
  for (const s of buf) {
    if (s.t <= minPast) past = true;
    if (s.t >= minFuture) future = true;
    if (past && future) return true;
  }
  return false;
}

/** Locate Hermite bracket [s0, s1] for time `t` inside a sorted buffer. */
function findBracket(
  buf: BufferedTelemetrySample[],
  t: number,
): [BufferedTelemetrySample, BufferedTelemetrySample] {
  if (buf.length < 2) {
    const s = buf[0]!;
    return [s, s];
  }
  if (t <= buf[0]!.t) return [buf[0]!, buf[1]!];
  if (t >= buf[buf.length - 1]!.t) {
    return [buf[buf.length - 2]!, buf[buf.length - 1]!];
  }
  let idx = buf.length - 2;
  for (let i = buf.length - 2; i >= 0; i--) {
    if (buf[i]!.t <= t) {
      idx = i;
      break;
    }
  }
  return [buf[idx]!, buf[idx + 1]!];
}

/**
 * Ingest a discrete ADS-B sample into the per-aircraft jitter buffer.
 * Metre-scale position dedup + unchanged `seenPos` ignore heading-only jitter so
 * interval/jitter EWMA and spline knot timestamps remain strictly accurate.
 */
export function ingestContinuousSample(
  tr: ContinuousTrackState,
  sample: IngestTelemetrySample,
  horizMetres: number = RS_HORIZ_METRES,
): boolean {
  tr.targetLifecycle = sample.lifecycle;
  tr.onGround = Boolean(sample.onGround);
  tr.horizMetres = horizMetres;
  const dedupWu = positionDedupWu(horizMetres);
  const prev = tr.buffer[tr.buffer.length - 1];
  if (!prev) {
    Object.assign(tr, createContinuousTrack(sample, horizMetres));
    return true;
  }

  // Out-of-order / older timestamps never yank the track backwards.
  if (isStaleTelemetryReport(sample.t, tr.lastAcceptedSampleT)) {
    return false;
  }

  const posDelta = Math.hypot(sample.x - prev.x, sample.z - prev.z, sample.y - prev.y);
  const arrivalElapsed = sample.t - prev.t;
  const seenPos =
    sample.seenPos != null && Number.isFinite(sample.seenPos) ? Number(sample.seenPos) : null;
  // `seenPos` is age-since-fix (seconds), not a fix id — equal ages on distinct coordinates
  // are legitimate. Only skip when the position itself is inside the metre-scale dead-band.
  if (posDelta < dedupWu) {
    // Still refresh lifecycle / ground / last-seen metadata without advancing the buffer.
    if (seenPos != null) tr.lastSeenPos = seenPos;
    return false;
  }
  if (arrivalElapsed <= 1e-3) {
    return false;
  }

  // Teleport / virtual-location switch: reset buffer cleanly without flying backwards.
  if (posDelta > 280) {
    Object.assign(tr, createContinuousTrack(sample, horizMetres));
    return true;
  }

  // Track recent net displacement for slow/taxi freeze gating.
  if (sample.t - tr.recentDisplaceT0 >= SLOW_DISPLACE_WINDOW_S) {
    tr.recentDisplaceWu = Math.hypot(sample.x - tr.recentDisplaceX0, sample.z - tr.recentDisplaceZ0);
    tr.recentDisplaceT0 = sample.t;
    tr.recentDisplaceX0 = sample.x;
    tr.recentDisplaceZ0 = sample.z;
  } else {
    tr.recentDisplaceWu = Math.hypot(sample.x - tr.recentDisplaceX0, sample.z - tr.recentDisplaceZ0);
  }

  const freeze = shouldFreezeMotion(tr, sample.gsKt, posDelta, horizMetres);
  if (freeze) {
    // Hold position & freeze heading — do not push a knot that would spin the nose.
    tr.gsKt = Math.max(0, Number.isFinite(sample.gsKt) ? sample.gsKt : tr.gsKt);
    tr.vertRateFpm = Number.isFinite(sample.vertRateFpm) ? sample.vertRateFpm : tr.vertRateFpm;
    if (seenPos != null) tr.lastSeenPos = seenPos;
    return false;
  }

  // Resolve heading: never feed missing/null track into the spline (keep last confident).
  let resolvedHeading = tr.frozenHeading;
  let headingValid = false;
  let headingKnown = false;
  const adsBTrackArrived = hasValidHeading(sample.heading);
  if (adsBTrackArrived) {
    resolvedHeading = normalizeHeadingDeg(Number(sample.heading));
    headingValid = true;
    headingKnown = true;
    tr.headingConfident = true;
    tr.frozenHeading = resolvedHeading;
    // First confident track: rewrite earlier placeholder-North knots to this heading.
    backfillUnknownHeadings(tr, resolvedHeading);
  } else if (tr.headingConfident) {
    resolvedHeading = tr.frozenHeading;
    headingKnown = true;
  } else {
    // Bootstrap from chord when we have never seen a valid track — mark known so Hermite
    // uses the chord, and backfill the track-less first fix that was stuck at 0° North.
    const chordHdg = normalizeHeadingDeg((Math.atan2(sample.x - prev.x, -(sample.z - prev.z)) * 180) / Math.PI);
    if (posDelta > dedupWu * 2) {
      resolvedHeading = chordHdg;
      tr.frozenHeading = chordHdg;
      tr.headingConfident = true;
      headingValid = true;
      headingKnown = true;
      backfillUnknownHeadings(tr, chordHdg);
    } else {
      resolvedHeading = prev.heading;
      headingKnown = prev.headingKnown;
    }
  }

  // Kinematic knot re-timing: place the new sample at prev.t + d/v (reported airspeed)
  // so arrival jitter stretches the adaptive playout delay EWMA, not Hermite chord speed.
  const provisionalSpeed = gsKtToWorldSpeed(sample.gsKt, horizMetres);
  let kinematicDt = arrivalElapsed;
  if (provisionalSpeed > 0.05 && posDelta > dedupWu) {
    kinematicDt = posDelta / provisionalSpeed;
  }
  // Clamp kinematic dt so a GPS glitch can't collapse or explode the media timeline.
  kinematicDt = Math.max(arrivalElapsed * 0.55, Math.min(arrivalElapsed * 1.65, kinematicDt));
  const blendedDt = Math.max(0.18, Math.min(12.0, kinematicDt * 0.65 + arrivalElapsed * 0.35));
  const next = buildBufferedSample(
    {
      t: prev.t + blendedDt,
      x: sample.x,
      y: sample.y,
      z: sample.z,
      heading: resolvedHeading,
      headingKnown,
      gsKt: sample.gsKt,
      vertRateFpm: sample.vertRateFpm,
      lifecycle: sample.lifecycle,
    },
    horizMetres,
  );
  const elapsed = Math.max(1e-3, next.t - prev.t);

  // If reported gsKt is missing or zero while the aircraft clearly moved, infer speed from chord.
  const chordVx = (next.x - prev.x) / elapsed;
  const chordVz = (next.z - prev.z) / elapsed;
  const chordSpeed = Math.hypot(chordVx, chordVz);
  if (next.speedWorld < 0.05 && chordSpeed > 0.05) {
    next.speedWorld = chordSpeed;
    const [ux, uz] = headingToUnitXZ(next.heading);
    next.vx = ux * chordSpeed;
    next.vz = uz * chordSpeed;
  }

  // Update inter-arrival interval & RFC 3550-style jitter EWMA from *arrival* spacing.
  const dtStat = Math.max(0.15, Math.min(15.0, arrivalElapsed));
  if (tr.intervalCount === 0) {
    tr.ewmaIntervalS = dtStat;
    tr.ewmaJitterS = Math.min(0.35, dtStat * 0.05);
  } else {
    const dev = Math.abs(dtStat - tr.ewmaIntervalS);
    tr.ewmaJitterS = (1 - JITTER_EWMA_ALPHA) * tr.ewmaJitterS + JITTER_EWMA_ALPHA * dev;
    tr.ewmaIntervalS = (1 - INTERVAL_EWMA_ALPHA) * tr.ewmaIntervalS + INTERVAL_EWMA_ALPHA * dtStat;
  }
  tr.intervalCount += 1;
  const spanNow = Math.max(0, next.t - (tr.buffer[0]?.t ?? next.t));
  tr.targetDelayS = computeTargetPlayoutDelay(
    tr.configuredTargetDelayS,
    tr.ewmaIntervalS,
    tr.ewmaJitterS,
    spanNow,
  );

  // Update smoothed turn rate only when heading was confidently sourced (not frozen noise).
  if (headingValid) {
    const hUnwrapped = unwrapHeadingDeg(prev.heading, next.heading);
    const rawTurn = (hUnwrapped - prev.heading) / Math.max(0.15, elapsed);
    const clampedTurn = Math.max(-MAX_TURN_RATE_DEG_S, Math.min(MAX_TURN_RATE_DEG_S, rawTurn));
    tr.turnRateDegPerS =
      tr.intervalCount > 1 ? tr.turnRateDegPerS * 0.45 + clampedTurn * 0.55 : clampedTurn;
  } else {
    tr.turnRateDegPerS *= 0.85;
  }

  tr.gsKt = next.gsKt;
  tr.vertRateFpm = next.vertRateFpm;
  tr.lastAcceptedSampleT = sample.t;
  if (seenPos != null) tr.lastSeenPos = seenPos;

  tr.buffer.push(next);
  // Retain enough history for BOTH the configured/adaptive target and the still-active playout clock.
  const activeDelayS = Math.max(
    tr.configuredTargetDelayS,
    tr.targetDelayS,
    tr.adaptiveDelayS,
    Math.max(0, next.t - tr.playoutT),
    ZERO_PHASE_HALF_WINDOW_S * 2,
  );
  const retainSpan = activeDelayS + BUFFER_HISTORY_MARGIN_S;
  while (
    tr.buffer.length > 4 &&
    next.t - tr.buffer[0]!.t > retainSpan &&
    tr.buffer[0]!.t < tr.playoutT - 1.0
  ) {
    tr.buffer.shift();
  }
  if (tr.buffer.length > BUFFER_CAPACITY) {
    while (tr.buffer.length > BUFFER_CAPACITY && tr.buffer[0]!.t < tr.playoutT - 1.0) {
      tr.buffer.shift();
    }
    if (tr.buffer.length > BUFFER_CAPACITY) {
      tr.buffer.splice(0, tr.buffer.length - BUFFER_CAPACITY);
    }
  }
  return true;
}

/** Parked / slow taxi / near-stationary: freeze pose & heading (never spin in place). */
export function shouldFreezeMotion(
  tr: Pick<ContinuousTrackState, "onGround" | "recentDisplaceWu" | "horizMetres">,
  gsKt: number,
  posDeltaWu: number,
  horizMetres?: number,
): boolean {
  const span =
    horizMetres ??
    ("horizMetres" in tr && Number.isFinite(tr.horizMetres) ? tr.horizMetres : RS_HORIZ_METRES);
  const slowWu = slowDisplaceWu(span);
  const dedupWu = positionDedupWu(span);
  const gs = Number.isFinite(gsKt) ? gsKt : 0;
  // Meaningful displacement wins over a bogus low gs report (keep airborne gliding).
  if (posDeltaWu > slowWu) return false;
  if (tr.onGround && gs < 35) return true;
  if (gs < SLOW_GS_KT && tr.recentDisplaceWu < slowWu) return true;
  if (gs < 15 && tr.recentDisplaceWu < slowWu && posDeltaWu < dedupWu * 2.5) {
    return true;
  }
  return false;
}

/**
 * Compute airspeed-matched Hermite endpoint velocity for interval `[s0, s1]`.
 * Uses reported airspeed (`speedWorld` along heading) directly, softly velocity-matched against
 * chord speed so spline curves never overshoot or develop speed valleys when feed scale differs.
 * When `headingKnown` is false, direction comes from the chord (never placeholder 0° North).
 */
function matchedEndpointVelocity(
  s: BufferedTelemetrySample,
  chordSpeed: number,
  chordVy: number,
  chordUx: number,
  chordUz: number,
): [number, number, number] {
  let speed = s.speedWorld;
  if (chordSpeed > 0.05) {
    if (speed > 0.05) {
      const ratio = speed / chordSpeed;
      if (ratio >= 0.7 && ratio <= 1.4) {
        // Reported airspeed agrees tightly with observed displacement: preserve true airspeed!
        speed = speed * 0.8 + chordSpeed * 0.2;
      } else {
        // Clamp away from extreme mismatches so Hermite basis stays strictly monotonic.
        speed = Math.max(chordSpeed * 0.75, Math.min(chordSpeed * 1.25, speed * 0.35 + chordSpeed * 0.65));
      }
    } else {
      speed = chordSpeed;
    }
  }
  let ux: number;
  let uz: number;
  if (!s.headingKnown && chordSpeed > 0.05) {
    ux = chordUx;
    uz = chordUz;
  } else {
    [ux, uz] = headingToUnitXZ(s.heading);
  }
  const vy =
    Math.abs(s.vy) > 0.01 && Math.abs(chordVy) > 0.01
      ? s.vy * 0.6 + chordVy * 0.4
      : Math.abs(chordVy) > 0.01
        ? chordVy
        : s.vy;
  return [ux * speed, vy, uz * speed];
}

export function evalHermiteInterval(
  s0: BufferedTelemetrySample,
  s1: BufferedTelemetrySample,
  playoutT: number,
): {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  heading: number;
  turnRateDegS: number;
  lifecycle: number;
  gsKt: number;
  vertRateFpm: number;
} {
  const h = Math.max(1e-3, s1.t - s0.t);
  const u = Math.max(0, Math.min(1, (playoutT - s0.t) / h));
  const u2 = u * u;
  const u3 = u2 * u;

  const cdx = s1.x - s0.x;
  const cdz = s1.z - s0.z;
  const chordLen = Math.hypot(cdx, cdz);
  const chordSpeed = chordLen / h;
  const chordVy = (s1.y - s0.y) / h;
  const chordUx = chordLen > 1e-6 ? cdx / chordLen : 0;
  const chordUz = chordLen > 1e-6 ? cdz / chordLen : 0;
  const chordHdg =
    chordLen > 1e-6
      ? normalizeHeadingDeg((Math.atan2(cdx, -cdz) * 180) / Math.PI)
      : s0.headingKnown
        ? s0.heading
        : s1.headingKnown
          ? s1.heading
          : 0;

  const [v0x, v0y, v0z] = matchedEndpointVelocity(s0, chordSpeed, chordVy, chordUx, chordUz);
  const [v1x, v1y, v1z] = matchedEndpointVelocity(s1, chordSpeed, chordVy, chordUx, chordUz);

  const m0x = v0x * h;
  const m0y = v0y * h;
  const m0z = v0z * h;
  const m1x = v1x * h;
  const m1y = v1y * h;
  const m1z = v1z * h;

  // Cubic Hermite basis polynomials and their exact derivatives
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;

  const dh00 = 6 * u2 - 6 * u;
  const dh10 = 3 * u2 - 4 * u + 1;
  const dh01 = -6 * u2 + 6 * u;
  const dh11 = 3 * u2 - 2 * u;

  const x = h00 * s0.x + h10 * m0x + h01 * s1.x + h11 * m1x;
  const y = h00 * s0.y + h10 * m0y + h01 * s1.y + h11 * m1y;
  const z = h00 * s0.z + h10 * m0z + h01 * s1.z + h11 * m1z;

  const vx = (dh00 * s0.x + dh10 * m0x + dh01 * s1.x + dh11 * m1x) / h;
  const vy = (dh00 * s0.y + dh10 * m0y + dh01 * s1.y + dh11 * m1y) / h;
  const vz = (dh00 * s0.z + dh10 * m0z + dh01 * s1.z + dh11 * m1z) / h;

  // Unknown-heading knots borrow the chord so Hermite never hooks through 0° North.
  const h0 = s0.headingKnown ? s0.heading : chordHdg;
  const h1 = s1.headingKnown ? s1.heading : chordHdg;
  const h1Unwrapped = unwrapHeadingDeg(h0, h1);
  const turnRateDegS = Math.max(
    -MAX_TURN_RATE_DEG_S,
    Math.min(MAX_TURN_RATE_DEG_S, (h1Unwrapped - h0) / h),
  );
  const interpHdg = normalizeHeadingDeg(h0 + (h1Unwrapped - h0) * u);
  const horizSpeed = Math.hypot(vx, vz);
  const tangentMinWu = gsKtToWorldSpeed(TANGENT_HEADING_MIN_KT);
  const tangentHdg =
    horizSpeed > tangentMinWu
      ? normalizeHeadingDeg((Math.atan2(vx, -vz) * 180) / Math.PI)
      : interpHdg;
  // Gate tangent blend so Hermite cusps / velocity reversals cannot snap the nose 180°.
  const heading = blendTrackAndTangentHeading(interpHdg, tangentHdg, horizSpeed, 0.55, 70);

  const lifecycle = s0.lifecycle + (s1.lifecycle - s0.lifecycle) * u;
  const gsKt = s0.gsKt + (s1.gsKt - s0.gsKt) * u;
  const vertRateFpm = s0.vertRateFpm + (s1.vertRateFpm - s0.vertRateFpm) * u;
  return { x, y, z, vx, vy, vz, heading, turnRateDegS, lifecycle, gsKt, vertRateFpm };
}

/**
 * Centered zero-phase Gaussian low-pass over irregular buffer timestamps around `playoutT`.
 * Mathematically equivalent to a symmetric FIR / FFT low-pass without uniform-grid Gibbs ringing.
 * Returns smoothed (x,y,z) and velocity from the kernel-weighted local linear trend.
 *
 * Kernel weight reaches exactly 0 at `|dt| = halfWindow` via a Hann taper so samples entering
 * or leaving the window cannot discontinuity-spike the normalised position.
 */
export function evalZeroPhaseTrajectory(
  buf: readonly BufferedTelemetrySample[],
  playoutT: number,
  halfWindowS: number = ZERO_PHASE_HALF_WINDOW_S,
): {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
} | null {
  if (buf.length < 2) return null;
  const hw = Math.max(0.75, halfWindowS);
  const sigma = Math.max(0.35, hw * ZERO_PHASE_SIGMA_FRAC);
  const inv2s2 = 1 / (2 * sigma * sigma);

  let wSum = 0;
  let x = 0;
  let y = 0;
  let z = 0;
  // Weighted linear regression t→position for zero-phase velocity (centered at playoutT).
  let wt = 0;
  let wt2 = 0;
  let wx = 0;
  let wy = 0;
  let wz = 0;
  let wtx = 0;
  let wty = 0;
  let wtz = 0;

  for (const s of buf) {
    const dt = s.t - playoutT;
    const adt = Math.abs(dt);
    if (!(adt < hw)) continue;
    // Hann taper → continuous 0 at the cutoff (avoids sparse-feed entry/exit spikes).
    const taper = 0.5 * (1 + Math.cos((Math.PI * adt) / hw));
    const w = Math.exp(-dt * dt * inv2s2) * taper;
    if (!(w > 1e-8)) continue;
    wSum += w;
    x += w * s.x;
    y += w * s.y;
    z += w * s.z;
    wt += w * dt;
    wt2 += w * dt * dt;
    wx += w * s.x;
    wy += w * s.y;
    wz += w * s.z;
    wtx += w * dt * s.x;
    wty += w * dt * s.y;
    wtz += w * dt * s.z;
  }
  if (!(wSum > 1e-6)) return null;

  x /= wSum;
  y /= wSum;
  z /= wSum;

  // Slope = Cov(t,p) / Var(t); when variance collapses fall back to Hermite later.
  const det = wSum * wt2 - wt * wt;
  let vx = 0;
  let vy = 0;
  let vz = 0;
  if (Math.abs(det) > 1e-8) {
    vx = (wSum * wtx - wt * wx) / det;
    vy = (wSum * wty - wt * wy) / det;
    vz = (wSum * wtz - wt * wz) / det;
  }
  return { x, y, z, vx, vy, vz };
}

function evalCircularDeadReckon(
  anchor: BufferedTelemetrySample,
  turnRateDegPerS: number,
  leadS: number,
): {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  heading: number;
  turnRateDegS: number;
  lifecycle: number;
  gsKt: number;
  vertRateFpm: number;
} {
  const dt = Math.max(0, Math.min(MAX_EXTRAPOLATION_S, leadS));
  const v = anchor.speedWorld;
  const h0Rad = (anchor.heading * Math.PI) / 180;
  const omegaRad = (turnRateDegPerS * Math.PI) / 180;

  let dx = 0;
  let dz = 0;
  if (Math.abs(omegaRad) > 1e-4 && dt > 0) {
    const h1Rad = h0Rad + omegaRad * dt;
    // Exact constant-airspeed circular arc integral of (sin(h), -cos(h))
    dx = (v / omegaRad) * (Math.cos(h0Rad) - Math.cos(h1Rad));
    dz = (v / omegaRad) * (Math.sin(h0Rad) - Math.sin(h1Rad));
  } else {
    dx = Math.sin(h0Rad) * v * dt;
    dz = -Math.cos(h0Rad) * v * dt;
  }

  const heading = normalizeHeadingDeg(anchor.heading + turnRateDegPerS * dt);
  const [ux, uz] = headingToUnitXZ(heading);
  const vy = anchor.vy;
  return {
    x: anchor.x + dx,
    y: Math.max(0, anchor.y + vy * dt),
    z: anchor.z + dz,
    vx: ux * v,
    vy,
    vz: uz * v,
    heading,
    turnRateDegS: turnRateDegPerS,
    lifecycle: anchor.lifecycle,
    gsKt: anchor.gsKt,
    vertRateFpm: anchor.vertRateFpm,
  };
}

/**
 * Advance the per-aircraft playout buffer by one animation frame (`dt`).
 * Ramps delay with available span toward the configured ~30s window (monotonic `playoutT`),
 * interpolates Hermite splines when buffered, and dead-reckons cleanly on late packets.
 */
export function stepContinuousTrack(
  tr: ContinuousTrackState,
  nowT: number,
  dt: number,
  reducedMotion: boolean,
  opts?: ContinuousTrackStepOptions,
): SmoothedPose {
  const safeDt = clampMotionDt(dt);
  if (opts?.targetDelayS != null) {
    tr.configuredTargetDelayS = clampPlayoutBufferS(opts.targetDelayS);
  }
  const buf = tr.buffer;
  if (buf.length === 0) {
    return {
      x: tr.x,
      y: tr.y,
      z: tr.z,
      heading: tr.heading,
      pitch: tr.pitch,
      roll: tr.roll,
      lifecycle: tr.lifecycle,
      vx: tr.vx,
      vy: tr.vy,
      vz: tr.vz,
      gsKt: tr.gsKt,
      vertRateFpm: tr.vertRateFpm,
      playoutMode: "warmup",
      adaptiveDelayMs: Math.round(tr.adaptiveDelayS * 1000),
      targetDelayMs: Math.round(tr.targetDelayS * 1000),
      bufferSpanMs: 0,
    };
  }

  const newest = buf[buf.length - 1]!;
  const oldest = buf[0]!;
  const spanAvailable = Math.max(0, newest.t - oldest.t);
  tr.targetDelayS = computeTargetPlayoutDelay(
    tr.configuredTargetDelayS,
    tr.ewmaIntervalS,
    tr.ewmaJitterS,
    spanAvailable,
  );

  // Robust cruise from the capture buffer (median), slewed with airliner accel limits.
  // Visible speed must NOT follow report-to-report chord deltas / Hermite time warps.
  const medianGs = robustMedianGsKt(buf);
  const cruiseTarget = medianGs > 0 ? medianGs : Math.max(0, tr.gsKt);
  tr.cruiseGsKt = slewGroundSpeedKt(
    tr.cruiseGsKt > 0 ? tr.cruiseGsKt : cruiseTarget,
    cruiseTarget,
    safeDt,
  );
  const cruiseWu = gsKtToWorldSpeed(tr.cruiseGsKt, tr.horizMetres || RS_HORIZ_METRES);

  // Delay telemetry still tracks buffer headroom, but spatial advance is arc-length@cruise
  // (no 0.5× crawl that surges/stalls when knots arrive irregularly).
  const prevMode = tr.playoutMode;
  /** True when DR lead has hit {@link MAX_EXTRAPOLATION_S} — cruise must not invent motion. */
  let drAtHorizon = false;
  let base: {
    x: number;
    y: number;
    z: number;
    vx: number;
    vy: number;
    vz: number;
    heading: number;
    turnRateDegS: number;
    lifecycle: number;
    gsKt: number;
    vertRateFpm: number;
  };

  if (buf.length < 2 || pathIsDegenerate(buf)) {
    tr.playoutMode = "warmup";
    const lead = Math.max(0, safeDt);
    const anchor: BufferedTelemetrySample = {
      ...newest,
      gsKt: tr.cruiseGsKt,
      speedWorld: cruiseWu,
      vx: headingToUnitXZ(newest.heading)[0]! * cruiseWu,
      vy: vertRateFpmToWorldVy(newest.vertRateFpm, tr.horizMetres || RS_HORIZ_METRES),
      vz: headingToUnitXZ(newest.heading)[1]! * cruiseWu,
    };
    base = evalCircularDeadReckon(anchor, tr.turnRateDegPerS, lead);
    // Warmup pose continues from last rendered when available (constant cruise, no snap).
    if (tr.hasLastBase && lead > 0) {
      const [ux, uz] = headingToUnitXZ(tr.headingConfident ? tr.frozenHeading : newest.heading);
      base = {
        ...base,
        x: tr.lastBaseX + ux * cruiseWu * lead,
        y: Math.max(0, tr.lastBaseY + base.vy * lead),
        z: tr.lastBaseZ + uz * cruiseWu * lead,
        vx: ux * cruiseWu,
        vz: uz * cruiseWu,
        heading: tr.headingConfident ? tr.frozenHeading : base.heading,
        gsKt: tr.cruiseGsKt,
      };
    }
    tr.playoutT = newest.t;
    tr.adaptiveDelayS = Math.max(0, nowT - tr.playoutT);
    tr.pathS = 0;
  } else {
    const path = buildArcLengthPath(buf);
    // Recover genuine DR overshoot relative to the *previous* path tip before rebasing.
    const prevTotalS = Number.isFinite(tr.lastPathTotalS) ? tr.lastPathTotalS : path.totalS;
    const prevOvershoot = Math.max(0, tr.pathS - prevTotalS);
    const oldestT = oldest.t;
    const pathGeometryChanged =
      oldestT !== tr.lastPathOldestT || Math.abs(path.totalS - prevTotalS) > 1e-4;

    if (tr.hasLastBase && path.totalS > 1e-6 && pathGeometryChanged) {
      const nearest = nearestArcLengthOnPath(buf, path, tr.lastBaseX, tr.lastBaseY, tr.lastBaseZ);
      if (prevOvershoot > 1e-6 && path.totalS > prevTotalS + 1e-6) {
        // Path grew under a DR pose — latch onto the new segment (Codex: no snap to old tip).
        tr.pathS = nearest;
      } else if (prevOvershoot > 1e-6 && nearest >= path.totalS - 1e-3) {
        // Still past the tip after compaction — keep real extrapolation distance.
        const maxOver = cruiseWu * MAX_EXTRAPOLATION_S;
        tr.pathS = path.totalS + Math.min(prevOvershoot, maxOver);
      } else {
        // Prefix removed or mid-path re-anchor: drop fictitious overshoot (Codex P2).
        tr.pathS = nearest;
      }
    } else if (tr.hasLastBase && path.totalS > 1e-6 && tr.pathS <= path.totalS + 1e-6) {
      const probed = sampleArcLengthPath(
        buf,
        path,
        Math.min(tr.pathS, path.totalS),
        _arcSampleScratch,
      );
      const err = Math.hypot(probed.x - tr.lastBaseX, probed.z - tr.lastBaseZ);
      if (err > Math.max(8, cruiseWu * 0.75)) {
        tr.pathS = nearestArcLengthOnPath(buf, path, tr.lastBaseX, tr.lastBaseY, tr.lastBaseZ);
      }
    }

    // Delay headroom is established by seeding / starting behind the tip — never by yanking
    // pathS backward (that rubber-banded) or by crawling slower than cruise (Andrew: no stall).
    // CRITICAL: pathS must keep accumulating past totalS while dead-reckoning. Clamping it to
    // the tip every frame restarted DR from the tip with lead≈dt, froze after one frame, then
    // surged on the next sample (VOZ876 ~1 Hz surge-stall, CV ~74%).

    const ds = cruiseWu * safeDt;
    const nextS = tr.pathS + ds;
    if (nextS >= path.totalS - 1e-6) {
      tr.playoutMode = "dead-reckoning";
      // Accumulate past the tip, but cap at the extrapolation horizon (no runaway pathS).
      const maxPathS = path.totalS + cruiseWu * MAX_EXTRAPOLATION_S;
      tr.pathS = Math.min(nextS, maxPathS);
      const overshoot = Math.max(0, tr.pathS - path.totalS);
      const tip = sampleArcLengthPath(buf, path, path.totalS, _arcSampleScratch);
      const leadS = cruiseWu > 1e-6 ? overshoot / cruiseWu : 0;
      const anchor: BufferedTelemetrySample = {
        t: tip.t,
        x: tip.x,
        y: tip.y,
        z: tip.z,
        heading: tip.heading,
        headingKnown: true,
        gsKt: tr.cruiseGsKt,
        vertRateFpm: tip.vertRateFpm,
        speedWorld: cruiseWu,
        vx: tip.tx * cruiseWu,
        vy: vertRateFpmToWorldVy(tip.vertRateFpm, tr.horizMetres || RS_HORIZ_METRES),
        vz: tip.tz * cruiseWu,
        lifecycle: tip.lifecycle,
      };
      base = evalCircularDeadReckon(anchor, tr.turnRateDegPerS, leadS);
      drAtHorizon = leadS >= MAX_EXTRAPOLATION_S - 1e-6;
      base = {
        ...base,
        gsKt: tr.cruiseGsKt,
        vx: drAtHorizon ? 0 : tip.tx * cruiseWu,
        vz: drAtHorizon ? 0 : tip.tz * cruiseWu,
        vy: vertRateFpmToWorldVy(tip.vertRateFpm, tr.horizMetres || RS_HORIZ_METRES),
      };
      tr.playoutT = tip.t + Math.min(leadS, MAX_EXTRAPOLATION_S);
    } else {
      tr.playoutMode = "interpolating";
      tr.pathS = nextS;
      const smp = sampleArcLengthPath(buf, path, tr.pathS, _arcSampleScratch);
      const vy = vertRateFpmToWorldVy(smp.vertRateFpm, tr.horizMetres || RS_HORIZ_METRES);
      base = {
        x: smp.x,
        y: smp.y,
        z: smp.z,
        vx: smp.tx * cruiseWu,
        vy,
        vz: smp.tz * cruiseWu,
        heading: smp.heading,
        turnRateDegS: 0,
        lifecycle: smp.lifecycle,
        gsKt: tr.cruiseGsKt,
        vertRateFpm: smp.vertRateFpm,
      };
      tr.playoutT = smp.t;
      if (Math.hypot(smp.tx, smp.tz) > 0.25) {
        tr.frozenHeading = smp.heading;
        tr.headingConfident = true;
      }
    }
    tr.lastPathOldestT = oldestT;
    tr.lastPathTotalS = path.totalS;
    tr.adaptiveDelayS = Math.max(0, nowT - tr.playoutT);
  }

  // Hard frame-step cap vs cruise·dt — last line of defence against residual/re-anchor spikes.
  if (tr.hasLastBase && safeDt > 0) {
    const rawDx = base.x - tr.lastBaseX;
    const rawDy = base.y - tr.lastBaseY;
    const rawDz = base.z - tr.lastBaseZ;
    const clamped = clampFrameStep(rawDx, rawDy, rawDz, Math.max(cruiseWu, 1e-4), safeDt);
    base = {
      ...base,
      x: tr.lastBaseX + clamped.dx,
      y: Math.max(0, tr.lastBaseY + clamped.dy),
      z: tr.lastBaseZ + clamped.dz,
    };
  }

  // Slow / ground guard at playout time: freeze heading & kill phantom horizontal velocity.
  const slowWu = slowDisplaceWu(tr.horizMetres || RS_HORIZ_METRES);
  const freezeNow =
    tr.onGround ||
    base.gsKt < SLOW_GS_KT ||
    (tr.recentDisplaceWu < slowWu && base.gsKt < 15);
  if (freezeNow) {
    base = {
      ...base,
      vx: 0,
      vz: 0,
      heading: tr.frozenHeading,
      turnRateDegS: 0,
      gsKt: Math.min(base.gsKt, SLOW_GS_KT),
    };
  }

  // On any mode transition (e.g., warmup -> interpolating, or dead-reckoning -> interpolating
  // when a late packet arrives), compare against the constant-velocity predicted continuation
  // so true discontinuities blend smoothly without canceling `v * dt`.
  // Detect NEW trajectory discontinuities from the base path alone (exclude the residual already
  // being blended). Restarting the blend timer every frame while residual is large would turn
  // linear poll-interval decay into exponential lag (Codex P2).
  if (tr.hasLastBase) {
    const predBaseX = tr.lastBaseX + tr.vx * safeDt;
    const predBaseZ = tr.lastBaseZ + tr.vz * safeDt;
    // Horizontal discontinuity only — vertical is eased, not residual-blended.
    const baseJumpX = predBaseX - base.x;
    const baseJumpZ = predBaseZ - base.z;
    const baseJump = Math.hypot(baseJumpX, baseJumpZ);
    const modeChanged = prevMode !== tr.playoutMode;
    const newDiscontinuity = modeChanged || baseJump > 2.5;
    if (newDiscontinuity) {
      // Continuity residual on XZ only — altitude is eased separately so residual blends
      // cannot bob the airframe (ANZ104 ~1.7 wu vertical chatter).
      const jumpX = predBaseX + tr.residualX - base.x;
      const jumpZ = predBaseZ + tr.residualZ - base.z;
      const jump = Math.hypot(jumpX, jumpZ);
      if (jump < 280) {
        const scale = jump > 160 ? 160 / jump : 1;
        tr.residualX = jumpX * scale;
        tr.residualY = 0;
        tr.residualZ = jumpZ * scale;
        const blendS = correctionBlendDurationS(tr.ewmaIntervalS);
        tr.correctionBlendDurationS = blendS;
        tr.correctionBlendRemainingS = blendS;
      }
    }
  }
  tr.lastBaseX = base.x;
  tr.lastBaseY = base.y;
  tr.lastBaseZ = base.z;
  tr.hasLastBase = true;

  // Linear residual decay over the poll-interval blend window (allocation-free scratch).
  {
    _residualScratch.x = tr.residualX;
    _residualScratch.y = 0;
    _residualScratch.z = tr.residualZ;
    tr.correctionBlendRemainingS = decayCorrectionResidual(
      _residualScratch,
      tr.correctionBlendRemainingS,
      safeDt,
    );
    tr.residualX = _residualScratch.x;
    tr.residualY = 0;
    tr.residualZ = _residualScratch.z;
  }

  const prevRenderedX = tr.x;
  const prevRenderedY = tr.y;
  const prevRenderedZ = tr.z;
  let nextX = base.x + tr.residualX;
  let nextZ = base.z + tr.residualZ;

  // Vertical: integrate reported climb/descent fully, then soft-correct toward a smoothed
  // buffer-median reference (Codex P2). Never attract so hard that sparse polls stop climbing.
  const vyWorld = vertRateFpmToWorldVy(base.vertRateFpm, tr.horizMetres || RS_HORIZ_METRES);
  const medianAlt = robustMedianAltY(buf);
  if (Number.isFinite(medianAlt)) {
    tr.altRefY = dampEase(tr.altRefY, medianAlt, safeDt, ALTITUDE_EASE_TAU_S);
  }
  const integratedY = prevRenderedY + vyWorld * safeDt;
  // Slow correction tau ≫ frame — preserves climb between polls while killing sample bobbing.
  const ALT_CORRECT_TAU_S = ALTITUDE_EASE_TAU_S * 3.2;
  const nextY = Math.max(
    0,
    safeDt > 0 ? dampEase(integratedY, tr.altRefY, safeDt, ALT_CORRECT_TAU_S) : integratedY,
  );

  // Enforce near-constant horizontal ground speed across residual blends & re-anchors.
  // At the extrapolation horizon the DR target is stationary — bound the step by remaining
  // distance so we do not overshoot and reverse every frame (Codex P2).
  if (tr.hasLastBase && safeDt > 0 && !freezeNow && cruiseWu > 1e-6) {
    const want = cruiseWu * safeDt;
    let dx = nextX - prevRenderedX;
    let dz = nextZ - prevRenderedZ;
    let horiz = Math.hypot(dx, dz);
    if (drAtHorizon) {
      // Hold / ease remaining distance only — do not invent cruise past a stopped DR target.
      if (horiz > 1e-9) {
        const step = Math.min(want, horiz);
        const k = step / horiz;
        nextX = prevRenderedX + dx * k;
        nextZ = prevRenderedZ + dz * k;
        tr.vx = (dx / horiz) * (step / safeDt);
        tr.vz = (dz / horiz) * (step / safeDt);
      } else {
        nextX = prevRenderedX;
        nextZ = prevRenderedZ;
        tr.vx = 0;
        tr.vz = 0;
      }
    } else {
      if (!(horiz > 1e-9)) {
        const [ux, uz] = headingToUnitXZ(
          tr.headingConfident ? tr.frozenHeading : base.heading,
        );
        dx = ux;
        dz = uz;
        horiz = 1;
      }
      const k = want / horiz;
      nextX = prevRenderedX + dx * k;
      nextZ = prevRenderedZ + dz * k;
      tr.vx = (dx / horiz) * cruiseWu;
      tr.vz = (dz / horiz) * cruiseWu;
    }
  } else {
    tr.vx = base.vx;
    tr.vz = base.vz;
  }

  tr.x = nextX;
  tr.z = nextZ;
  tr.y = nextY;
  tr.vy = vyWorld;
  // Same playout timeline for telemetry labels / HUD as airframe + camera consume.
  tr.gsKt = base.gsKt;
  tr.vertRateFpm = base.vertRateFpm;

  // Heading: shortest-arc rate limit (wrap-safe at 0/360). Bank from filtered turn rate.
  const headingOld = tr.heading;
  if (freezeNow) {
    tr.heading = tr.frozenHeading;
    tr.turnRateDegPerS = 0;
    tr.yawRateDegPerS = dampEase(tr.yawRateDegPerS, 0, safeDt, YAW_RATE_FILTER_TAU_S);
  } else {
    const cruise =
      Math.hypot(base.vx, base.vz) > gsKtToWorldSpeed(TANGENT_HEADING_MIN_KT, tr.horizMetres);
    const maxRate = cruise
      ? Math.max(MAX_HEADING_RATE_DEG_S, Math.abs(tr.turnRateDegPerS) * 1.35 + 4)
      : MAX_HEADING_RATE_DEG_S * 0.55;
    tr.heading = stepHeadingToward(tr.heading, base.heading, safeDt, maxRate);
    tr.frozenHeading = tr.heading;
    const yawInstant =
      safeDt > 1e-6 ? shortestHeadingDeltaDeg(tr.heading - headingOld) / safeDt : 0;
    tr.yawRateDegPerS = dampEase(tr.yawRateDegPerS, yawInstant, safeDt, YAW_RATE_FILTER_TAU_S);
  }

  const targetPitch = freezeNow ? 0 : pitchFromPhysical(base.vertRateFpm, base.gsKt);
  const targetRoll =
    reducedMotion || freezeNow
      ? 0
      : Math.max(-MAX_BANK_DEG, Math.min(MAX_BANK_DEG, tr.yawRateDegPerS * BANK_PER_YAW_RATE));

  tr.pitch = dampEase(tr.pitch, targetPitch, safeDt, ATTITUDE_EASE_TAU_S);
  tr.roll = dampEase(tr.roll, targetRoll, safeDt, ATTITUDE_EASE_TAU_S * 1.1);
  tr.lifecycle = dampEase(tr.lifecycle, tr.targetLifecycle, safeDt, LIFECYCLE_FADE_TAU_S);
  tr.lastUpdateT = nowT;

  // Retain the adaptive capture window (+margin + zero-phase half-window).
  const retainTarget = Math.max(tr.configuredTargetDelayS, tr.targetDelayS);
  const oldestAllowed = newest.t - (retainTarget + BUFFER_HISTORY_MARGIN_S);
  while (
    buf.length > 4 &&
    buf[0]!.t < oldestAllowed &&
    buf[2]!.t < tr.playoutT - 1.0
  ) {
    buf.shift();
  }

  return {
    x: tr.x,
    y: tr.y,
    z: tr.z,
    heading: tr.heading,
    pitch: tr.pitch,
    roll: tr.roll,
    lifecycle: tr.lifecycle,
    vx: tr.vx,
    vy: tr.vy,
    vz: tr.vz,
    gsKt: tr.gsKt,
    vertRateFpm: tr.vertRateFpm,
    playoutMode: tr.playoutMode,
    adaptiveDelayMs: Math.round(tr.adaptiveDelayS * 1000),
    targetDelayMs: Math.round(tr.targetDelayS * 1000),
    bufferSpanMs: Math.round(spanAvailable * 1000),
  };
}

/** Read diagnostic playout-buffer telemetry for one tracked aircraft. */
export function getTrackTelemetry(tr: ContinuousTrackState): TrackTelemetry {
  const newest = tr.buffer[tr.buffer.length - 1];
  const oldest = tr.buffer[0];
  const headroomS = newest ? newest.t - tr.playoutT : 0;
  const spanS = newest && oldest ? Math.max(0, newest.t - oldest.t) : 0;
  return {
    adaptiveDelayMs: Math.round(tr.adaptiveDelayS * 1000),
    targetDelayMs: Math.round(tr.targetDelayS * 1000),
    configuredTargetDelayMs: Math.round(tr.configuredTargetDelayS * 1000),
    intervalMs: Math.round(tr.ewmaIntervalS * 1000),
    jitterMs: Math.round(tr.ewmaJitterS * 1000),
    bufferedSamples: tr.buffer.length,
    bufferSpanMs: Math.round(spanS * 1000),
    bufferHeadroomMs: Math.round(headroomS * 1000),
    playoutMode: tr.playoutMode,
    airspeedKt: Math.round(tr.gsKt),
  };
}

/** Aggregate buffer/delay telemetry across all active aircraft tracks for HUD & debug state. */
export function summarizeMotionTelemetry(tracks: Iterable<ContinuousTrackState>): MotionTelemetrySummary {
  let trackedCount = 0;
  let interpolatingCount = 0;
  let deadReckoningCount = 0;
  let warmupCount = 0;
  let sumDelay = 0;
  let maxDelay = 0;
  let sumTarget = 0;
  let sumInterval = 0;
  let sumJitter = 0;
  let sumSpan = 0;
  let minHeadroom = Infinity;

  for (const tr of tracks) {
    const t = getTrackTelemetry(tr);
    trackedCount += 1;
    if (t.playoutMode === "interpolating") interpolatingCount += 1;
    else if (t.playoutMode === "dead-reckoning") deadReckoningCount += 1;
    else warmupCount += 1;
    sumDelay += t.adaptiveDelayMs;
    if (t.adaptiveDelayMs > maxDelay) maxDelay = t.adaptiveDelayMs;
    sumTarget += t.targetDelayMs;
    sumInterval += t.intervalMs;
    sumJitter += t.jitterMs;
    sumSpan += t.bufferSpanMs;
    if (t.bufferHeadroomMs < minHeadroom) minHeadroom = t.bufferHeadroomMs;
  }

  if (trackedCount === 0) {
    return {
      trackedCount: 0,
      interpolatingCount: 0,
      deadReckoningCount: 0,
      warmupCount: 0,
      avgDelayMs: 0,
      maxDelayMs: 0,
      avgTargetDelayMs: 0,
      avgIntervalMs: 0,
      avgJitterMs: 0,
      avgBufferSpanMs: 0,
      minHeadroomMs: 0,
    };
  }
  return {
    trackedCount,
    interpolatingCount,
    deadReckoningCount,
    warmupCount,
    avgDelayMs: Math.round(sumDelay / trackedCount),
    maxDelayMs: maxDelay,
    avgTargetDelayMs: Math.round(sumTarget / trackedCount),
    avgIntervalMs: Math.round(sumInterval / trackedCount),
    avgJitterMs: Math.round(sumJitter / trackedCount),
    avgBufferSpanMs: Math.round(sumSpan / trackedCount),
    minHeadroomMs: Number.isFinite(minHeadroom) ? minHeadroom : 0,
  };
}

/** Frame-rate independent exponential smoothing toward target. */
export function dampEase(current: number, target: number, dt: number, tau: number): number {
  const safeDt = clampMotionDt(Number.isFinite(dt) ? dt : 0);
  const safeTau = Math.max(0.001, tau);
  const a = 1 - Math.exp(-safeDt / safeTau);
  return current + (target - current) * a;
}

/** Push a timestamped sample into a bounded ring buffer (max 12 samples). */
export function pushSample(ring: MotionSample[], sample: MotionSample, maxLen = 12): void {
  const last = ring[ring.length - 1];
  if (last && sample.t <= last.t + 1e-4) {
    ring[ring.length - 1] = sample;
    return;
  }
  ring.push(sample);
  if (ring.length > maxLen) {
    ring.splice(0, ring.length - maxLen);
  }
}

/**
 * Legacy helper retained for compatibility: evaluates steady-rate linear/Hermite playout
 * from a small sample ring with zero speed valleys and bounded forward extrapolation.
 */
export function sampleDelayedPose(
  ring: readonly MotionSample[],
  nowT: number,
  delayS = DEFAULT_RENDER_DELAY_S,
  reducedMotion = false,
): SmoothedPose | null {
  const n = ring.length;
  if (n === 0) return null;
  if (n === 1) {
    const s = ring[0]!;
    return {
      x: s.x,
      y: s.y,
      z: s.z,
      heading: s.heading,
      pitch: pitchFromVertRate(s.vertRate),
      roll: 0,
      lifecycle: s.lifecycle,
      vx: 0,
      vy: 0,
      vz: 0,
    };
  }

  const renderT = nowT - Math.max(0, delayS);
  const first = ring[0]!;
  const last = ring[n - 1]!;

  if (renderT <= first.t) {
    return {
      x: first.x,
      y: first.y,
      z: first.z,
      heading: first.heading,
      pitch: pitchFromVertRate(first.vertRate),
      roll: 0,
      lifecycle: first.lifecycle,
      vx: 0,
      vy: 0,
      vz: 0,
    };
  }

  if (renderT >= last.t) {
    const prev = ring[n - 2]!;
    const dtSpan = Math.max(0.1, last.t - prev.t);
    const vx = (last.x - prev.x) / dtSpan;
    const vy = (last.y - prev.y) / dtSpan;
    const vz = (last.z - prev.z) / dtSpan;
    const lead = Math.min(4.0, renderT - last.t);
    return {
      x: last.x + vx * lead,
      y: Math.max(0, last.y + vy * lead),
      z: last.z + vz * lead,
      heading: last.heading,
      pitch: pitchFromVertRate(last.vertRate),
      roll: 0,
      lifecycle: last.lifecycle,
      vx,
      vy,
      vz,
    };
  }

  let idx = 0;
  for (let i = 0; i < n - 1; i++) {
    if (ring[i]!.t <= renderT && renderT <= ring[i + 1]!.t) {
      idx = i;
      break;
    }
  }
  const s1 = ring[idx]!;
  const s2 = ring[idx + 1]!;
  const dt = Math.max(0.001, s2.t - s1.t);
  const u = Math.max(0, Math.min(1, (renderT - s1.t) / dt));

  const x = s1.x + (s2.x - s1.x) * u;
  const y = s1.y + (s2.y - s1.y) * u;
  const z = s1.z + (s2.z - s1.z) * u;
  const vx = (s2.x - s1.x) / dt;
  const vy = (s2.y - s1.y) / dt;
  const vz = (s2.z - s1.z) / dt;
  const heading = lerpHeadingDeg(s1.heading, s2.heading, u);
  const vertRate = s1.vertRate + (s2.vertRate - s1.vertRate) * u;
  const lifecycle = s1.lifecycle + (s2.lifecycle - s1.lifecycle) * u;
  const hDiff = unwrapHeadingDeg(s1.heading, s2.heading) - s1.heading;
  const turnRateDegS = hDiff / dt;
  const roll = reducedMotion ? 0 : Math.max(-MAX_BANK_DEG, Math.min(MAX_BANK_DEG, turnRateDegS * 5.2));
  const pitch = pitchFromVertRate(vertRate);

  return { x, y, z, heading, pitch, roll, lifecycle, vx, vy, vz };
}

function pitchFromVy(vyWorld: number, horizSpeedWorld = 10): number {
  const denom = Math.max(3.5, horizSpeedWorld);
  const deg = (Math.atan2(vyWorld, denom) * 180) / Math.PI;
  return Math.max(-14, Math.min(16, deg));
}

/**
 * Pitch from physical climb vs ground speed (ft/min & knots), independent of radar `rangeKm`
 * world-unit scaling — avoids over-pitching climbs at wide ranges.
 */
export function pitchFromPhysical(vertRateFpm: number, gsKt: number): number {
  const climbMs = (Number.isFinite(vertRateFpm) ? vertRateFpm : 0) * 0.00508;
  const gsMs = Math.max(1, (Number.isFinite(gsKt) ? Math.max(0, gsKt) : 0) * KNOTS_TO_MPS);
  const deg = (Math.atan2(climbMs, gsMs) * 180) / Math.PI;
  return Math.max(-14, Math.min(16, deg));
}

function pitchFromVertRate(vertRateFpm: number): number {
  const deg = (vertRateFpm / 2200) * 11;
  return Math.max(-12, Math.min(14, deg));
}
