import * as THREE from "three";
import {
  EXHAUST_PLUME_SPRITES,
  exhaustHeatShimmerScale,
  exhaustPlumeAlongT,
  exhaustPlumeOffsetMesh,
  exhaustPlumeOpacity,
  exhaustPlumeRadiusMesh,
} from "../../../plugins/sdk/rtl-sdr-airspace-exhaust";
import {
  AirframeClass,
  getLiverySpec,
  LiveryId,
  liveryIdFromSlot,
  packLiverySlot,
  type LiverySpec,
} from "../../../plugins/sdk/rtl-sdr-airspace-livery";
import { disposeAllLiveryTextures, getLiveryTextures } from "./rtl-sdr-airspace-livery-textures";

export type AircraftPool = {
  jets: THREE.Group[];
  regionals: THREE.Group[];
  dispose(): void;
};

type AircraftPartRole =
  | "livery"
  | "fuselage-textured"
  | "cabin-windows"
  | "strobe"
  | "beacon"
  | "landing-light"
  | "fan-disc"
  | "prop-disc";

const AIRCRAFT_RENDER_ORDER = 5;
const AIRCRAFT_GLOW_RENDER_ORDER = 6;
const AIRCRAFT_EXHAUST_RENDER_ORDER = 7;

/** Shared soft radial gradient for engine exhaust point-sprites (never looks like a box). */
let exhaustSoftTex: THREE.DataTexture | null = null;

function exhaustSoftTexture(): THREE.DataTexture {
  if (exhaustSoftTex) return exhaustSoftTex;
  const n = 64;
  const data = new Uint8Array(n * n * 4);
  const mid = (n - 1) * 0.5;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const dx = (x - mid) / mid;
      const dy = (y - mid) / mid;
      const d2 = dx * dx + dy * dy;
      // Smooth Gaussian falloff — no hard polygon edge.
      const a = Math.exp(-d2 * 3.6) * Math.max(0, 1 - d2);
      const i = (y * n + x) * 4;
      data[i] = 255;
      data[i + 1] = 255;
      data[i + 2] = 255;
      data[i + 3] = Math.round(255 * Math.max(0, Math.min(1, a)));
    }
  }
  const tex = new THREE.DataTexture(data, n, n, THREE.RGBAFormat);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  exhaustSoftTex = tex;
  return tex;
}

export function disposeExhaustTextures(): void {
  if (exhaustSoftTex) {
    exhaustSoftTex.dispose();
    exhaustSoftTex = null;
  }
}

/**
 * Soft tapered jet-wash / heat plume attached just aft of an engine nozzle.
 * Authored in mesh units so true aircraft world-scale keeps it small vs the nacelle.
 */
function attachEngineExhaustPlume(
  parent: THREE.Group,
  x: number,
  y: number,
  z: number,
  opts?: { warm?: boolean; phase?: number; lengthScale?: number; radiusScale?: number },
): THREE.Group {
  const root = new THREE.Group();
  root.name = "engine-exhaust-plume";
  root.userData.role = "exhaust-plume";
  root.position.set(x, y, z);

  const warm = opts?.warm ?? true;
  const phase0 = opts?.phase ?? 0;
  const lengthScale = opts?.lengthScale ?? 1;
  const radiusScale = opts?.radiusScale ?? 1;
  const map = exhaustSoftTexture();

  for (let i = 0; i < EXHAUST_PLUME_SPRITES; i++) {
    const along = exhaustPlumeAlongT(i);
    // Warm core near nozzle → cooler / thinner wash aft (still very subtle).
    const mix = along;
    const color = warm
      ? new THREE.Color().setRGB(0.92 - 0.18 * mix, 0.78 - 0.08 * mix, 0.62 + 0.12 * mix)
      : new THREE.Color().setRGB(0.82, 0.88, 0.95);
    const mat = new THREE.SpriteMaterial({
      map,
      color,
      transparent: true,
      opacity: exhaustPlumeOpacity(along),
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      sizeAttenuation: true,
    });
    mat.userData.role = "exhaust-sprite";
    mat.userData.baseOpacity = exhaustPlumeOpacity(along);
    const spr = new THREE.Sprite(mat);
    const r = exhaustPlumeRadiusMesh(along) * 2 * radiusScale;
    spr.position.set(-exhaustPlumeOffsetMesh(along) * lengthScale, 0, 0);
    spr.scale.setScalar(r);
    spr.renderOrder = AIRCRAFT_EXHAUST_RENDER_ORDER;
    spr.frustumCulled = false;
    spr.userData.along = along;
    spr.userData.phase = phase0 + i * 0.85;
    spr.userData.baseScale = r;
    root.add(spr);
  }
  parent.add(root);
  return root;
}

function stdMat(
  color: string,
  opts?: Partial<THREE.MeshStandardMaterialParameters> & { role?: AircraftPartRole },
): THREE.MeshStandardMaterial {
  const baseCol = new THREE.Color(color);
  const m = new THREE.MeshStandardMaterial({
    color: baseCol,
    metalness: opts?.metalness ?? 0.24,
    roughness: opts?.roughness ?? 0.28,
    emissive: opts?.emissive ?? baseCol.clone(),
    emissiveIntensity: opts?.emissiveIntensity ?? 0.08,
    map: opts?.map ?? null,
    roughnessMap: opts?.roughnessMap ?? null,
    metalnessMap: opts?.metalnessMap ?? null,
    emissiveMap: opts?.emissiveMap ?? null,
    transparent: opts?.transparent ?? true,
    opacity: opts?.opacity ?? 1,
    depthWrite: opts?.depthWrite ?? true,
    depthTest: true,
    side: opts?.side ?? THREE.FrontSide,
  });
  m.userData.role = opts?.role ?? "livery";
  m.userData.baseOpacity = opts?.opacity ?? 1;
  m.userData.baseEmissive = opts?.emissiveIntensity ?? 0.08;
  return m;
}

function addPart(
  parent: THREE.Group,
  geo: THREE.BufferGeometry,
  material: THREE.Material,
  renderOrder = AIRCRAFT_RENDER_ORDER,
): THREE.Mesh {
  const mesh = new THREE.Mesh(geo, material);
  mesh.renderOrder = renderOrder;
  mesh.frustumCulled = false;
  parent.add(mesh);
  return mesh;
}

