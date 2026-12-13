import * as THREE from "three";
import {
  earthGroundReceiverKey,
  groundDayNightTint,
  RS_EARTH_MID_SPAN_METRES,
  RS_EARTH_OUTER_SPAN_METRES,
  RS_EARTH_QUANT_DEG,
  RS_EARTH_SPAN_METRES,
  stitchEarthGround,
  stitchEarthImageryRing,
  type EarthGroundTextures,
} from "../../../plugins/sdk/rtl-sdr-airspace-earth";
import {
  earthCurvatureDropWorld,
  RS_HORIZ_METRES,
  RS_WORLD_SPAN,
  terrariumHeightM,
} from "../../../plugins/sdk/rtl-sdr-airspace-geo";

const INNER_SEG = 96;
const MID_SEG = 64;
const OUTER_SEG = 72;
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

function kmRadius(km: number, rangeKm = 50): number {
  return (km / Math.max(15, rangeKm)) * RS_WORLD_SPAN;
}

/** Smooth circular radial alpha feather mask so concentric satellite rings dissolve with zero square seams. */
function buildRadialAlphaMap(innerFrac: number, outerFrac: number): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const S = 256;
  const c = document.createElement("canvas");
  c.width = S;
  c.height = S;
  const ctx = c.getContext("2d");
  if (!ctx) return null;
  const half = S * 0.5;
  const grad = ctx.createRadialGradient(half, half, half * innerFrac, half, half, half * outerFrac);
  grad.addColorStop(0, "rgb(255,255,255)");
  grad.addColorStop(0.55, "rgb(205,205,205)");
  grad.addColorStop(0.85, "rgb(60,60,60)");
  grad.addColorStop(1, "rgb(0,0,0)");
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, S, S);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, S, S);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

/** Displace a horizontal plane onto the shared parabolic Earth curvature shell at a geographic range scale. */
function applyEarthCurvatureToPlane(
  geo: THREE.PlaneGeometry,
  baseXZ: Float32Array,
  horizScale: number,
  yOffset = 0,
  elevFn?: (wx: number, wz: number) => number,
): void {
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const wx = baseXZ[i * 2]! * horizScale;
    const wz = baseXZ[i * 2 + 1]! * horizScale;
    const drop = earthCurvatureDropWorld(wx, wz);
    const elev = elevFn ? elevFn(wx, wz) : 0;
    pos.setXYZ(i, wx, drop + elev + yOffset, wz);
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
}

function captureBaseXZ(geo: THREE.PlaneGeometry): Float32Array {
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const out = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    out[i * 2] = pos.getX(i);
    out[i * 2 + 1] = pos.getZ(i);
  }
  return out;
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
  lightLoader?: typeof stitchEarthImageryRing;
  now?: () => number;
  spanM?: number;
};

/** VIIRS is a greyscale, partially transparent radiance composite. Use daytime
 * surface detail to break up saturated urban cores and suppress coastal spill.
 * Only pixels with measured light emit; the fine variation is illustrative. */
export function shadeNightLights(lights: Uint8ClampedArray, ground: Uint8ClampedArray): void {
  for (let i = 0; i < lights.length; i += 4) {
    const power = lights[i]! * lights[i + 3]! / 65025;
    const r = ground[i]!, g = ground[i + 1]!, b = ground[i + 2]!;
    const water = b > r + 9 && b > g && r < 80;
    const texture = Math.min(1, (r + g + b) / 420);
    // Stable sub-pixel highlights, baked once per receiver rather than flickering each frame.
    const hash = Math.imul((i >>> 2) ^ 0x53c47a, 0x45d9f3b);
    const sparkle = ((Math.imul(hash ^ (hash >>> 16), 0x45d9f3b) >>> 0) / 4294967296) ** 7;
    const level = water ? 0 : Math.sqrt(power) * (0.1 + 0.28 * texture + 0.92 * sparkle);
    lights[i] = 255 * level;
    lights[i + 1] = 255 * level * (0.37 + 0.42 * sparkle);
    lights[i + 2] = 255 * level * (0.09 + 0.46 * sparkle);
    lights[i + 3] = 255;
  }
}

