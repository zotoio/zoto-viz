/**
 * Soft jet-wash / heat-shimmer / contrail sizing for rtl-sdr-airspace.
 *
 * Sized against the true-scale airframe (62.5 m per world unit at the default
 * 50 km radar span, {@link RS_VERTICAL_SCALE} = 0.85 for altitude). Exhaust
 * plumes are authored in mesh-local units so they stay small relative to the
 * nacelle when the aircraft is scaled; condensation trails are authored in
 * metres and converted to world units.
 */

import {
  RS_FT_TO_METRES,
  RS_HORIZ_METRES,
  altFtToMetres,
  metresToWorldUnits,
} from "./rtl-sdr-airspace-geo";

/** Geometric altitude (metres) below which condensation trails are suppressed. */
export const CONTRAIL_MIN_ALT_M = 8000;

/** Thin white contrail half-width at the fresh (engine) end, metres. */
export const CONTRAIL_CORE_HALF_WIDTH_M = 6;

/** Aged contrail half-width far behind the aircraft, metres (widens slowly). */
export const CONTRAIL_AGED_HALF_WIDTH_M = 28;

/** Peak contrail opacity before aircraft / daylight fades. */
export const CONTRAIL_PEAK_ALPHA = 0.38;

/**
 * Mesh-local nozzle core radius — slightly under the turbofan exit
 * (`CylinderGeometry` rear radius ≈ 0.115) so the wash reads smaller than the nacelle.
 */
export const EXHAUST_NOZZLE_RADIUS_MESH = 0.09;

/** Soft plume length behind the nozzle in mesh units (~ one nacelle). */
export const EXHAUST_PLUME_LENGTH_MESH = 0.48;

/** Soft radial blobs per engine along the plume axis (cheap for dozens of aircraft). */
export const EXHAUST_BLOB_COUNT = 4;

/** Peak jet-wash opacity (soft additive white/warm). */
export const EXHAUST_PEAK_OPACITY = 0.2;

/** Subtle heat-shimmer peak opacity — never a hard sprite. */
export const HEAT_SHIMMER_PEAK_OPACITY = 0.065;

/** Heat shimmer scale in mesh units (barely larger than the nozzle). */
export const HEAT_SHIMMER_SCALE_MESH = 0.2;

/** Re-export for callers that want the geometric conversion without importing geo. */
export { altFtToMetres, RS_FT_TO_METRES };

/**
 * Condensation trails only for high-cruise jets (≈ above 8000 m).
 * Regional turboprops (`airframeClass >= 0.5`) never get persistent contrails.
 */
export function contrailVisible(altFt: number, airframeClass: number = 0): boolean {
  const af = Number.isFinite(airframeClass) ? airframeClass : 0;
  if (af >= 0.5) return false;
  const m = altFtToMetres(Number.isFinite(altFt) ? altFt : 0);
  return m >= CONTRAIL_MIN_ALT_M;
}

/**
 * Contrail half-width in metres.
 * `age01`: 0 = fresh at the engines, 1 = oldest far behind (widens slowly).
 */
export function contrailHalfWidthM(age01: number): number {
  const a = Math.max(0, Math.min(1, Number.isFinite(age01) ? age01 : 0));
  const widen = Math.pow(a, 0.55);
  return (
    CONTRAIL_CORE_HALF_WIDTH_M +
    (CONTRAIL_AGED_HALF_WIDTH_M - CONTRAIL_CORE_HALF_WIDTH_M) * widen
  );
}

/** Contrail half-width in world units at the active radar span. */
export function contrailHalfWidthWu(
  age01: number,
  horizMetres: number = RS_HORIZ_METRES,
): number {
  return metresToWorldUnits(contrailHalfWidthM(age01), horizMetres);
}

/**
 * Soft contrail alpha: brightest near the engines, fading with age.
 * `age01`: 0 = fresh, 1 = oldest.
 */
export function contrailAlpha(
  age01: number,
  aircraftOpacity: number,
  dayScale: number = 1,
): number {
  const a = Math.max(0, Math.min(1, Number.isFinite(age01) ? age01 : 0));
  const op = Math.max(0, Math.min(1, Number.isFinite(aircraftOpacity) ? aircraftOpacity : 0));
  const day = Math.max(0, Math.min(1.5, Number.isFinite(dayScale) ? dayScale : 1));
  // Soft fade with age; tiny ease-in at the fresh tip so the ribbon never hard-cuts at the nozzle.
  const ageFade = Math.pow(1 - a, 1.35);
  const freshEase = a < 0.05 ? Math.max(0.35, a / 0.05) : 1;
  const tipSoft = a > 0.92 ? Math.max(0, (1 - a) / 0.08) : 1;
  return CONTRAIL_PEAK_ALPHA * ageFade * freshEase * tipSoft * op * day;
}

/**
 * Exhaust plume opacity along the wash axis.
 * `along01`: 0 at the nozzle, 1 at the plume tip (tapers and fades).
 */
export function exhaustAlongOpacity(along01: number, aircraftOpacity: number): number {
  const t = Math.max(0, Math.min(1, Number.isFinite(along01) ? along01 : 0));
  const op = Math.max(0, Math.min(1, Number.isFinite(aircraftOpacity) ? aircraftOpacity : 0));
  const taper = Math.pow(1 - t, 1.85);
  return EXHAUST_PEAK_OPACITY * taper * op;
}

/**
 * Soft blob diameter in mesh units along the plume (starts near nozzle, soft swell, then fades).
 */
export function exhaustAlongScaleMesh(along01: number): number {
  const t = Math.max(0, Math.min(1, Number.isFinite(along01) ? along01 : 0));
  const swell = 1 + 0.5 * Math.pow(t, 0.7);
  const fade = Math.pow(1 - t, 0.4);
  return EXHAUST_NOZZLE_RADIUS_MESH * 2.1 * swell * Math.max(0.18, fade);
}

/** Calm heat-shimmer opacity (slow sine, never twitchy). */
export function heatShimmerOpacity(
  aircraftOpacity: number,
  packClock: number,
  phaseOffset: number = 0,
): number {
  const op = Math.max(0, Math.min(1, Number.isFinite(aircraftOpacity) ? aircraftOpacity : 0));
  const t = Number.isFinite(packClock) ? packClock : 0;
  const ph = Number.isFinite(phaseOffset) ? phaseOffset : 0;
  const breathe = 0.88 + 0.12 * Math.sin(t * 1.15 + ph * 6.28);
  return HEAT_SHIMMER_PEAK_OPACITY * breathe * op;
}