/**
 * Sculpted airliner fuselage with authentic nose-cheek droop, subtle cockpit crown step,
 * gently upswept aft tailcone, and exact explicit cylindrical UVs (`u: 0=tail..1=nose`,
 * `v: 0=belly, 0.25=port, 0.5=crown, 0.75=starboard, 1=belly`) so procedural PBR livery
 * textures, windows, doors, and airline typography wrap seamlessly without mirroring.
 */
function buildSculptedFuselageGeometry(
  length: number,
  radius: number,
  radialSegs: number,
): THREE.BufferGeometry {
  const half = length * 0.5;
  // Stations: [uFrac (0=tail..1=nose), radiusMulY, radiusMulZ, centerYOffset]
  const stations: Array<[number, number, number, number]> = [
    [0.0, 0.01, 0.01, radius * 0.34],
    [0.03, 0.16, 0.14, radius * 0.31],
    [0.08, 0.38, 0.35, radius * 0.24],
    [0.15, 0.66, 0.62, radius * 0.15],
    [0.23, 0.88, 0.85, radius * 0.06],
    [0.31, 0.99, 0.97, radius * 0.01],
    [0.42, 1.02, 0.98, 0.0],
    [0.58, 1.02, 0.98, 0.0],
    [0.74, 1.01, 0.98, 0.0],
    [0.82, 0.98, 0.96, -radius * 0.01],
    [0.87, 0.89, 0.88, -radius * 0.04],
    [0.91, 0.74, 0.74, -radius * 0.1],
    [0.945, 0.54, 0.54, -radius * 0.16],
    [0.975, 0.32, 0.32, -radius * 0.2],
    [0.992, 0.15, 0.15, -radius * 0.22],
    [1.0, 0.005, 0.005, -radius * 0.23],
  ];

  const rows = stations.length;
  const cols = radialSegs + 1;
  const positions = new Float32Array(rows * cols * 3);
  const uvs = new Float32Array(rows * cols * 2);
  const indices: number[] = [];

  for (let i = 0; i < rows; i++) {
    const [uFrac, ryMul, rzMul, yOff] = stations[i]!;
    const x = -half + uFrac * length;
    const ry = radius * ryMul;
    const rz = radius * rzMul;
    for (let j = 0; j < cols; j++) {
      const vFrac = j / radialSegs;
      const theta = vFrac * Math.PI * 2; // 0=belly(-Y), pi/2=port(-Z), pi=crown(+Y), 3pi/2=starboard(+Z)
      const py = yOff - ry * Math.cos(theta);
      const pz = -rz * Math.sin(theta);
      const vi = i * cols + j;
      positions[vi * 3] = x;
      positions[vi * 3 + 1] = py;
      positions[vi * 3 + 2] = pz;
      uvs[vi * 2] = uFrac;
      uvs[vi * 2 + 1] = vFrac;
    }
  }

  for (let i = 0; i < rows - 1; i++) {
    for (let j = 0; j < radialSegs; j++) {
      const a = i * cols + j;
      const b = (i + 1) * cols + j;
      const c = (i + 1) * cols + (j + 1);
      const d = i * cols + (j + 1);
      // Winding ensures outward-facing normals around +X axis
      indices.push(a, d, b, b, d, c);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Multi-station airfoil lofted swept wing extending along +Z (`side=1`) or -Z (`side=-1`).
 * True NACA-inspired cambered airfoil cross-section tapering cleanly from root to wingtip,
 * with planar top/bottom UVs for metallic leading-edge slats, walkways, and panel seams.
 */
function buildAirfoilWingHalf(
  rootFrontX: number,
  rootBackX: number,
  tipFrontX: number,
  tipBackX: number,
  span: number,
  rootThickness: number,
  tipThickness: number,
  side: 1 | -1,
  kinkSpanFrac = 0.34,
  kinkBackExtra = 0.14,
): THREE.BufferGeometry {
  // Cambered airfoil section: t in [0..1] from leading edge (1) to trailing edge (0)
  const chordPts = 14;
  const spanStations = [0, 0.16, kinkSpanFrac, 0.65, 0.92, 1.0];
  const ringLen = chordPts * 2 - 1; // upper surface LE->TE + lower surface TE->LE
  const rows = spanStations.length;

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let s = 0; s < rows; s++) {
    const sf = spanStations[s]!;
    const z = side * sf * span;
    const frontX = rootFrontX + (tipFrontX - rootFrontX) * sf;
    let backX = rootBackX + (tipBackX - rootBackX) * sf;
    // Authentic Boeing/Airbus Yehudi trailing-edge kink near inboard wingbox
    if (kinkBackExtra > 0 && sf <= kinkSpanFrac) {
      const kf = 1 - sf / Math.max(0.01, kinkSpanFrac);
      backX -= kinkBackExtra * kf;
    }
    const chord = Math.max(0.08, frontX - backX);
    const thick = rootThickness + (tipThickness - rootThickness) * Math.pow(sf, 0.85);

    for (let k = 0; k < ringLen; k++) {
      const upper = k < chordPts;
      const cf = upper ? k / (chordPts - 1) : 1 - (k - (chordPts - 1)) / (chordPts - 1);
      // cf = 0 at leading edge, 1 at trailing edge
      const x = frontX - cf * chord;
      const halfT = thick * (2.6 * Math.sqrt(Math.max(0, cf)) - 1.15 * cf - 1.45 * cf * cf);
      const camber = thick * 0.24 * Math.sin(cf * Math.PI);
      const y = upper ? camber + halfT * 0.65 : camber - halfT * 0.35;
      positions.push(x, y, z);
      uvs.push(sf, cf);
    }
  }

  for (let s = 0; s < rows - 1; s++) {
    for (let k = 0; k < ringLen - 1; k++) {
      const a = s * ringLen + k;
      const b = (s + 1) * ringLen + k;
      const c = (s + 1) * ringLen + (k + 1);
      const d = s * ringLen + (k + 1);
      if (side === 1) {
        indices.push(a, d, b, b, d, c);
      } else {
        indices.push(a, b, d, b, c, d);
      }
    }
  }

  // Close wingtip cap
  const tipStart = (rows - 1) * ringLen;
  const tipCenterIdx = positions.length / 3;
  const tipFront = tipFrontX;
  const tipBack = tipBackX;
  positions.push((tipFront + tipBack) * 0.5, 0, side * span);
  uvs.push(1, 0.5);
  for (let k = 0; k < ringLen - 1; k++) {
    const a = tipStart + k;
    const b = tipStart + k + 1;
    if (side === 1) indices.push(a, tipCenterIdx, b);
    else indices.push(a, b, tipCenterIdx);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/** Aircraft nose / flight direction in local mesh space. */
export const AIRCRAFT_NOSE = new THREE.Vector3(1, 0, 0);

/**
 * Planar UV for one vertical-fin flank.
 * Both sides keep u = chordFrac (0 = trailing, 1 = leading). Port text orientation is
 * corrected with a mirrored texture (`tailSideUsesMirroredTexture`), not flipped UVs —
 * flipping UVs alone would reverse forward-facing emblems (kangaroo / koru / kris).
 */
export function tailFinUv(side: 1 | -1, chordFrac: number, heightFrac: number): { u: number; v: number } {
  void side;
  return { u: chordFrac, v: heightFrac };
}

/**
 * Sample one outward fin triangle: world-space face normal, mesh +U (dP/du), and the
 * outward-viewer camera-right axis. With a non-mirrored albedo, LTR reading from outside
 * requires `plusU · cameraRight > 0`. Starboard uses a mirrored albedo, so the *glyph*
 * reading direction is −plusU; callers should apply that when asserting LTR.
 */
export function sampleTailFinUvOrientation(
  geo: THREE.BufferGeometry,
  side: 1 | -1,
): {
  outwardNormal: THREE.Vector3;
  plusUWorld: THREE.Vector3;
  plusUDotNose: number;
  cameraRight: THREE.Vector3;
  plusUDotCameraRight: number;
  /** Glyph reading dir · cameraRight after accounting for mirrored starboard albedo. */
  effectiveReadingDotCameraRight: number;
} {
  const pos = geo.getAttribute("position") as THREE.BufferAttribute;
  const uv = geo.getAttribute("uv") as THREE.BufferAttribute;
  const idx = geo.getIndex();
  if (!idx || pos.count < 3) {
    throw new Error("tail fin geometry missing index/position");
  }

  // Pick a mid-fin triangle on the flank (skip tip-cap verts at the end).
  const flankTris = (6 * 8) * 2; // vSegs * cSegs * 2 tris from buildTexturedTailFinSide
  const tri = Math.min(flankTris - 2, Math.floor(flankTris * 0.45));
  const ia = idx.getX(tri * 3);
  const ib = idx.getX(tri * 3 + 1);
  const ic = idx.getX(tri * 3 + 2);
  const a = new THREE.Vector3().fromBufferAttribute(pos, ia);
  const b = new THREE.Vector3().fromBufferAttribute(pos, ib);
  const c = new THREE.Vector3().fromBufferAttribute(pos, ic);
  const ua = uv.getX(ia);
  const ub = uv.getX(ib);
  const uc = uv.getX(ic);
  const va = uv.getY(ia);
  const vb = uv.getY(ib);
  const vc = uv.getY(ic);

  // Geometric face normal from winding; flip if it points inward (away from side).
  const ab = new THREE.Vector3().subVectors(b, a);
  const ac = new THREE.Vector3().subVectors(c, a);
  const outwardNormal = new THREE.Vector3().crossVectors(ab, ac).normalize();
  if (outwardNormal.z * side < 0) outwardNormal.negate();

  // Solve dP/du from the triangle (P = P0 + u*Pu + v*Pv).
  // [ub-ua, vb-va; uc-ua, vc-va] * [Pu; Pv] = [B-A; C-A]
  const du1 = ub - ua;
  const dv1 = vb - va;
  const du2 = uc - ua;
  const dv2 = vc - va;
  const det = du1 * dv2 - du2 * dv1;
  const plusUWorld = new THREE.Vector3();
  if (Math.abs(det) < 1e-10) {
    // Degenerate UV triangle — fall back to chord axis toward leading edge (+X).
    plusUWorld.set(1, 0, 0);
  } else {
    // Pu = ((B-A)*dv2 - (C-A)*dv1) / det
    plusUWorld
      .copy(ab)
      .multiplyScalar(dv2)
      .addScaledVector(ac, -dv1)
      .multiplyScalar(1 / det)
      .normalize();
  }

  // Match THREE.Camera lookAt from outside the flank (same framing as the proof renders):
  // camera sits along ±Z outside the face, up = +Y, looks at the origin.
  const cam = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
  cam.up.set(0, 1, 0);
  cam.position.set(0, 0, side === 1 ? 5 : -5);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld(true);
  const cameraRight = new THREE.Vector3(1, 0, 0).applyQuaternion(cam.quaternion).normalize();

  const plusUDotNose = plusUWorld.dot(AIRCRAFT_NOSE);
  const plusUDotCameraRight = plusUWorld.dot(cameraRight);
  // Port albedo is horizontally mirrored, so glyph +U is opposite mesh +U.
  const mirror = side === -1;
  const effectiveReadingDotCameraRight = mirror ? -plusUDotCameraRight : plusUDotCameraRight;

  return {
    outwardNormal,
    plusUWorld,
    plusUDotNose,
    cameraRight,
    plusUDotCameraRight,
    effectiveReadingDotCameraRight,
  };
}

/**
 * Swept airfoil vertical tail fin for a single flank (port = −1 or starboard = +1).
 * Pair with the matching per-side livery texture; do not share one DoubleSide material.
 */
export function buildTexturedTailFinSide(
  rootFrontX: number,
  rootBackX: number,
  tipFrontX: number,
  tipBackX: number,
  height: number,
  rootThick: number,
  tipThick: number,
  side: 1 | -1,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const vSegs = 6;
  const cSegs = 8;

  const baseVert = 0;
  for (let iv = 0; iv <= vSegs; iv++) {
    const vf = iv / vSegs; // 0 = root, 1 = tip
    const y = vf * height;
    const fx = rootFrontX + (tipFrontX - rootFrontX) * vf;
    const bx = rootBackX + (tipBackX - rootBackX) * vf;
    const thick = rootThick + (tipThick - rootThick) * vf;
    for (let ic = 0; ic <= cSegs; ic++) {
      const cf = ic / cSegs; // 0 = trailing edge (bx), 1 = leading edge (fx)
      const x = bx + (fx - bx) * cf;
      const leDist = 1 - cf;
      const zMag = thick * 0.5 * Math.sin(Math.pow(Math.max(0, leDist), 0.7) * Math.PI);
      const z = side * Math.max(0.004, zMag);
      positions.push(x, y, z);
      const { u, v } = tailFinUv(side, cf, vf);
      uvs.push(u, v);
    }
  }
  const stride = cSegs + 1;
  for (let iv = 0; iv < vSegs; iv++) {
    for (let ic = 0; ic < cSegs; ic++) {
      const a = baseVert + iv * stride + ic;
      const b = baseVert + (iv + 1) * stride + ic;
      const c = baseVert + (iv + 1) * stride + (ic + 1);
      const d = baseVert + iv * stride + (ic + 1);
      if (side === 1) indices.push(a, d, b, b, d, c);
      else indices.push(a, b, d, b, c, d);
    }
  }

  // Tip cap strip for this half-thickness so the fin tip is sealed without a shared DoubleSide mesh
  const topBase = positions.length / 3;
  const tHalf = tipThick * 0.25;
  if (side === 1) {
    positions.push(tipBackX, height, 0, tipFrontX, height, 0, tipFrontX, height, tHalf, tipBackX, height, tHalf);
    uvs.push(0, 1, 1, 1, 1, 1, 0, 1);
    indices.push(topBase, topBase + 2, topBase + 1, topBase, topBase + 3, topBase + 2);
  } else {
    positions.push(tipBackX, height, -tHalf, tipFrontX, height, -tHalf, tipFrontX, height, 0, tipBackX, height, 0);
    uvs.push(0, 1, 1, 1, 1, 1, 0, 1);
    indices.push(topBase, topBase + 2, topBase + 1, topBase, topBase + 3, topBase + 2);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/** Curved blended winglet / sharklet curving smoothly upward from wingtip. */
function buildBlendedWinglet(
  rootFrontX: number,
  rootBackX: number,
  tipFrontX: number,
  tipBackX: number,
  height: number,
  side: 1 | -1,
): THREE.BufferGeometry {
  const segs = 6;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const thick = 0.032;

  for (let i = 0; i <= segs; i++) {
    const f = i / segs;
    // Smooth quarter-arc transition from horizontal tip into canted vertical sharklet
    const bend = Math.pow(f, 0.72);
    const y = Math.sin(bend * Math.PI * 0.5) * height;
    const zOff = side * (0.04 + (1 - Math.cos(bend * Math.PI * 0.5)) * 0.12);
    const fx = rootFrontX + (tipFrontX - rootFrontX) * f;
    const bx = rootBackX + (tipBackX - rootBackX) * f;
    const ht = thick * (1 - f * 0.45);
    positions.push(bx, y, zOff - ht, fx, y, zOff - ht, fx, y, zOff + ht, bx, y, zOff + ht);
    uvs.push(0, f, 1, f, 1, f, 0, f);
  }
  for (let i = 0; i < segs; i++) {
    const a = i * 4;
    const b = (i + 1) * 4;
    // Port/starboard faces + leading/trailing edges
    indices.push(a, b, a + 1, b, b + 1, a + 1);
    indices.push(a + 2, a + 3, b + 2, b + 2, a + 3, b + 3);
    indices.push(a + 1, b + 1, a + 2, b + 1, b + 2, a + 2);
    indices.push(a + 3, a, b + 3, b + 3, a, b);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/** Sculpted contoured turbofan cowling via LatheGeometry aligned along +X. */
function buildTurbofanCowling(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.145, -0.44),
    new THREE.Vector2(0.185, -0.34),
    new THREE.Vector2(0.212, -0.1),
    new THREE.Vector2(0.214, 0.16),
    new THREE.Vector2(0.198, 0.34),
    new THREE.Vector2(0.175, 0.39),
    new THREE.Vector2(0.162, 0.36),
    new THREE.Vector2(0.158, 0.24),
  ];
  const geo = new THREE.LatheGeometry(pts, 20);
  geo.rotateZ(-Math.PI / 2);
  geo.computeVertexNormals();
  return geo;
}

function buildJetMesh(spec: LiverySpec): THREE.Group {
  const g = new THREE.Group();
  g.name = `jet-${spec.id}`;
  const tex = getLiveryTextures(spec);

  const fuselageMat = stdMat("#ffffff", {
    map: tex.fuselageMap,
    roughnessMap: tex.fuselageRoughnessMap,
    metalnessMap: tex.fuselageMetalnessMap,
    emissive: new THREE.Color(tex.fuselageEmissiveMap ? 0xffe4b2 : spec.fuselage),
    emissiveMap: tex.fuselageEmissiveMap,
    emissiveIntensity: tex.fuselageEmissiveMap ? 0.2 : 0.1,
    metalness: tex.fuselageMetalnessMap ? 1.0 : spec.fuselageMetalness,
    roughness: tex.fuselageRoughnessMap ? 1.0 : spec.fuselageRoughness,
    role: tex.fuselageEmissiveMap ? "fuselage-textured" : "livery",
  });
  // Fallback tint when CanvasTexture is unavailable in headless unit tests
  if (!tex.fuselageMap) {
    fuselageMat.color.set(spec.fuselage);
  }

  const makeTailMat = (map: THREE.CanvasTexture | null) =>
    stdMat(map ? "#ffffff" : spec.tail, {
      map,
      metalness: 0.16,
      roughness: 0.24,
      emissive: new THREE.Color(spec.tail),
      emissiveIntensity: 0.1,
    });
  const tailMatPort = makeTailMat(tex.tailMapPort);
  const tailMatStarboard = makeTailMat(tex.tailMapStarboard);

  const wingMat = stdMat(tex.wingMap ? "#ffffff" : "#d4dce4", {
    map: tex.wingMap,
    metalness: 0.38,
    roughness: 0.3,
    emissive: new THREE.Color("#b4c0ce"),
    emissiveIntensity: 0.06,
  });

  const bellyMat = stdMat(spec.belly, { metalness: 0.36, roughness: 0.3, emissiveIntensity: 0.08 });
  const wingletMat = stdMat(spec.winglet, { metalness: 0.2, roughness: 0.25, emissiveIntensity: 0.14 });
  const engineMat = stdMat(spec.engine, { metalness: 0.3, roughness: 0.24, emissiveIntensity: 0.08 });
  const chromeMat = stdMat("#e8eef6", { metalness: 0.92, roughness: 0.12, emissiveIntensity: 0.08 });
  const titaniumMat = stdMat("#525c6b", { metalness: 0.85, roughness: 0.26, emissiveIntensity: 0.04 });
  const darkMetalMat = stdMat("#171d26", { metalness: 0.72, roughness: 0.34, emissiveIntensity: 0.03 });
  const fanMat = stdMat(tex.fanBladeMap ? "#ffffff" : "#2a3342", {
    map: tex.fanBladeMap,
    metalness: 0.65,
    roughness: 0.28,
    emissiveIntensity: 0.04,
    role: "fan-disc",
  });

  // 1. Sculpted PBR fuselage (length 5.1, radius 0.335, 32 radial segments)
  addPart(g, buildSculptedFuselageGeometry(5.1, 0.335, 32), fuselageMat);

  // 2. Wing-to-fuselage aerodynamic belly fairing (wingbox canoe)
  const fairing = addPart(g, new THREE.SphereGeometry(0.35, 16, 12), bellyMat);
  fairing.scale.set(2.85, 0.48, 1.02);
  fairing.position.set(0.06, -0.23, 0);

  // 3. Dorsal SATCOM / Wi-Fi radome + VHF dorsal & ventral blade antennas
  const satcom = addPart(g, new THREE.SphereGeometry(0.11, 12, 8), stdMat(spec.fuselage, { roughness: 0.22 }));
  satcom.scale.set(2.8, 0.52, 0.85);
  satcom.position.set(0.38, 0.34, 0);

  const vhfBlade = addPart(g, new THREE.BoxGeometry(0.18, 0.12, 0.016), chromeMat);
  vhfBlade.position.set(1.15, 0.38, 0);

  // APU metallic tailcone exhaust tip at -X
  const apu = addPart(g, new THREE.CylinderGeometry(0.045, 0.068, 0.14, 12), titaniumMat);
  apu.rotation.z = -Math.PI / 2;
  apu.position.set(-2.54, 0.11, 0);

  // 4. Swept tapered airfoil main wings (+5° dihedral) + flap-track fairings + blended sharklets
  for (const side of [-1, 1] as const) {
    const wingGroup = new THREE.Group();
    wingGroup.position.set(0.1, -0.11, 0);
    wingGroup.rotation.x = side * -0.088; // +5 deg upward dihedral

    addPart(
      wingGroup,
      buildAirfoilWingHalf(0.68, -0.44, -0.56, -0.92, 2.38, 0.115, 0.036, side, 0.34, 0.18),
      wingMat,
    );

    // Sculpted curved blended winglet / sharklet in authentic airline colour
    const wl = addPart(wingGroup, buildBlendedWinglet(-0.56, -0.92, -0.82, -1.08, 0.42, side), wingletMat);
    wl.position.set(0, 0, side * 2.36);

    // 3 authentic underwing flap-track canoe fairings per wing
    for (const [fz, flen] of [
      [0.62, 0.38],
      [1.18, 0.34],
      [1.68, 0.28],
    ] as const) {
      const canoe = addPart(wingGroup, new THREE.SphereGeometry(0.048, 10, 8), bellyMat);
      canoe.scale.set(flen / 0.096, 0.72, 0.65);
      canoe.position.set(-0.34 - fz * 0.28, -0.055, side * fz);
    }

    g.add(wingGroup);
  }

  // 5. Swept airfoil horizontal tailplanes (stabilizers) with +6° dihedral
  for (const side of [-1, 1] as const) {
    const stabGroup = new THREE.Group();
    stabGroup.position.set(0, 0.11, 0);
    stabGroup.rotation.x = side * -0.1;
    addPart(
      stabGroup,
      buildAirfoilWingHalf(-1.66, -2.22, -2.14, -2.46, 1.02, 0.068, 0.026, side, 0, 0),
      wingMat,
    );
    g.add(stabGroup);
  }

  // 6. Swept airfoil vertical tail — separate port/starboard meshes + textures (no mirrored text)
  const finPort = addPart(
    g,
    buildTexturedTailFinSide(-1.12, -2.28, -1.92, -2.48, 1.24, 0.125, 0.045, -1),
    tailMatPort,
  );
  finPort.position.set(0, 0.24, 0);
  const finStbd = addPart(
    g,
    buildTexturedTailFinSide(-1.12, -2.28, -1.92, -2.48, 1.24, 0.125, 0.045, 1),
    tailMatStarboard,
  );
  finStbd.position.set(0, 0.24, 0);

  // 7. Twin underwing high-bypass turbofans with sculpted cowling, chrome lip, spinning fan blades & core cone
  const cowlingGeo = buildTurbofanCowling();
  for (const side of [-1, 1]) {
    const ez = side * 0.88;
    const ex = 0.28;
    const ey = -0.27;

    // Swept aerodynamic engine pylon strut
    const pylon = addPart(g, new THREE.BoxGeometry(0.68, 0.22, 0.072), bellyMat);
    pylon.position.set(ex - 0.12, ey + 0.15, ez);

    // Sculpted turbofan nacelle cowling
    const nacelle = addPart(g, cowlingGeo, engineMat);
    nacelle.position.set(ex, ey, ez);

    // Bright polished aluminum inlet lip ring facing forward (+X)
    const lip = addPart(g, new THREE.TorusGeometry(0.186, 0.025, 10, 24), chromeMat);
    lip.rotation.y = Math.PI / 2;
    lip.position.set(ex + 0.37, ey, ez);

    // Spinning titanium wide-chord fan face + safety spiral spinner
    const fan = addPart(g, new THREE.CircleGeometry(0.168, 20), fanMat);
    fan.rotation.y = Math.PI / 2;
    fan.position.set(ex + 0.28, ey, ez);

    // Inner bypass exhaust cowl + dark titanium core plug cone
    const exhaust = addPart(g, new THREE.CylinderGeometry(0.142, 0.115, 0.32, 16), titaniumMat);
    exhaust.rotation.z = -Math.PI / 2;
    exhaust.position.set(ex - 0.48, ey, ez);

    const corePlug = addPart(g, new THREE.ConeGeometry(0.082, 0.28, 14), darkMetalMat);
    corePlug.rotation.z = Math.PI / 2;
    corePlug.position.set(ex - 0.68, ey, ez);

    // Soft radial jet-wash / heat plume — small vs nacelle, no hard polygon edges.
    attachEngineExhaustPlume(g, ex - 0.78, ey, ez, {
      warm: true,
      phase: side > 0 ? 0.4 : 1.7,
    });
  }

  // 8. Realistic aviation navigation, strobe, beacon & landing lights
  const navRed = addPart(
    g,
    new THREE.SphereGeometry(0.062, 8, 8),
    stdMat("#ff2828", { emissive: new THREE.Color(0xff2020), emissiveIntensity: 2.0, roughness: 0.12, depthWrite: false }),
    AIRCRAFT_GLOW_RENDER_ORDER,
  );
  navRed.position.set(-0.62, 0.12, -2.4);

  const navGreen = addPart(
    g,
    new THREE.SphereGeometry(0.062, 8, 8),
    stdMat("#22ff58", { emissive: new THREE.Color(0x1cff4c), emissiveIntensity: 2.0, roughness: 0.12, depthWrite: false }),
    AIRCRAFT_GLOW_RENDER_ORDER,
  );
  navGreen.position.set(-0.62, 0.12, 2.4);

  const tailNav = addPart(
    g,
    new THREE.SphereGeometry(0.052, 8, 8),
    stdMat("#f4f8ff", { emissive: new THREE.Color(0xeef6ff), emissiveIntensity: 1.5, roughness: 0.12, depthWrite: false }),
    AIRCRAFT_GLOW_RENDER_ORDER,
  );
  tailNav.position.set(-2.56, 0.12, 0);

  const strobeMat = stdMat("#ffffff", {
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 1.4,
    roughness: 0.1,
    depthWrite: false,
    role: "strobe",
  });
  for (const [sx, sy, sz] of [
    [-0.86, 0.14, -2.42],
    [-0.86, 0.14, 2.42],
    [-2.48, 1.46, 0],
  ] as const) {
    const s = addPart(g, new THREE.SphereGeometry(0.058, 8, 8), strobeMat, AIRCRAFT_GLOW_RENDER_ORDER);
    s.position.set(sx, sy, sz);
  }

  const beaconMat = stdMat("#ff2626", {
    emissive: new THREE.Color(0xff1e1e),
    emissiveIntensity: 1.6,
    roughness: 0.12,
    depthWrite: false,
    role: "beacon",
  });
  const topBeacon = addPart(g, new THREE.SphereGeometry(0.054, 8, 8), beaconMat, AIRCRAFT_GLOW_RENDER_ORDER);
  topBeacon.position.set(0.1, 0.36, 0);
  const botBeacon = addPart(g, new THREE.SphereGeometry(0.054, 8, 8), beaconMat, AIRCRAFT_GLOW_RENDER_ORDER);
  botBeacon.position.set(-0.22, -0.35, 0);

  const landMat = stdMat("#fff4dc", {
    emissive: new THREE.Color(0xffefc8),
    emissiveIntensity: 1.1,
    roughness: 0.1,
    depthWrite: false,
    role: "landing-light",
  });
  for (const side of [-1, 1]) {
    const lamp = addPart(g, new THREE.SphereGeometry(0.052, 8, 8), landMat, AIRCRAFT_GLOW_RENDER_ORDER);
    lamp.position.set(0.72, -0.1, side * 0.44);
  }

  return g;
}

function buildRegionalMesh(spec: LiverySpec): THREE.Group {
  const g = new THREE.Group();
  g.name = `regional-${spec.id}`;
  const tex = getLiveryTextures(spec);

  const fuselageMat = stdMat("#ffffff", {
    map: tex.fuselageMap,
    roughnessMap: tex.fuselageRoughnessMap,
    metalnessMap: tex.fuselageMetalnessMap,
    emissive: new THREE.Color(tex.fuselageEmissiveMap ? 0xffe4b2 : spec.fuselage),
    emissiveMap: tex.fuselageEmissiveMap,
    emissiveIntensity: tex.fuselageEmissiveMap ? 0.2 : 0.1,
    metalness: tex.fuselageMetalnessMap ? 1.0 : spec.fuselageMetalness,
    roughness: tex.fuselageRoughnessMap ? 1.0 : spec.fuselageRoughness,
    role: tex.fuselageEmissiveMap ? "fuselage-textured" : "livery",
  });
  if (!tex.fuselageMap) fuselageMat.color.set(spec.fuselage);

  const makeTailMat = (map: THREE.CanvasTexture | null) =>
    stdMat(map ? "#ffffff" : spec.tail, {
      map,
      metalness: 0.16,
      roughness: 0.24,
      emissive: new THREE.Color(spec.tail),
      emissiveIntensity: 0.1,
    });
  const tailMatPort = makeTailMat(tex.tailMapPort);
  const tailMatStarboard = makeTailMat(tex.tailMapStarboard);

  const wingMat = stdMat(tex.wingMap ? "#ffffff" : "#d4dce4", {
    map: tex.wingMap,
    metalness: 0.34,
    roughness: 0.3,
    emissive: new THREE.Color("#b4c0ce"),
    emissiveIntensity: 0.06,
  });

  const engineMat = stdMat(spec.engine, { metalness: 0.3, roughness: 0.26, emissiveIntensity: 0.08 });
  const chromeMat = stdMat("#e8eef6", { metalness: 0.9, roughness: 0.14, emissiveIntensity: 0.08 });
  const darkMetalMat = stdMat("#171d26", { metalness: 0.72, roughness: 0.34, emissiveIntensity: 0.03 });
  const propMat = stdMat(tex.propBlurMap ? "#ffffff" : "#cfdbe8", {
    map: tex.propBlurMap,
    metalness: 0.25,
    roughness: 0.22,
    opacity: tex.propBlurMap ? 0.88 : 0.36,
    depthWrite: false,
    side: THREE.DoubleSide,
    emissive: new THREE.Color(0x889cb8),
    emissiveIntensity: 0.12,
    role: "prop-disc",
  });

  // 1. Sleek Saab 340B / regional twin-turboprop fuselage (length 4.1, radius 0.265)
  addPart(g, buildSculptedFuselageGeometry(4.1, 0.265, 28), fuselageMat);

  // 2. Straight-tapered regional airfoil wings with subtle +5° dihedral (Saab 340B low-mid profile)
  for (const side of [-1, 1] as const) {
    const wingGroup = new THREE.Group();
    wingGroup.position.set(0.08, -0.09, 0);
    wingGroup.rotation.x = side * -0.085;
    addPart(
      wingGroup,
      buildAirfoilWingHalf(0.46, -0.32, 0.16, -0.3, 2.08, 0.085, 0.032, side, 0, 0),
      wingMat,
    );
    g.add(wingGroup);
  }

  // 3. Tall swept vertical tail — separate port/starboard meshes + textures (no mirrored text)
  const finPort = addPart(
    g,
    buildTexturedTailFinSide(-0.98, -1.86, -1.56, -2.02, 1.04, 0.1, 0.038, -1),
    tailMatPort,
  );
  finPort.position.set(0, 0.18, 0);
  const finStbd = addPart(
    g,
    buildTexturedTailFinSide(-0.98, -1.86, -1.56, -2.02, 1.04, 0.1, 0.038, 1),
    tailMatStarboard,
  );
  finStbd.position.set(0, 0.18, 0);

  for (const side of [-1, 1] as const) {
    const stabGroup = new THREE.Group();
    stabGroup.position.set(0, 0.24, 0);
    stabGroup.rotation.x = side * -0.08;
    addPart(
      stabGroup,
      buildAirfoilWingHalf(-1.46, -1.9, -1.72, -2.0, 0.88, 0.055, 0.024, side, 0, 0),
      wingMat,
    );
    g.add(stabGroup);
  }

  // 4. Streamlined royal-navy twin-turboprop nacelles with chin air intakes, chrome spinners & blurred spinning prop discs
  for (const side of [-1, 1]) {
    const ez = side * 0.72;
    const ey = -0.05;
    const nacelle = addPart(g, new THREE.CylinderGeometry(0.115, 0.13, 0.92, 16), engineMat);
    nacelle.rotation.z = -Math.PI / 2;
    nacelle.position.set(0.14, ey, ez);

    // Chin turbine air scoop under spinner
    const scoop = addPart(g, new THREE.BoxGeometry(0.24, 0.075, 0.12), darkMetalMat);
    scoop.position.set(0.46, ey - 0.1, ez);

    // Polished chrome propeller spinner cone
    const spinner = addPart(g, new THREE.ConeGeometry(0.095, 0.24, 14), chromeMat);
    spinner.rotation.z = -Math.PI / 2;
    spinner.position.set(0.7, ey, ez);

    // Translucent blurred 4-blade propeller disc with yellow tip warning stripe
    const propDisc = addPart(g, new THREE.CircleGeometry(0.42, 24), propMat, AIRCRAFT_GLOW_RENDER_ORDER);
    propDisc.rotation.y = Math.PI / 2;
    propDisc.position.set(0.62, ey, ez);

    // Subtle turboprop exhaust wash aft of the nacelle (cooler, shorter than jet wash).
    attachEngineExhaustPlume(g, -0.28, ey - 0.02, ez, {
      warm: false,
      phase: side > 0 ? 0.9 : 2.1,
      lengthScale: 0.7,
      radiusScale: 0.7,
    });
  }

  // 5. Navigation & anti-collision lights
  const navRed = addPart(
    g,
    new THREE.SphereGeometry(0.052, 8, 8),
    stdMat("#ff2828", { emissive: new THREE.Color(0xff2020), emissiveIntensity: 2.0, depthWrite: false }),
    AIRCRAFT_GLOW_RENDER_ORDER,
  );
  navRed.position.set(0.1, 0.08, -2.08);

  const navGreen = addPart(
    g,
    new THREE.SphereGeometry(0.052, 8, 8),
    stdMat("#22ff58", { emissive: new THREE.Color(0x1cff4c), emissiveIntensity: 2.0, depthWrite: false }),
    AIRCRAFT_GLOW_RENDER_ORDER,
  );
  navGreen.position.set(0.1, 0.08, 2.08);

  const strobeMat = stdMat("#ffffff", {
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 1.4,
    depthWrite: false,
    role: "strobe",
  });
  for (const [sx, sy, sz] of [
    [-0.08, 0.08, -2.09],
    [-0.08, 0.08, 2.09],
    [-2.02, 1.22, 0],
  ] as const) {
    const st = addPart(g, new THREE.SphereGeometry(0.05, 8, 8), strobeMat, AIRCRAFT_GLOW_RENDER_ORDER);
    st.position.set(sx, sy, sz);
  }

  const beaconMat = stdMat("#ff2626", {
    emissive: new THREE.Color(0xff1e1e),
    emissiveIntensity: 1.5,
    depthWrite: false,
    role: "beacon",
  });
  const topBeacon = addPart(g, new THREE.SphereGeometry(0.048, 8, 8), beaconMat, AIRCRAFT_GLOW_RENDER_ORDER);
  topBeacon.position.set(-1.68, 1.24, 0);

  return g;
}

const prototypeCache = new Map<string, THREE.Group>();

function prototypeFor(liverySlot: number, airframe: number): THREE.Group {
  const lid = liveryIdFromSlot(liverySlot);
  const key = `${lid}-${airframe >= 0.5 ? 1 : 0}`;
  let p = prototypeCache.get(key);
  if (!p) {
    const spec = getLiverySpec(lid);
    p =
      airframe >= 0.5 || spec.airframe === AirframeClass.Regional
        ? buildRegionalMesh(spec)
        : buildJetMesh(spec);
    prototypeCache.set(key, p);
  }
  return p;
}

export function createAircraftPool(count: number): AircraftPool {
  const jets: THREE.Group[] = [];
  const regionals: THREE.Group[] = [];
  const defaultJetKey = `${LiveryId.Qantas}-0`;
  const defaultRegKey = `${LiveryId.Rex}-1`;
  const defaultJet = prototypeFor(packLiverySlot(LiveryId.Qantas), 0);
  const defaultReg = prototypeFor(packLiverySlot(LiveryId.Rex), 1);

  for (let i = 0; i < count; i++) {
    const j = defaultJet.clone(true);
    cloneMaterialRecursive(j);
    j.userData.liveryKey = defaultJetKey;
    j.userData.ownsMaterials = true;
    j.visible = false;
    jets.push(j);

    const r = defaultReg.clone(true);
    cloneMaterialRecursive(r);
    r.userData.liveryKey = defaultRegKey;
    r.userData.ownsMaterials = true;
    r.visible = false;
    regionals.push(r);
  }

  return {
    jets,
    regionals,
    dispose() {
      for (const g of jets) {
        disposeMaterialsOnly(g);
        g.clear();
      }
      for (const g of regionals) {
        disposeMaterialsOnly(g);
        g.clear();
      }
      prototypeCache.forEach((p) => p.traverse((o) => disposeObj(o)));
      prototypeCache.clear();
      disposeAllLiveryTextures();
      disposeExhaustTextures();
    },
  };
}

function disposeObj(o: THREE.Object3D): void {
  const m = o as THREE.Mesh;
  if (m.geometry) m.geometry.dispose();
  if (m.material) {
    if (Array.isArray(m.material)) m.material.forEach((x) => x.dispose());
    else m.material.dispose();
  }
}

function hasOwnMaterial(o: THREE.Object3D): o is THREE.Mesh | THREE.Sprite {
  const mesh = o as THREE.Mesh;
  if (mesh.isMesh && mesh.material) return true;
  const spr = o as THREE.Sprite;
  return Boolean(spr.isSprite && spr.material);
}

function disposeMaterialsOnly(root: THREE.Object3D): void {
  root.traverse((o) => {
    if (!hasOwnMaterial(o)) return;
    const mat = (o as THREE.Mesh | THREE.Sprite).material;
    if (Array.isArray(mat)) {
      mat.forEach((x) => x.dispose());
    } else {
      mat.dispose();
    }
  });
}

function cloneMaterialRecursive(root: THREE.Object3D): void {
  root.traverse((o) => {
    if (!hasOwnMaterial(o)) return;
    const owned = o as THREE.Mesh | THREE.Sprite;
    if (Array.isArray(owned.material)) {
      owned.material = owned.material.map((m) => m.clone());
    } else {
      owned.material = owned.material.clone();
    }
  });
}

export function syncAircraftVisual(
  pool: AircraftPool,
  index: number,
  liverySlot: number,
  airframe: number,
): THREE.Group {
  const useRegional = airframe >= 0.5;
  const target = useRegional ? pool.regionals[index]! : pool.jets[index]!;
  const other = useRegional ? pool.jets[index]! : pool.regionals[index]!;
  other.visible = false;

  const key = `${liveryIdFromSlot(liverySlot)}-${useRegional ? 1 : 0}`;
  if (target.userData.liveryKey !== key) {
    const proto = prototypeFor(liverySlot, airframe);
    if (target.userData.ownsMaterials) {
      disposeMaterialsOnly(target);
    }
    target.clear();
    for (const child of proto.children) {
      const cloned = child.clone(true);
      cloneMaterialRecursive(cloned);
      target.add(cloned);
    }
    target.userData.liveryKey = key;
    target.userData.ownsMaterials = true;
  }
  return target;
}

/**
 * Animate aircraft navigation strobes, beacons, cabin window night-glow, spinning turbofan &
 * turboprop rotors, soft engine exhaust wash, and livery shadow-side readability across day,
 * golden hour, and night.
 */
export function updateAircraftLighting(
  aircraft: THREE.Group,
  opacity: number,
  solarElevationDeg: number,
  packClock: number,
  phaseOffset: number,
  reducedMotion: boolean,
): void {
  const nightFactor = Math.max(0, Math.min(1, (8 - solarElevationDeg) / 18));
  // Realistic aviation double-flash white strobe (~1.25 s cycle)
  const strobeCycle = (packClock * 0.8 + phaseOffset) % 1;
  const strobePulse = reducedMotion
    ? 0.9
    : (strobeCycle < 0.06 || (strobeCycle > 0.14 && strobeCycle < 0.2))
      ? 2.8 + nightFactor * 1.4
      : 0.28 + nightFactor * 0.25;
  // Rotating red belly/dorsal beacon (~0.95 Hz sine pulse)
  const beaconPulse = reducedMotion
    ? 1.1
    : 0.35 + 2.1 * Math.pow(0.5 + 0.5 * Math.sin(packClock * 6.0 + phaseOffset * 6.28), 3);
  const life = Math.max(0, Math.min(1, Number.isFinite(opacity) ? opacity : 0));
  // Hide exhaust wash while taxiing / faded; keep calm when airborne.
  const exhaustVisible = life > 0.08;

  aircraft.traverse((o) => {
    if (o.userData?.role === "exhaust-plume") {
      o.visible = exhaustVisible;
      if (!exhaustVisible) return;
      for (const child of o.children) {
        const spr = child as THREE.Sprite;
        if (!spr.isSprite || !spr.material) continue;
        const mat = spr.material as THREE.SpriteMaterial;
        const along = (spr.userData.along as number | undefined) ?? 0;
        const baseOp = (mat.userData.baseOpacity as number | undefined) ?? exhaustPlumeOpacity(along);
        mat.opacity = baseOp * life;
        const baseScale = (spr.userData.baseScale as number | undefined) ?? spr.scale.x;
        const phase = (spr.userData.phase as number | undefined) ?? 0;
        const shimmer = reducedMotion ? 1 : exhaustHeatShimmerScale(packClock, phase + phaseOffset * 4);
        spr.scale.setScalar(baseScale * shimmer);
      }
      return;
    }

    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material || Array.isArray(mesh.material)) return;
    const mat = mesh.material as THREE.MeshStandardMaterial;
    const baseOpacity = (mat.userData.baseOpacity as number | undefined) ?? 1;
    const baseEmissive = (mat.userData.baseEmissive as number | undefined) ?? 0.08;
    const role = mat.userData.role as AircraftPartRole | undefined;

    mat.opacity = baseOpacity * opacity;
    // Stay in the transparent render pass (renderOrder 5) even at opacity = 1 so aircraft always
    // composite AFTER the transparent depthTest=false plugin/weather sky domes (renderOrder -10/-3).
    mat.transparent = true;

    if (role === "strobe") {
      mat.emissiveIntensity = strobePulse;
    } else if (role === "beacon") {
      mat.emissiveIntensity = beaconPulse;
    } else if (role === "cabin-windows") {
      mat.emissiveIntensity = 0.12 + nightFactor * 1.55;
    } else if (role === "fuselage-textured") {
      // Passenger cabin windows in emissiveMap warm up smoothly at twilight/night
      mat.emissiveIntensity = 0.18 + nightFactor * 1.65;
    } else if (role === "landing-light") {
      mat.emissiveIntensity = 0.55 + nightFactor * 1.85;
    } else if (role === "fan-disc") {
      if (!reducedMotion) {
        mesh.rotation.z = packClock * 18;
      }
      mat.emissiveIntensity = 0.04;
    } else if (role === "prop-disc") {
      if (!reducedMotion) {
        mesh.rotation.z = packClock * 28;
      }
      mat.emissiveIntensity = 0.12 + nightFactor * 0.1;
    } else {
      // Gentle self-lit floor so fuselage & tail liveries stay readable at night and on shadow flank
      mat.emissiveIntensity = baseEmissive * (1 + nightFactor * 1.15);
    }
  });
}
