/**
 * Engine exhaust plume + high-altitude contrail sizing / fade helpers for rtl-sdr-airspace.
 *
 * Pure math only — rendering (soft sprites / ribbons) lives in the host scenery / aircraft mesh.
 * Authored against the procedural jet nacelle exit radius and the shared 62.5 m / world-unit scale.
 */

import { RS_FT_TO_METRES, RS_METRES_PER_WORLD_UNIT } from "./rtl-sdr-airspace-geo";

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Jet mesh bypass exhaust exit outer radius (see `buildJetMesh` CylinderGeometry). */
export const EXHAUST_NACELLE_EXIT_RADIUS_MESH = 0.142;

/** Plume radius at the nozzle as a fraction of nacelle exit — small vs the cowling. */
export const EXHAUST_PLUME_EXIT_RADIUS_FRAC = 0.62;

/** Soft expansion of plume radius from nozzle → tip (still ≪ airframe). */
export const EXHAUST_PLUME_TIP_EXPAND = 1.35;

/** Plume length in nacelle-exit diameters (short jet wash, not a contrail). */
export const EXHAUST_PLUME_LENGTH_DIAMETERS = 3.2;

/** Soft sprite count along one engine plume (cheap with dozens of aircraft). */
export const EXHAUST_PLUME_SPRITES = 4;

/** Peak additive / alpha opacity at the nozzle. */
export const EXHAUST_PLUME_PEAK_OPACITY = 0.22;

/** Subtle heat-shimmer amplitude as a fraction of plume sprite scale (calm, non-twitchy). */
export const EXHAUST_HEAT_SHIMMER_FRAC = 0.035;

/** Heat-shimmer frequency in Hz. */
export const EXHAUST_HEAT_SHIMMER_HZ = 0.28;

/** Contrails only above ~8000 m cruise altitude. */
export const CONTRAIL_MIN_ALT_M = 8000;

/** Soft altitude blend band (metres) above {@link CONTRAIL_MIN_ALT_M}. */
export const CONTRAIL_ALT_BLEND_M = 1500;

/** Half-width at formation in metres (thin white stream). */
export const CONTRAIL_HALF_WIDTH_EXIT_M = 2.0;

/** Half-width far down-trail in metres (widens slowly with age). */
export const CONTRAIL_HALF_WIDTH_FAR_M = 16;

/** Peak contrail vertex opacity (soft white ribbon). */
export const CONTRAIL_PEAK_OPACITY = 0.34;

/** Reference aircraft world-scale (A320-class) used as a mild size cue for trail width. */
export const CONTRAIL_REF_AIRCRAFT_SCALE = 0.12;

/** Feet threshold matching {@link CONTRAIL_MIN_ALT_M}. */
export const CONTRAIL_MIN_ALT_FT = CONTRAIL_MIN_ALT_M / RS_FT_TO_METRES;

/** Normalised station along a plume: 0 at nozzle → 1 at tip. */
export function exhaustPlumeAlongT(
  spriteIndex: number,
  spriteCount: number = EXHAUST_PLUME_SPRITES,
): number {
  const n = Math.max(2, Math.floor(Number.isFinite(spriteCount) ? spriteCount : EXHAUST_PLUME_SPRITES));
  const i = Math.max(0, Math.min(n - 1, Math.floor(Number.isFinite(spriteIndex) ? spriteIndex : 0)));
  return i / (n - 1);
}

/** Mesh-unit plume radius at station `along01` (soft expand, still small vs nacelle). */
export function exhaustPlumeRadiusMesh(along01: number): number {
  const t = clamp01(along01);
  const exitR = EXHAUST_NACELLE_EXIT_RADIUS_MESH * EXHAUST_PLUME_EXIT_RADIUS_FRAC;
  const expand = 1 + (EXHAUST_PLUME_TIP_EXPAND - 1) * Math.pow(t, 0.75);
  return exitR * expand;
}

