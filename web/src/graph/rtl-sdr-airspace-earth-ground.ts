import * as THREE from "three";
import {
  earthGroundReceiverKey,
  groundDayNightTint,
  RS_EARTH_FAR_SPAN_METRES,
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
  llToLocal,
  RS_HORIZ_METRES,
  RS_WORLD_SPAN,
} from "../../../plugins/sdk/rtl-sdr-airspace-geo";
import {
  aerialHazeStrength,
  attachAerialPerspective,
  capturePlaneBaseXZ,
  configureSatelliteTexture,
  createAerialPerspectiveUniforms,
  detectMaxAnisotropy,
  displaceTerrainPlane,
  sampleHeightfieldWorld,
} from "./rtl-sdr-airspace-terrain";

/** Dense near DEM mesh (~193² verts) for harbour/coast detail (z13). */
const INNER_SEG = 192;
/** Mid DEM+satellite LOD (~129² verts, z11). */
const MID_SEG = 128;
/** Far satellite LOD toward cruise horizon (~97² verts, z9). */
const FAR_SEG = 96;
/** Outer atmospheric imagery skirt (z6). */
const OUTER_SEG = 80;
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
  /** Override GPU anisotropy (tests); default probes `EXT_texture_filter_anisotropic` up to 16×. */
  anisotropy?: number;
};

/** Warm high-pressure sodium street lamp (aerial night photo look). */
const SODIUM_RGB: readonly [number, number, number] = [1.0, 0.52, 0.14];
/** Cooler white LED / modern facade mix. */
const LED_RGB: readonly [number, number, number] = [0.78, 0.86, 1.0];

export type NightLightAirport = {
  /** Canvas UV in [0,1], +U east, +V south (matches WebMercator stitch). */
  u: number;
  v: number;
  /** Approximate runway heading in degrees clockwise from north. */
  headingDeg?: number;
  /** Relative size of the apron/runway mark (1 ≈ regional hub). */
  scale?: number;
};

export type ShadeNightLightsOpts = {
  /**
   * Extra aerial reddening / soft-core fade for mid/far LOD rings (0 = near, 1 = horizon).
   * Distance haze itself lives in PR #390's terrain shader — this only warms the baked emissive.
   */
  aerialWarmth?: number;
  /** When VIIRS radiance is missing/empty, invent lights from daytime urban structure. */
  allowProcedural?: boolean;
  /** Pixel width of the lights canvas (required for neighbour bloom + airports). */
  width?: number;
  height?: number;
  /**
   * Ground-span diameter in metres for this LOD ring. Used so airport runway marks keep a
   * consistent physical length across near/mid/far canvases (not a canvas-fraction).
   */
  spanM?: number;
  /** Optional runway / apron accents near the configured airport. */
  airports?: readonly NightLightAirport[];
};

/** Nominal half-runway length in metres at `scale === 1` (full strip ≈ 3.6 km). */
const AIRPORT_RUNWAY_HALF_LEN_M = 1_800;
/** Nominal half-runway width in metres at `scale === 1`. */
const AIRPORT_RUNWAY_HALF_WID_M = 28;

