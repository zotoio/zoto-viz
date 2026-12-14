/**
 * High-res satellite + Terrarium DEM helpers for rtl-sdr-airspace.
 *
 * World frame (verified): +X East, +Y Up, +Z South, origin at receiver (lat, lon).
 * Web Mercator tile +V points south, matching +Z; +U points east, matching +X.
 */
import * as THREE from "three";
import {
  earthCurvatureDropWorld,
  geometricHorizonWorld,
  llToLocal,
  localToLatLon,
  RS_HORIZ_METRES,
  RS_VERTICAL_SCALE,
  RS_WORLD_SPAN,
  terrariumHeightM,
} from "../../../plugins/sdk/rtl-sdr-airspace-geo";

/**
 * Soft vertical scale so headlands/Blue Mountains read clearly without clipping low aircraft.
 * Must stay identical to {@link RS_VERTICAL_SCALE} so aircraft altitude and DEM share one factor.
 * Not a curvature exaggeration — planetary drop stays at true Earth radius (exaggeration = 1).
 */
export const TERRAIN_HEIGHT_SCALE = RS_VERTICAL_SCALE;
export const MAX_TERRAIN_DISP_M = 1100;

/** Shared uniforms for distance → sky-horizon aerial perspective on terrain materials. */
export type AerialPerspectiveUniforms = {
  uHorizon: { value: THREE.Color };
  uHazeStrength: { value: number };
  uHazeStart: { value: number };
  uHazeEnd: { value: number };
};

/** Build aerial-perspective uniforms sized to a typical cruise / overview eye height. */
export function createAerialPerspectiveUniforms(eyeHeightM = 12_000): AerialPerspectiveUniforms {
  const horizonWu = geometricHorizonWorld(eyeHeightM);
  return {
    uHorizon: { value: new THREE.Color(0x9ab8d0) },
    uHazeStrength: { value: 0.55 },
    uHazeStart: { value: horizonWu * 0.18 },
    uHazeEnd: { value: horizonWu * 0.98 },
  };
}

/**
 * Physically plausible exponential fog density (FogExp2) from met visibility, cloud cover,
 * sun elevation and precipitation. Tuned so the 50 km radar basin stays readable while the
 * far LOD / horizon skirt dissolves into the sky colour.
 */
export function aerialFogDensity(opts: {
  visibilityM: number;
  cloudCover: number;
  solarElevationDeg: number;
  precip?: boolean;
}): number {
  const visM = Math.max(2_500, Math.min(40_000, Number.isFinite(opts.visibilityM) ? opts.visibilityM : 20_000));
  const cloud = Math.max(0, Math.min(1, (Number.isFinite(opts.cloudCover) ? opts.cloudCover : 0) / 100));
  const el = Number.isFinite(opts.solarElevationDeg) ? opts.solarElevationDeg : 20;
  // Reference: clear 20 km vis → modest density; scale inversely with visibility.
  let dens = 0.000055 * (20_000 / visM);
  dens *= 1 + cloud * 0.55;
  if (opts.precip) dens *= 1.35;
  // Daytime Rayleigh scatter is stronger; night haze is cooler / thinner.
  if (el < -6) dens *= 0.7;
  else if (el < 2) dens *= 0.88 + Math.max(0, (el + 6) / 8) * 0.12;
  else if (el > 25) dens *= 1.05;
  // Keep absolute range safe for ultrawide / high-alt cameras (no milky smear over the basin).
  return Math.max(0.000028, Math.min(0.00022, dens));
}

/**
 * Patch a MeshStandardMaterial so distant fragments gently lerp into the sky horizon colour.
 * Uses world-XZ distance from the receiver origin (terrain is centred there).
 */