/** Soft fade of plume opacity with distance behind the engine. */
export function exhaustPlumeOpacity(along01: number, aircraftOpacity: number = 1): number {
  const t = clamp01(along01);
  const fall = Math.pow(1 - t, 1.7);
  return EXHAUST_PLUME_PEAK_OPACITY * fall * clamp01(aircraftOpacity);
}

/** Mesh-unit distance behind the nozzle along local −X for station `along01`. */
export function exhaustPlumeOffsetMesh(along01: number): number {
  const t = clamp01(along01);
  const diameter = EXHAUST_NACELLE_EXIT_RADIUS_MESH * 2;
  return t * diameter * EXHAUST_PLUME_LENGTH_DIAMETERS;
}

/**
 * Calm heat-shimmer scale multiplier near 1.
 * Amplitude is tiny so close follow-cam never twitches.
 */
export function exhaustHeatShimmerScale(timeS: number, phase: number = 0): number {
  const t = Number.isFinite(timeS) ? timeS : 0;
  const p = Number.isFinite(phase) ? phase : 0;
  const w = Math.sin(t * Math.PI * 2 * EXHAUST_HEAT_SHIMMER_HZ + p);
  return 1 + EXHAUST_HEAT_SHIMMER_FRAC * w;
}

/**
 * 0 below cruise condensation altitude, ramps to 1 over {@link CONTRAIL_ALT_BLEND_M}.
 * `altFt` is geometric / barometric altitude in feet (same as ADS-B pack slots).
 */
export function contrailAltitudeFactor(altFt: number): number {
  const ft = Number.isFinite(altFt) ? altFt : 0;
  const altM = Math.max(0, ft) * RS_FT_TO_METRES;
  if (altM <= CONTRAIL_MIN_ALT_M) return 0;
  return clamp01((altM - CONTRAIL_MIN_ALT_M) / CONTRAIL_ALT_BLEND_M);
}

/**
 * Contrail half-width in world units.
 * `age01`: 0 = fresh at the engines, 1 = oldest / farthest behind (widens slowly).
 */
export function contrailHalfWidthWu(
  age01: number,
  aircraftScale: number,
  altFactor: number,
  metresPerWorldUnit: number = RS_METRES_PER_WORLD_UNIT,
): number {
  const a = clamp01(altFactor);
  if (a <= 1e-6) return 0;
  const t = clamp01(age01);
  // Smoothstep widen with age — never a hard box edge via width alone.
  const widen = t * t * (3 - 2 * t);
  const halfM =
    CONTRAIL_HALF_WIDTH_EXIT_M + (CONTRAIL_HALF_WIDTH_FAR_M - CONTRAIL_HALF_WIDTH_EXIT_M) * widen;
  const s = Number.isFinite(aircraftScale) ? Math.max(1e-4, aircraftScale) : CONTRAIL_REF_AIRCRAFT_SCALE;
  const sizeCue = 0.85 + 0.15 * Math.min(2.2, Math.max(0.55, s / CONTRAIL_REF_AIRCRAFT_SCALE));
  const mpu = Math.max(1e-3, Number.isFinite(metresPerWorldUnit) ? metresPerWorldUnit : RS_METRES_PER_WORLD_UNIT);
  return (halfM / mpu) * sizeCue * a;
}

/**
 * Soft white contrail alpha.
 * `age01`: 0 = at engines (freshest), 1 = far / faded.
 */
export function contrailAlpha(
  age01: number,
  aircraftOpacity: number,
  altFactor: number,
  dayScale: number = 1,
): number {
  const a = clamp01(altFactor);
  if (a <= 1e-6) return 0;
  const t = clamp01(age01);
  // Dense near formation, fade slowly with age; soft tip so the far end never pops.
  const body = Math.pow(1 - t, 1.15);
  const tip = t > 0.92 ? (1 - t) / 0.08 : 1;
  const day = clamp01(Number.isFinite(dayScale) ? dayScale : 1);
  return CONTRAIL_PEAK_OPACITY * body * tip * clamp01(aircraftOpacity) * a * (0.55 + 0.45 * day);
}
