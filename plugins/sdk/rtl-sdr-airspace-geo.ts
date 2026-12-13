/** Shared lat/lon ↔ local metres & Earth curvature mapping for rtl-sdr-airspace (pack + host scenery). */

export const RS_HORIZ_METRES = 50_000;
/** Vertical scene metres (alt mapping) → slot float. */
export const RS_VERT_SCENE_METRES = 2_500;
export const RS_WORLD_SPAN = 800;
/** Minimum world Y clearance above terrain relief for aircraft. */
export const RS_ALT_BASE_Y = 22;

/** Mean Earth radius (IUGG / WGS84 spherical mean), metres. */
export const RS_EARTH_MEAN_RADIUS_M = 6_371_000;

/**
 * Curvature exaggeration relative to true Earth. Cap at 1.0 — anything above invents a
 * bowling-ball horizon from aircraft / overview altitudes. Kept as a named constant so a
 * future artistic nudge can be discussed without hunting magic numbers.
 */
export const RS_EARTH_CURVATURE_EXAGGERATION = 1.0;

/** Metres per world unit (50,000 m / 800 u = 62.5 m/u). */
export const RS_METRES_PER_WORLD_UNIT = RS_HORIZ_METRES / RS_WORLD_SPAN;

/** World units per metre (800 u / 50,000 m = 0.016 u/m). */
export const RS_WORLD_UNITS_PER_METRE = RS_WORLD_SPAN / RS_HORIZ_METRES;

/**
 * Effective planetary curvature radius in world units from real Earth radius and the shared
 * metres-per-world-unit scale (`6_371_000 / 62.5 ≈ 101_936`). With exaggeration capped at 1.0
 * the 50 km radar basin drops only ~3.1 wu — almost flat from aircraft altitudes.
 */
export const RS_EARTH_CURV_RADIUS_WORLD =
  RS_EARTH_MEAN_RADIUS_M /
  RS_METRES_PER_WORLD_UNIT /
  Math.max(1e-6, Math.min(1, RS_EARTH_CURVATURE_EXAGGERATION));

/**
 * Parabolic Earth curvature drop in world Y units (`<= 0`) at horizontal world offset `(worldX, worldZ)`
 * from the active receiver origin. Matches the small-angle sphere formula `drop = −r² / (2R)`
 * with `R = RS_EARTH_CURV_RADIUS_WORLD`. Shared by curved satellite Earth rings, radar rings,
 * aircraft altitude heights, drop-lines, ground footprints, and town label stalks.
 */
export function earthCurvatureDropWorld(worldX: number, worldZ: number): number {
  const x = Number.isFinite(worldX) ? worldX : 0;
  const z = Number.isFinite(worldZ) ? worldZ : 0;
  const r2 = x * x + z * z;
  if (r2 <= 0) return 0;
  return -r2 / (2 * RS_EARTH_CURV_RADIUS_WORLD);
}

/** Unit surface normal of the curved Earth at horizontal world offset `(worldX, worldZ)`. */
export function earthCurvatureNormal(worldX: number, worldZ: number): [number, number, number] {
  const x = Number.isFinite(worldX) ? worldX : 0;
  const z = Number.isFinite(worldZ) ? worldZ : 0;
  const nx = x / RS_EARTH_CURV_RADIUS_WORLD;
  const nz = z / RS_EARTH_CURV_RADIUS_WORLD;
  const len = Math.hypot(nx, 1, nz) || 1;
  return [nx / len, 1 / len, nz / len];
}

/**
 * Geometric horizon distance (metres) for an eye height above a sphere of radius `earthRadiusM`.
 * `sqrt(h·(2R + h))` — used to size the far terrain / horizon skirt.
 */
export function geometricHorizonMetres(
  eyeHeightM: number,
  earthRadiusM: number = RS_EARTH_MEAN_RADIUS_M,
): number {
  const h = Math.max(0, Number.isFinite(eyeHeightM) ? eyeHeightM : 0);
  const R = Math.max(1, Number.isFinite(earthRadiusM) ? earthRadiusM : RS_EARTH_MEAN_RADIUS_M);
  return Math.sqrt(h * (2 * R + h));
}

/** World-unit horizon distance for an eye height in metres (default-span metres-per-wu scale). */
export function geometricHorizonWorld(
  eyeHeightM: number,
  earthRadiusM: number = RS_EARTH_MEAN_RADIUS_M,
): number {
  return geometricHorizonMetres(eyeHeightM, earthRadiusM) / RS_METRES_PER_WORLD_UNIT;
}

