import * as THREE from "three";

/** Matches plugins/src/rtl-sdr-airspace/frontend/airspace.ts slot layout. */
const SLOT_META = 0;
const AIR_SLOT0 = 1;
const AIR_SLOTS = 4;
const AIR_PER_SLOT = 4;
const AIR_FLOATS = 8;
const SPEC_SLOT = 5;
const MAX_AIR = AIR_SLOTS * AIR_PER_SLOT;

export type SlotReader = (slot: number, index: number) => number;

export type RtlSdrAirspaceScenery = {
  root: THREE.Group;
  update(read: SlotReader, dt: number): void;
};

function beaconMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: 0xa8d4ff,
    emissive: 0x224466,
    emissiveIntensity: 0.85,
    metalness: 0.15,
    roughness: 0.35,
    transparent: true,
    opacity: 0.92,
    depthWrite: false,
  });
}

export function buildRtlSdrAirspaceScenery(): RtlSdrAirspaceScenery {
  const root = new THREE.Group();
  root.name = "rtl-sdr-airspace-scenery";
  root.userData.ownLights = true;

  const hemi = new THREE.HemisphereLight(0x8eb6ff, 0x0a0e14, 0.55);
  const key = new THREE.DirectionalLight(0xcfe8ff, 1.1);
  key.position.set(400, 900, 500);
  const fill = new THREE.DirectionalLight(0x3a5570, 0.45);
  fill.position.set(-600, 200, -400);
  root.add(hemi, key, fill);

  const ground = new THREE.Mesh(
    new THREE.CircleGeometry(1200, 64),
    new THREE.MeshStandardMaterial({ color: 0x0c1218, metalness: 0.2, roughness: 0.92 }),
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -2;
  root.add(ground);

  const grid = new THREE.GridHelper(1600, 32, 0x1e3344, 0x12202a);
  grid.position.y = -1.8;
  (grid.material as THREE.Material).opacity = 0.35;
  (grid.material as THREE.Material).transparent = true;
  root.add(grid);

  const beaconGeo = new THREE.SphereGeometry(6, 16, 12);
  const beaconMat = beaconMaterial();
  const beacons = new THREE.InstancedMesh(beaconGeo, beaconMat, MAX_AIR);
  beacons.name = "adsb-beacons";
  beacons.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  beacons.count = 0;
  beacons.frustumCulled = false;
  root.add(beacons);

  const trailGeo = new THREE.BufferGeometry();
  const trailVerts = new Float32Array(MAX_AIR * 6 * 3);
  trailGeo.setAttribute("position", new THREE.BufferAttribute(trailVerts, 3));
  const trailMat = new THREE.LineBasicMaterial({ color: 0x7ec8ff, transparent: true, opacity: 0.45 });
  const trails = new THREE.LineSegments(trailGeo, trailMat);
  trails.name = "adsb-trails";
  root.add(trails);

  const ridgeVerts = new Float32Array(64 * 2 * 3);
  const ridgeGeo = new THREE.BufferGeometry();
  ridgeGeo.setAttribute("position", new THREE.BufferAttribute(ridgeVerts, 3));
  const ridgeMat = new THREE.MeshBasicMaterial({
    color: 0x66aaff,
    transparent: true,
    opacity: 0.55,
    side: THREE.DoubleSide,
    wireframe: false,
  });
  const ridge = new THREE.Mesh(ridgeGeo, ridgeMat);
  ridge.name = "spectrum-ridge";
  ridge.visible = false;
  root.add(ridge);

  const pillarGeo = new THREE.RingGeometry(8, 14, 32);
  const pillarMat = new THREE.MeshBasicMaterial({
    color: 0x55aadd,
    transparent: true,
    opacity: 0.18,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const pillars = new THREE.InstancedMesh(pillarGeo, pillarMat, MAX_AIR);
  pillars.rotation.x = -Math.PI / 2;
  pillars.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  pillars.count = 0;
  root.add(pillars);

  const m = new THREE.Matrix4();
  const c = new THREE.Color();
  const trailHistory = new Float32Array(MAX_AIR * 3);
  let modeSpectrum = false;

  function update(read: SlotReader, dt: number): void {
    const mode = read(SLOT_META, 0) >= 0.5 ? 1 : 0;
    modeSpectrum = mode === 1;
    ridge.visible = modeSpectrum;
    beacons.visible = !modeSpectrum;
    trails.visible = !modeSpectrum;
    pillars.visible = !modeSpectrum;

    if (modeSpectrum) {
      const n = Math.min(63, Math.max(0, Math.floor(read(SPEC_SLOT, 0))));
      let bi = 0;
      const span = 1200;
      for (let i = 0; i < n; i++) {
        const p = read(SPEC_SLOT, i + 1);
        const x = (i / Math.max(1, n - 1)) * span - span / 2;
        const y = p * 180 + 4;
        ridgeVerts[bi++] = x;
        ridgeVerts[bi++] = y;
        ridgeVerts[bi++] = -400;
        ridgeVerts[bi++] = x;
        ridgeVerts[bi++] = 0;
        ridgeVerts[bi++] = -400;
      }
      ridgeGeo.setDrawRange(0, n * 2);
      ridgeGeo.attributes.position!.needsUpdate = true;
      return;
    }

    let count = 0;
    let ti = 0;
    for (let s = 0; s < AIR_SLOTS; s++) {
      for (let j = 0; j < AIR_PER_SLOT; j++) {
        const slot = AIR_SLOT0 + s;
        const base = j * AIR_FLOATS;
        const x = read(slot, base) * 800;
        const y = read(slot, base + 1) * 800 + 4;
        const z = read(slot, base + 2) * 800;
        const rssi = read(slot, base + 3);
        if (Math.abs(x) + Math.abs(z) < 0.5 && rssi < 0.02) continue;

        m.makeTranslation(x, y, z);
        const scale = 3 + rssi * 8;
        m.scale(new THREE.Vector3(scale, scale, scale));
        beacons.setMatrixAt(count, m);
        c.setRGB(read(slot, base + 5), read(slot, base + 6), read(slot, base + 7));
        beacons.setColorAt(count, c);

        m.makeTranslation(x, y * 0.02, z);
        m.scale(new THREE.Vector3(1 + rssi * 0.5, 1 + rssi * 0.5, 1));
        pillars.setMatrixAt(count, m);

        const th = count * 3;
        const hx = trailHistory[th] ?? x;
        const hy = trailHistory[th + 1] ?? y;
        const hz = trailHistory[th + 2] ?? z;
        trailVerts[ti++] = hx;
        trailVerts[ti++] = hy;
        trailVerts[ti++] = hz;
        trailVerts[ti++] = x;
        trailVerts[ti++] = y;
        trailVerts[ti++] = z;
        const ease = 1 - Math.exp(-dt / 0.9);
        trailHistory[th] = hx + (x - hx) * ease;
        trailHistory[th + 1] = hy + (y - hy) * ease;
        trailHistory[th + 2] = hz + (z - hz) * ease;
        count++;
        if (count >= MAX_AIR) break;
      }
    }
    beacons.count = count;
    pillars.count = count;
    beacons.instanceMatrix.needsUpdate = true;
    if (beacons.instanceColor) beacons.instanceColor.needsUpdate = true;
    pillars.instanceMatrix.needsUpdate = true;
    trailGeo.setDrawRange(0, count * 2);
    trailGeo.attributes.position!.needsUpdate = true;
    trailMat.opacity = 0.28 + read(SLOT_META, 8) * 0.35;
  }

  root.userData.onSlots = update;
  return { root, update };
}

/** Orbit camera over the airspace field (metres). */
export function rtlSdrStagePose(read: SlotReader, viewAspect?: number): {
  position: [number, number, number];
  target: [number, number, number];
  near: number;
  fov?: number;
} {
  const aspect = viewAspect !== undefined && Number.isFinite(viewAspect) && viewAspect > 0.1 ? viewAspect : 16 / 9;
  const yaw = read(SLOT_META, 6);
  const dist = 1100 + (aspect > 2 ? 180 : 0);
  const px = Math.sin(yaw) * dist;
  const pz = Math.cos(yaw) * dist;
  return {
    position: [px, 520, pz],
    target: [0, 80, 0],
    near: 2,
    fov: aspect > 2.2 ? 48 : 42,
  };
}