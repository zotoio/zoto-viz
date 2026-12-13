/**
 * Per-aircraft timestamped telemetry jitter buffer with adaptive playout delay
 * and airspeed-matched cubic Hermite spline interpolation + dead-reckoning tail.
 *
 * Works like a real-time WebRTC / NetEQ playout buffer:
 *  - Buffers distinct incoming ADS-B / virtual web ADS-B fixes per aircraft with timestamps
 *    and true airspeed/groundspeed + heading + vertical-rate velocity vectors.
 *  - Dynamically estimates each feed's sample interval and jitter via EWMA and slews
 *    `adaptiveDelayS` smoothly (`playoutTime = now - adaptiveDelayS`) with zero rubber-banding.
 *  - Evaluates velocity-matched cubic Hermite splines across buffered intervals using reported
 *    airspeed (knots -> world units/sec), falling back seamlessly to constant-airspeed circular-arc
 *    dead-reckoning when a packet arrives slightly late, with residual-offset blending on recovery.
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
  intervalMs: number;
  jitterMs: number;
  bufferedSamples: number;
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
  avgIntervalMs: number;
  avgJitterMs: number;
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
  playoutMode?: PlayoutMode;
  adaptiveDelayMs?: number;
};

export type ContinuousTrackState = {
  /** Ring buffer of distinct timestamped telemetry samples sorted ascending by `t`. */
  buffer: BufferedTelemetrySample[];
  /** EWMA estimate of inter-arrival sample interval (seconds). */
  ewmaIntervalS: number;
  /** EWMA estimate of inter-arrival jitter |dt - interval| (seconds). */
  ewmaJitterS: number;
  /** Target adaptive playout delay derived from interval + jitter margin (seconds). */
  targetDelayS: number;
  /** Slowly-slewing active playout delay (seconds). */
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

export const DEFAULT_RENDER_DELAY_S = 1.4;
export const MIN_PLAYOUT_DELAY_S = 0.65;
export const MAX_PLAYOUT_DELAY_S = 8.0;
export const MAX_EXTRAPOLATION_S = 6.0;
export const MAX_BANK_DEG = 22;

const BUFFER_CAPACITY = 32;
const TWO_PI = Math.PI * 2;
const KNOTS_TO_MPS = 0.514444;
const MAX_TURN_RATE_DEG_S = 3.6;
const INTERVAL_EWMA_ALPHA = 0.22;
const JITTER_EWMA_ALPHA = 0.2;
const DELAY_EXPAND_SLEW_PER_S = 0.14;
const DELAY_SHRINK_SLEW_PER_S = 0.06;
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

