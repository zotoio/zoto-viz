import * as THREE from "three";
import {
  groundDayNightTint,
  sampleGroundHeightM,
  stitchEarthGround,
  type EarthGroundTextures,
} from "../../../plugins/sdk/rtl-sdr-airspace-earth";
import { RS_HORIZ_METRES, RS_WORLD_SPAN } from "../../../plugins/sdk/rtl-sdr-airspace-geo";

const SEG = 96;
function earthTilesEnabled(): boolean {
  if (typeof process !== "undefined" && process.env.VITEST === "true") return false;
  const env = typeof import.meta !== "undefined" ? (import.meta as ImportMeta & { env?: { VITEST?: boolean; MODE?: string } }).env : undefined;
  if (env?.VITEST) return false;
  if (env?.MODE === "test") return false;
  return true;
}

function kmRadius(km: number): number {
  return (km / 50) * RS_WORLD_SPAN;
}

export type EarthGroundScenery = {
  mesh: THREE.Mesh;
  applyDayNight(solarElevationDeg: number): void;
  updateReceiver(lat: number, lon: number, solarElevationDeg: number): void;
  dispose(): void;
};

export function createEarthGroundScenery(): EarthGroundScenery {
  const span = RS_WORLD_SPAN * 1.04;
  const geo = new THREE.PlaneGeometry(span, span, SEG, SEG);
  geo.rotateX(-Math.PI / 2);

  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    metalness: 0.05,
    roughness: 0.92,
    emissive: 0x000000,
    emissiveIntensity: 0,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.name = "earth-ground";

  let textures: EarthGroundTextures | null = null;
  let loadGen = 0;
  let abort: AbortController | null = null;
  let lastLat = NaN;
  let lastLon = NaN;
  const elevScratch = document.createElement("canvas");

  function applyHeights(elev: HTMLCanvasElement): void {
    const pos = geo.attributes.position as THREE.BufferAttribute;
    const halfM = RS_HORIZ_METRES;
    for (let i = 0; i < pos.count; i++) {
      const lx = pos.getX(i) / RS_WORLD_SPAN * halfM;
      const lz = pos.getZ(i) / RS_WORLD_SPAN * halfM;
      const y = sampleGroundHeightM(elev, lx, lz, lastLat);
      pos.setY(i, y * 0.85);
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

  async function loadGround(lat: number, lon: number): Promise<void> {
    const gen = ++loadGen;
    abort?.abort();
    abort = new AbortController();
    const stitched = await stitchEarthGround(lat, lon, RS_HORIZ_METRES, { signal: abort.signal });
    if (gen !== loadGen) return;
    textures = stitched;
    elevScratch.width = stitched.elevation.width;
    elevScratch.height = stitched.elevation.height;
    elevScratch.getContext("2d")!.drawImage(stitched.elevation, 0, 0);
    const tex = new THREE.CanvasTexture(stitched.imagery);
    tex.anisotropy = 8;
    if (mat.map) mat.map.dispose();
    applyImagery(tex);
    applyHeights(stitched.elevation);
  }

  function applyDayNight(solarElevationDeg: number): void {
    const { bright, warmth } = groundDayNightTint(solarElevationDeg);
    mat.color.setRGB(bright, bright * (1 - warmth * 0.15), bright * (1 - warmth * 0.35));
    mat.emissive.setRGB(warmth * 0.12, warmth * 0.08, warmth * 0.02);
    mat.emissiveIntensity = solarElevationDeg < -4 ? 0.2 : 0.05;
  }

  function updateReceiver(lat: number, lon: number, solarElevationDeg: number): void {
    applyDayNight(solarElevationDeg);
    if (!earthTilesEnabled()) return;
    if (Math.hypot(lat - lastLat, lon - lastLon) < 0.002 && textures) return;
    lastLat = lat;
    lastLon = lon;
    void loadGround(lat, lon);
  }

  function dispose(): void {
    abort?.abort();
    geo.dispose();
    mat.map?.dispose();
    mat.dispose();
  }

  return { mesh, applyDayNight, updateReceiver, dispose };
}

export function createRangeOverlays(root: THREE.Group): { dispose(): void } {
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0x3a6888,
    transparent: true,
    opacity: 0.38,
    side: THREE.DoubleSide,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const rings: THREE.Mesh[] = [];
  for (const km of [10, 25, 40, 50]) {
    const ring = new THREE.Mesh(new THREE.RingGeometry(kmRadius(km) - 2, kmRadius(km), 96), ringMat.clone());
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 2.2;
    ring.material.opacity = km === 50 ? 0.48 : 0.28 + (50 - km) * 0.004;
    root.add(ring);
    rings.push(ring);
  }

  const spokeCount = 16;
  const spokeVerts = new Float32Array(spokeCount * 2 * 3);
  for (let i = 0; i < spokeCount; i++) {
    const a = (i / spokeCount) * Math.PI * 2;
    const r0 = 12;
    const r1 = kmRadius(50);
    const o = i * 6;
    spokeVerts[o] = Math.cos(a) * r0;
    spokeVerts[o + 1] = 2.4;
    spokeVerts[o + 2] = Math.sin(a) * r0;
    spokeVerts[o + 3] = Math.cos(a) * r1;
    spokeVerts[o + 4] = 2.4;
    spokeVerts[o + 5] = Math.sin(a) * r1;
  }
  const spokeGeo = new THREE.BufferGeometry();
  spokeGeo.setAttribute("position", new THREE.BufferAttribute(spokeVerts, 3));
  const spokes = new THREE.LineSegments(
    spokeGeo,
    new THREE.LineBasicMaterial({ color: 0x244058, transparent: true, opacity: 0.35, depthWrite: false }),
  );
  root.add(spokes);

  return {
    dispose() {
      for (const r of rings) {
        r.geometry.dispose();
        (r.material as THREE.Material).dispose();
      }
      spokeGeo.dispose();
      (spokes.material as THREE.Material).dispose();
    },
  };
}