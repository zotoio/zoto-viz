/**
 * Physically believable aircraft model scale for rtl-sdr-airspace.
 *
 * Models are authored in arbitrary mesh units (jet fuselage ≈ 5.1 long, wingspan ≈ 4.76).
 * This module sizes them from real wingspan/length (ICAO type or ADS-B category), converts
 * to world units via the shared metres-per-world-unit scale, then applies a gentle
 * screen-space minimum so distant traffic stays a few pixels without ballooning up close.
 */

import {
  metresToWorldUnits,
  RS_HORIZ_METRES,
  RS_METRES_PER_WORLD_UNIT,
} from "./rtl-sdr-airspace-geo";

export type AircraftSizeSpec = {
  /** Overall length, metres. */
  lengthM: number;
  /** Wingspan, metres. */
  wingspanM: number;
};

/** Procedural jet mesh reference extents (see `buildJetMesh`). */
export const MODEL_JET_LENGTH = 5.1;
export const MODEL_JET_WINGSPAN = 4.76;

/** Procedural regional / turboprop mesh reference extents (see `buildRegionalMesh`). */
export const MODEL_REGIONAL_LENGTH = 4.1;
export const MODEL_REGIONAL_WINGSPAN = 4.16;

/**
 * Minimum projected size of the airframe on screen (pixels). Distant aircraft are boosted
 * just enough to stay at least this tall; the boost fades to 1× as the camera approaches.
 */
export const AIRCRAFT_MIN_SCREEN_PX = 5;

/** Hard cap on perceptual boost relative to true scale (never balloon). */
export const AIRCRAFT_MAX_PERCEPTUAL_BOOST = 12;

/** Default vertical FOV assumed when the live camera FOV is unavailable. */
export const AIRCRAFT_SCALE_DEFAULT_FOV_DEG = 46;

/** Default viewport height for perceptual sizing when the canvas size is unknown. */
export const AIRCRAFT_SCALE_DEFAULT_VIEWPORT_H = 1080;

/** ICAO type designator → real-world dimensions (representative variants). */
export const AIRCRAFT_TYPE_SIZES: Readonly<Record<string, AircraftSizeSpec>> = {
  // Narrowbody
  A318: { lengthM: 31.45, wingspanM: 34.1 },
  A319: { lengthM: 33.84, wingspanM: 35.8 },
  A320: { lengthM: 37.57, wingspanM: 35.8 },
  A20N: { lengthM: 37.57, wingspanM: 35.8 },
  A21N: { lengthM: 44.51, wingspanM: 35.8 },
  A321: { lengthM: 44.51, wingspanM: 35.8 },
  B737: { lengthM: 33.4, wingspanM: 35.79 },
  B738: { lengthM: 39.47, wingspanM: 35.79 },
  B739: { lengthM: 42.11, wingspanM: 35.79 },
  B38M: { lengthM: 39.52, wingspanM: 35.92 },
  B39M: { lengthM: 42.16, wingspanM: 35.92 },
  BCS3: { lengthM: 38.71, wingspanM: 35.1 },
  BCS1: { lengthM: 35.0, wingspanM: 35.1 },
  E190: { lengthM: 36.24, wingspanM: 28.72 },
  E195: { lengthM: 41.5, wingspanM: 28.72 },
  E170: { lengthM: 29.9, wingspanM: 26.0 },
  E175: { lengthM: 31.68, wingspanM: 26.0 },
  // Widebody / heavy
  B744: { lengthM: 70.66, wingspanM: 64.44 },
  B748: { lengthM: 76.25, wingspanM: 68.45 },
  B763: { lengthM: 54.94, wingspanM: 47.57 },
  B764: { lengthM: 61.37, wingspanM: 51.92 },
  B772: { lengthM: 63.73, wingspanM: 60.93 },
  B77W: { lengthM: 73.86, wingspanM: 64.8 },
  B77L: { lengthM: 63.73, wingspanM: 64.8 },
  B788: { lengthM: 56.72, wingspanM: 60.12 },
  B789: { lengthM: 62.81, wingspanM: 60.12 },
  B78X: { lengthM: 68.28, wingspanM: 60.12 },
  A332: { lengthM: 58.82, wingspanM: 60.3 },
  A333: { lengthM: 63.67, wingspanM: 60.3 },
  A339: { lengthM: 63.66, wingspanM: 64.0 },
  A359: { lengthM: 66.8, wingspanM: 64.75 },
  A35K: { lengthM: 73.79, wingspanM: 64.75 },
  A388: { lengthM: 72.72, wingspanM: 79.75 },
  // Regional props / small jets
  SF34: { lengthM: 19.73, wingspanM: 21.44 },
  DH8D: { lengthM: 32.84, wingspanM: 28.42 },
  DH8C: { lengthM: 25.68, wingspanM: 27.43 },
  AT72: { lengthM: 27.17, wingspanM: 27.05 },
  AT45: { lengthM: 22.67, wingspanM: 24.49 },
  E145: { lengthM: 29.87, wingspanM: 20.04 },
  CRJ7: { lengthM: 32.3, wingspanM: 23.2 },
  CRJ9: { lengthM: 36.4, wingspanM: 24.9 },
  C172: { lengthM: 8.28, wingspanM: 11.0 },
  PC12: { lengthM: 14.4, wingspanM: 16.23 },
};

