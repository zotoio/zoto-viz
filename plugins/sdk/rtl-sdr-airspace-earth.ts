import {
  EARTH_LOD_RINGS,
  latLonToTileFrac,
  metresPerPixel,
  pickEarthZoom,
  RS_HORIZ_METRES,
  RS_WORLD_SPAN,
  selectEarthLodZoom,
  terrariumHeightM,
} from "./rtl-sdr-airspace-geo";

const TILE_SIZE = 256;
/** Crisp inner composite (Sydney Harbour / Botany Bay scale detail). */
const IMAGERY_OUT_SIZE = 2048;
/** Mid / far regional rings stay sharp toward the Blue Mountains / Wollongong coast. */
const RING_IMAGERY_OUT_SIZE = 1536;
const FAR_IMAGERY_OUT_SIZE = 1280;
const ELEVATION_OUT_SIZE = 1024;
const MID_ELEVATION_OUT_SIZE = 768;
/**
 * Tile budgets per LOD ring. Near uses up to 11×11 so harbour detail holds zoom 13;
 * mid uses up to 11×11 for zoom 11; far uses up to 9×9 for zoom 9.
 */
export const RS_EARTH_MAX_TILES_INNER = EARTH_LOD_RINGS.near.maxTiles;
export const RS_EARTH_MAX_TILES = EARTH_LOD_RINGS.mid.maxTiles;
export const RS_EARTH_MAX_TILES_FAR = EARTH_LOD_RINGS.far.maxTiles;

/**
 * Near high-res DEM+satellite disc (~±20 km at zoom 13). Mid (z11) and far (z9) LOD rings
 * continue the basin toward the geometric horizon; the skirt fills any remaining void.
 */
export const RS_EARTH_SPAN_FACTOR = EARTH_LOD_RINGS.near.spanM / RS_HORIZ_METRES;
export const RS_EARTH_SPAN_METRES = EARTH_LOD_RINGS.near.spanM;
/** Mid high-res DEM+satellite ring diameter (~160 km = ±80 km — Blue Mountains / Wollongong). */
export const RS_EARTH_MID_SPAN_METRES = EARTH_LOD_RINGS.mid.spanM;
/** Far satellite ring diameter (~500 km = ±250 km — toward cruise horizon). */
export const RS_EARTH_FAR_SPAN_METRES = EARTH_LOD_RINGS.far.spanM;
/** Outer planetary horizon skirt diameter (~1,200 km = ±600 km around receiver). */
export const RS_EARTH_OUTER_SPAN_METRES = EARTH_LOD_RINGS.skirt.spanM;
export const RS_EARTH_QUANT_DEG = 0.002;

/** Quantized receiver cache key so identical/sub-threshold updates never re-trigger tile loads. */
export function earthGroundReceiverKey(
  lat: number,
  lon: number,
  spanM: number = RS_EARTH_SPAN_METRES,
  quantDeg: number = RS_EARTH_QUANT_DEG,
): string {
  const qLat = Math.round(lat / quantDeg);
  const qLon = Math.round(lon / quantDeg);
  const zoom = selectEarthLodZoom(lat, "near");
  return `${qLat}:${qLon}:z${zoom}:s${Math.round(spanM)}`;
}

export type EarthTileUrlBuilder = (
  kind: "imagery" | "elevation" | "lights",
  z: number,
  x: number,
  y: number,
  lat: number,
  lon: number,
) => string;

/** Prefer the strict terrain-tile proxy for satellite/elevation; lights stay on earth-tile. */
export const defaultEarthTileUrl: EarthTileUrlBuilder = (kind, z, x, y, lat, lon) => {
  const q = `lat=${lat.toFixed(5)}&lon=${lon.toFixed(5)}`;
  if (kind === "lights") {
    return `/api/plugins/rtl-sdr-airspace/earth-tile/lights/${z}/${x}/${y}.png?${q}`;
  }
  const layer = kind === "imagery" ? "satellite" : "elevation";
  return `/api/plugins/rtl-sdr-airspace/terrain-tile/${layer}/${z}/${x}/${y}?${q}`;
};

