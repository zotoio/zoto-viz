/**
 * Soft radial-gradient exhaust / heat-shimmer sprites for rtl-sdr-airspace aircraft.
 * Mesh-local sizes so plumes stay small relative to the nacelle under true-scale sizing.
 */

import * as THREE from "three";
import {
  EXHAUST_BLOB_COUNT,
  EXHAUST_PLUME_LENGTH_MESH,
  HEAT_SHIMMER_SCALE_MESH,
  exhaustAlongOpacity,
  exhaustAlongScaleMesh,
  heatShimmerOpacity,
} from "../../../plugins/sdk/rtl-sdr-airspace-exhaust";

export type ExhaustPartRole = "exhaust-plume" | "heat-shimmer";

const EXHAUST_RENDER_ORDER = 6;

let softTex: THREE.DataTexture | null = null;

/** Soft radial-gradient disc (shared); never looks like a hard polygon. */
export function softExhaustTexture(): THREE.DataTexture {
  if (softTex) return softTex;
  const n = 64;
  const data = new Uint8Array(n * n * 4);
  const c = (n - 1) / 2;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const d = Math.hypot(x - c, y - c) / (n / 2);
      const a = Math.max(0, 1 - d);
      // Smoothstep-ish falloff — soft edge, no boxy sprite.
      const s = a * a * (3 - 2 * a);
      const i = (y * n + x) * 4;
      data[i] = 255;
      data[i + 1] = 255;
      data[i + 2] = 255;
      data[i + 3] = Math.round(255 * Math.pow(s, 1.35));
    }
  }
  softTex = new THREE.DataTexture(data, n, n, THREE.RGBAFormat);
  softTex.magFilter = THREE.LinearFilter;
  softTex.minFilter = THREE.LinearFilter;
  softTex.needsUpdate = true;
  return softTex;
}

export function disposeExhaustTextures(): void {
  softTex?.dispose();
  softTex = null;
}

function makeBlob(
  color: THREE.ColorRepresentation,
  blending: THREE.Blending,
  role: ExhaustPartRole,
  baseOpacity: number,
): THREE.Sprite {
  const mat = new THREE.SpriteMaterial({
    map: softExhaustTexture(),
    color,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    depthTest: true,
    blending,
    sizeAttenuation: true,
  });
  mat.userData.role = role;
  mat.userData.baseOpacity = baseOpacity;
  mat.userData.along01 = 0;
  const s = new THREE.Sprite(mat);
  s.renderOrder = EXHAUST_RENDER_ORDER;
  s.frustumCulled = false;
  s.scale.setScalar(0.01);
  return s;
}

export type EngineExhaustKind = "jet" | "turboprop";

/**
 * Attach a short soft plume (+ subtle heat) behind an engine nozzle.
 * Plume runs along local −X (aircraft aft), matching procedural nacelle layout.
 */
export function attachEngineExhaust(
  parent: THREE.Group,
  nozzleX: number,
  nozzleY: number,
  nozzleZ: number,
  kind: EngineExhaustKind = "jet",
): THREE.Group {
  const root = new THREE.Group();
  root.name = "engine-exhaust";
  root.position.set(nozzleX, nozzleY, nozzleZ);

  const heat = makeBlob(
    kind === "jet" ? 0xffc8a0 : 0xd8dde8,
    THREE.NormalBlending,
    "heat-shimmer",
    1,
  );
  heat.position.set(-0.02, 0, 0);
  heat.scale.setScalar(HEAT_SHIMMER_SCALE_MESH);
  (heat.material as THREE.SpriteMaterial).userData.along01 = 0;
  root.add(heat);

  if (kind === "jet") {
    const n = EXHAUST_BLOB_COUNT;
    for (let i = 0; i < n; i++) {
      const along = (i + 0.35) / n;
      const blob = makeBlob(0xe8f0ff, THREE.AdditiveBlending, "exhaust-plume", 1);
      blob.position.set(-along * EXHAUST_PLUME_LENGTH_MESH, 0, 0);
      const diam = exhaustAlongScaleMesh(along);
      blob.scale.setScalar(diam);
      (blob.material as THREE.SpriteMaterial).userData.along01 = along;
      (blob.material as THREE.SpriteMaterial).userData.baseOpacity = exhaustAlongOpacity(along, 1);
      root.add(blob);
    }
  }

  parent.add(root);
  return root;
}

/** Sync exhaust / heat sprite opacity with aircraft lifecycle (calm; no random flicker). */
export function updateExhaustVisuals(
  aircraft: THREE.Group,
  opacity: number,
  packClock: number,
  phaseOffset: number,
  reducedMotion: boolean,
): void {
  const clock = reducedMotion ? 0 : packClock;
  aircraft.traverse((o) => {
    const spr = o as THREE.Sprite;
    if (!spr.isSprite || !spr.material) return;
    const mat = spr.material as THREE.SpriteMaterial;
    const role = mat.userData.role as ExhaustPartRole | undefined;
    if (role === "exhaust-plume") {
      const along = (mat.userData.along01 as number | undefined) ?? 0;
      mat.opacity = exhaustAlongOpacity(along, opacity);
      const diam = exhaustAlongScaleMesh(along);
      spr.scale.setScalar(diam);
    } else if (role === "heat-shimmer") {
      mat.opacity = heatShimmerOpacity(opacity, clock, phaseOffset);
      spr.scale.setScalar(HEAT_SHIMMER_SCALE_MESH);
    }
  });
}