/** Stable 0..1 hash from a pixel index — baked once, never time-varying (no flicker). */
function nightHash01(pixelIndex: number, salt = 0): number {
  let h = Math.imul(pixelIndex ^ (0x9e3779b9 + salt), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * Classify daytime satellite RGB into water / park / road / built masks used to shape
 * night-light density (dense cores, arterial grids, dark countryside).
 */
export function classifyGroundNightMask(
  r: number,
  g: number,
  b: number,
): { water: boolean; park: boolean; road: number; built: number; urban: number } {
  const luma = (r + g + b) * (1 / 3);
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const chroma = mx - mn;
  const water = b > r + 9 && b > g && r < 80;
  const park = !water && g > r + 8 && g > b + 5 && luma < 150;
  // Asphalt / concrete corridors: low chroma, mid luma (street grids & arterials).
  const road =
    !water && !park && chroma < 24 && luma > 48 && luma < 165
      ? Math.min(1, (24 - chroma) / 18) * Math.min(1, 1 - Math.abs(luma - 105) / 70)
      : 0;
  // Roofs / dense fabric: brighter, less green than parks.
  const built =
    !water && !park
      ? Math.min(1, Math.max(0, (luma - 55) / 110) * (0.45 + 0.55 * Math.min(1, chroma / 40)))
      : 0;
  const urban = Math.min(1, road * 0.95 + built * 0.7 + (!water && !park && luma > 40 ? 0.12 : 0));
  return { water, park, road, built, urban };
}

/**
 * Turn VIIRS radiance (+ daytime satellite structure) into an aerial night-city emissive map:
 * warm sodium + cool LED point lights, dense cores / street grids, dark water & parks,
 * soft bloom under bright cores. Deterministic — safe to bake once per receiver.
 */
export function shadeNightLights(
  lights: Uint8ClampedArray,
  ground: Uint8ClampedArray,
  opts?: ShadeNightLightsOpts,
): number {
  const n = Math.min(lights.length, ground.length);
  const aerialWarmth = Math.max(0, Math.min(1, opts?.aerialWarmth ?? 0));
  const allowProcedural = opts?.allowProcedural !== false;
  const width = Math.max(1, opts?.width ?? Math.round(Math.sqrt(n / 4)));
  const height = Math.max(1, opts?.height ?? Math.floor(n / 4 / width));

  let sumPower = 0;
  let litSamples = 0;
  for (let i = 0; i < n; i += 4) {
    const p = (lights[i]! * lights[i + 3]!) / 65025;
    if (p > 0.002) {
      sumPower += p;
      litSamples += 1;
    }
  }
  const meanPower = litSamples > 0 ? sumPower / litSamples : 0;
  const useProcedural = allowProcedural && meanPower < 0.004;

  // Scratch RGB float buffer; base lights first, then a second bloom pass so neighbours
  // are never overwritten by later pixel writes.
  const out = new Float32Array((n / 4) * 3);
  const bloomSeeds: number[] = [];
  let glowSum = 0;
  let glowCount = 0;

  for (let i = 0; i < n; i += 4) {
    const r = ground[i]!;
    const g = ground[i + 1]!;
    const b = ground[i + 2]!;
    const { water, park, road, built, urban } = classifyGroundNightMask(r, g, b);

    let power = (lights[i]! * lights[i + 3]!) / 65025;
    if (useProcedural) {
      // Imagery-only fallback: denser lights on built/road fabric, none on water/parks.
      const h = nightHash01(i >>> 2, 0x51);
      power = water || park ? 0 : urban * urban * (0.18 + 0.82 * h) * (0.35 + 0.65 * built + 0.55 * road);
    }

    if (water || park || power < 1e-5) continue;

    // Regional brightness from VIIRS (or procedural), shaped by urban structure.
    const core = Math.pow(Math.min(1, power * (0.55 + 0.9 * urban)), 0.62);
    const suburbSparse = core < 0.22 ? 0.35 + 0.65 * nightHash01(i >>> 2, 0x91) : 1;

    // Tiny point lights: density follows roads / cores; countryside stays sparse.
    // Arterials are dotted (not solid bars) — every ~2nd–3rd candidate pixel wins.
    const hPoint = nightHash01(i >>> 2, 0xa3);
    const hLed = nightHash01(i >>> 2, 0xb7);
    const hLevel = nightHash01(i >>> 2, 0xc1);
    const pointChance =
      0.008 +
      core * 0.28 +
      road * 0.22 +
      built * 0.1 -
      (1 - urban) * 0.1;
    const isPoint = hPoint < Math.max(0.003, pointChance) * suburbSparse;
    const isArterial = road > 0.55 && hPoint < 0.22 + core * 0.18;

    // Cooler LEDs dominate dense cores; sodium dominates sparse suburbs / older grids.
    const ledMix = Math.min(
      1,
      Math.max(0, (core - 0.22) / 0.55) * 0.55 + road * 0.1 + (isArterial ? 0.18 : 0) + hLed * 0.12,
    );

    let level = 0;
    if (isPoint || isArterial) {
      level = (0.38 + 0.62 * hLevel) * (0.28 + 0.72 * core) * (isArterial ? 1.05 : 1);
      // Keep points tiny: most mass in a single pixel; soft bloom added below.
      level = Math.min(1.2, level * (0.95 + core * 0.45));
    } else if (core > 0.38) {
      // Soft sodium wash under bright urban cores only (subtle bloom, not a blob grid).
      level = core * core * 0.07 * (0.35 + 0.65 * urban);
    }

    // Far LOD: redden and tame soft fill so lights dissolve into aerial haze without tiling.
    level *= 1 - aerialWarmth * 0.28;
    const warmG = 1 - aerialWarmth * 0.22;
    const warmB = 1 - aerialWarmth * 0.48;

    const cr = SODIUM_RGB[0]! * (1 - ledMix) + LED_RGB[0]! * ledMix;
    const cg = (SODIUM_RGB[1]! * (1 - ledMix) + LED_RGB[1]! * ledMix) * warmG;
    const cb = (SODIUM_RGB[2]! * (1 - ledMix) + LED_RGB[2]! * ledMix) * warmB;

    const oi = (i >>> 2) * 3;
    out[oi] = cr * level;
    out[oi + 1] = cg * level;
    out[oi + 2] = cb * level;

    if (level > 0.7 && core > 0.45) bloomSeeds.push(i >>> 2, cr, cg, cb, level);

    glowSum += level * (0.65 + 0.35 * ledMix);
    glowCount += 1;
  }

  // Skip neighbour bloom when width/height were inferred poorly (tiny unit-test buffers).
  if (width * height * 4 >= n && width >= 4 && height >= 4) {
    for (let s = 0; s < bloomSeeds.length; s += 5) {
      const idx = bloomSeeds[s]!;
      const cr = bloomSeeds[s + 1]!;
      const cg = bloomSeeds[s + 2]!;
      const cb = bloomSeeds[s + 3]!;
      const level = bloomSeeds[s + 4]!;
      const px = idx % width;
      const py = (idx / width) | 0;
      const glow = level * 0.11 * (1 - aerialWarmth * 0.35);
      const addGlow = (nx: number, ny: number, k: number) => {
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) return;
        const gi = (ny * width + nx) * 3;
        out[gi] = Math.min(1.5, out[gi]! + cr * glow * k);
        out[gi + 1] = Math.min(1.5, out[gi + 1]! + cg * glow * k);
        out[gi + 2] = Math.min(1.5, out[gi + 2]! + cb * glow * k);
      };
      addGlow(px - 1, py, 0.55);
      addGlow(px + 1, py, 0.55);
      addGlow(px, py - 1, 0.55);
      addGlow(px, py + 1, 0.55);
      addGlow(px - 1, py - 1, 0.28);
      addGlow(px + 1, py - 1, 0.28);
      addGlow(px - 1, py + 1, 0.28);
      addGlow(px + 1, py + 1, 0.28);
    }
  }

  if (opts?.airports?.length && width * height * 4 >= n) {
    paintAirportNightLights(out, width, height, opts.airports, aerialWarmth, opts.spanM);
  }

  for (let i = 0, p = 0; i < n; i += 4, p += 3) {
    const r = ground[i]!;
    const g = ground[i + 1]!;
    const b = ground[i + 2]!;
    const { water, park } = classifyGroundNightMask(r, g, b);
    // Water / parks stay dark even if a neighbouring core bloomed into them.
    if (water || park) {
      lights[i] = 0;
      lights[i + 1] = 0;
      lights[i + 2] = 0;
      lights[i + 3] = 255;
      continue;
    }
    lights[i] = Math.min(255, Math.round(out[p]! * 255));
    lights[i + 1] = Math.min(255, Math.round(out[p + 1]! * 255));
    lights[i + 2] = Math.min(255, Math.round(out[p + 2]! * 255));
    lights[i + 3] = 255;
  }

  return glowCount > 0 ? Math.min(1, glowSum / glowCount) : 0;
}

/**
 * Paint cool runway edge lights + warm apron cluster for nearby airports.
 * `headingDeg` is clockwise from north; canvas axes are +U east / +V south, so the
 * runway direction is `(sin θ, −cos θ)`. Lengths are derived from physical metres via
 * `spanM / width` so the same airport stays ~3.6 km across every LOD ring.
 */
export function paintAirportNightLights(
  outRgb: Float32Array,
  width: number,
  height: number,
  airports: readonly NightLightAirport[],
  aerialWarmth = 0,
  spanM?: number,
): void {
  const fade = 1 - aerialWarmth * 0.35;
  const span = Math.max(1_000, spanM ?? width * 30);
  const metresPerPx = span / Math.max(1, width);
  for (const ap of airports) {
    const cx = Math.round(ap.u * (width - 1));
    const cy = Math.round(ap.v * (height - 1));
    if (cx < 2 || cy < 2 || cx >= width - 2 || cy >= height - 2) continue;
    const scale = Math.max(0.45, Math.min(1.8, ap.scale ?? 1));
    const heading = ((ap.headingDeg ?? 70) * Math.PI) / 180;
    // Compass CW-from-north → canvas east/south unit vector.
    const east = Math.sin(heading);
    const south = -Math.cos(heading);
    // Perpendicular (heading + 90°) for edge lights / apron offset.
    const perpE = Math.cos(heading);
    const perpS = Math.sin(heading);
    const halfLen = Math.max(4, Math.round((AIRPORT_RUNWAY_HALF_LEN_M * scale) / metresPerPx));
    const halfWid = Math.max(1, Math.round((AIRPORT_RUNWAY_HALF_WID_M * scale) / metresPerPx));

    const setPx = (x: number, y: number, r: number, g: number, b: number) => {
      if (x < 0 || y < 0 || x >= width || y >= height) return;
      const i = (y * width + x) * 3;
      outRgb[i] = Math.min(1.6, Math.max(outRgb[i]!, r));
      outRgb[i + 1] = Math.min(1.6, Math.max(outRgb[i + 1]!, g));
      outRgb[i + 2] = Math.min(1.6, Math.max(outRgb[i + 2]!, b));
    };

    // Runway centreline + edge LEDs (cool white).
    for (let t = -halfLen; t <= halfLen; t++) {
      const bx = cx + east * t;
      const by = cy + south * t;
      const onEdge = Math.abs(t) % 3 === 0;
      const bright = onEdge ? 1.15 * fade : 0.55 * fade;
      setPx(Math.round(bx), Math.round(by), 0.85 * bright, 0.9 * bright, 1.0 * bright);
      setPx(
        Math.round(bx - perpE * halfWid),
        Math.round(by - perpS * halfWid),
        0.7 * bright,
        0.78 * bright,
        0.95 * bright,
      );
      setPx(
        Math.round(bx + perpE * halfWid),
        Math.round(by + perpS * halfWid),
        0.7 * bright,
        0.78 * bright,
        0.95 * bright,
      );
    }
    // Warm apron / terminal pad beside the mid-runway.
    const apronR = Math.max(2, Math.round((120 * scale) / metresPerPx));
    const ox = Math.round(cx - perpE * (halfWid + apronR * 0.8));
    const oy = Math.round(cy - perpS * (halfWid + apronR * 0.8));
    for (let dy = -apronR; dy <= apronR; dy++) {
      for (let dx = -apronR; dx <= apronR; dx++) {
        if (dx * dx + dy * dy > apronR * apronR) continue;
        const h = nightHash01((oy + dy) * width + (ox + dx), 0xd3);
        if (h > 0.55) continue;
        const warm = (0.35 + 0.55 * h) * fade;
        setPx(ox + dx, oy + dy, 1.0 * warm, 0.55 * warm, 0.16 * warm);
      }
    }
  }
}

/** Major airports used for optional runway/apron night accents when inside the ground span. */
const NIGHT_LIGHT_AIRPORTS: readonly {
  lat: number;
  lon: number;
  headingDeg: number;
  scale: number;
}[] = [
  { lat: -33.9461, lon: 151.1772, headingDeg: 160, scale: 1.15 }, // SYD
  { lat: -33.9244, lon: 150.9883, headingDeg: 110, scale: 0.7 }, // Bankstown
  { lat: 51.47, lon: -0.4543, headingDeg: 90, scale: 1.25 }, // LHR
  { lat: 51.1537, lon: -0.1821, headingDeg: 80, scale: 1.0 }, // LGW
  { lat: 40.6413, lon: -73.7781, headingDeg: 40, scale: 1.2 }, // JFK
  { lat: 40.7769, lon: -73.874, headingDeg: 40, scale: 0.85 }, // LGA
  { lat: 40.6895, lon: -74.1745, headingDeg: 40, scale: 1.0 }, // EWR
  { lat: 35.5494, lon: 139.7798, headingDeg: 40, scale: 1.15 }, // HND
  { lat: 33.9416, lon: -118.4085, headingDeg: 70, scale: 1.2 }, // LAX
  { lat: 49.0097, lon: 2.5479, headingDeg: 90, scale: 1.15 }, // CDG
  { lat: 48.7262, lon: 2.3652, headingDeg: 70, scale: 0.9 }, // ORY
  { lat: 10.8188, lon: 106.6519, headingDeg: 70, scale: 1.1 }, // SGN / Ho Chi Minh
];

/** Map nearby airports into canvas UV for the current receiver-centred stitch. */
export function nightLightAirportsForReceiver(
  lat: number,
  lon: number,
  spanM: number,
): NightLightAirport[] {
  const half = spanM * 0.5;
  const out: NightLightAirport[] = [];
  for (const ap of NIGHT_LIGHT_AIRPORTS) {
    const [eastM, , southM] = llToLocal(ap.lat, ap.lon, { lat, lon });
    if (Math.abs(eastM) > half * 0.92 || Math.abs(southM) > half * 0.92) continue;
    out.push({
      u: 0.5 + eastM / spanM,
      v: 0.5 + southM / spanM,
      headingDeg: ap.headingDeg,
      scale: ap.scale,
    });
  }
  return out;
}

/** Keep night-light points sharp; mild mips only so distant LODs don't sparkle-alias. */
export function configureNightLightsTexture(tex: THREE.Texture, anisotropy = 2): void {
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = Math.max(1, Math.min(4, anisotropy));
  tex.needsUpdate = true;
}

export type EarthGroundScenery = {
  /** Near high-res satellite + Terrarium mesh (retained as primary surface handle). */
  mesh: THREE.Mesh;
  /** Group holding concentric curved Earth LOD rings (near / mid / far / skirt / limb). */
  group: THREE.Group;
  applyDayNight(
    solarElevationDeg: number,
    horizonColor?: THREE.Color,
    weather?: { cloudCover?: number; precip?: boolean },
  ): void;
  /** Synchronise satellite ground geometry & elevation lookup scale with the active radar range (km). */
  setRangeKm(rangeKm: number): void;
  updateReceiver(
    lat: number,
    lon: number,
    solarElevationDeg: number,
    horizonColor?: THREE.Color,
    rangeKm?: number,
    weather?: { cloudCover?: number; precip?: boolean },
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
  const farSpanWorld = (RS_EARTH_FAR_SPAN_METRES / RS_HORIZ_METRES) * RS_WORLD_SPAN;
  const outerSpanWorld = (RS_EARTH_OUTER_SPAN_METRES / RS_HORIZ_METRES) * RS_WORLD_SPAN;
  const loader: EarthGroundLoader = opts?.loader ?? stitchEarthGround;
  const lightLoader = opts?.lightLoader ?? stitchEarthImageryRing;
  const now = opts?.now ?? (() => Date.now());
  const tilesEnabled = opts?.enabled ?? earthTilesEnabled();
  const maxAniso = opts?.anisotropy ?? detectMaxAnisotropy(16);
  const aerial = createAerialPerspectiveUniforms(12_000);

  let activeHorizScale = 1.0;
  let lastCloud01 = 0.2;
  let lastPrecip = false;

  const group = new THREE.Group();
  group.name = "curved-earth-group";

  // Wide radial cross-fades so LOD rings dissolve without hard seams or popping.
  const innerAlpha = buildRadialAlphaMap(0.62, 0.98);
  const midAlpha = buildRadialAlphaMap(0.55, 0.98);
  const farAlpha = buildRadialAlphaMap(0.5, 0.985);
  const outerAlpha = buildRadialAlphaMap(0.48, 0.99);

  // Layer 1: Near high-resolution satellite + Terrarium relief disc (z13)
  const geo = new THREE.PlaneGeometry(spanWorld, spanWorld, INNER_SEG, INNER_SEG);
  geo.rotateX(-Math.PI / 2);
  const innerBaseXZ = capturePlaneBaseXZ(geo);
  displaceTerrainPlane(geo, { baseXZ: innerBaseXZ, horizScale: activeHorizScale, yOffset: 0 });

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
    // Keep the crisp near disc above the mid LOD without z-fighting at the seam.
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  attachAerialPerspective(mat, aerial, 0.35);

  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.renderOrder = 3;
  mesh.frustumCulled = false;
  mesh.name = "earth-ground";

  // Layer 2: Mid DEM+satellite ring (z11 — Blue Mountains / Wollongong scale)
  const midGeo = new THREE.PlaneGeometry(midSpanWorld, midSpanWorld, MID_SEG, MID_SEG);
  midGeo.rotateX(-Math.PI / 2);
  const midBaseXZ = capturePlaneBaseXZ(midGeo);
  // Tiny z-bias only — physical curvature already separates rings; avoid artificial bowls.
  displaceTerrainPlane(midGeo, { baseXZ: midBaseXZ, horizScale: activeHorizScale, yOffset: -0.35 });

  const midMat = new THREE.MeshStandardMaterial({
    color: 0x192a3f,
    metalness: 0.04,
    roughness: 0.9,
    emissive: 0x060d18,
    emissiveIntensity: 0.1,
    alphaMap: midAlpha,
    transparent: true,
    alphaTest: 0.04,
    depthWrite: false,
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
  attachAerialPerspective(midMat, aerial, 0.7);
  const midMesh = new THREE.Mesh(midGeo, midMat);
  midMesh.renderOrder = 2;
  midMesh.frustumCulled = false;
  midMesh.name = "earth-ground-mid";

  // Layer 3: Far satellite ring (z9 — toward cruise geometric horizon)
  const farGeo = new THREE.PlaneGeometry(farSpanWorld, farSpanWorld, FAR_SEG, FAR_SEG);
  farGeo.rotateX(-Math.PI / 2);
  const farBaseXZ = capturePlaneBaseXZ(farGeo);
  displaceTerrainPlane(farGeo, { baseXZ: farBaseXZ, horizScale: activeHorizScale, yOffset: -0.7 });

  const farMat = new THREE.MeshStandardMaterial({
    color: 0x172839,
    metalness: 0.045,
    roughness: 0.91,
    emissive: 0x0a1524,
    emissiveIntensity: 0.14,
    alphaMap: farAlpha,
    transparent: true,
    alphaTest: 0.03,
    depthWrite: false,
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 2,
  });
  attachAerialPerspective(farMat, aerial, 0.92);
  const farMesh = new THREE.Mesh(farGeo, farMat);
  farMesh.renderOrder = 1;
  farMesh.frustumCulled = false;
  farMesh.name = "earth-ground-far";

  // Layer 4: Low-detail skirt past the far ring so no terrain edge / void remains
  const outerGeo = new THREE.PlaneGeometry(outerSpanWorld, outerSpanWorld, OUTER_SEG, OUTER_SEG);
  outerGeo.rotateX(-Math.PI / 2);
  const outerBaseXZ = capturePlaneBaseXZ(outerGeo);
  displaceTerrainPlane(outerGeo, { baseXZ: outerBaseXZ, horizScale: activeHorizScale, yOffset: -1.2 });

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
  attachAerialPerspective(outerMat, aerial, 1.0);
  const outerMesh = new THREE.Mesh(outerGeo, outerMat);
  outerMesh.renderOrder = 0;
  outerMesh.frustumCulled = false;
  outerMesh.name = "earth-ground-outer";

  // Horizon limb: sky-coloured disc beyond the skirt so steep pitch never shows a void
  const limbGeo = new THREE.PlaneGeometry(outerSpanWorld * 1.45, outerSpanWorld * 1.45, 48, 48);
  limbGeo.rotateX(-Math.PI / 2);
  const limbBaseXZ = capturePlaneBaseXZ(limbGeo);
  displaceTerrainPlane(limbGeo, { baseXZ: limbBaseXZ, horizScale: 1.0, yOffset: -2.5 });
  const limbMat = new THREE.MeshBasicMaterial({
    color: 0x4c78a8,
    transparent: true,
    opacity: 0.94,
    alphaMap: outerAlpha,
    depthWrite: false,
    depthTest: true,
  });
  const limbMesh = new THREE.Mesh(limbGeo, limbMat);
  limbMesh.renderOrder = -1;
  limbMesh.frustumCulled = false;
  limbMesh.name = "earth-horizon-limb";

  // Quiet sea-level specular plane so coastal edges stay sharp over dark ocean DEM zeros.
  const seaGeo = new THREE.CircleGeometry(spanWorld * 0.52, 64);
  seaGeo.rotateX(-Math.PI / 2);
  const seaMat = new THREE.MeshStandardMaterial({
    color: 0x0a2740,
    metalness: 0.55,
    roughness: 0.28,
    transparent: true,
    opacity: 0.22,
    depthWrite: false,
  });
  const seaMesh = new THREE.Mesh(seaGeo, seaMat);
  seaMesh.position.y = 0.15;
  seaMesh.renderOrder = 2.5;
  seaMesh.frustumCulled = false;
  seaMesh.name = "earth-sea-sheen";

  group.add(limbMesh, outerMesh, farMesh, midMesh, seaMesh, mesh);

  let textures: EarthGroundTextures | null = null;
  let elevRgba: Uint8ClampedArray | null = null;
  let elevW = 0;
  let elevH = 0;
  let midElevRgba: Uint8ClampedArray | null = null;
  let midElevW = 0;
  let midElevH = 0;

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
  /** Mean baked city-light level (0..1) — drives soft horizon sky glow over the urban core. */
  let cityGlow01 = 0;

  function sampleElevRaw(worldX: number, worldZ: number): number {
    const activeInnerSpan = spanWorld * activeHorizScale;
    const activeMidSpan = midSpanWorld * activeHorizScale;
    const innerHalf = activeInnerSpan * 0.5;
    const r = Math.hypot(worldX, worldZ);

    // Prefer crisp inner DEM inside ~92% of the inner disc; blend to mid DEM across the seam.
    // When mid DEM is present, sample inner untapered so the blend weight is applied once
    // (avoid a circular depression from double-tapering identical heightfields).
    if (elevRgba && elevW > 0 && elevH > 0 && r <= innerHalf) {
      const blending = r > innerHalf * 0.88 && !!midElevRgba;
      const inner = sampleHeightfieldWorld(
        elevRgba,
        elevW,
        elevH,
        worldX,
        worldZ,
        activeInnerSpan,
        blending ? 1 : 0.88,
      );
      if (!blending) return inner;
      const mid = sampleHeightfieldWorld(midElevRgba!, midElevW, midElevH, worldX, worldZ, activeMidSpan, 0.78);
      const t = (r / innerHalf - 0.88) / 0.12;
      return inner * (1 - t) + mid * t;
    }
    if (midElevRgba && midElevW > 0 && midElevH > 0) {
      return sampleHeightfieldWorld(midElevRgba, midElevW, midElevH, worldX, worldZ, activeMidSpan, 0.78);
    }
    return 0;
  }

  function sampleSurfaceYAt(worldX: number, worldZ: number): number {
    return earthCurvatureDropWorld(worldX, worldZ) + sampleElevRaw(worldX, worldZ);
  }

  function rebuildRangeGeometry(): void {
    displaceTerrainPlane(geo, {
      baseXZ: innerBaseXZ,
      horizScale: activeHorizScale,
      yOffset: 0,
      elevFn: sampleElevRaw,
    });
    displaceTerrainPlane(midGeo, {
      baseXZ: midBaseXZ,
      horizScale: activeHorizScale,
      yOffset: -0.35,
      elevFn: sampleElevRaw,
    });
    displaceTerrainPlane(farGeo, { baseXZ: farBaseXZ, horizScale: activeHorizScale, yOffset: -0.7 });
    displaceTerrainPlane(outerGeo, { baseXZ: outerBaseXZ, horizScale: activeHorizScale, yOffset: -1.2 });
    displaceTerrainPlane(limbGeo, {
      baseXZ: limbBaseXZ,
      horizScale: Math.max(1.0, activeHorizScale),
      yOffset: -2.5,
    });
    seaMesh.scale.setScalar(activeHorizScale);
    surfaceRevision += 1;
  }

  function setRangeKm(rangeKm: number): void {
    const horizMetres = Math.max(25_000, Math.min(180_000, (Number.isFinite(rangeKm) ? rangeKm : 50) * 1000));
    const nextScale = RS_HORIZ_METRES / horizMetres;
    if (Math.abs(nextScale - activeHorizScale) < 1e-4) return;
    activeHorizScale = nextScale;
    rebuildRangeGeometry();
  }

  function readElevCanvas(elev: HTMLCanvasElement): { rgba: Uint8ClampedArray | null; w: number; h: number } {
    const w = elev.width;
    const h = elev.height;
    if (w <= 0 || h <= 0) return { rgba: null, w: 0, h: 0 };
    try {
      const ctx = elev.getContext("2d");
      if (!ctx) return { rgba: null, w: 0, h: 0 };
      return { rgba: ctx.getImageData(0, 0, w, h).data, w, h };
    } catch {
      return { rgba: null, w: 0, h: 0 };
    }
  }

  function applyHeights(elev: HTMLCanvasElement, midElev?: HTMLCanvasElement): void {
    const inner = readElevCanvas(elev);
    elevRgba = inner.rgba;
    elevW = inner.w;
    elevH = inner.h;
    if (midElev) {
      const mid = readElevCanvas(midElev);
      midElevRgba = mid.rgba;
      midElevW = mid.w;
      midElevH = mid.h;
    }
    displaceTerrainPlane(geo, {
      baseXZ: innerBaseXZ,
      horizScale: activeHorizScale,
      yOffset: 0,
      elevFn: sampleElevRaw,
    });
    displaceTerrainPlane(midGeo, {
      baseXZ: midBaseXZ,
      horizScale: activeHorizScale,
      yOffset: -0.35,
      elevFn: sampleElevRaw,
    });
    surfaceRevision += 1;
  }

  function applyImageryTo(targetMat: THREE.MeshStandardMaterial, canvas: HTMLCanvasElement, anisotropy = maxAniso): void {
    const tex = new THREE.CanvasTexture(canvas);
    configureSatelliteTexture(tex, anisotropy);
    if (targetMat.map) targetMat.map.dispose();
    targetMat.map = tex;
    targetMat.needsUpdate = true;
  }

  function applyDayNight(
    solarElevationDeg: number,
    horizonColor?: THREE.Color,
    weather?: { cloudCover?: number; precip?: boolean },
  ): void {
    lastSolarEl = solarElevationDeg;
    if (weather?.cloudCover !== undefined) {
      lastCloud01 = Math.max(0, Math.min(1, weather.cloudCover / 100));
    }
    if (weather?.precip !== undefined) lastPrecip = weather.precip;
    const { bright, warmth } = groundDayNightTint(solarElevationDeg);
    const night = 1 - THREE.MathUtils.smoothstep(solarElevationDeg, -9, 2);
    const haze = aerialHazeStrength(solarElevationDeg, lastCloud01, lastPrecip);
    aerial.uHazeStrength.value = haze;
    if (horizonColor) aerial.uHorizon.value.copy(horizonColor);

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
        m.emissiveIntensity = hazeBlend * (0.55 + haze * 0.45);
      } else {
        m.emissive.setRGB(
          solarElevationDeg < -4 ? 0.06 : warmth * 0.1,
          solarElevationDeg < -4 ? 0.08 : warmth * 0.07,
          solarElevationDeg < -4 ? 0.13 : warmth * 0.03,
        );
        m.emissiveIntensity = solarElevationDeg < -4 ? 0.26 : 0.06;
      }
    };

    tintSurface(mat, 0.04);
    tintSurface(midMat, 0.16);
    tintSurface(farMat, 0.28);
    tintSurface(outerMat, 0.4);
    seaMat.opacity = solarElevationDeg < -4 ? 0.08 : 0.18 + night * 0.04;
    seaMat.color.setRGB(0.04 * bright, 0.14 * bright, 0.24 * bright);

    // Soft sodium sky glow over the city near the horizon (aerial night photography).
    const citySky = night * cityGlow01;
    if (horizonColor) {
      limbMat.color.copy(horizonColor).lerp(new THREE.Color(0x162b44), 0.22);
      limbMat.opacity = 0.9 + (1 - night) * 0.06;
      if (citySky > 0.02) {
        limbMat.color.lerp(new THREE.Color(0xc87838), citySky * 0.22);
      }
    } else {
      limbMat.color.setRGB(
        0.16 * bright + citySky * 0.28,
        0.28 * bright + citySky * 0.12,
        0.44 * bright + citySky * 0.04,
      );
    }
  }

  async function loadLights(
    target: THREE.MeshStandardMaterial,
    imagery: HTMLCanvasElement,
    span: number,
    signal: AbortSignal,
    aerialWarmth: number,
  ): Promise<void> {
    const canvas = await lightLoader(loadedLat, loadedLon, span, {
      kind: "lights",
      signal,
      outSize: imagery.width,
      maxTiles: 16,
      minZoom: 2,
    });
    if (disposed || signal.aborted) return;
    const ctx = canvas.getContext("2d");
    const surface = imagery.getContext("2d");
    if (!ctx || !surface) return;
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const ground = surface.getImageData(0, 0, canvas.width, canvas.height).data;
    const airports =
      aerialWarmth < 0.55 ? nightLightAirportsForReceiver(loadedLat, loadedLon, span) : [];
    const glow = shadeNightLights(pixels.data, ground, {
      width: canvas.width,
      height: canvas.height,
      spanM: span,
      aerialWarmth,
      allowProcedural: true,
      airports,
    });
    // Near ring owns the city-glow signal for the horizon limb.
    if (aerialWarmth < 0.08) cityGlow01 = glow;
    ctx.putImageData(pixels, 0, 0);
    if (target.emissiveMap) target.emissiveMap.dispose();
    const map = new THREE.CanvasTexture(canvas);
    configureNightLightsTexture(map, Math.min(2, maxAniso));
    target.emissiveMap = map;
    target.needsUpdate = true;
    applyDayNight(lastSolarEl);
  }

  function requestNightLights(): void {
    if (lastSolarEl >= 2 || !textures || !abort || lightsRequested) return;
    lightsRequested = true;
    // Independent of the base tile load: an offline lights layer must not
    // delay or discard terrain. Changing receiver aborts all three requests.
    const { imagery, midImagery, farImagery, outerImagery } = textures;
    const { signal } = abort;
    void Promise.allSettled([
      loadLights(mat, imagery, spanM, signal, 0),
      midImagery && loadLights(midMat, midImagery, RS_EARTH_MID_SPAN_METRES, signal, 0.35),
      farImagery && loadLights(farMat, farImagery, RS_EARTH_FAR_SPAN_METRES, signal, 0.55),
      outerImagery && loadLights(outerMat, outerImagery, RS_EARTH_OUTER_SPAN_METRES, signal, 0.72),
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
    if (farMat.map) {
      farMat.map.dispose();
      farMat.map = null;
    }
    if (outerMat.map) {
      outerMat.map.dispose();
      outerMat.map = null;
    }
    for (const m of [mat, midMat, farMat, outerMat]) {
      m.emissiveMap?.dispose();
      m.emissiveMap = null;
    }
    lightsRequested = false;
    cityGlow01 = 0;
    elevRgba = null;
    elevW = 0;
    elevH = 0;
    midElevRgba = null;
    midElevW = 0;
    midElevH = 0;
    textures = null;
    loadedKey = null;
    displaceTerrainPlane(geo, { baseXZ: innerBaseXZ, horizScale: activeHorizScale, yOffset: 0 });
    displaceTerrainPlane(midGeo, { baseXZ: midBaseXZ, horizScale: activeHorizScale, yOffset: -0.35 });
    surfaceRevision += 1;
    mat.needsUpdate = true;
    midMat.needsUpdate = true;
    farMat.needsUpdate = true;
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
      applyImageryTo(mat, stitched.imagery, maxAniso);
      if (stitched.midImagery) applyImageryTo(midMat, stitched.midImagery, maxAniso);
      if (stitched.farImagery) applyImageryTo(farMat, stitched.farImagery, maxAniso);
      if (stitched.outerImagery) applyImageryTo(outerMat, stitched.outerImagery, Math.max(4, Math.min(maxAniso, 12)));
      applyHeights(stitched.elevation, stitched.midElevation);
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
    weather?: { cloudCover?: number; precip?: boolean },
  ): void {
    if (rangeKm !== undefined) setRangeKm(rangeKm);
    applyDayNight(solarElevationDeg, horizonColor, weather);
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
    for (const m of [mat, midMat, farMat, outerMat]) m.emissiveMap?.dispose();
    geo.dispose();
    mat.map?.dispose();
    mat.dispose();
    midGeo.dispose();
    midMat.map?.dispose();
    midMat.dispose();
    farGeo.dispose();
    farMat.map?.dispose();
    farMat.dispose();
    outerGeo.dispose();
    outerMat.map?.dispose();
    outerMat.dispose();
    limbGeo.dispose();
    limbMat.dispose();
    seaGeo.dispose();
    seaMat.dispose();
    innerAlpha?.dispose();
    midAlpha?.dispose();
    farAlpha?.dispose();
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
