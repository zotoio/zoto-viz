/**
 * Per-aircraft ~30s playout buffer with normalised timeline, overshoot-safe Hermite tweening,
 * and airspeed-matched dead-reckoning tail.
 *
 * Works like a delayed media playout / NetEQ-style jitter buffer:
 *  - Keeps a rolling ~30s (configurable) sample history per aircraft from live ADS-B / virtual /
 *    demo feeds, with kinematic re-timing so irregular arrivals, duplicates, and micro-bursts do
 *    not stretch chord speed.
 *  - Fast-start ramp-in: `adaptiveDelayS` tracks available buffer span up to the configured target
 *    so newly seen aircraft appear immediately instead of waiting for a full 30s fill. Demo / sim
 *    tracks can seed synthetic history for an instantly silky sky.
 *  - Evaluates velocity-matched cubic Hermite splines (shortest-arc heading, gated tangent blend)
 *    across buffered keyframes for position, speed, climb, yaw, pitch, and bank; circular-arc
 *    dead-reckoning covers late packets with residual-offset blending on recovery.
 */

import { RS_HORIZ_METRES, RS_VERT_SCENE_METRES, RS_WORLD_SPAN } from "./rtl-sdr-airspace-geo";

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
  /** Active target delay = configured window + tiny jitter cushion (seconds). */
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
};

/** Legacy helper default for {@link sampleDelayedPose}. */
export const DEFAULT_RENDER_DELAY_S = 1.4;
/** Default normalised playout window — Andrew's 30s tween buffer. */
export const DEFAULT_PLAYOUT_BUFFER_S = 30.0;
/** Hard floor while interpolating once ≥2 samples exist (warmup may sit at 0). */
export const MIN_PLAYOUT_DELAY_S = 0.35;
/** Absolute max configurable playout delay. */
export const MAX_PLAYOUT_DELAY_S = 45.0;
export const MAX_EXTRAPOLATION_S = 6.0;
export const MAX_BANK_DEG = 22;

/** Sample count ceiling (~1 Hz × 45s + micro-burst headroom). */
const BUFFER_CAPACITY = 128;
/** Retain a few seconds past the target window for bracket stability. */
const BUFFER_HISTORY_MARGIN_S = 6.0;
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
const RESIDUAL_DECAY_TAU_S = 0.85;

export function wrapRadians(r: number): number {
  let a = r % TWO_PI;
  if (a > Math.PI) a -= TWO_PI;
  if (a < -Math.PI) a += TWO_PI;
  return a;
}

export function unwrapHeadingDeg(a: number, b: number): number {
  let d = b - a;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return a + d;
}

/** Shortest-path heading lerp in degrees. */
export function lerpHeadingDeg(a: number, b: number, t: number): number {
  const bUnwrapped = unwrapHeadingDeg(a, b);
  return a + (bUnwrapped - a) * t;
}

/**
 * Softly blend Hermite spline tangent heading into the ADS-B track heading.
 *
 * When the cubic overshoots and the instantaneous tangent reverses (~180° from track),
 * blending would yank the nose around even though position still advances along-track.
 * Only blend when the shortest-arc delta stays within `maxDeltaDeg`.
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
  const delta = Math.abs(unwrapHeadingDeg(track, tangentHdg) - track);
  if (!(delta <= maxDeltaDeg)) return track;
  const w = Math.max(0, Math.min(1, blendWeight));
  return normalizeHeadingDeg(lerpHeadingDeg(track, tangentHdg, w));
}

/** Convert groundspeed / airspeed (knots) into world units per second for a given radar span. */
export function gsKtToWorldSpeed(gsKt: number, horizMetres: number = RS_HORIZ_METRES): number {
  const kt = Math.max(0, Number.isFinite(gsKt) ? gsKt : 0);
  const span = Math.max(10_000, Number.isFinite(horizMetres) ? horizMetres : RS_HORIZ_METRES);
  return kt * KNOTS_TO_MPS * (RS_WORLD_SPAN / span);
}

