/** Shared lat/lon ↔ local metres mapping for rtl-sdr-airspace (pack + host scenery). */

export const RS_HORIZ_METRES = 50_000;
/** Vertical scene metres (alt mapping) → slot float. */
export const RS_VERT_SCENE_METRES = 2_500;
export const RS_WORLD_SPAN = 800;
/** Minimum world Y clearance above terrain relief for aircraft. */
export const RS_ALT_BASE_Y = 22;

/**
 * Map real altitude in feet to vertical scene metres (`0..RS_VERT_SCENE_METRES`).
 * Uses smooth hyperbolic compression so 2,000–25,000 ft traffic separates clearly
 * while high-cruise FL350–FL450 jets stay cleanly inside the overview frustum.
 */
export function altFtToSceneMetres(altFt: number): number {
  const clamped = Math.max(0, Number.isFinite(altFt) ? altFt : 0);
  return 1450 * (clamped / (clamped + 22_000));
}

/**
 * Keep horizontal local metres linear inside 42 km and softly compress distant
 * live ADS-B hits toward the 50 km outer radar ring so tracks stay over terrain.
 */
export function clampHorizRange(xM: number, zM: number): [number, number] {
  const x = Number.isFinite(xM) ? xM : 0;
  const z = Number.isFinite(zM) ? zM : 0;
  const r = Math.hypot(x, z);
  const knee = RS_HORIZ_METRES * 0.84;
  const cap = RS_HORIZ_METRES * 0.99;
  if (r <= knee || r < 1e-6) return [x, z];
  const excess = r - knee;
  const headroom = cap - knee;
  const compressed = knee + headroom * (1 - Math.exp(-excess / (headroom * 2.5)));
  const k = compressed / r;
  return [x * k, z * k];
}

export function llToLocal(
  lat: number,
  lon: number,
  origin: { lat: number; lon: number },
): [number, number, number] {
  const mPerDegLat = 111_320;
  const mPerDegLon = mPerDegLat * Math.cos((origin.lat * Math.PI) / 180);
  const x = (lon - origin.lon) * mPerDegLon;
  const z = -(lat - origin.lat) * mPerDegLat;
  return [x, 0, z];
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

/** WebMercator tile grid covering a square span (metres) around origin lat/lon. */
export function pickEarthZoom(lat: number, spanM: number, maxTiles = 28): number {
  for (let z = 16; z >= 8; z--) {
    const mpp = metresPerPixel(lat, z);
    const tilesAcross = Math.ceil(spanM / (mpp * 256)) + 1;
    if (tilesAcross * tilesAcross <= maxTiles) return z;
  }
  return 8;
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
