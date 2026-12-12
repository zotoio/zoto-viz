/** Shared lat/lon ↔ local metres mapping for rtl-sdr-airspace (pack + host scenery). */

export const RS_HORIZ_METRES = 50_000;
/** Vertical scene metres (alt mapping) → slot float. */
export const RS_VERT_SCENE_METRES = 2_500;
export const RS_WORLD_SPAN = 800;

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

export function latLonToTile(lat: number, lon: number, zoom: number): { x: number; y: number; z: number } {
  const z = Math.max(0, Math.min(18, Math.round(zoom)));
  const n = 2 ** z;
  const latR = (lat * Math.PI) / 180;
  const x = Math.floor(((lon + 180) / 360) * n);
  const y = Math.floor(((1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2) * n);
  return { x, y, z };
}

export function metresPerPixel(lat: number, zoom: number): number {
  return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
}

/** WebMercator tile grid covering a square span (metres) around origin lat/lon. */
export function pickEarthZoom(lat: number, spanM: number, maxTiles = 28): number {
  for (let z = 16; z >= 8; z--) {
    const mpp = metresPerPixel(lat, z);
    const px = spanM / mpp;
    const rad = Math.ceil(px / 512) + 1;
    const count = (rad * 2 + 1) ** 2;
    if (count <= maxTiles) return z;
  }
  return 8;
}

export function tilesForSpan(lat: number, lon: number, spanM: number, zoom: number): Array<{ x: number; y: number; z: number }> {
  const mpp = metresPerPixel(lat, zoom);
  const halfPx = (spanM / mpp) * 0.5;
  const center = latLonToTile(lat, lon, zoom);
  const radius = Math.ceil(halfPx / 256) + 1;
  const out: Array<{ x: number; y: number; z: number }> = [];
  const n = 2 ** zoom;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const x = (center.x + dx + n) % n;
      const y = Math.max(0, Math.min(n - 1, center.y + dy));
      out.push({ x, y, z: zoom });
    }
  }
  return out;
}

export function terrariumHeightM(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}