export function attachAerialPerspective(
  mat: THREE.MeshStandardMaterial,
  uniforms: AerialPerspectiveUniforms,
  strengthScale = 1,
): void {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uHorizon = uniforms.uHorizon;
    shader.uniforms.uHazeStrength = uniforms.uHazeStrength;
    shader.uniforms.uHazeStart = uniforms.uHazeStart;
    shader.uniforms.uHazeEnd = uniforms.uHazeEnd;
    shader.uniforms.uHazeRingScale = { value: strengthScale };
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
varying vec3 vAerialWorldPos;`,
      )
      .replace(
        "#include <worldpos_vertex>",
        `#include <worldpos_vertex>
vAerialWorldPos = (modelMatrix * vec4( transformed, 1.0 )).xyz;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
uniform vec3 uHorizon;
uniform float uHazeStrength;
uniform float uHazeStart;
uniform float uHazeEnd;
uniform float uHazeRingScale;
varying vec3 vAerialWorldPos;`,
      )
      .replace(
        // Three r152+ / 0.186 MeshStandardMaterial uses opaque_fragment (not legacy output_fragment).
        "#include <opaque_fragment>",
        `float aerialDist = length( vAerialWorldPos.xz );
float aerialT = smoothstep( uHazeStart, uHazeEnd, aerialDist ) * uHazeStrength * uHazeRingScale;
outgoingLight = mix( outgoingLight, uHorizon, clamp( aerialT, 0.0, 0.92 ) );
#include <opaque_fragment>`,
      );
  };
  mat.customProgramCacheKey = () => `rs-aerial-${strengthScale.toFixed(2)}`;
  mat.needsUpdate = true;
}

/** Haze strength multiplier from sun elevation + cloud cover (0..1 weather cloud). */
export function aerialHazeStrength(solarElevationDeg: number, cloudCover01: number, precip = false): number {
  const cloud = Math.max(0, Math.min(1, cloudCover01));
  const el = Number.isFinite(solarElevationDeg) ? solarElevationDeg : 20;
  let s = 0.42 + cloud * 0.28;
  if (precip) s += 0.12;
  if (el < -6) s *= 0.78;
  else if (el < 4) s *= 0.9 + Math.max(0, (el + 6) / 10) * 0.1;
  return Math.max(0.28, Math.min(0.85, s));
}

/** Decode Mapzen Terrarium RGB → metres (land clamped ≥ 0, ocean → 0). */
export function decodeTerrariumElevationM(r: number, g: number, b: number): number {
  return Math.max(0, terrariumHeightM(r, g, b));
}

/** Detect GPU max anisotropy (capped at 16×) without requiring a live Three renderer. */
export function detectMaxAnisotropy(cap = 16): number {
  if (typeof document === "undefined") return Math.min(8, cap);
  try {
    const canvas = document.createElement("canvas");
    const gl =
      (canvas.getContext("webgl2") as WebGL2RenderingContext | null) ||
      (canvas.getContext("webgl") as WebGLRenderingContext | null);
    if (!gl) return Math.min(8, cap);
    const ext =
      gl.getExtension("EXT_texture_filter_anisotropic") ||
      gl.getExtension("WEBKIT_EXT_texture_filter_anisotropic") ||
      gl.getExtension("MOZ_EXT_texture_filter_anisotropic");
    if (!ext) return 1;
    const max = gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT) as number;
    return Math.max(1, Math.min(cap, Number.isFinite(max) ? max : 1));
  } catch {
    return Math.min(8, cap);
  }
}

/** Configure a satellite canvas texture for crisp grazing-angle horizon detail. */
export function configureSatelliteTexture(tex: THREE.Texture, anisotropy: number): void {
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = Math.max(1, anisotropy);
  tex.needsUpdate = true;
}

/**
 * Local metres → Three.js world XZ using the shared frame:
 * East → +X, South → +Z (North → −Z, West → −X).
 */
export function localMetresToWorldXZ(eastM: number, southM: number, horizMetres = RS_HORIZ_METRES): {
  x: number;
  z: number;
} {
  const span = Math.max(1, horizMetres);
  return {
    x: (eastM / span) * RS_WORLD_SPAN,
    z: (southM / span) * RS_WORLD_SPAN,
  };
}

/** Inverse of {@link localMetresToWorldXZ}. */
export function worldXZToLocalMetres(worldX: number, worldZ: number, horizMetres = RS_HORIZ_METRES): {
  eastM: number;
  southM: number;
} {
  const span = Math.max(1, horizMetres);
  return {
    eastM: (worldX / RS_WORLD_SPAN) * span,
    southM: (worldZ / RS_WORLD_SPAN) * span,
  };
}

/** Compass check helper: a point due North of the receiver must land on −Z. */
export function northOffsetWorldZ(metresNorth: number, horizMetres = RS_HORIZ_METRES): number {
  return localMetresToWorldXZ(0, -metresNorth, horizMetres).z;
}

/** Lat/lon offset from receiver → world XZ, verifying WebMercator ↔ local alignment. */
export function latLonOffsetToWorldXZ(
  lat: number,
  lon: number,
  origin: { lat: number; lon: number },
  horizMetres = RS_HORIZ_METRES,
): { x: number; z: number } {
  const [eastM, , southM] = llToLocal(lat, lon, origin);
  return localMetresToWorldXZ(eastM, southM, horizMetres);
}

