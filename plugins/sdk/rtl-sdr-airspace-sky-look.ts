/**
 * Pure day/night sky palette + light targets for RTL-SDR Airspace.
 * Driven by solar elevation (deg). Civil twilight ends at −6° — by then the
 * look must be unmistakable night, not lingering golden sunset.
 */

export type Rgb = readonly [number, number, number];

export type SkyDayNightLook = {
  zenith: Rgb;
  horizon: Rgb;
  cloudTint: Rgb;
  skyBright: number;
  sunStrength: number;
  keyColor: Rgb;
  /** Base directional key intensity before moon contribution. */
  keyIntensity: number;
  fillColor: Rgb;
  fillIntensity: number;
  rimColor: Rgb;
  rimIntensity: number;
  hemiSky: Rgb;
  hemiGround: Rgb;
  hemiIntensity: number;
  /** Multiplier applied to moon visibility for moonLight.intensity. */
  moonLightScale: number;
  /** Multiplier for sky moon strength when the moon is above the horizon. */
  moonNightBoost: number;
  isTwilight: boolean;
  isNight: boolean;
};

function clamp01(x: number): number {
  return Math.max(0, Math.min(1, x));
}

/** Hermite smoothstep between edges (works for rising or falling edges). */
export function elevSmoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

const DAY_ZEN: Rgb = [0.06, 0.3, 0.66];
const DAY_HOR: Rgb = [0.58, 0.8, 0.96];
const DAY_CLOUD: Rgb = [0.96, 0.98, 1.0];

const GOLD_ZEN: Rgb = [0.2, 0.22, 0.42];
const GOLD_HOR: Rgb = [0.94, 0.53, 0.31];
const GOLD_CLOUD: Rgb = [0.98, 0.78, 0.62];

const DUSK_ZEN: Rgb = [0.05, 0.07, 0.16];
const DUSK_HOR: Rgb = [0.22, 0.14, 0.2];
const DUSK_CLOUD: Rgb = [0.42, 0.36, 0.48];

const NIGHT_ZEN: Rgb = [0.025, 0.045, 0.11];
const NIGHT_HOR: Rgb = [0.065, 0.095, 0.17];
const NIGHT_CLOUD: Rgb = [0.24, 0.3, 0.42];

const OVERCAST_ZEN: Rgb = [0.32, 0.39, 0.49];
const OVERCAST_HOR: Rgb = [0.56, 0.6, 0.65];
const OVERCAST_CLOUD: Rgb = [0.84, 0.87, 0.91];

/**
 * Resolve the solar elevation the sky / ground / aircraft lights should share.
 * Live mode uses real-time ephemeris; explicit overrides pin the preset elevation.
 */
export function resolveEffectiveSolarElevation(
  weatherOverride: string,
  trueAltitudeDeg: number,
  overrideSolarElevationDeg: number,
): number {
  return weatherOverride === "live" ? trueAltitudeDeg : overrideSolarElevationDeg;
}

/**
 * Clear-sky day→night look from solar elevation alone.
 * Phases (civil twilight end = −6°):
 *   el ≥ +8°     day
 *   +8° → +2°    day → golden sunset approach
 *   +2° → −1°    peak golden sunset
 *   −1° → −6°    deep civil dusk → night
 *   el ≤ −6°     night (deepens slightly through −12°)
 */