/** Fallback sizes by coarse airframe class when type is unknown. */
export const AIRCRAFT_CLASS_SIZES = {
  /** Narrowbody jet (A320 / B738 class). */
  jet: { lengthM: 38.0, wingspanM: 36.0 } satisfies AircraftSizeSpec,
  /** Widebody / heavy. */
  heavy: { lengthM: 70.0, wingspanM: 65.0 } satisfies AircraftSizeSpec,
  /** Regional turboprop / small jet. */
  regional: { lengthM: 25.0, wingspanM: 25.0 } satisfies AircraftSizeSpec,
  /** Light GA. */
  light: { lengthM: 10.0, wingspanM: 12.0 } satisfies AircraftSizeSpec,
} as const;

const HEAVY_TYPES = new Set([
  "B744",
  "B748",
  "B763",
  "B764",
  "B772",
  "B77W",
  "B77L",
  "B788",
  "B789",
  "B78X",
  "A332",
  "A333",
  "A339",
  "A359",
  "A35K",
  "A388",
]);

const REGIONAL_TYPES = new Set([
  "SF34",
  "DH8D",
  "DH8C",
  "AT72",
  "AT45",
  "E145",
  "CRJ7",
  "CRJ9",
  "C172",
  "PC12",
  "E170",
  "E175",
]);

export function normalizeAircraftType(type: string | null | undefined): string {
  if (!type) return "";
  return String(type).trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4);
}

/**
 * Resolve real-world size from ICAO type designator and/or airframe class slot
 * (`0` = jet, `≥0.5` = regional in the existing livery pack).
 */
export function resolveAircraftSize(
  aircraftType?: string | null,
  airframeClass: number = 0,
): AircraftSizeSpec {
  const key = normalizeAircraftType(aircraftType);
  if (key && AIRCRAFT_TYPE_SIZES[key]) return AIRCRAFT_TYPE_SIZES[key]!;
  if (key && HEAVY_TYPES.has(key)) return AIRCRAFT_CLASS_SIZES.heavy;
  if (key && REGIONAL_TYPES.has(key)) return AIRCRAFT_CLASS_SIZES.regional;
  if (airframeClass >= 0.5) return AIRCRAFT_CLASS_SIZES.regional;
  return AIRCRAFT_CLASS_SIZES.jet;
}

export function modelRefForAirframe(airframeClass: number): { length: number; wingspan: number } {
  if (airframeClass >= 0.5) {
    return { length: MODEL_REGIONAL_LENGTH, wingspan: MODEL_REGIONAL_WINGSPAN };
  }
  return { length: MODEL_JET_LENGTH, wingspan: MODEL_JET_WINGSPAN };
}

/**
 * Uniform mesh scale so the procedural model's wingspan matches real metres in world units.
 * Near the camera this is the true physical scale (no exaggeration).
 */
