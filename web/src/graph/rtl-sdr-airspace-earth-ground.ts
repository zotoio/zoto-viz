import * as THREE from "three";
import {
  earthGroundReceiverKey,
  groundDayNightTint,
  RS_EARTH_QUANT_DEG,
  RS_EARTH_SPAN_FACTOR,
  RS_EARTH_SPAN_METRES,
  stitchEarthGround,
  type EarthGroundTextures,
} from "../../../plugins/sdk/rtl-sdr-airspace-earth";
import { RS_HORIZ_METRES, RS_WORLD_SPAN, terrariumHeightM } from "../../../plugins/sdk/rtl-sdr-airspace-geo";

const SEG = 96;
const TERRAIN_HEIGHT_SCALE = 0.85;
const MAX_TERRAIN_DISP_M = 1100;
const BASE_RETRY_BACKOFF_MS = 4_000;
const MAX_RETRY_BACKOFF_MS = 30_000;

function earthTilesEnabled(): boolean {
  if (typeof process !== "undefined" && process.env.VITEST === "true") return false;
  const env =
    typeof import.meta !== "undefined"
      ? (import.meta as ImportMeta & { env?: { VITEST?: boolean; MODE?: string } }).env
      : undefined;
  if (env?.VITEST) return false;
  if (env?.MODE === "test") return false;
  return true;
}

function kmRadius(km: number): number {
  return (km / 50) * RS_WORLD_SPAN;
}

export type EarthGroundLoader = (
  lat: number,
  lon: number,
  spanM: number,
  opts?: { signal?: AbortSignal },
) => Promise<EarthGroundTextures>;

export type EarthGroundOptions = {
  enabled?: boolean;
  loader?: EarthGroundLoader;
  now?: () => number;
  spanM?: number;
};

export type EarthGroundScenery = {
  mesh: THREE.Mesh;
  applyDayNight(solarElevationDeg: number): void;
  updateReceiver(lat: number, lon: number, solarElevationDeg: number): void;
  sampleElevationAt(worldX: number, worldZ: number): number;
  dispose(): void;
};