function drawProceduralTile(
  ctx: CanvasRenderingContext2D,
  kind: "imagery" | "elevation",
  x: number,
  y: number,
  z: number,
): void {
  const size = TILE_SIZE;
  const seed = z * 92821 + x * 68917 + y * 45127;
  const img = ctx.createImageData(size, size);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const u = (i + 0.5) / size;
      const v = (j + 0.5) / size;
      let n = Math.sin((u + x) * 14.3 + seed * 1e-6) * Math.cos((v + y) * 11.7 + seed * 2e-6);
      n += 0.5 * Math.sin((u - v) * 31 + seed * 3e-6);
      n = (n + 1.5) / 3;
      const coast = Math.exp(-((v - 0.72 + 0.08 * Math.sin(u * 8)) ** 2) / 0.018);
      const p = (j * size + i) * 4;
      if (kind === "imagery") {
        const land = 0.22 + 0.18 * n + 0.25 * coast;
        const sea = 0.06 + 0.04 * n;
        const t = coast;
        img.data[p] = (sea * (1 - t) + land * t) * 255 * (0.85 + 0.15 * u);
        img.data[p + 1] = (sea * (1 - t) + land * t * 1.15) * 255 * (0.8 + 0.12 * v);
        img.data[p + 2] = (sea * (1 - t) * 1.35 + land * t * 0.75) * 255;
        img.data[p + 3] = 255;
      } else {
        const h = Math.max(0, (n * 0.45 + coast * 0.35) * 1200);
        const enc = Math.max(0, Math.min(65535, h + 32768));
        img.data[p] = (enc >> 8) & 255;
        img.data[p + 1] = enc & 255;
        img.data[p + 2] = Math.floor((h * 10) % 256);
        img.data[p + 3] = 255;
      }
    }
  }
  ctx.putImageData(img, 0, 0);
}

async function loadTileImage(
  url: string,
  kind: "imagery" | "elevation" | "lights",
  x: number,
  y: number,
  z: number,
  signal?: AbortSignal,
): Promise<HTMLCanvasElement> {
  const canvas = document.createElement("canvas");
  canvas.width = TILE_SIZE;
  canvas.height = TILE_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return canvas;
  }
  try {
    const res = await fetch(url, { signal, credentials: "same-origin" });
    if (!res.ok) throw new Error(String(res.status));
    if (res.status === 204 && kind === "lights") return canvas;
    const blob = await res.blob();
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const bmp = await createImageBitmap(blob);
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
  } catch (err) {
    if (signal?.aborted) throw err;
    if (kind !== "lights") drawProceduralTile(ctx, kind, x, y, z);
  }
  return canvas;
}

export type EarthGroundTextures = {
  imagery: HTMLCanvasElement;
  elevation: HTMLCanvasElement;
  /** Optional mid-regional satellite ring (~160 km diameter, zoom ~11). */
  midImagery?: HTMLCanvasElement;
  /** Optional mid-regional Terrarium elevation for regional 3D relief. */
  midElevation?: HTMLCanvasElement;
  /** Optional far satellite ring (~500 km diameter, zoom ~9). */
  farImagery?: HTMLCanvasElement;
  /** Optional outer planetary curvature skirt (~1,200 km diameter, zoom ~6). */
  outerImagery?: HTMLCanvasElement;
  zoom: number;
  midZoom?: number;
  farZoom?: number;
  skirtZoom?: number;
  lat: number;
  lon: number;
};

type StitchGrid = {
  zoom: number;
  minTx: number;
  maxTx: number;
  minTy: number;
  maxTy: number;
  center: { x: number; y: number; z: number };
  halfPx: number;
};