export function trueAircraftWorldScale(
  size: AircraftSizeSpec,
  modelWingspan: number = MODEL_JET_WINGSPAN,
  horizMetres: number = RS_HORIZ_METRES,
): number {
  const spanM = Math.max(1, Number.isFinite(size.wingspanM) ? size.wingspanM : 36);
  const modelSpan = Math.max(0.1, Number.isFinite(modelWingspan) ? modelWingspan : MODEL_JET_WINGSPAN);
  return metresToWorldUnits(spanM, horizMetres) / modelSpan;
}

/** Convenience: type + airframe → true world scale. */
export function trueScaleForAircraft(
  aircraftType: string | null | undefined,
  airframeClass: number = 0,
  horizMetres: number = RS_HORIZ_METRES,
): number {
  const size = resolveAircraftSize(aircraftType, airframeClass);
  const model = modelRefForAirframe(airframeClass);
  return trueAircraftWorldScale(size, model.wingspan, horizMetres);
}

export type PerceptualScaleOpts = {
  /** Vertical FOV in degrees. */
  fovDeg?: number;
  /** Viewport height in CSS/canvas pixels. */
  viewportHeightPx?: number;
  /** Characteristic model extent (mesh units) used for the pixel projection. */
  modelExtent?: number;
  /** Minimum on-screen size in pixels. */
  minScreenPx?: number;
  /** Max boost vs true scale. */
  maxBoost?: number;
};

/**
 * Projected pixel height of a model at `trueScale` and camera distance `camDist` (world units).
 */
export function projectedModelPixels(
  trueScale: number,
  camDist: number,
  opts: PerceptualScaleOpts = {},
): number {
  const fovDeg = opts.fovDeg ?? AIRCRAFT_SCALE_DEFAULT_FOV_DEG;
  const viewportH = opts.viewportHeightPx ?? AIRCRAFT_SCALE_DEFAULT_VIEWPORT_H;
  const extent = opts.modelExtent ?? MODEL_JET_LENGTH;
  const d = Math.max(1e-3, Number.isFinite(camDist) ? camDist : 1);
  const s = Math.max(0, Number.isFinite(trueScale) ? trueScale : 0);
  const vFov = (Math.max(1, fovDeg) * Math.PI) / 180;
  const half = Math.tan(vFov * 0.5);
  if (!(half > 1e-8) || !(viewportH > 0)) return 0;
  return (s * extent * viewportH) / (2 * d * half);
}

/**
 * Gentle clamped screen-space minimum size.
 *
 * - Close: returns `trueScale` (physically correct).
 * - Far: boosts so the airframe never shrinks below {@link AIRCRAFT_MIN_SCREEN_PX}.
 * - Never exceeds `trueScale * maxBoost` (no ballooning).
 * Labels stay independent of this scale.
 */
export function perceptualAircraftScale(
  trueScale: number,
  camDist: number,
  opts: PerceptualScaleOpts = {},
): number {
  const s0 = Math.max(1e-6, Number.isFinite(trueScale) ? trueScale : 1e-6);
  const minPx = opts.minScreenPx ?? AIRCRAFT_MIN_SCREEN_PX;
  const maxBoost = opts.maxBoost ?? AIRCRAFT_MAX_PERCEPTUAL_BOOST;
  const px = projectedModelPixels(s0, camDist, opts);
  if (!(px > 0) || px >= minPx) return s0;
  const needed = s0 * (minPx / px);
  const capped = Math.min(needed, s0 * maxBoost);
  // Soft approach: never jump above the needed boost; already continuous in camDist.
  return capped;
}

/**
 * Full visual scale for an aircraft at the given camera distance.
 * Drop-in replacement for the old arbitrary `distanceAwareAircraftScale`.
 */
export function distanceAwareAircraftScale(
  camDist: number,
  _rssi: number,
  airframe: number,
  opts?: PerceptualScaleOpts & {
    aircraftType?: string | null;
    horizMetres?: number;
  },
): number {
  const trueScale = trueScaleForAircraft(opts?.aircraftType, airframe, opts?.horizMetres);
  const model = modelRefForAirframe(airframe);
  return perceptualAircraftScale(trueScale, camDist, {
    ...opts,
    modelExtent: model.length,
  });
}

/** Documented default metres-per-world-unit (for tests / HUD). */
export const AIRCRAFT_WORLD_METRES_PER_UNIT = RS_METRES_PER_WORLD_UNIT;