/** LOD ring identifiers for concentric satellite / DEM terrain. */
export type EarthLodRingId = "near" | "mid" | "far" | "skirt";

export type EarthLodRingSpec = {
  id: EarthLodRingId;
  /** Preferred WebMercator zoom (higher = sharper). */
  targetZoom: number;
  /** Square coverage diameter in metres centred on the receiver. */
  spanM: number;
  /** Hard tile budget (`across²`) — zoom drops if the preferred level would exceed this. */
  maxTiles: number;
  /** Soft documentation floor; {@link pickEarthZoom} may go lower at polar latitudes. */
  minZoom: number;
};

/**
 * Concentric LOD rings: z13 near harbour detail, z11 regional, z9 toward the horizon,
 * plus a low-detail skirt that reaches cruise-altitude geometric horizon (~±600 km).
 */
export const EARTH_LOD_RINGS: Readonly<Record<EarthLodRingId, EarthLodRingSpec>> = {
  near: { id: "near", targetZoom: 13, spanM: 40_000, maxTiles: 121, minZoom: 11 },
  mid: { id: "mid", targetZoom: 11, spanM: 160_000, maxTiles: 121, minZoom: 9 },
  far: { id: "far", targetZoom: 9, spanM: 500_000, maxTiles: 81, minZoom: 7 },
  skirt: { id: "skirt", targetZoom: 6, spanM: 1_200_000, maxTiles: 16, minZoom: 4 },
};

/**
 * Pick the WebMercator zoom for a LOD ring: keep `targetZoom` when it fits `maxTiles`,
 * otherwise fall back to {@link pickEarthZoom}.
 */
export function selectEarthLodZoom(lat: number, ring: EarthLodRingSpec | EarthLodRingId): number {
  const spec = typeof ring === "string" ? EARTH_LOD_RINGS[ring] : ring;
  const mpp = metresPerPixel(lat, spec.targetZoom);
  const tilesAcross = Math.ceil(spec.spanM / (mpp * 256)) + 1;
  if (tilesAcross * tilesAcross <= spec.maxTiles) return spec.targetZoom;
  return pickEarthZoom(lat, spec.spanM, spec.maxTiles, spec.minZoom);
}

/**
 * Map real altitude in feet to vertical scene metres (`0..RS_VERT_SCENE_METRES`).
 * Calibrated for unmistakable vertical height separation across flight levels:
 * - 0 ft       → ~15 m   (~4.8 world u)
 * - 3,200 ft   → ~93 m   (~30 world u, low coastal approach)
 * - 11,500 ft  → ~297 m  (~95 world u, regional climb)
 * - 24,000 ft  → ~603 m  (~193 world u, mid cruise FL240)
 * - 36,000 ft  → ~897 m  (~287 world u, high cruise FL360)
 * - 41,000 ft  → ~972 m  (~311 world u, stays cleanly inside overview frustum)
 */
export function altFtToSceneMetres(altFt: number): number {
  const clamped = Math.max(0, Number.isFinite(altFt) ? altFt : 0);
  const lin = Math.min(clamped, 38_000) * 0.0245;
  const high = clamped > 38_000 ? 135 * (1 - Math.exp(-(clamped - 38_000) / 14_000)) : 0;
  return 15 + lin + high;
}

/** Convert altitude in feet directly to world Y height above local curved terrain surface. */
export function altFtToWorldHeight(altFt: number): number {
  return (altFtToSceneMetres(altFt) / RS_VERT_SCENE_METRES) * RS_WORLD_SPAN;
}

/**
 * Keep horizontal local metres linear out to 1.12× `horizMetres` (no boundary pile-up).
 * Beyond that hard-cap so far traffic still maps onto the outer terrain skirt.
 * Pair with {@link horizRangeOpacity} to fade aircraft between 1.0× and 1.12×.
 */
export function clampHorizRange(xM: number, zM: number, horizMetres: number = RS_HORIZ_METRES): [number, number] {
  const x = Number.isFinite(xM) ? xM : 0;
  const z = Number.isFinite(zM) ? zM : 0;
  const span = Math.max(10_000, Number.isFinite(horizMetres) ? horizMetres : RS_HORIZ_METRES);
  const r = Math.hypot(x, z);
  const cap = span * 1.12;
  if (r <= cap || r < 1e-6) return [x, z];
  const k = cap / r;
  return [x * k, z * k];
}