function planStitchGrid(lat: number, lon: number, spanM: number, zoom: number, maxTiles?: number): StitchGrid {
  const mpp = metresPerPixel(lat, zoom);
  const halfPx = (spanM / mpp) * 0.5;
  let halfTiles = halfPx / TILE_SIZE;
  const center = latLonToTileFrac(lat, lon, zoom);
  const n = 2 ** zoom;
  // Hard cap the planned grid so a bad zoom never allocates huge intermediate canvases.
  if (typeof maxTiles === "number" && maxTiles > 0) {
    const maxAcross = Math.max(1, Math.floor(Math.sqrt(maxTiles)));
    const maxHalf = Math.max(0.5, (maxAcross - 1) / 2);
    halfTiles = Math.min(halfTiles, maxHalf);
  }
  const minTx = Math.floor(center.x - halfTiles);
  const maxTx = Math.floor(center.x + halfTiles);
  const minTy = Math.max(0, Math.floor(center.y - halfTiles));
  const maxTy = Math.min(n - 1, Math.floor(center.y + halfTiles));
  return { zoom, minTx, maxTx, minTy, maxTy, center, halfPx };
}

/**
 * Stitch a receiver-centered imagery-only satellite ring covering `spanM × spanM` metres
 * with a strict bounded tile cap (`maxTiles`, typically 9–49 tiles) for regional & horizon LODs.
 */
export async function stitchEarthImageryRing(
  lat: number,
  lon: number,
  spanM: number,
  opts?: {
    tileUrl?: EarthTileUrlBuilder;
    signal?: AbortSignal;
    zoom?: number;
    maxTiles?: number;
    minZoom?: number;
    outSize?: number;
    kind?: "imagery" | "lights";
  },
): Promise<HTMLCanvasElement> {
  const outSize = opts?.outSize ?? RING_IMAGERY_OUT_SIZE;
  const kind = opts?.kind ?? "imagery";
  const maxTiles = opts?.maxTiles ?? 12;
  const requestedZoom = opts?.zoom ?? pickEarthZoom(lat, spanM, maxTiles, opts?.minZoom ?? 4);
  const zoom = kind === "lights" ? Math.min(8, requestedZoom) : requestedZoom;
  const grid = planStitchGrid(lat, lon, spanM, zoom, maxTiles);
  const n = 2 ** zoom;

  const urlFor = opts?.tileUrl ?? defaultEarthTileUrl;
  const cols = grid.maxTx - grid.minTx + 1;
  const rows = grid.maxTy - grid.minTy + 1;
  const rawW = cols * TILE_SIZE;
  const rawH = rows * TILE_SIZE;

  const rawImagery = document.createElement("canvas");
  rawImagery.width = rawW;
  rawImagery.height = rawH;
  const rictx = rawImagery.getContext("2d");

  const imagery = document.createElement("canvas");
  imagery.width = outSize;
  imagery.height = outSize;
  const ictx = imagery.getContext("2d");
  if (!rictx || !ictx) return imagery;

  const jobs: Array<Promise<void>> = [];
  for (let ty = grid.minTy; ty <= grid.maxTy; ty++) {
    for (let tx = grid.minTx; tx <= grid.maxTx; tx++) {
      const wrappedX = ((tx % n) + n) % n;
      const dx = (tx - grid.minTx) * TILE_SIZE;
      const dy = (ty - grid.minTy) * TILE_SIZE;
      jobs.push(
        loadTileImage(urlFor(kind, zoom, wrappedX, ty, lat, lon), kind, wrappedX, ty, zoom, opts?.signal).then(
          (imgC) => {
            rictx.drawImage(imgC, dx, dy);
          },
        ),
      );
    }
  }
  await Promise.all(jobs);

  const cx = (grid.center.x - grid.minTx) * TILE_SIZE;
  const cy = (grid.center.y - grid.minTy) * TILE_SIZE;
  const srcSpan = Math.max(1, grid.halfPx * 2);
  const sx = Math.max(0, Math.min(rawW - 1, cx - grid.halfPx));
  const sy = Math.max(0, Math.min(rawH - 1, cy - grid.halfPx));
  const sw = Math.max(1, Math.min(rawW - sx, srcSpan));
  const sh = Math.max(1, Math.min(rawH - sy, srcSpan));

  ictx.imageSmoothingEnabled = true;
  ictx.drawImage(rawImagery, sx, sy, sw, sh, 0, 0, outSize, outSize);
  return imagery;
}