export function createEarthGroundScenery(opts?: EarthGroundOptions): EarthGroundScenery {
  const spanWorld = RS_WORLD_SPAN * RS_EARTH_SPAN_FACTOR;
  const spanM = opts?.spanM ?? RS_EARTH_SPAN_METRES;
  const loader: EarthGroundLoader = opts?.loader ?? stitchEarthGround;
  const now = opts?.now ?? (() => Date.now());
  const tilesEnabled = opts?.enabled ?? earthTilesEnabled();

  const geo = new THREE.PlaneGeometry(spanWorld, spanWorld, SEG, SEG);
  geo.rotateX(-Math.PI / 2);

  const mat = new THREE.MeshStandardMaterial({
    color: 0x1b2d42,
    metalness: 0.04,
    roughness: 0.9,
    emissive: 0x060c14,
    emissiveIntensity: 0.08,
    transparent: true,
    depthWrite: true,
    depthTest: true,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.renderOrder = 2;
  mesh.frustumCulled = false;
  mesh.name = "earth-ground";

  let textures: EarthGroundTextures | null = null;
  let elevRgba: Uint8ClampedArray | null = null;
  let elevW = 0;
  let elevH = 0;

  let loadGen = 0;
  let abort: AbortController | null = null;
  let loadedKey: string | null = null;
  let loadedLat = NaN;
  let loadedLon = NaN;
  let inflightKey: string | null = null;
  let inflightLat = NaN;
  let inflightLon = NaN;
  let failedKey: string | null = null;
  let retryAfterMs = 0;
  let retryCount = 0;
  let lastSolarEl = 25;
  let disposed = false;

  function sampleElevRaw(worldX: number, worldZ: number): number {
    if (!elevRgba || elevW <= 0 || elevH <= 0) return 0;
    const u = Math.max(0, Math.min(elevW - 1, Math.floor((worldX / spanWorld + 0.5) * elevW)));
    const v = Math.max(0, Math.min(elevH - 1, Math.floor((worldZ / spanWorld + 0.5) * elevH)));
    const idx = (v * elevW + u) * 4;
    const hM = terrariumHeightM(elevRgba[idx]!, elevRgba[idx + 1]!, elevRgba[idx + 2]!);
    const clamped = Math.max(0, Math.min(MAX_TERRAIN_DISP_M, hM));
    return clamped * (RS_WORLD_SPAN / RS_HORIZ_METRES) * TERRAIN_HEIGHT_SCALE;
  }

  function applyHeights(elev: HTMLCanvasElement): void {
    elevW = elev.width;
    elevH = elev.height;
    elevRgba = null;
    if (elevW > 0 && elevH > 0) {
      try {
        const ctx = elev.getContext("2d");
        if (ctx) {
          elevRgba = ctx.getImageData(0, 0, elevW, elevH).data;
        }
      } catch {
        elevRgba = null;
      }
    }
    if (!elevRgba) return;
    const pos = geo.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      const wx = pos.getX(i);
      const wz = pos.getZ(i);
      pos.setY(i, sampleElevRaw(wx, wz));
    }
    pos.needsUpdate = true;
    geo.computeVertexNormals();
  }

  function applyImagery(tex: THREE.Texture): void {
    tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    mat.map = tex;
    mat.needsUpdate = true;
  }

  function applyDayNight(solarElevationDeg: number): void {
    lastSolarEl = solarElevationDeg;
    const { bright, warmth } = groundDayNightTint(solarElevationDeg);
    if (!mat.map) {
      // Muted coastal base before satellite imagery arrives
      mat.color.setRGB(0.11 * bright, 0.18 * bright, 0.27 * bright);
      mat.emissive.setRGB(0.03, 0.05, 0.08);
      mat.emissiveIntensity = solarElevationDeg < -4 ? 0.3 : 0.12;
      return;
    }
    mat.color.setRGB(bright, bright * (1 - warmth * 0.12), bright * (1 - warmth * 0.28));
    mat.emissive.setRGB(
      solarElevationDeg < -4 ? 0.06 : warmth * 0.1,
      solarElevationDeg < -4 ? 0.08 : warmth * 0.07,
      solarElevationDeg < -4 ? 0.13 : warmth * 0.03,
    );
    mat.emissiveIntensity = solarElevationDeg < -4 ? 0.26 : 0.06;
  }

  async function loadGround(lat: number, lon: number, key: string): Promise<void> {
    const gen = ++loadGen;
    abort?.abort();
    const ctrl = new AbortController();
    abort = ctrl;
    inflightKey = key;
    inflightLat = lat;
    inflightLon = lon;
    try {
      const stitched = await loader(lat, lon, spanM, { signal: ctrl.signal });
      if (disposed || gen !== loadGen || ctrl.signal.aborted) return;
      textures = stitched;
      const tex = new THREE.CanvasTexture(stitched.imagery);
      tex.anisotropy = 8;
      if (mat.map) mat.map.dispose();
      applyImagery(tex);
      applyHeights(stitched.elevation);
      loadedKey = key;
      loadedLat = lat;
      loadedLon = lon;
      inflightKey = null;
      inflightLat = NaN;
      inflightLon = NaN;
      failedKey = null;
      retryCount = 0;
      retryAfterMs = 0;
      applyDayNight(lastSolarEl);
    } catch {
      if (disposed || gen !== loadGen || ctrl.signal.aborted) return;
      inflightKey = null;
      inflightLat = NaN;
      inflightLon = NaN;
      failedKey = key;
      retryCount = Math.min(retryCount + 1, 6);
      const backoff = Math.min(MAX_RETRY_BACKOFF_MS, BASE_RETRY_BACKOFF_MS * 2 ** (retryCount - 1));
      retryAfterMs = now() + backoff;
    }
  }

  function updateReceiver(lat: number, lon: number, solarElevationDeg: number): void {
    applyDayNight(solarElevationDeg);
    if (!tilesEnabled || disposed) return;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

    const key = earthGroundReceiverKey(lat, lon, spanM, RS_EARTH_QUANT_DEG);
    const sameLoaded =
      loadedKey !== null &&
      textures !== null &&
      (key === loadedKey || Math.hypot(lat - loadedLat, lon - loadedLon) < RS_EARTH_QUANT_DEG);
    if (sameLoaded) return;

    const sameInflight =
      inflightKey !== null &&
      (key === inflightKey || Math.hypot(lat - inflightLat, lon - inflightLon) < RS_EARTH_QUANT_DEG);
    if (sameInflight) return;

    if (failedKey === key && now() < retryAfterMs) return;
    if (failedKey !== key) {
      failedKey = null;
      retryCount = 0;
      retryAfterMs = 0;
    }

    void loadGround(lat, lon, key);
  }

  function sampleElevationAt(worldX: number, worldZ: number): number {
    return sampleElevRaw(worldX, worldZ);
  }

  function dispose(): void {
    disposed = true;
    abort?.abort();
    abort = null;
    geo.dispose();
    mat.map?.dispose();
    mat.dispose();
  }

  return { mesh, applyDayNight, updateReceiver, sampleElevationAt, dispose };
}

export function createRangeOverlays(root: THREE.Group): { dispose(): void } {
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0x5ca4cc,
    transparent: true,
    opacity: 0.34,
    side: THREE.DoubleSide,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const rings: THREE.Mesh[] = [];
  for (const km of [10, 25, 40, 50]) {
    const width = km === 50 ? 2.6 : 1.8;
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(kmRadius(km) - width, kmRadius(km), 112),
      ringMat.clone(),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 2.8;
    ring.renderOrder = 3;
    ring.frustumCulled = false;
    ring.material.opacity = km === 50 ? 0.46 : 0.24 + (50 - km) * 0.003;
    root.add(ring);
    rings.push(ring);
  }

  const spokeCount = 16;
  const spokeVerts = new Float32Array(spokeCount * 2 * 3);
  for (let i = 0; i < spokeCount; i++) {
    const a = (i / spokeCount) * Math.PI * 2;
    const r0 = 14;
    const r1 = kmRadius(50);
    const o = i * 6;
    spokeVerts[o] = Math.cos(a) * r0;
    spokeVerts[o + 1] = 3.0;
    spokeVerts[o + 2] = Math.sin(a) * r0;
    spokeVerts[o + 3] = Math.cos(a) * r1;
    spokeVerts[o + 4] = 3.0;
    spokeVerts[o + 5] = Math.sin(a) * r1;
  }
  const spokeGeo = new THREE.BufferGeometry();
  spokeGeo.setAttribute("position", new THREE.BufferAttribute(spokeVerts, 3));
  const spokes = new THREE.LineSegments(
    spokeGeo,
    new THREE.LineBasicMaterial({ color: 0x3b6e8c, transparent: true, opacity: 0.28, depthWrite: false }),
  );
  spokes.renderOrder = 3;
  spokes.frustumCulled = false;
  root.add(spokes);

  return {
    dispose() {
      ringMat.dispose();
      for (const r of rings) {
        r.geometry.dispose();
        (r.material as THREE.Material).dispose();
      }
      spokeGeo.dispose();
      (spokes.material as THREE.Material).dispose();
    },
  };
}