/** Convert vertical rate (ft/min) into world Y units per second matching `altFtToSceneMetres`. */
export function vertRateFpmToWorldVy(vertRateFpm: number): number {
  const fpm = Number.isFinite(vertRateFpm) ? vertRateFpm : 0;
  const ftPerSec = fpm / 60;
  const sceneMPerSec = ftPerSec * 0.0245;
  return (sceneMPerSec / RS_VERT_SCENE_METRES) * RS_WORLD_SPAN;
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
 * Target delay is the configured playout window (default 30s). Interval/jitter EWMA still drive
 * diagnostics and a tiny safety margin so chronic late packets widen slightly without undoing
 * the long normalised timeline.
 */
function computeTargetPlayoutDelay(
  configuredTargetS: number,
  intervalS: number,
  jitterS: number,
): number {
  const base = clampPlayoutBufferS(configuredTargetS);
  // Tiny jitter cushion (capped) — never the primary delay driver at 30s scale.
  const cushion = Math.min(2.5, Math.max(0, jitterS * 1.5 + Math.max(0, intervalS - 2) * 0.15));
  return Math.max(MIN_PLAYOUT_DELAY_S, Math.min(MAX_PLAYOUT_DELAY_S, base + cushion));
}

function buildBufferedSample(
  sample: {
    t: number;
    x: number;
    y: number;
    z: number;
    heading: number;
    gsKt: number;
    vertRateFpm: number;
    lifecycle: number;
  },
  horizMetres: number,
): BufferedTelemetrySample {
  const gsKt = Math.max(0, Number.isFinite(sample.gsKt) ? sample.gsKt : 0);
  const vertRateFpm = Number.isFinite(sample.vertRateFpm) ? sample.vertRateFpm : 0;
  const heading = normalizeHeadingDeg(Number.isFinite(sample.heading) ? sample.heading : 0);
  const speedWorld = gsKtToWorldSpeed(gsKt, horizMetres);
  const [ux, uz] = headingToUnitXZ(heading);
  const vy = vertRateFpmToWorldVy(vertRateFpm);
  return {
    t: sample.t,
    x: sample.x,
    y: sample.y,
    z: sample.z,
    heading,
    gsKt,
    vertRateFpm,
    speedWorld,
    vx: ux * speedWorld,
    vy,
    vz: uz * speedWorld,
    lifecycle: sample.lifecycle,
  };
}

/** Create a per-aircraft timestamped telemetry playout buffer initialized with the first fix. */
export function createContinuousTrack(
  sample: {
    t: number;
    x: number;
    y: number;
    z: number;
    heading: number;
    gsKt: number;
    vertRateFpm: number;
    lifecycle: number;
  },
  horizMetres: number = RS_HORIZ_METRES,
  opts?: ContinuousTrackOptions,
): ContinuousTrackState {
  const first = buildBufferedSample(sample, horizMetres);
  const initInterval = 1.0;
  const initJitter = 0.04;
  const configured = clampPlayoutBufferS(opts?.targetDelayS);
  const targetDelayS = computeTargetPlayoutDelay(configured, initInterval, initJitter);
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
    pitch: pitchFromVy(first.vy, first.speedWorld),
    roll: 0,
    lifecycle: first.lifecycle,
    targetLifecycle: first.lifecycle,
    gsKt: first.gsKt,
    vertRateFpm: first.vertRateFpm,
    lastUpdateT: sample.t,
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
  for (let i = steps; i >= 1; i--) {
    const dtBack = i * step;
    const t = newest.t - dtBack;
    const [ux, uz] = headingToUnitXZ(newest.heading);
    seeded.push(
      buildBufferedSample(
        {
          t,
          x: newest.x - ux * newest.speedWorld * dtBack,
          y: Math.max(6, newest.y - newest.vy * dtBack),
          z: newest.z - uz * newest.speedWorld * dtBack,
          heading: newest.heading,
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
}

/**
 * Ingest a discrete ADS-B sample into the per-aircraft jitter buffer.
 * Duplicate unchanged frames (re-read at 60 Hz between 1 Hz ticks) are ignored so
 * interval/jitter EWMA and spline knot timestamps remain strictly accurate.
 */
export function ingestContinuousSample(
  tr: ContinuousTrackState,
  sample: {
    t: number;
    x: number;
    y: number;
    z: number;
    heading: number;
    gsKt: number;
    vertRateFpm: number;
    lifecycle: number;
  },
  horizMetres: number = RS_HORIZ_METRES,
): boolean {
  tr.targetLifecycle = sample.lifecycle;
  const prev = tr.buffer[tr.buffer.length - 1];
  if (!prev) {
    Object.assign(tr, createContinuousTrack(sample, horizMetres));
    return true;
  }

  const posDelta = Math.hypot(sample.x - prev.x, sample.z - prev.z, sample.y - prev.y);
  const hdgDelta = Math.abs(unwrapHeadingDeg(prev.heading, sample.heading) - prev.heading);
  const arrivalElapsed = sample.t - prev.t;

  // Ignore identical repeated frames from the 60 Hz slot buffer while telemetry hasn't updated.
  if (posDelta < 1e-4 && hdgDelta < 0.05) {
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

  // Kinematic knot re-timing: place the new sample at prev.t + d/v (reported airspeed)
  // so arrival jitter stretches the adaptive playout delay EWMA, not Hermite chord speed.
  // Stronger drift correction (35% arrival) keeps the media timeline anchored to wall clock
  // so playoutT = nowT - delay stays inside the buffer under typical ADS-B jitter.
  const provisionalSpeed = gsKtToWorldSpeed(sample.gsKt, horizMetres);
  let kinematicDt = arrivalElapsed;
  if (provisionalSpeed > 0.05 && posDelta > 0.05) {
    kinematicDt = posDelta / provisionalSpeed;
  }
  // Clamp kinematic dt so a GPS glitch can't collapse or explode the media timeline.
  kinematicDt = Math.max(arrivalElapsed * 0.55, Math.min(arrivalElapsed * 1.65, kinematicDt));
  const blendedDt = Math.max(0.18, Math.min(12.0, kinematicDt * 0.65 + arrivalElapsed * 0.35));
  const retimedSample = { ...sample, t: prev.t + blendedDt };
  const next = buildBufferedSample(retimedSample, horizMetres);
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

  // Update inter-arrival interval & RFC 3550-style jitter EWMA from *arrival* spacing
  // (the playout delay should track packet jitter, not the retimed knot spacing).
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
  tr.targetDelayS = computeTargetPlayoutDelay(
    tr.configuredTargetDelayS,
    tr.ewmaIntervalS,
    tr.ewmaJitterS,
  );

  // Update smoothed turn rate for bank visualization & bounded dead-reckoning tail.
  const hUnwrapped = unwrapHeadingDeg(prev.heading, next.heading);
  const rawTurn = (hUnwrapped - prev.heading) / Math.max(0.15, elapsed);
  const clampedTurn = Math.max(-MAX_TURN_RATE_DEG_S, Math.min(MAX_TURN_RATE_DEG_S, rawTurn));
  tr.turnRateDegPerS =
    tr.intervalCount > 1 ? tr.turnRateDegPerS * 0.45 + clampedTurn * 0.55 : clampedTurn;

  // Keep last-ingested kinematics as fallback; playout step overwrites with tweened values.
  tr.gsKt = next.gsKt;
  tr.vertRateFpm = next.vertRateFpm;

  tr.buffer.push(next);
  // Retain enough history for BOTH the configured target and the still-active playout clock.
  // When the operator lowers playoutBufferSec, adaptiveDelayS / playoutT slew down slowly —
  // pruning only to the new smaller target would delete the active Hermite bracket.
  const activeDelayS = Math.max(
    tr.configuredTargetDelayS,
    tr.targetDelayS,
    tr.adaptiveDelayS,
    Math.max(0, next.t - tr.playoutT),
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
    // Capacity clamp still refuses to drop the active playout bracket.
    while (tr.buffer.length > BUFFER_CAPACITY && tr.buffer[0]!.t < tr.playoutT - 1.0) {
      tr.buffer.shift();
    }
    if (tr.buffer.length > BUFFER_CAPACITY) {
      tr.buffer.splice(0, tr.buffer.length - BUFFER_CAPACITY);
    }
  }
  return true;
}

/**
 * Compute airspeed-matched Hermite endpoint velocity for interval `[s0, s1]`.
 * Uses reported airspeed (`speedWorld` along heading) directly, softly velocity-matched against
 * chord speed so spline curves never overshoot or develop speed valleys when feed scale differs.
 */
function matchedEndpointVelocity(
  s: BufferedTelemetrySample,
  chordSpeed: number,
  chordVy: number,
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
  const [ux, uz] = headingToUnitXZ(s.heading);
  const vy =
    Math.abs(s.vy) > 0.01 && Math.abs(chordVy) > 0.01
      ? s.vy * 0.6 + chordVy * 0.4
      : Math.abs(chordVy) > 0.01
        ? chordVy
        : s.vy;
  return [ux * speed, vy, uz * speed];
}

function evalHermiteInterval(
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

  const chordSpeed = Math.hypot(s1.x - s0.x, s1.z - s0.z) / h;
  const chordVy = (s1.y - s0.y) / h;

  const [v0x, v0y, v0z] = matchedEndpointVelocity(s0, chordSpeed, chordVy);
  const [v1x, v1y, v1z] = matchedEndpointVelocity(s1, chordSpeed, chordVy);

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

  const h1Unwrapped = unwrapHeadingDeg(s0.heading, s1.heading);
  const turnRateDegS = Math.max(
    -MAX_TURN_RATE_DEG_S,
    Math.min(MAX_TURN_RATE_DEG_S, (h1Unwrapped - s0.heading) / h),
  );
  const interpHdg = normalizeHeadingDeg(s0.heading + (h1Unwrapped - s0.heading) * u);
  const horizSpeed = Math.hypot(vx, vz);
  const tangentHdg =
    horizSpeed > 0.12 ? normalizeHeadingDeg((Math.atan2(vx, -vz) * 180) / Math.PI) : interpHdg;
  // Gate tangent blend so Hermite cusps / velocity reversals cannot snap the nose 180°.
  const heading = blendTrackAndTangentHeading(interpHdg, tangentHdg, horizSpeed);

  const lifecycle = s0.lifecycle + (s1.lifecycle - s0.lifecycle) * u;
  const gsKt = s0.gsKt + (s1.gsKt - s0.gsKt) * u;
  const vertRateFpm = s0.vertRateFpm + (s1.vertRateFpm - s0.vertRateFpm) * u;
  return { x, y, z, vx, vy, vz, heading, turnRateDegS, lifecycle, gsKt, vertRateFpm };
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
    y: Math.max(6, anchor.y + vy * dt),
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
  const safeDt = Math.max(0, Math.min(0.2, Number.isFinite(dt) ? dt : 1 / 60));
  if (opts?.targetDelayS != null) {
    tr.configuredTargetDelayS = clampPlayoutBufferS(opts.targetDelayS);
    tr.targetDelayS = computeTargetPlayoutDelay(
      tr.configuredTargetDelayS,
      tr.ewmaIntervalS,
      tr.ewmaJitterS,
    );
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

  // Grow/shrink delay in lockstep with the playout clock (Codex P2):
  //   playoutAdvance = dt − delayDelta  ⇒  adaptiveDelayS === nowT − playoutT always.
  // Expand rate ≤ 1 so playout never runs backwards; during ramp-in aircraft still
  // crawl (~0.5×) instead of freezing while the 30s window fills.
  const spanCap = spanAvailable * 0.95;
  const desiredDelay = buf.length >= 2 ? Math.min(tr.targetDelayS, spanCap) : 0;
  const actualDelay = Math.max(0, nowT - tr.playoutT);
  let delayDelta = 0;
  if (desiredDelay > actualDelay) {
    // "Filling" means still chasing the *current* span-capped desired — not the eventual
    // 30s target. Seeded tracks already at spanCap must cruise at full rate (not 0.5×).
    const filling = actualDelay < desiredDelay * 0.92;
    const expandRate = Math.min(
      1,
      filling ? DELAY_RAMP_EXPAND_SLEW_PER_S : DELAY_EXPAND_SLEW_PER_S,
    );
    delayDelta = Math.min(desiredDelay - actualDelay, expandRate * safeDt);
  } else if (desiredDelay < actualDelay) {
    delayDelta = -Math.min(actualDelay - desiredDelay, DELAY_SHRINK_SLEW_PER_S * safeDt);
  }
  const playoutAdvance = Math.max(0, safeDt - delayDelta);
  tr.playoutT += playoutAdvance;
  tr.adaptiveDelayS = Math.max(0, nowT - tr.playoutT);

  const prevMode = tr.playoutMode;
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

  if (buf.length === 1) {
    tr.playoutMode = "warmup";
    base = evalCircularDeadReckon(newest, tr.turnRateDegPerS, Math.max(0, tr.playoutT - newest.t));
  } else if (tr.playoutT <= oldest.t) {
    tr.playoutMode = "interpolating";
    base = evalHermiteInterval(buf[0]!, buf[1]!, oldest.t);
  } else if (tr.playoutT <= newest.t) {
    tr.playoutMode = "interpolating";
    // Locate bracketing interval [buf[i], buf[i+1]]
    let idx = buf.length - 2;
    for (let i = buf.length - 2; i >= 0; i--) {
      if (buf[i]!.t <= tr.playoutT) {
        idx = i;
        break;
      }
    }
    base = evalHermiteInterval(buf[idx]!, buf[idx + 1]!, tr.playoutT);
  } else {
    tr.playoutMode = "dead-reckoning";
    base = evalCircularDeadReckon(newest, tr.turnRateDegPerS, tr.playoutT - newest.t);
  }

  // On any mode transition (e.g., warmup -> interpolating, or dead-reckoning -> interpolating
  // when a late packet arrives), compare against the constant-velocity predicted continuation
  // (`prevRendered + prevV * dt`) so true discontinuities blend smoothly without canceling `v * dt`.
  // Absorb predicted→base discontinuities into residual (cap magnitude so huge teleports
  // still hard-reset via ingest). Previously jumps ≥120 snapped with no blend.
  if (tr.hasLastBase) {
    const predX = tr.lastBaseX + tr.residualX + tr.vx * safeDt;
    const predY = tr.lastBaseY + tr.residualY + tr.vy * safeDt;
    const predZ = tr.lastBaseZ + tr.residualZ + tr.vz * safeDt;
    const jumpX = predX - base.x;
    const jumpY = predY - base.y;
    const jumpZ = predZ - base.z;
    const jump = Math.hypot(jumpX, jumpY, jumpZ);
    const shouldBlend = prevMode !== tr.playoutMode || jump > 2.5;
    if (shouldBlend && jump < 280) {
      const scale = jump > 160 ? 160 / jump : 1;
      tr.residualX = jumpX * scale;
      tr.residualY = jumpY * scale;
      tr.residualZ = jumpZ * scale;
    }
  }
  tr.lastBaseX = base.x;
  tr.lastBaseY = base.y;
  tr.lastBaseZ = base.z;
  tr.hasLastBase = true;

  // Exponentially decay any residual transition offset smoothly toward zero
  const decay = Math.exp(-safeDt / RESIDUAL_DECAY_TAU_S);
  tr.residualX *= decay;
  tr.residualY *= decay;
  tr.residualZ *= decay;
  if (Math.abs(tr.residualX) < 1e-4) tr.residualX = 0;
  if (Math.abs(tr.residualY) < 1e-4) tr.residualY = 0;
  if (Math.abs(tr.residualZ) < 1e-4) tr.residualZ = 0;

  tr.x = base.x + tr.residualX;
  tr.y = Math.max(6, base.y + tr.residualY);
  tr.z = base.z + tr.residualZ;
  tr.vx = base.vx;
  tr.vy = base.vy;
  tr.vz = base.vz;
  // Same playout timeline for telemetry labels / HUD as airframe + camera consume.
  tr.gsKt = base.gsKt;
  tr.vertRateFpm = base.vertRateFpm;

  // Smooth attitude (heading, pitch, realistic turn bank) with longer taus so
  // discrete ADS-B heading/vert-rate steps never twitch the airframe or follow-cam.
  const hUnwrapped = unwrapHeadingDeg(tr.heading, base.heading);
  const hBlend = safeDt > 0 ? 1 - Math.exp(-safeDt / 0.38) : 1;
  tr.heading = normalizeHeadingDeg(tr.heading + (hUnwrapped - tr.heading) * hBlend);

  const horizSpeed = Math.hypot(base.vx, base.vz);
  const targetPitch = pitchFromVy(base.vy, horizSpeed);
  const targetRoll = reducedMotion
    ? 0
    : Math.max(-MAX_BANK_DEG, Math.min(MAX_BANK_DEG, base.turnRateDegS * 5.2));

  tr.pitch = dampEase(tr.pitch, targetPitch, safeDt, 0.48);
  tr.roll = dampEase(tr.roll, targetRoll, safeDt, 0.55);
  tr.lifecycle = dampEase(tr.lifecycle, tr.targetLifecycle, safeDt, 0.45);
  tr.lastUpdateT = nowT;

  // Retain the configured ~30s (+margin) window. Only drop samples that are both
  // behind playout and outside the target span — otherwise ramp-in trim collapses
  // available span and caps adaptiveDelay far below the 30s target.
  const oldestAllowed = newest.t - (tr.configuredTargetDelayS + BUFFER_HISTORY_MARGIN_S);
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
  const safeDt = Math.max(0, Math.min(0.25, Number.isFinite(dt) ? dt : 0));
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
      y: Math.max(10, last.y + vy * lead),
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

function pitchFromVertRate(vertRateFpm: number): number {
  const deg = (vertRateFpm / 2200) * 11;
  return Math.max(-12, Math.min(14, deg));
}