/** Stitch a Terrarium elevation canvas covering `spanM × spanM` (nearest-neighbour crop). */
export async function stitchEarthElevationRing(
  lat: number,
  lon: number,
  spanM: number,
  opts?: {
    tileUrl?: EarthTileUrlBuilder;
    signal?: AbortSignal;
    zoom?: number;
    maxTiles?: number;
    minZoom?: number;
    outSize?: number;
  },
): Promise<HTMLCanvasElement> {
  const outSize = opts?.outSize ?? MID_ELEVATION_OUT_SIZE;
  const maxTiles = opts?.maxTiles ?? RS_EARTH_MAX_TILES;
  const zoom = opts?.zoom ?? pickEarthZoom(lat, spanM, maxTiles, opts?.minZoom ?? 8);
  const grid = planStitchGrid(lat, lon, spanM, zoom, maxTiles);
  const n = 2 ** zoom;
  const urlFor = opts?.tileUrl ?? defaultEarthTileUrl;

  const cols = grid.maxTx - grid.minTx + 1;
  const rows = grid.maxTy - grid.minTy + 1;
  const rawW = cols * TILE_SIZE;
  const rawH = rows * TILE_SIZE;

  const rawElevation = document.createElement("canvas");
  rawElevation.width = rawW;
  rawElevation.height = rawH;
  const rectx = rawElevation.getContext("2d");

  const elevation = document.createElement("canvas");
  elevation.width = outSize;
  elevation.height = outSize;
  const ectx = elevation.getContext("2d");
  if (!rectx || !ectx) return elevation;

  const jobs: Array<Promise<void>> = [];
  for (let ty = grid.minTy; ty <= grid.maxTy; ty++) {
    for (let tx = grid.minTx; tx <= grid.maxTx; tx++) {
      const wrappedX = ((tx % n) + n) % n;
      const dx = (tx - grid.minTx) * TILE_SIZE;
      const dy = (ty - grid.minTy) * TILE_SIZE;
      jobs.push(
        loadTileImage(
          urlFor("elevation", zoom, wrappedX, ty, lat, lon),
          "elevation",
          wrappedX,
          ty,
          zoom,
          opts?.signal,
        ).then((elevC) => {
          rectx.drawImage(elevC, dx, dy);
        }),
      );
    }
  }
  await Promise.all(jobs);

  const cx = (grid.center.x - grid.minTx) * TILE_SIZE;
  const cy = (grid.center.y - grid.minTy) * TILE_SIZE;
  const srcSpan = Math.max(1, grid.halfPx * 2);
  const sx = Math.max(0, Math.min(rawW - 1, cx - grid.halfPx));
  const sy = Math.max(0, Math.min(rawH - 1, cy - grid.halfPx));
  const sw = Math.max(1, Math.min(rawW - sx, srcSpan));
  const sh = Math.max(1, Math.min(rawH - sy, srcSpan));

  ectx.imageSmoothingEnabled = false;
  ectx.drawImage(rawElevation, sx, sy, sw, sh, 0, 0, outSize, outSize);
  return elevation;
}

/**
 * Stitch and receiver-center near high-res satellite imagery + Terrarium elevation, plus
 * mid (z11) DEM+satellite, far (z9) satellite, and outer skirt rings so the curved Earth
 * extends seamlessly to the geometric horizon with zero floating slab edges.
 */