/** Soft opacity fade for aircraft between 1.0× and 1.12× radar range (world units or metres). */
export function horizRangeOpacity(x: number, z: number, span: number = RS_WORLD_SPAN): number {
  const s = Math.max(1, Number.isFinite(span) ? span : RS_WORLD_SPAN);
  const r = Math.hypot(Number.isFinite(x) ? x : 0, Number.isFinite(z) ? z : 0);
  if (r <= s) return 1;
  if (r >= s * 1.12) return 0;
  return Math.max(0, Math.min(1, 1 - (r - s) / (s * 0.12)));
}

export function llToLocal(
  lat: number,
  lon: number,
  origin: { lat: number; lon: number },
): [number, number, number] {
  const mPerDegLat = 111_320;
  const mPerDegLon = Math.max(1, mPerDegLat * Math.cos((origin.lat * Math.PI) / 180));
  const x = (lon - origin.lon) * mPerDegLon;
  const z = -(lat - origin.lat) * mPerDegLat;
  return [x, 0, z];
}

/** Inverse of `llToLocal`: convert local East (+xM) / South (+zM) metres back to lat/lon. */
export function localToLatLon(
  xM: number,
  zM: number,
  origin: { lat: number; lon: number },
): { lat: number; lon: number } {
  const mPerDegLat = 111_320;
  const mPerDegLon = Math.max(1, mPerDegLat * Math.cos((origin.lat * Math.PI) / 180));
  return {
    lat: origin.lat - zM / mPerDegLat,
    lon: origin.lon + xM / mPerDegLon,
  };
}

export function latLonToTileFrac(lat: number, lon: number, zoom: number): { x: number; y: number; z: number } {
  const z = Math.max(0, Math.min(18, Math.round(zoom)));
  const n = 2 ** z;
  const latC = Math.max(-85.0511, Math.min(85.0511, lat));
  const latR = (latC * Math.PI) / 180;
  const x = ((((lon + 180) / 360) * n) % n + n) % n;
  const y = Math.max(
    0,
    Math.min(n - 1e-6, ((1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2) * n),
  );
  return { x, y, z };
}

export function latLonToTile(lat: number, lon: number, zoom: number): { x: number; y: number; z: number } {
  const f = latLonToTileFrac(lat, lon, zoom);
  return { x: Math.floor(f.x), y: Math.floor(f.y), z: f.z };
}

export function metresPerPixel(lat: number, zoom: number): number {
  return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
}

/**
 * WebMercator tile zoom covering a square span (metres) around origin lat/lon.
 * Returns the highest zoom whose tile count fits `maxTiles`. `minZoom` is retained for
 * call-site documentation / back-compat but is not a hard floor — polar latitudes shrink
 * metres-per-pixel sharply, so the helper will drop as low as zoom 4 to honour the budget.
 */
export function pickEarthZoom(lat: number, spanM: number, maxTiles = 28, minZoom = 8): number {
  void minZoom;
  const floor = 4;
  for (let z = 16; z >= floor; z--) {
    const mpp = metresPerPixel(lat, z);
    const tilesAcross = Math.ceil(spanM / (mpp * 256)) + 1;
    if (tilesAcross * tilesAcross <= maxTiles) return z;
  }
  return floor;
}

export function tilesForSpan(
  lat: number,
  lon: number,
  spanM: number,
  zoom: number,
): Array<{ x: number; y: number; z: number }> {
  const mpp = metresPerPixel(lat, zoom);
  const halfTiles = (spanM / mpp) * 0.5 / 256;
  const center = latLonToTileFrac(lat, lon, zoom);
  const n = 2 ** zoom;
  const minTx = Math.floor(center.x - halfTiles);
  const maxTx = Math.floor(center.x + halfTiles);
  const minTy = Math.max(0, Math.floor(center.y - halfTiles));
  const maxTy = Math.min(n - 1, Math.floor(center.y + halfTiles));
  const out: Array<{ x: number; y: number; z: number }> = [];
  for (let ty = minTy; ty <= maxTy; ty++) {
    for (let tx = minTx; tx <= maxTx; tx++) {
      const x = ((tx % n) + n) % n;
      out.push({ x, y: ty, z: zoom });
    }
  }
  return out;
}

export function terrariumHeightM(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}