export function skyDayNightLook(
  solarElevationDeg: number,
  opts?: { overcast?: boolean; storm?: boolean },
): SkyDayNightLook {
  const el = solarElevationDeg;
  const overcast = Boolean(opts?.overcast);
  const storm = Boolean(opts?.storm);
  const isNight = el <= -6;
  const isTwilight = !isNight && el < 8;

  // Daytime overcast / storm palette (twilight & night keep astronomical colours).
  if (el >= 8 && (overcast || storm)) {
    const bright = storm ? 0.48 : 0.62;
    return {
      zenith: OVERCAST_ZEN,
      horizon: OVERCAST_HOR,
      cloudTint: OVERCAST_CLOUD,
      skyBright: bright,
      sunStrength: Math.min(1.3, 0.32 + Math.max(0, el + 6) / 36),
      keyColor: [1.0, 0.97, 0.91],
      keyIntensity: storm ? 1.35 : 1.5,
      fillColor: [0.64, 0.8, 0.98],
      fillIntensity: 0.72,
      rimColor: [0.86, 0.94, 1.0],
      rimIntensity: 0.56,
      hemiSky: [0.76, 0.88, 1.0],
      hemiGround: [0.26, 0.34, 0.38],
      hemiIntensity: 0.76 + 0.16,
      moonLightScale: 0,
      moonNightBoost: 0.15,
      isTwilight: false,
      isNight: false,
    };
  }

  let zenith: Rgb;
  let horizon: Rgb;
  let cloudTint: Rgb;
  let skyBright: number;
  let keyColor: Rgb;
  let keyIntensity: number;
  let fillColor: Rgb;
  let fillIntensity: number;
  let rimColor: Rgb;
  let rimIntensity: number;
  let hemiSky: Rgb;
  let hemiGround: Rgb;
  let hemiIntensity: number;
  let moonLightScale: number;
  let moonNightBoost: number;

  if (el >= 8) {
    zenith = DAY_ZEN;
    horizon = DAY_HOR;
    cloudTint = DAY_CLOUD;
    skyBright = 0.85;
    keyColor = [1.0, 0.97, 0.91];
    keyIntensity = 2.05;
    fillColor = [0.64, 0.8, 0.98];
    fillIntensity = 0.72;
    rimColor = [0.86, 0.94, 1.0];
    rimIntensity = 0.56;
    hemiSky = [0.76, 0.88, 1.0];
    hemiGround = [0.26, 0.34, 0.38];
    hemiIntensity = 0.76;
    moonLightScale = 0;
    moonNightBoost = 0.15;
  } else if (el >= 2) {
    // Day → golden sunset approach (+8 → +2).
    const t = elevSmoothstep(8, 2, el);
    zenith = lerpRgb(DAY_ZEN, GOLD_ZEN, t);
    horizon = lerpRgb(DAY_HOR, GOLD_HOR, t);
    cloudTint = lerpRgb(DAY_CLOUD, GOLD_CLOUD, t);
    skyBright = lerp(0.85, 0.55, t);
    keyColor = lerpRgb([1.0, 0.97, 0.91], [1.0, 0.78, 0.56], t);
    keyIntensity = lerp(2.05, 1.65, t);
    fillColor = lerpRgb([0.64, 0.8, 0.98], [0.55, 0.64, 0.88], t);
    fillIntensity = lerp(0.72, 0.68, t);
    rimColor = lerpRgb([0.86, 0.94, 1.0], [1.0, 0.82, 0.64], t);
    rimIntensity = lerp(0.56, 0.66, t);
    hemiSky = lerpRgb([0.76, 0.88, 1.0], [0.78, 0.72, 0.88], t);
    hemiGround = lerpRgb([0.26, 0.34, 0.38], [0.24, 0.22, 0.26], t);
    hemiIntensity = lerp(0.76, 0.72, t);
    moonLightScale = lerp(0, 0.2, t);
    moonNightBoost = lerp(0.15, 1, t);
  } else if (el >= -1) {
    // Peak golden window (+2 → −1): hold warmth, begin slight deepen.
    const t = elevSmoothstep(2, -1, el);
    zenith = lerpRgb(GOLD_ZEN, DUSK_ZEN, t * 0.35);
    horizon = lerpRgb(GOLD_HOR, DUSK_HOR, t * 0.25);
    cloudTint = lerpRgb(GOLD_CLOUD, DUSK_CLOUD, t * 0.3);
    skyBright = lerp(0.55, 0.42, t);
    keyColor = lerpRgb([1.0, 0.78, 0.56], [1.0, 0.7, 0.5], t);
    keyIntensity = lerp(1.65, 1.35, t);
    fillColor = [0.55, 0.64, 0.88];
    fillIntensity = lerp(0.68, 0.6, t);
    rimColor = lerpRgb([1.0, 0.82, 0.64], [0.9, 0.7, 0.58], t);
    rimIntensity = lerp(0.66, 0.58, t);
    hemiSky = lerpRgb([0.78, 0.72, 0.88], [0.55, 0.52, 0.72], t);
    hemiGround = lerpRgb([0.24, 0.22, 0.26], [0.18, 0.16, 0.22], t);
    hemiIntensity = lerp(0.72, 0.62, t);
    moonLightScale = lerp(0.2, 0.28, t);
    moonNightBoost = 1;
  } else if (el >= -6) {
    // Deep civil dusk → night (−1 → −6). Golden must be gone by civil end.
    const t = elevSmoothstep(-1, -6, el);
    const fromZen = lerpRgb(GOLD_ZEN, DUSK_ZEN, 0.35);
    const fromHor = lerpRgb(GOLD_HOR, DUSK_HOR, 0.25);
    const fromCloud = lerpRgb(GOLD_CLOUD, DUSK_CLOUD, 0.3);
    zenith = lerpRgb(fromZen, NIGHT_ZEN, t);
    horizon = lerpRgb(fromHor, NIGHT_HOR, t);
    cloudTint = lerpRgb(fromCloud, NIGHT_CLOUD, t);
    skyBright = lerp(0.42, 0.12, t);
    keyColor = lerpRgb([1.0, 0.7, 0.5], [0.76, 0.86, 1.0], t);
    keyIntensity = lerp(1.35, 0.22, t);
    fillColor = lerpRgb([0.55, 0.64, 0.88], [0.38, 0.5, 0.72], t);
    fillIntensity = lerp(0.6, 0.42, t);
    rimColor = lerpRgb([0.9, 0.7, 0.58], [0.62, 0.78, 1.0], t);
    rimIntensity = lerp(0.58, 0.48, t);
    hemiSky = lerpRgb([0.55, 0.52, 0.72], [0.36, 0.48, 0.72], t);
    hemiGround = lerpRgb([0.18, 0.16, 0.22], [0.14, 0.18, 0.26], t);
    hemiIntensity = lerp(0.62, 0.5, t);
    moonLightScale = lerp(0.28, 0.55, t);
    moonNightBoost = 1;
  } else {
    // Night / deep night (el ≤ −6). Slight deepen through −12°.
    const deep = elevSmoothstep(-6, -12, el);
    zenith = NIGHT_ZEN;
    horizon = NIGHT_HOR;
    cloudTint = NIGHT_CLOUD;
    skyBright = lerp(0.12, 0.1, deep);
    keyColor = [0.76, 0.86, 1.0];
    keyIntensity = 0.22;
    fillColor = [0.38, 0.5, 0.72];
    fillIntensity = 0.42;
    rimColor = [0.62, 0.78, 1.0];
    rimIntensity = 0.48;
    hemiSky = [0.36, 0.48, 0.72];
    hemiGround = [0.14, 0.18, 0.26];
    hemiIntensity = 0.5;
    moonLightScale = 0.55;
    moonNightBoost = 1;
  }

  if (storm && el > -6) {
    zenith = [zenith[0] * 0.75, zenith[1] * 0.75, zenith[2] * 0.75];
    horizon = [horizon[0] * 0.82, horizon[1] * 0.82, horizon[2] * 0.82];
  }

  const sunStrength = el > -10 ? Math.min(1.3, 0.32 + Math.max(0, el + 6) / 36) : 0;

  return {
    zenith,
    horizon,
    cloudTint,
    skyBright,
    sunStrength,
    keyColor,
    keyIntensity,
    fillColor,
    fillIntensity,
    rimColor,
    rimIntensity,
    hemiSky,
    hemiGround,
    hemiIntensity,
    moonLightScale,
    moonNightBoost,
    isTwilight,
    isNight,
  };
}

/** True when night-city lights should load / dominate the ground emissive. */
export function nightLightsActive(solarElevationDeg: number): boolean {
  return solarElevationDeg < 2;
}
