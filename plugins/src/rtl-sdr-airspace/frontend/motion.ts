/** Delayed sample interpolation for calm ADS-B motion (≈2 s behind live). */

export type MotionSample = {
  t: number;
  x: number;
  y: number;
  z: number;
  heading: number;
  vertRate: number;
  lifecycle: number;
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
};

export const DEFAULT_RENDER_DELAY_S = 2.2;
export const MAX_BANK_DEG = 22;
const TWO_PI = Math.PI * 2;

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

function smootherstep(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return x * x * x * (x * (x * 6 - 15) + 10);
}

function catmull1(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

export function pushSample(ring: MotionSample[], sample: MotionSample, maxLen = 24): void {
  ring.push(sample);
  while (ring.length > maxLen) ring.shift();
}

export function sampleDelayedPose(
  ring: MotionSample[],
  now: number,
  delay: number,
  reducedMotion: boolean,
): SmoothedPose | null {
  if (ring.length === 0) return null;
  const targetT = now - (reducedMotion ? delay * 0.35 : delay);
  const newest = ring[ring.length - 1]!;
  const oldest = ring[0]!;

  if (targetT <= oldest.t) {
    return poseFromSample(oldest, ring, 0);
  }
  if (targetT >= newest.t) {
    const dt = Math.max(0.001, newest.t - (ring.length > 1 ? ring[ring.length - 2]!.t : newest.t - 2));
    const vx = ring.length > 1 ? (newest.x - ring[ring.length - 2]!.x) / dt : 0;
    const vy = ring.length > 1 ? (newest.y - ring[ring.length - 2]!.y) / dt : 0;
    const vz = ring.length > 1 ? (newest.z - ring[ring.length - 2]!.z) / dt : 0;
    const extra = targetT - newest.t;
    const damp = Math.exp(-extra / 4.5);
    return {
      x: newest.x + vx * extra * damp,
      y: newest.y + vy * extra * damp,
      z: newest.z + vz * extra * damp,
      heading: newest.heading,
      pitch: pitchFromVy(vy),
      roll: 0,
      lifecycle: newest.lifecycle,
      vx: vx * damp,
      vy: vy * damp,
      vz: vz * damp,
    };
  }

  let i = 0;
  while (i < ring.length - 1 && ring[i + 1]!.t < targetT) i++;
  const s0 = ring[Math.max(0, i - 1)]!;
  const s1 = ring[i]!;
  const s2 = ring[Math.min(ring.length - 1, i + 1)]!;
  const s3 = ring[Math.min(ring.length - 1, i + 2)]!;
  const segDt = Math.max(0.001, s2.t - s1.t);
  const u = smootherstep((targetT - s1.t) / segDt);

  const x = catmull1(s0.x, s1.x, s2.x, s3.x, u);
  const y = catmull1(s0.y, s1.y, s2.y, s3.y, u);
  const z = catmull1(s0.z, s1.z, s2.z, s3.z, u);
  const h1 = s1.heading;
  const h2 = unwrapHeadingDeg(s1.heading, s2.heading);
  const heading = lerpHeadingDeg(h1, h2, u);
  const dt = segDt;
  const vx = (s2.x - s1.x) / dt;
  const vy = (s2.y - s1.y) / dt;
  const vz = (s2.z - s1.z) / dt;
  const dHeading = (h2 - h1) / dt;
  const roll = Math.max(-MAX_BANK_DEG, Math.min(MAX_BANK_DEG, dHeading * 0.85));
  const lifecycle = s1.lifecycle + (s2.lifecycle - s1.lifecycle) * u;

  return {
    x,
    y,
    z,
    heading,
    pitch: pitchFromVy(vy),
    roll,
    lifecycle,
    vx,
    vy,
    vz,
  };
}

function pitchFromVy(vy: number): number {
  return Math.max(-12, Math.min(12, vy * 0.04));
}

function poseFromSample(s: MotionSample, ring: MotionSample[], idx: number): SmoothedPose {
  const prev = idx > 0 ? ring[idx - 1]! : s;
  const dt = Math.max(0.001, s.t - prev.t);
  const vy = (s.y - prev.y) / dt;
  return {
    x: s.x,
    y: s.y,
    z: s.z,
    heading: s.heading,
    pitch: pitchFromVy(vy),
    roll: 0,
    lifecycle: s.lifecycle,
    vx: (s.x - prev.x) / dt,
    vy,
    vz: (s.z - prev.z) / dt,
  };
}

/** Critically damped ease toward a scalar target (opacity, scale). */
export function dampEase(current: number, target: number, dt: number, tau: number): number {
  const a = 1 - Math.exp(-dt / Math.max(0.001, tau));
  return current + (target - current) * a;
}