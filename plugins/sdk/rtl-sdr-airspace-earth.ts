import {
  pickEarthZoom,
  RS_HORIZ_METRES,
  RS_WORLD_SPAN,
  terrariumHeightM,
  tilesForSpan,
} from "./rtl-sdr-airspace-geo";

const TILE_SIZE = 256;

export type EarthTileUrlBuilder = (kind: "imagery" | "elevation", z: number, x: number, y: number, lat: number, lon: number) => string;

export const defaultEarthTileUrl: EarthTileUrlBuilder = (kind, z, x, y, lat, lon) =>
  `/api/plugins/rtl-sdr-airspace/earth-tile/${kind}/${z}/${x}/${y}.png?lat=${lat.toFixed(5)}&lon=${lon.toFixed(5)}`;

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
  kind: "imagery" | "elevation",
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
    const blob = await res.blob();
    const bmp = await createImageBitmap(blob);
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
  } catch {
    drawProceduralTile(ctx, kind, x, y, z);
  }
  return canvas;
}

export type EarthGroundTextures = {
  imagery: HTMLCanvasElement;
  elevation: HTMLCanvasElement;
  zoom: number;
  lat: number;
  lon: number;
};

export async function stitchEarthGround(
  lat: number,
  lon: number,
  spanM: number = RS_HORIZ_METRES,
  opts?: { tileUrl?: EarthTileUrlBuilder; signal?: AbortSignal; zoom?: number },
): Promise<EarthGroundTextures> {
  const zoom = opts?.zoom ?? pickEarthZoom(lat, spanM);
  const tiles = tilesForSpan(lat, lon, spanM * 1.05, zoom);
  const urlFor = opts?.tileUrl ?? defaultEarthTileUrl;
  const xs = tiles.map((t) => t.x);
  const ys = tiles.map((t) => t.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const w = (maxX - minX + 1) * TILE_SIZE;
  const h = (maxY - minY + 1) * TILE_SIZE;
  const imagery = document.createElement("canvas");
  const elevation = document.createElement("canvas");
  imagery.width = w;
  imagery.height = h;
  elevation.width = w;
  elevation.height = h;
  const ictx = imagery.getContext("2d");
  const ectx = elevation.getContext("2d");
  if (!ictx || !ectx) {
    return { imagery, elevation, zoom, lat, lon };
  }
  await Promise.all(
    tiles.map(async (t) => {
      const [imgC, elevC] = await Promise.all([
        loadTileImage(urlFor("imagery", t.z, t.x, t.y, lat, lon), "imagery", t.x, t.y, t.z, opts?.signal),
        loadTileImage(urlFor("elevation", t.z, t.x, t.y, lat, lon), "elevation", t.x, t.y, t.z, opts?.signal),
      ]);
      const dx = (t.x - minX) * TILE_SIZE;
      const dy = (t.y - minY) * TILE_SIZE;
      ictx.drawImage(imgC, dx, dy);
      ectx.drawImage(elevC, dx, dy);
    }),
  );
  return { imagery, elevation, zoom, lat, lon };
}

/** Sample height (scene metres) at local x/z metres from receiver. */
export function sampleGroundHeightM(
  elevCanvas: HTMLCanvasElement,
  xM: number,
  zM: number,
  centerLat: number,
): number {
  const half = RS_HORIZ_METRES;
  const u = (xM / (half * 2) + 0.5) * elevCanvas.width;
  const v = (zM / (half * 2) + 0.5) * elevCanvas.height;
  const ctx = elevCanvas.getContext("2d")!;
  const px = ctx.getImageData(Math.floor(u), Math.floor(v), 1, 1).data;
  const hM = terrariumHeightM(px[0]!, px[1]!, px[2]!);
  void centerLat;
  const maxDisp = 900;
  return Math.max(0, Math.min(maxDisp, hM)) * (RS_WORLD_SPAN / RS_HORIZ_METRES);
}

export function groundDayNightTint(solarElevationDeg: number): { bright: number; warmth: number } {
  const el = solarElevationDeg;
  if (el > 15) return { bright: 1.05, warmth: 0.08 };
  if (el > -2) return { bright: 0.85 + el / 40, warmth: 0.35 - el / 60 };
  if (el > -12) return { bright: 0.42 + (el + 12) / 40, warmth: 0.45 };
  return { bright: 0.28, warmth: 0.15 };
}