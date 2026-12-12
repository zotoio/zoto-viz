import * as THREE from "three";
import {
  DEFAULT_RENDER_DELAY_S,
  dampEase,
  type MotionSample,
  pushSample,
  sampleDelayedPose,
} from "../../../plugins/sdk/rtl-sdr-airspace-motion";
import { parseWeatherMeta } from "../../../plugins/sdk/rtl-sdr-airspace-weather-meta";
import {
  createAircraftPool,
  syncAircraftVisual,
  type AircraftPool,
} from "./rtl-sdr-airspace-aircraft";
import { createEarthGroundScenery, createRangeOverlays } from "./rtl-sdr-airspace-earth-ground";
import { createWeatherSkyScenery } from "./rtl-sdr-airspace-weather-sky";

/** Matches plugins/src/rtl-sdr-airspace/frontend/airspace.ts slot layout. */
const SLOT_META = 0;
const AIR_SLOT0 = 1;
const AIR_SLOTS = 4;
const AIR_PER_SLOT = 4;
const AIR_FLOATS = 16;
const SPEC_SLOT = 5;
const MAX_AIR = AIR_SLOTS * AIR_PER_SLOT;
/** Matches plugins/src/rtl-sdr-airspace/frontend/airspace.ts RS_WORLD_SPAN */
const WORLD_SPAN = 800;
const MAX_SPEC_BINS = 64;
const TRAIL_LEN = 32;
const MIN_MODEL_SCALE = 14;

export type SlotReader = (slot: number, index: number) => number;

export type RtlSdrAirspaceScenery = {
  root: THREE.Group;
  update(read: SlotReader, dt: number): void;
  dispose(): void;
};