export async function stitchEarthGround(
  lat: number,
  lon: number,
  spanM: number = RS_EARTH_SPAN_METRES,
  opts?: { tileUrl?: EarthTileUrlBuilder; signal?: AbortSignal; zoom?: number; includeOuterRings?: boolean },
): Promise<EarthGroundTextures> {
  const near = EARTH_LOD_RINGS.near;
  const mid = EARTH_LOD_RINGS.mid;
  const far = EARTH_LOD_RINGS.far;
  const skirt = EARTH_LOD_RINGS.skirt;
  const zoom = opts?.zoom ?? selectEarthLodZoom(lat, near);
  const grid = planStitchGrid(lat, lon, spanM, zoom, near.maxTiles);
  const n = 2 ** zoom;

  const urlFor = opts?.tileUrl ?? defaultEarthTileUrl;
  const cols = grid.maxTx - grid.minTx + 1;
  const rows = grid.maxTy - grid.minTy + 1;
  const rawW = cols * TILE_SIZE;
  const rawH = rows * TILE_SIZE;

  const rawImagery = document.createElement("canvas");
  const rawElevation = document.createElement("canvas");
  rawImagery.width = rawW;
  rawImagery.height = rawH;
  rawElevation.width = rawW;
  rawElevation.height = rawH;
  const rictx = rawImagery.getContext("2d");
  const rectx = rawElevation.getContext("2d");

  const imagery = document.createElement("canvas");
  const elevation = document.createElement("canvas");
  imagery.width = IMAGERY_OUT_SIZE;
  imagery.height = IMAGERY_OUT_SIZE;
  elevation.width = ELEVATION_OUT_SIZE;
  elevation.height = ELEVATION_OUT_SIZE;
  const ictx = imagery.getContext("2d");
  const ectx = elevation.getContext("2d");
  if (!rictx || !rectx || !ictx || !ectx) {
    return { imagery, elevation, zoom, lat, lon };
  }

  const jobs: Array<Promise<void>> = [];
  for (let ty = grid.minTy; ty <= grid.maxTy; ty++) {
    for (let tx = grid.minTx; tx <= grid.maxTx; tx++) {
      const wrappedX = ((tx % n) + n) % n;
      const dx = (tx - grid.minTx) * TILE_SIZE;
      const dy = (ty - grid.minTy) * TILE_SIZE;
      jobs.push(
        Promise.all([
          loadTileImage(urlFor("imagery", zoom, wrappedX, ty, lat, lon), "imagery", wrappedX, ty, zoom, opts?.signal),
          loadTileImage(
            urlFor("elevation", zoom, wrappedX, ty, lat, lon),
            "elevation",
            wrappedX,
            ty,
            zoom,
            opts?.signal,
          ),
        ]).then(([imgC, elevC]) => {
          rictx.drawImage(imgC, dx, dy);
          rectx.drawImage(elevC, dx, dy);
        }),
      );
    }
  }

  const includeOuter = opts?.includeOuterRings !== false;
  const midZoom = selectEarthLodZoom(lat, mid);
  const farZoom = selectEarthLodZoom(lat, far);
  const skirtZoom = selectEarthLodZoom(lat, skirt);
  const midPromise = includeOuter
    ? stitchEarthImageryRing(lat, lon, mid.spanM, {
        tileUrl: urlFor,
        signal: opts?.signal,
        zoom: midZoom,
        maxTiles: mid.maxTiles,
        minZoom: mid.minZoom,
        outSize: RING_IMAGERY_OUT_SIZE,
      })
    : Promise.resolve(undefined);
  const midElevPromise = includeOuter
    ? stitchEarthElevationRing(lat, lon, mid.spanM, {
        tileUrl: urlFor,
        signal: opts?.signal,
        zoom: midZoom,
        maxTiles: mid.maxTiles,
        minZoom: mid.minZoom,
        outSize: MID_ELEVATION_OUT_SIZE,
      })
    : Promise.resolve(undefined);
  const farPromise = includeOuter
    ? stitchEarthImageryRing(lat, lon, far.spanM, {
        tileUrl: urlFor,
        signal: opts?.signal,
        zoom: farZoom,
        maxTiles: far.maxTiles,
        minZoom: far.minZoom,
        outSize: FAR_IMAGERY_OUT_SIZE,
      })
    : Promise.resolve(undefined);
  const outerPromise = includeOuter
    ? stitchEarthImageryRing(lat, lon, skirt.spanM, {
        tileUrl: urlFor,
        signal: opts?.signal,
        zoom: skirtZoom,
        maxTiles: skirt.maxTiles,
        minZoom: skirt.minZoom,
        outSize: 768,
      })
    : Promise.resolve(undefined);

  const [, midImagery, midElevation, farImagery, outerImagery] = await Promise.all([
    Promise.all(jobs),
    midPromise,
    midElevPromise,
    farPromise,
    outerPromise,
  ]);

  // Crop symmetrically around the exact receiver WebMercator coordinate so
  // radar rings and aircraft (x, z) align accurately to satellite landmarks.
  const cx = (grid.center.x - grid.minTx) * TILE_SIZE;
  const cy = (grid.center.y - grid.minTy) * TILE_SIZE;
  const srcSpan = Math.max(1, grid.halfPx * 2);
  const sx = Math.max(0, Math.min(rawW - 1, cx - grid.halfPx));
  const sy = Math.max(0, Math.min(rawH - 1, cy - grid.halfPx));
  const sw = Math.max(1, Math.min(rawW - sx, srcSpan));
  const sh = Math.max(1, Math.min(rawH - sy, srcSpan));

  ictx.imageSmoothingEnabled = true;
  ictx.drawImage(rawImagery, sx, sy, sw, sh, 0, 0, IMAGERY_OUT_SIZE, IMAGERY_OUT_SIZE);
  ectx.imageSmoothingEnabled = false;
  ectx.drawImage(rawElevation, sx, sy, sw, sh, 0, 0, ELEVATION_OUT_SIZE, ELEVATION_OUT_SIZE);

  return {
    imagery,
    elevation,
    midImagery,
    midElevation,
    farImagery,
    outerImagery,
    zoom,
    midZoom,
    farZoom,
    skirtZoom,
    lat,
    lon,
  };
}