/** Round-trip sanity: world XZ → lat/lon near the origin. */
export function worldXZToLatLon(
  worldX: number,
  worldZ: number,
  origin: { lat: number; lon: number },
  horizMetres = RS_HORIZ_METRES,
): { lat: number; lon: number } {
  const { eastM, southM } = worldXZToLocalMetres(worldX, worldZ, horizMetres);
  return localToLatLon(eastM, southM, origin);
}

/** Convert Terrarium metres to world Y relief units (never negative). */
export function elevationMetresToWorldRelief(heightM: number, scale = TERRAIN_HEIGHT_SCALE): number {
  const clamped = Math.max(0, Math.min(MAX_TERRAIN_DISP_M, heightM));
  return clamped * (RS_WORLD_SPAN / RS_HORIZ_METRES) * scale;
}

/** Bilinear-ish nearest sample of a Terrarium RGBA heightfield in world XZ. */
export function sampleHeightfieldWorld(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  worldX: number,
  worldZ: number,
  spanWorld: number,
  rimStart = 0.72,
): number {
  if (!rgba.length || width <= 0 || height <= 0 || spanWorld <= 0) return 0;
  const half = spanWorld * 0.5;
  if (Math.abs(worldX) > half || Math.abs(worldZ) > half) return 0;
  const u = Math.max(0, Math.min(width - 1, Math.floor((worldX / spanWorld + 0.5) * width)));
  const v = Math.max(0, Math.min(height - 1, Math.floor((worldZ / spanWorld + 0.5) * height)));
  const idx = (v * width + u) * 4;
  const hM = decodeTerrariumElevationM(rgba[idx]!, rgba[idx + 1]!, rgba[idx + 2]!);
  const rFrac = Math.hypot(worldX, worldZ) / half;
  const rimTaper = rFrac > rimStart ? Math.max(0, 1 - (rFrac - rimStart) / (1 - rimStart)) : 1;
  return elevationMetresToWorldRelief(hM) * rimTaper;
}

export type DisplacePlaneOpts = {
  baseXZ: Float32Array;
  horizScale: number;
  yOffset?: number;
  elevFn?: (wx: number, wz: number) => number;
};

/** Displace a horizontal PlaneGeometry onto Earth curvature (+ optional DEM), then recompute normals. */
export function displaceTerrainPlane(geo: THREE.PlaneGeometry, opts: DisplacePlaneOpts): void {
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const yOffset = opts.yOffset ?? 0;
  for (let i = 0; i < pos.count; i++) {
    const wx = opts.baseXZ[i * 2]! * opts.horizScale;
    const wz = opts.baseXZ[i * 2 + 1]! * opts.horizScale;
    const drop = earthCurvatureDropWorld(wx, wz);
    const elev = opts.elevFn ? opts.elevFn(wx, wz) : 0;
    pos.setXYZ(i, wx, drop + elev + yOffset, wz);
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
}

/** Capture rest-pose XZ from a horizontal plane (after rotateX(-π/2)). */
export function capturePlaneBaseXZ(geo: THREE.PlaneGeometry): Float32Array {
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const out = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    out[i * 2] = pos.getX(i);
    out[i * 2 + 1] = pos.getZ(i);
  }
  return out;
}

/** Encode metres into Terrarium RGB for unit tests / procedural heightfields. */
export function encodeTerrariumRgb(heightM: number): [number, number, number] {
  const enc = Math.max(0, Math.min(65535.999, heightM + 32768));
  const r = Math.floor(enc / 256);
  const g = Math.floor(enc % 256);
  const b = Math.floor((enc - Math.floor(enc)) * 256);
  return [r, g, b];
}

/** Build a small Terrarium-encoded heightfield canvas (for tests). */
export function makeTerrariumCanvas(width: number, height: number, heightAt: (u: number, v: number) => number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;
  const img = ctx.createImageData(width, height);
  for (let v = 0; v < height; v++) {
    for (let u = 0; u < width; u++) {
      const [r, g, b] = encodeTerrariumRgb(heightAt(u / Math.max(1, width - 1), v / Math.max(1, height - 1)));
      const i = (v * width + u) * 4;
      img.data[i] = r;
      img.data[i + 1] = g;
      img.data[i + 2] = b;
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}