export function buildRtlSdrAirspaceScenery(): RtlSdrAirspaceScenery {
  const root = new THREE.Group();
  root.name = "rtl-sdr-airspace-scenery";
  root.userData.ownLights = true;

  const weatherSky = createWeatherSkyScenery();
  root.userData.sceneFog = weatherSky.fog;
  root.add(weatherSky.root);

  const earthGround = createEarthGroundScenery();
  root.add(earthGround.mesh);

  const overlays = createRangeOverlays(root);

  const pool = createAircraftPool(MAX_AIR);
  for (const g of [...pool.jets, ...pool.regionals]) root.add(g);

  const trailGeo = new THREE.BufferGeometry();
  const trailSegs = TRAIL_LEN - 1;
  const trailVerts = new Float32Array(MAX_AIR * trailSegs * 2 * 3);
  const trailColors = new Float32Array(MAX_AIR * trailSegs * 2 * 3);
  trailGeo.setAttribute("position", new THREE.BufferAttribute(trailVerts, 3));
  trailGeo.setAttribute("color", new THREE.BufferAttribute(trailColors, 3));
  const trailMat = new THREE.LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.55,
    linewidth: 1,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const trails = new THREE.LineSegments(trailGeo, trailMat);
  trails.name = "adsb-trails";
  root.add(trails);

  const dropGeo = new THREE.BufferGeometry();
  const dropVerts = new Float32Array(MAX_AIR * 2 * 3);
  dropGeo.setAttribute("position", new THREE.BufferAttribute(dropVerts, 3));
  const dropLines = new THREE.LineSegments(
    dropGeo,
    new THREE.LineBasicMaterial({ color: 0x5588aa, transparent: true, opacity: 0.42 }),
  );
  dropLines.name = "adsb-droplines";
  root.add(dropLines);

  const groundRingGeo = new THREE.RingGeometry(5, 9, 24);
  const groundRingMat = new THREE.MeshBasicMaterial({
    color: 0x66aadd,
    transparent: true,
    opacity: 0.32,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const groundRings = new THREE.InstancedMesh(groundRingGeo, groundRingMat, MAX_AIR);
  groundRings.rotation.x = -Math.PI / 2;
  groundRings.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  groundRings.count = 0;
  groundRings.name = "adsb-ground-rings";
  root.add(groundRings);

  const ridgeVerts = new Float32Array(MAX_SPEC_BINS * 4 * 3);
  const ridgeIdx = new Uint16Array(MAX_SPEC_BINS * 6);
  for (let i = 0; i < MAX_SPEC_BINS; i++) {
    const v = i * 4;
    const t = i * 6;
    ridgeIdx[t] = v;
    ridgeIdx[t + 1] = v + 1;
    ridgeIdx[t + 2] = v + 2;
    ridgeIdx[t + 3] = v + 1;
    ridgeIdx[t + 4] = v + 3;
    ridgeIdx[t + 5] = v + 2;
  }
  const ridgeGeo = new THREE.BufferGeometry();
  ridgeGeo.setAttribute("position", new THREE.BufferAttribute(ridgeVerts, 3));
  ridgeGeo.setIndex(new THREE.BufferAttribute(ridgeIdx, 1));
  const ridgeMat = new THREE.MeshBasicMaterial({
    color: 0x66aaff,
    transparent: true,
    opacity: 0.58,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const ridge = new THREE.Mesh(ridgeGeo, ridgeMat);
  ridge.name = "spectrum-ridge";
  ridge.visible = false;
  root.add(ridge);

  const m = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const scale = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const euler = new THREE.Euler();
  const c = new THREE.Color();

  const motionRings = new Map<number, MotionSample[]>();
  const trailRings = new Map<number, THREE.Vector3[]>();
  const displayScale = new Float32Array(MAX_AIR);
  const displayOpacity = new Float32Array(MAX_AIR);

  function update(read: SlotReader, dt: number): void {
    const mode = read(SLOT_META, 0) >= 0.5 ? 1 : 0;
    const reducedMotion = read(SLOT_META, 3) >= 0.5;
    const packClock = read(SLOT_META, 10) || performance.now() / 1000;
    const delay = reducedMotion ? DEFAULT_RENDER_DELAY_S * 0.6 : DEFAULT_RENDER_DELAY_S;
    const wx = parseWeatherMeta(read);
    weatherSky.update(wx, dt, reducedMotion, packClock);
    earthGround.updateReceiver(wx.receiverLat, wx.receiverLon, wx.solarElevationDeg);

    ridge.visible = mode === 1;
    trails.visible = mode === 0;
    dropLines.visible = mode === 0;
    groundRings.visible = mode === 0;

    if (mode === 1) {
      for (const g of [...pool.jets, ...pool.regionals]) g.visible = false;
      const n = Math.min(MAX_SPEC_BINS, Math.max(0, Math.floor(read(SPEC_SLOT, 0))));
      const span = 1200;
      const depth = -420;
      for (let i = 0; i < n; i++) {
        const p = read(SPEC_SLOT, i + 1);
        const x0 = (i / Math.max(1, n - 1)) * span - span / 2;
        const x1 = ((i + 1) / Math.max(1, n - 1)) * span - span / 2;
        const yTop = p * 200 + 6;
        const vi = i * 12;
        ridgeVerts[vi] = x0;
        ridgeVerts[vi + 1] = 0;
        ridgeVerts[vi + 2] = depth;
        ridgeVerts[vi + 3] = x0;
        ridgeVerts[vi + 4] = yTop;
        ridgeVerts[vi + 5] = depth;
        ridgeVerts[vi + 6] = x1;
        ridgeVerts[vi + 7] = 0;
        ridgeVerts[vi + 8] = depth;
        ridgeVerts[vi + 9] = x1;
        ridgeVerts[vi + 10] = yTop;
        ridgeVerts[vi + 11] = depth;
      }
      ridgeGeo.setDrawRange(0, n * 6);
      ridgeGeo.attributes.position!.needsUpdate = true;
      return;
    }

    const seenHashes = new Set<number>();
    type Row = {
      hash: number;
      x: number;
      y: number;
      z: number;
      heading: number;
      vert: number;
      lifecycle: number;
      rssi: number;
      livery: number;
      airframe: number;
      cr: number;
      cg: number;
      cb: number;
    };
    const rows: Row[] = [];

    for (let s = 0; s < AIR_SLOTS; s++) {
      for (let j = 0; j < AIR_PER_SLOT; j++) {
        const slot = AIR_SLOT0 + s;
        const base = j * AIR_FLOATS;
        const x = read(slot, base) * WORLD_SPAN;
        const y = read(slot, base + 1) * WORLD_SPAN + 8;
        const z = read(slot, base + 2) * WORLD_SPAN;
        const rssi = read(slot, base + 3);
        if (Math.abs(x) + Math.abs(z) < 2 && rssi < 0.02) continue;

        const hash = read(slot, base + 8);
        const trackKey = Math.round(hash * 1e6);
        seenHashes.add(trackKey);
        rows.push({
          hash: trackKey,
          x,
          y,
          z,
          heading: read(slot, base + 4) * 360,
          vert: (read(slot, base + 7) - 0.5) * 6000,
          lifecycle: read(slot, base + 9),
          rssi,
          livery: read(slot, base + 5),
          airframe: read(slot, base + 6),
          cr: read(slot, base + 10),
          cg: read(slot, base + 11),
          cb: read(slot, base + 12),
        });

        let ring = motionRings.get(trackKey);
        if (!ring) {
          ring = [];
          motionRings.set(trackKey, ring);
        }
        const last = ring[ring.length - 1];
        if (!last || Math.hypot(last.x - x, last.y - y, last.z - z) > 0.5 || packClock - last.t > 1.5) {
          pushSample(ring, {
            t: packClock,
            x,
            y,
            z,
            heading: read(slot, base + 4) * 360,
            vertRate: (read(slot, base + 7) - 0.5) * 6000,
            lifecycle: read(slot, base + 9),
          });
        }
      }
    }

    for (const key of motionRings.keys()) {
      if (!seenHashes.has(key)) motionRings.delete(key);
    }
    for (const key of trailRings.keys()) {
      if (!seenHashes.has(key)) trailRings.delete(key);
    }

    rows.sort((a, b) => b.rssi - a.rssi);
    let count = 0;
    let dropI = 0;
    let trailSegCount = 0;

    for (const row of rows) {
      if (count >= MAX_AIR) break;
      const pose = sampleDelayedPose(motionRings.get(row.hash) ?? [], packClock, delay, reducedMotion);
      if (!pose) continue;

      const modelScale = MIN_MODEL_SCALE + row.rssi * 6;
      displayScale[count] = dampEase(displayScale[count] ?? 0, modelScale, dt, 0.55);
      displayOpacity[count] = dampEase(displayOpacity[count] ?? 0, row.lifecycle, dt, 0.45);

      const mesh = syncAircraftVisual(pool, count, row.livery, row.airframe);
      mesh.visible = displayOpacity[count]! > 0.04;
      const s = displayScale[count]! * (0.35 + displayOpacity[count]! * 0.65);
      euler.set(
        (pose.pitch * Math.PI) / 180,
        ((pose.heading + 90) * Math.PI) / 180,
        (pose.roll * Math.PI) / 180,
        "YXZ",
      );
      quat.setFromEuler(euler);
      pos.set(pose.x, pose.y, pose.z);
      scale.set(s, s, s);
      m.compose(pos, quat, scale);
      mesh.matrixAutoUpdate = true;
      mesh.position.copy(pos);
      mesh.quaternion.copy(quat);
      mesh.scale.copy(scale);

      mesh.traverse((o) => {
        const meshO = o as THREE.Mesh;
        if (meshO.material && !Array.isArray(meshO.material)) {
          meshO.material.opacity = displayOpacity[count]!;
          meshO.material.transparent = displayOpacity[count]! < 0.98;
        }
      });

      let trail = trailRings.get(row.hash);
      if (!trail) {
        trail = Array.from({ length: TRAIL_LEN }, () => new THREE.Vector3(pose.x, pose.y, pose.z));
        trailRings.set(row.hash, trail);
      }
      trail.shift();
      trail.push(new THREE.Vector3(pose.x, pose.y, pose.z));

      c.setRGB(row.cr, row.cg, row.cb);
      const segBase = count * trailSegs * 2;
      for (let t = 1; t < TRAIL_LEN; t++) {
        const p0 = trail[t - 1]!;
        const p1 = trail[t]!;
        const seg = t - 1;
        const vi = (segBase + seg * 2) * 3;
        trailVerts[vi] = p0.x;
        trailVerts[vi + 1] = p0.y;
        trailVerts[vi + 2] = p0.z;
        trailVerts[vi + 3] = p1.x;
        trailVerts[vi + 4] = p1.y;
        trailVerts[vi + 5] = p1.z;
        const fade = t / TRAIL_LEN;
        trailColors[vi] = c.r * fade;
        trailColors[vi + 1] = c.g * fade;
        trailColors[vi + 2] = c.b * fade;
        trailColors[vi + 3] = c.r * fade * 0.85;
        trailColors[vi + 4] = c.g * fade * 0.85;
        trailColors[vi + 5] = c.b * fade * 0.85;
      }
      trailSegCount += trailSegs * 2;

      dropVerts[dropI++] = pose.x;
      dropVerts[dropI++] = pose.y;
      dropVerts[dropI++] = pose.z;
      const gy = earthGround.mesh.position.y + 1.8;
      dropVerts[dropI++] = pose.x;
      dropVerts[dropI++] = gy;
      dropVerts[dropI++] = pose.z;

      const pulse = 0.85 + 0.15 * Math.sin(packClock * 2.2 + row.hash * 0.001);
      pos.set(pose.x, gy, pose.z);
      scale.set(1.1 + row.rssi * 0.6 * pulse, 1.1 + row.rssi * 0.6 * pulse, 1);
      m.compose(pos, quat, scale);
      groundRings.setMatrixAt(count, m);

      count++;
    }

    for (let i = count; i < MAX_AIR; i++) {
      pool.jets[i]!.visible = false;
      pool.regionals[i]!.visible = false;
      displayOpacity[i] = dampEase(displayOpacity[i] ?? 0, 0, dt, 0.35);
    }

    groundRings.count = count;
    groundRings.instanceMatrix.needsUpdate = true;
    trailGeo.setDrawRange(0, trailSegCount);
    trailGeo.attributes.position!.needsUpdate = true;
    trailGeo.attributes.color!.needsUpdate = true;
    dropGeo.setDrawRange(0, count * 2);
    dropGeo.attributes.position!.needsUpdate = true;
    trailMat.opacity = 0.32 + read(SLOT_META, 8) * 0.35;
  }

  root.userData.onSlots = update;

  function dispose(): void {
    pool.dispose();
    weatherSky.dispose();
    earthGround.dispose();
    overlays.dispose();
    ridgeGeo.dispose();
    ridgeMat.dispose();
    trailGeo.dispose();
    trailMat.dispose();
    dropGeo.dispose();
    (dropLines.material as THREE.Material).dispose();
    groundRingGeo.dispose();
    groundRingMat.dispose();
  }

  return { root, update, dispose };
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
  const ultrawide = aspect > 2.2;
  const dist = ultrawide ? 1280 : 1120;
  const px = Math.sin(yaw) * dist;
  const pz = Math.cos(yaw) * dist;
  return {
    position: [px, ultrawide ? 560 : 520, pz],
    target: [0, 100, 0],
    near: 2,
    fov: ultrawide ? 52 : 44,
  };
}