export type EarthGroundScenery = {
  /** Inner high-res satellite + Terrarium mesh (retained as primary surface handle). */
  mesh: THREE.Mesh;
  /** Group holding all 3 concentric curved Earth layers (inner high-res, mid regional, outer horizon skirt). */
  group: THREE.Group;
  applyDayNight(solarElevationDeg: number, horizonColor?: THREE.Color): void;
  /** Synchronise satellite ground geometry & elevation lookup scale with the active radar range (km). */
  setRangeKm(rangeKm: number): void;
  updateReceiver(
    lat: number,
    lon: number,
    solarElevationDeg: number,
    horizonColor?: THREE.Color,
    rangeKm?: number,
  ): void;
  /** Terrain elevation relief only (`>= 0`, world units) at `(worldX, worldZ)`. */
  sampleElevationAt(worldX: number, worldZ: number): number;
  /** Full curved Earth surface Y (`earthCurvatureDropWorld + terrainRelief`) at `(worldX, worldZ)`. */
  sampleSurfaceYAt(worldX: number, worldZ: number): number;
  /** Monotonic counter bumped when elevation data or range geometry changes (for overlay rebuild gates). */
  surfaceRevision: number;
  dispose(): void;
};

export function createEarthGroundScenery(opts?: EarthGroundOptions): EarthGroundScenery {
  const spanM = opts?.spanM ?? RS_EARTH_SPAN_METRES;
  const spanWorld = (spanM / RS_HORIZ_METRES) * RS_WORLD_SPAN;
  const midSpanWorld = (RS_EARTH_MID_SPAN_METRES / RS_HORIZ_METRES) * RS_WORLD_SPAN;
  const outerSpanWorld = (RS_EARTH_OUTER_SPAN_METRES / RS_HORIZ_METRES) * RS_WORLD_SPAN;
  const loader: EarthGroundLoader = opts?.loader ?? stitchEarthGround;
  const lightLoader = opts?.lightLoader ?? stitchEarthImageryRing;
  const now = opts?.now ?? (() => Date.now());
  const tilesEnabled = opts?.enabled ?? earthTilesEnabled();

  let activeHorizScale = 1.0;

  const group = new THREE.Group();
  group.name = "curved-earth-group";

  // Smooth circular radial feather masks — zero visible square borders from any camera angle
  const innerAlpha = buildRadialAlphaMap(0.76, 0.99);
  const midAlpha = buildRadialAlphaMap(0.72, 0.99);
  const outerAlpha = buildRadialAlphaMap(0.58, 0.98);

  // Layer 1: Inner high-resolution satellite + Terrarium relief disc (±53 km)
  const geo = new THREE.PlaneGeometry(spanWorld, spanWorld, INNER_SEG, INNER_SEG);
  geo.rotateX(-Math.PI / 2);
  const innerBaseXZ = captureBaseXZ(geo);
  applyEarthCurvatureToPlane(geo, innerBaseXZ, activeHorizScale, 0);

  const mat = new THREE.MeshStandardMaterial({
    color: 0x1b2d42,
    metalness: 0.04,
    roughness: 0.88,
    emissive: 0x060c14,
    emissiveIntensity: 0.08,
    alphaMap: innerAlpha,
    transparent: true,
    alphaTest: 0.04,
    depthWrite: true,
    depthTest: true,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.renderOrder = 2;
  mesh.frustumCulled = false;
  mesh.name = "earth-ground";

  // Layer 2: Mid-regional satellite ring (±230 km, zoom ~7–8) smoothly underlying Layer 1's feathered rim
  const midGeo = new THREE.PlaneGeometry(midSpanWorld, midSpanWorld, MID_SEG, MID_SEG);
  midGeo.rotateX(-Math.PI / 2);
  const midBaseXZ = captureBaseXZ(midGeo);
  applyEarthCurvatureToPlane(midGeo, midBaseXZ, activeHorizScale, -1.6);

  const midMat = new THREE.MeshStandardMaterial({
    color: 0x192a3f,
    metalness: 0.04,
    roughness: 0.9,
    emissive: 0x060d18,
    emissiveIntensity: 0.1,
    alphaMap: midAlpha,
    transparent: true,
    alphaTest: 0.04,
    // Mid feather must not write depth — near-zero alpha corners were punching the outer skirt.
    depthWrite: false,
    depthTest: true,
  });
  const midMesh = new THREE.Mesh(midGeo, midMat);
  midMesh.renderOrder = 1;
  midMesh.frustumCulled = false;
  midMesh.name = "earth-ground-mid";

  // Layer 3: Outer planetary curvature skirt (±950 km, zoom ~4–5) curving cleanly down into atmospheric haze
  const outerGeo = new THREE.PlaneGeometry(outerSpanWorld, outerSpanWorld, OUTER_SEG, OUTER_SEG);
  outerGeo.rotateX(-Math.PI / 2);
  const outerBaseXZ = captureBaseXZ(outerGeo);
  applyEarthCurvatureToPlane(outerGeo, outerBaseXZ, activeHorizScale, -4.5);

  const outerMat = new THREE.MeshStandardMaterial({
    color: 0x16273c,
    metalness: 0.05,
    roughness: 0.92,
    emissive: 0x0c192b,
    emissiveIntensity: 0.18,
    alphaMap: outerAlpha,
    transparent: true,
    depthWrite: false,
    depthTest: true,
  });
  const outerMesh = new THREE.Mesh(outerGeo, outerMat);
  outerMesh.renderOrder = 0;
  outerMesh.frustumCulled = false;
  outerMesh.name = "earth-ground-outer";

  // Subtle curved planetary atmospheric limb backdrop beneath the outer skirt so no black gap ever appears
  const limbGeo = new THREE.PlaneGeometry(outerSpanWorld * 1.38, outerSpanWorld * 1.38, 48, 48);
  limbGeo.rotateX(-Math.PI / 2);
  const limbBaseXZ = captureBaseXZ(limbGeo);
  applyEarthCurvatureToPlane(limbGeo, limbBaseXZ, 1.0, -14);
  const limbMat = new THREE.MeshBasicMaterial({
    color: 0x4c78a8,
    transparent: true,
    opacity: 0.92,
    alphaMap: outerAlpha,
    depthWrite: false,
    depthTest: true,
  });
  const limbMesh = new THREE.Mesh(limbGeo, limbMat);
  limbMesh.renderOrder = -1;
  limbMesh.frustumCulled = false;
  limbMesh.name = "earth-horizon-limb";

  group.add(limbMesh, outerMesh, midMesh, mesh);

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
  let surfaceRevision = 0;
  let lightsRequested = false;

  function sampleElevRaw(worldX: number, worldZ: number): number {
    if (!elevRgba || elevW <= 0 || elevH <= 0) return 0;
    const activeSpanWorld = spanWorld * activeHorizScale;
    const half = activeSpanWorld * 0.5;
    if (half <= 0 || Math.abs(worldX) > half || Math.abs(worldZ) > half) return 0;
    const u = Math.max(0, Math.min(elevW - 1, Math.floor((worldX / activeSpanWorld + 0.5) * elevW)));
    const v = Math.max(0, Math.min(elevH - 1, Math.floor((worldZ / activeSpanWorld + 0.5) * elevH)));
    const idx = (v * elevW + u) * 4;
    const hM = terrariumHeightM(elevRgba[idx]!, elevRgba[idx + 1]!, elevRgba[idx + 2]!);
    const clamped = Math.max(0, Math.min(MAX_TERRAIN_DISP_M, hM));
    // Smoothly taper relief near the inner disc's outer rim so it meets the mid-regional layer cleanly
    const rFrac = Math.hypot(worldX, worldZ) / half;
    const rimTaper = rFrac > 0.72 ? Math.max(0, 1 - (rFrac - 0.72) / 0.28) : 1;
    return clamped * (RS_WORLD_SPAN / RS_HORIZ_METRES) * TERRAIN_HEIGHT_SCALE * rimTaper;
  }

  function sampleSurfaceYAt(worldX: number, worldZ: number): number {
    return earthCurvatureDropWorld(worldX, worldZ) + sampleElevRaw(worldX, worldZ);
  }

  function rebuildRangeGeometry(): void {
    applyEarthCurvatureToPlane(geo, innerBaseXZ, activeHorizScale, 0, sampleElevRaw);
    applyEarthCurvatureToPlane(midGeo, midBaseXZ, activeHorizScale, -1.6);
    applyEarthCurvatureToPlane(outerGeo, outerBaseXZ, activeHorizScale, -4.5);
    applyEarthCurvatureToPlane(limbGeo, limbBaseXZ, Math.max(1.0, activeHorizScale), -14);
    surfaceRevision += 1;
  }

  function setRangeKm(rangeKm: number): void {
    const horizMetres = Math.max(25_000, Math.min(180_000, (Number.isFinite(rangeKm) ? rangeKm : 50) * 1000));
    const nextScale = RS_HORIZ_METRES / horizMetres;
    if (Math.abs(nextScale - activeHorizScale) < 1e-4) return;
    activeHorizScale = nextScale;
    rebuildRangeGeometry();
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
    applyEarthCurvatureToPlane(geo, innerBaseXZ, activeHorizScale, 0, sampleElevRaw);
    surfaceRevision += 1;
  }

  function applyImageryTo(targetMat: THREE.MeshStandardMaterial, canvas: HTMLCanvasElement, anisotropy = 8): void {
    const tex = new THREE.CanvasTexture(canvas);
    tex.anisotropy = anisotropy;
    tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    if (targetMat.map) targetMat.map.dispose();
    targetMat.map = tex;
    targetMat.needsUpdate = true;
  }

  function applyDayNight(solarElevationDeg: number, horizonColor?: THREE.Color): void {
    lastSolarEl = solarElevationDeg;
    const { bright, warmth } = groundDayNightTint(solarElevationDeg);
    const night = 1 - THREE.MathUtils.smoothstep(solarElevationDeg, -9, 2);

    const tintSurface = (m: THREE.MeshStandardMaterial, hazeBlend: number) => {
      if (!m.map) {
        m.color.setRGB(0.11 * bright, 0.19 * bright, 0.29 * bright);
        m.emissive.setRGB(0.03, 0.06, 0.1);
        m.emissiveIntensity = solarElevationDeg < -4 ? 0.3 : 0.14;
        return;
      }
      const albedo = bright * (1 - night * 0.64);
      m.color.setRGB(albedo, albedo * (1 - warmth * 0.12), albedo * (1 - warmth * 0.26));
      if (m.emissiveMap) {
        m.emissive.setRGB(1, 1, 1);
        m.emissiveIntensity = night * (1 - hazeBlend) * 2.4;
      } else if (horizonColor && hazeBlend > 0) {
        m.emissive.copy(horizonColor);
        m.emissiveIntensity = hazeBlend;
      } else {
        m.emissive.setRGB(
          solarElevationDeg < -4 ? 0.06 : warmth * 0.1,
          solarElevationDeg < -4 ? 0.08 : warmth * 0.07,
          solarElevationDeg < -4 ? 0.13 : warmth * 0.03,
        );
        m.emissiveIntensity = solarElevationDeg < -4 ? 0.26 : 0.06;
      }
    };

    tintSurface(mat, 0);
    tintSurface(midMat, 0.12);
    tintSurface(outerMat, 0.34);

    if (horizonColor) {
      limbMat.color.copy(horizonColor).lerp(new THREE.Color(0x162b44), 0.35);
    } else {
      limbMat.color.setRGB(0.16 * bright, 0.28 * bright, 0.44 * bright);
    }
  }

  async function loadLights(
    target: THREE.MeshStandardMaterial, imagery: HTMLCanvasElement, span: number, signal: AbortSignal,
  ): Promise<void> {
    const canvas = await lightLoader(loadedLat, loadedLon, span, {
      kind: "lights", signal, outSize: imagery.width, maxTiles: 16, minZoom: 2,
    });
    if (disposed || signal.aborted) return;
    const ctx = canvas.getContext("2d");
    const surface = imagery.getContext("2d");
    if (!ctx || !surface) return;
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    shadeNightLights(pixels.data, surface.getImageData(0, 0, canvas.width, canvas.height).data);
    ctx.putImageData(pixels, 0, 0);
    const map = new THREE.CanvasTexture(canvas);
    map.anisotropy = 4;
    target.emissiveMap = map;
    target.needsUpdate = true;
    applyDayNight(lastSolarEl);
  }

  function requestNightLights(): void {
    if (lastSolarEl >= 2 || !textures || !abort || lightsRequested) return;
    lightsRequested = true;
    // Independent of the base tile load: an offline lights layer must not
    // delay or discard terrain. Changing receiver aborts all three requests.
    const { imagery, midImagery, outerImagery } = textures;
    const { signal } = abort;
    void Promise.allSettled([
      loadLights(mat, imagery, spanM, signal),
      midImagery && loadLights(midMat, midImagery, RS_EARTH_MID_SPAN_METRES, signal),
      outerImagery && loadLights(outerMat, outerImagery, RS_EARTH_OUTER_SPAN_METRES, signal),
    ]);
  }

  function clearStaleImagery(): void {
    // Drop previous city's satellite/elevation immediately so virtual location switches
    // never leave Sydney tiles under London aircraft while the next stitch is in flight.
    if (mat.map) {
      mat.map.dispose();
      mat.map = null;
    }
    if (midMat.map) {
      midMat.map.dispose();
      midMat.map = null;
    }
    if (outerMat.map) {
      outerMat.map.dispose();
      outerMat.map = null;
    }
    for (const m of [mat, midMat, outerMat]) {
      m.emissiveMap?.dispose();
      m.emissiveMap = null;
    }
    lightsRequested = false;
    elevRgba = null;
    elevW = 0;
    elevH = 0;
    textures = null;
    loadedKey = null;
    applyEarthCurvatureToPlane(geo, innerBaseXZ, activeHorizScale, 0);
    surfaceRevision += 1;
    mat.needsUpdate = true;
    midMat.needsUpdate = true;
    outerMat.needsUpdate = true;
  }

  async function loadGround(lat: number, lon: number, key: string): Promise<void> {
    const gen = ++loadGen;
    abort?.abort();
    const ctrl = new AbortController();
    abort = ctrl;
    inflightKey = key;
    inflightLat = lat;
    inflightLon = lon;
    // Clear previous city tiles only when the receiver key actually changes.
    if (loadedKey !== null && loadedKey !== key) {
      clearStaleImagery();
    }
    try {
      const stitched = await loader(lat, lon, spanM, { signal: ctrl.signal });
      if (disposed || gen !== loadGen || ctrl.signal.aborted) return;
      textures = stitched;
      applyImageryTo(mat, stitched.imagery, 8);
      if (stitched.midImagery) applyImageryTo(midMat, stitched.midImagery, 4);
      if (stitched.outerImagery) applyImageryTo(outerMat, stitched.outerImagery, 2);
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
      requestNightLights();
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

  function updateReceiver(
    lat: number,
    lon: number,
    solarElevationDeg: number,
    horizonColor?: THREE.Color,
    rangeKm?: number,
  ): void {
    if (rangeKm !== undefined) setRangeKm(rangeKm);
    applyDayNight(solarElevationDeg, horizonColor);
    if (!tilesEnabled || disposed) return;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

    const key = earthGroundReceiverKey(lat, lon, spanM, RS_EARTH_QUANT_DEG);
    const sameLoaded =
      loadedKey !== null &&
      textures !== null &&
      (key === loadedKey || Math.hypot(lat - loadedLat, lon - loadedLon) < RS_EARTH_QUANT_DEG);
    if (sameLoaded) {
      requestNightLights();
      return;
    }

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
    for (const m of [mat, midMat, outerMat]) m.emissiveMap?.dispose();
    geo.dispose();
    mat.map?.dispose();
    mat.dispose();
    midGeo.dispose();
    midMat.map?.dispose();
    midMat.dispose();
    outerGeo.dispose();
    outerMat.map?.dispose();
    outerMat.dispose();
    limbGeo.dispose();
    limbMat.dispose();
    innerAlpha?.dispose();
    midAlpha?.dispose();
    outerAlpha?.dispose();
  }

  return {
    mesh,
    group,
    applyDayNight,
    setRangeKm,
    updateReceiver,
    sampleElevationAt,
    sampleSurfaceYAt,
    get surfaceRevision() {
      return surfaceRevision;
    },
    dispose,
  };
}

/**
 * Curved Earth radar range rings and compass spokes that follow `earthCurvatureDropWorld(x, z)`
 * seamlessly over the curved satellite surface with zero floating or z-fighting.
 */
export function createRangeOverlays(root: THREE.Group): {
  updateRange(rangeKm: number, surfaceY?: (x: number, z: number) => number, surfaceRev?: number): void;
  dispose(): void;
} {
  const ringMatBase = new THREE.LineBasicMaterial({
    color: 0x6cb8e2,
    transparent: true,
    opacity: 0.38,
    depthWrite: false,
  });

  const ringFracs = [0.2, 0.5, 0.8, 1.0];
  const ringSegs = 128;
  const rings: THREE.LineLoop[] = [];
  const ringGeos: THREE.BufferGeometry[] = [];
  for (let idx = 0; idx < ringFracs.length; idx++) {
    const verts = new Float32Array(ringSegs * 3);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(verts, 3));
    const mat = ringMatBase.clone();
    mat.opacity = idx === ringFracs.length - 1 ? 0.5 : 0.24 + (ringFracs.length - idx) * 0.04;
    const loop = new THREE.LineLoop(geo, mat);
    loop.renderOrder = 3;
    loop.frustumCulled = false;
    root.add(loop);
    rings.push(loop);
    ringGeos.push(geo);
  }

  const spokeCount = 16;
  const spokeSubdiv = 24;
  const spokeVerts = new Float32Array(spokeCount * spokeSubdiv * 2 * 3);
  const spokeGeo = new THREE.BufferGeometry();
  spokeGeo.setAttribute("position", new THREE.BufferAttribute(spokeVerts, 3));
  const spokes = new THREE.LineSegments(
    spokeGeo,
    new THREE.LineBasicMaterial({ color: 0x4580a4, transparent: true, opacity: 0.26, depthWrite: false }),
  );
  spokes.renderOrder = 3;
  spokes.frustumCulled = false;
  root.add(spokes);

  let lastRangeKey = -1;
  let lastSurfaceRev = -1;
  function updateRange(rangeKm: number, surfaceY?: (x: number, z: number) => number, surfaceRev?: number): void {
    const rKey = Math.round(rangeKm);
    const rev = typeof surfaceRev === "number" ? surfaceRev : lastSurfaceRev;
    // Rebuild only when rangeKm or elevation surface revision changes — never every frame.
    if (rKey === lastRangeKey && rev === lastSurfaceRev) return;
    lastRangeKey = rKey;
    lastSurfaceRev = rev;
    const yAt = (x: number, z: number) => (surfaceY ? surfaceY(x, z) : earthCurvatureDropWorld(x, z)) + 2.4;

    for (let idx = 0; idx < ringFracs.length; idx++) {
      const r = kmRadius(rangeKm * ringFracs[idx]!, rangeKm);
      const pos = ringGeos[idx]!.attributes.position as THREE.BufferAttribute;
      for (let i = 0; i < ringSegs; i++) {
        const a = (i / ringSegs) * Math.PI * 2;
        const x = Math.cos(a) * r;
        const z = Math.sin(a) * r;
        pos.setXYZ(i, x, yAt(x, z), z);
      }
      pos.needsUpdate = true;
    }

    const sPos = spokeGeo.attributes.position as THREE.BufferAttribute;
    let vi = 0;
    const r0 = 14;
    const r1 = kmRadius(rangeKm, rangeKm);
    for (let i = 0; i < spokeCount; i++) {
      const a = (i / spokeCount) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      for (let k = 0; k < spokeSubdiv; k++) {
        const ra = r0 + ((r1 - r0) * k) / spokeSubdiv;
        const rb = r0 + ((r1 - r0) * (k + 1)) / spokeSubdiv;
        const xa = ca * ra;
        const za = sa * ra;
        const xb = ca * rb;
        const zb = sa * rb;
        sPos.setXYZ(vi++, xa, yAt(xa, za), za);
        sPos.setXYZ(vi++, xb, yAt(xb, zb), zb);
      }
    }
    sPos.needsUpdate = true;
  }

  updateRange(50);

  return {
    updateRange,
    dispose() {
      ringMatBase.dispose();
      for (const r of rings) {
        r.geometry.dispose();
        (r.material as THREE.Material).dispose();
      }
      spokeGeo.dispose();
      (spokes.material as THREE.Material).dispose();
    },
  };
}