/** Sample height (scene metres) at local x/z metres from receiver. */
export function sampleGroundHeightM(
  elevCanvas: HTMLCanvasElement,
  xM: number,
  zM: number,
  centerLat: number,
  spanM: number = RS_HORIZ_METRES * 2,
): number {
  const w = elevCanvas.width;
  const h = elevCanvas.height;
  if (w <= 0 || h <= 0) return 0;
  const u = Math.max(0, Math.min(w - 1, Math.floor((xM / spanM + 0.5) * w)));
  const v = Math.max(0, Math.min(h - 1, Math.floor((zM / spanM + 0.5) * h)));
  const ctx = elevCanvas.getContext("2d");
  if (!ctx) return 0;
  const px = ctx.getImageData(u, v, 1, 1).data;
  const hM = terrariumHeightM(px[0]!, px[1]!, px[2]!);
  void centerLat;
  const maxDisp = 1100;
  return Math.max(0, Math.min(maxDisp, hM)) * (RS_WORLD_SPAN / RS_HORIZ_METRES);
}

export function groundDayNightTint(solarElevationDeg: number): { bright: number; warmth: number } {
  const el = solarElevationDeg;
  if (el > 15) return { bright: 1.06, warmth: 0.06 };
  if (el > -2) return { bright: 0.86 + el / 42, warmth: 0.36 - el / 58 };
  if (el > -6) {
    // Civil dusk (−2 → −6): collapse sunset warmth so distant terrain is not orange past civil end.
    const t = (el + 6) / 4; // 1 at −2°, 0 at −6°
    return { bright: 0.5 + (el + 12) / 34, warmth: 0.14 + Math.max(0, t) * 0.24 };
  }
  if (el > -12) return { bright: 0.5 + (el + 12) / 34, warmth: 0.14 };
  return { bright: 0.42, warmth: 0.14 };
}