function computeTargetPlayoutDelay(intervalS: number, jitterS: number): number {
  // Hold slightly over one full sample interval + 2.5× jitter margin + small processing cushion
  // so normal rendering continuously interpolates inside the buffer instead of chasing packets.
  const raw = intervalS * 1.18 + jitterS * 2.5 + 0.14;
  return Math.max(MIN_PLAYOUT_DELAY_S, Math.min(MAX_PLAYOUT_DELAY_S, raw));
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

/** Create a per-aircraft timestamped telemetry jitter buffer initialized with the first fix. */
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
): ContinuousTrackState {
  const first = buildBufferedSample(sample, horizMetres);
  const initInterval = 1.0;
  const initJitter = 0.04;
  const targetDelayS = computeTargetPlayoutDelay(initInterval, initJitter);
  return {
    buffer: [first],
    ewmaIntervalS: initInterval,
    ewmaJitterS: initJitter,
    targetDelayS,
    // Start at zero effective lag on sample #1 and slew smoothly upward as samples #2+ arrive
    // so new aircraft glide smoothly immediately without freezing during initial buffer fill.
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
  tr.targetDelayS = computeTargetPlayoutDelay(tr.ewmaIntervalS, tr.ewmaJitterS);

  // Update smoothed turn rate for bank visualization & bounded dead-reckoning tail.
  const hUnwrapped = unwrapHeadingDeg(prev.heading, next.heading);
  const rawTurn = (hUnwrapped - prev.heading) / Math.max(0.15, elapsed);
  const clampedTurn = Math.max(-MAX_TURN_RATE_DEG_S, Math.min(MAX_TURN_RATE_DEG_S, rawTurn));
  tr.turnRateDegPerS =
    tr.intervalCount > 1 ? tr.turnRateDegPerS * 0.45 + clampedTurn * 0.55 : clampedTurn;

  tr.gsKt = next.gsKt;
  tr.vertRateFpm = next.vertRateFpm;

  tr.buffer.push(next);
  if (tr.buffer.length > BUFFER_CAPACITY) {
    tr.buffer.splice(0, tr.buffer.length - BUFFER_CAPACITY);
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
  return { x, y, z, vx, vy, vz, heading, turnRateDegS, lifecycle };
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
  };
}

/**
 * Advance the per-aircraft adaptive-delay jitter buffer by one animation frame (`dt`).
 * Slews playout delay gently so `playoutT` stays strictly monotonic with zero rubber-banding,
 * interpolates Hermite splines when buffered, and dead-reckons cleanly on late packets.
 */
export function stepContinuousTrack(
  tr: ContinuousTrackState,
  nowT: number,
  dt: number,
  reducedMotion: boolean,
): SmoothedPose {
  const safeDt = Math.max(0, Math.min(0.2, Number.isFinite(dt) ? dt : 1 / 60));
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
      playoutMode: "warmup",
      adaptiveDelayMs: Math.round(tr.adaptiveDelayS * 1000),
    };
  }

  const newest = buf[buf.length - 1]!;
  const oldest = buf[0]!;

  // Smoothly slew adaptiveDelayS toward targetDelayS ONLY once we have >= 2 buffered samples
  // (or gently ramp up during warmup so we transition into full buffered playout without freezing).
  if (buf.length >= 2) {
    const spanAvailable = Math.max(0, newest.t - oldest.t);
    // Cap delay by buffer span so a collapsing buffer can shrink delay (avoids chronic DR).
    const desiredDelay = Math.min(
      tr.targetDelayS,
      Math.max(MIN_PLAYOUT_DELAY_S, spanAvailable * 0.95),
    );
    const delta = desiredDelay - tr.adaptiveDelayS;
    if (delta > 0) {
      tr.adaptiveDelayS = Math.min(desiredDelay, tr.adaptiveDelayS + DELAY_EXPAND_SLEW_PER_S * safeDt);
    } else if (delta < 0) {
      tr.adaptiveDelayS = Math.max(desiredDelay, tr.adaptiveDelayS - DELAY_SHRINK_SLEW_PER_S * safeDt);
    }
  } else {
    tr.adaptiveDelayS = 0;
  }

  // Advance playout clock monotonically (never runs backwards even while adaptiveDelayS expands)
  const targetPlayoutT = nowT - tr.adaptiveDelayS;
  if (targetPlayoutT >= tr.playoutT) {
    tr.playoutT = targetPlayoutT;
  } else {
    // Clamp minimum playout clock progress gently to 0.85× real time if delay is growing
    tr.playoutT = Math.max(tr.playoutT + safeDt * 0.85, targetPlayoutT);
  }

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

  // Trim old samples strictly behind playoutT (keeping 2 trailing knots for stability)
  while (buf.length > 4 && buf[2]!.t < tr.playoutT - 1.0) {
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
    playoutMode: tr.playoutMode,
    adaptiveDelayMs: Math.round(tr.adaptiveDelayS * 1000),
  };
}

/** Read diagnostic jitter-buffer telemetry for one tracked aircraft. */
export function getTrackTelemetry(tr: ContinuousTrackState): TrackTelemetry {
  const newest = tr.buffer[tr.buffer.length - 1];
  const headroomS = newest ? newest.t - tr.playoutT : 0;
  return {
    adaptiveDelayMs: Math.round(tr.adaptiveDelayS * 1000),
    targetDelayMs: Math.round(tr.targetDelayS * 1000),
    intervalMs: Math.round(tr.ewmaIntervalS * 1000),
    jitterMs: Math.round(tr.ewmaJitterS * 1000),
    bufferedSamples: tr.buffer.length,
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
  let sumInterval = 0;
  let sumJitter = 0;
  let minHeadroom = Infinity;

  for (const tr of tracks) {
    const t = getTrackTelemetry(tr);
    trackedCount += 1;
    if (t.playoutMode === "interpolating") interpolatingCount += 1;
    else if (t.playoutMode === "dead-reckoning") deadReckoningCount += 1;
    else warmupCount += 1;
    sumDelay += t.adaptiveDelayMs;
    if (t.adaptiveDelayMs > maxDelay) maxDelay = t.adaptiveDelayMs;
    sumInterval += t.intervalMs;
    sumJitter += t.jitterMs;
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
      avgIntervalMs: 0,
      avgJitterMs: 0,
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
    avgIntervalMs: Math.round(sumInterval / trackedCount),
    avgJitterMs: Math.round(sumJitter / trackedCount),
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
