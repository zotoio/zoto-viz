import * as THREE from "three";
import {
  AirspaceCameraDirector,
  aircraftBasisFromHeading,
  computeOverviewPose,
  decodeCameraMode,
  distanceAwareAircraftScale,
  RS_META_CAMERA_MODE,
  type TrackedAircraft,
} from "../../../plugins/sdk/rtl-sdr-airspace-camera";
import { RS_ALT_BASE_Y, RS_WORLD_SPAN } from "../../../plugins/sdk/rtl-sdr-airspace-geo";
import {
  DEFAULT_RENDER_DELAY_S,
  dampEase,
  type MotionSample,
  pushSample,
  sampleDelayedPose,
} from "../../../plugins/sdk/rtl-sdr-airspace-motion";
import { parseWeatherMeta } from "../../../plugins/sdk/rtl-sdr-airspace-weather-meta";
import type { SceneryCameraContext, SceneryCameraPoseResult } from "./host-mesh-lane";
import {
  createAircraftPool,
  syncAircraftVisual,
  updateAircraftLighting,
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
const WORLD_SPAN = RS_WORLD_SPAN;
const MAX_SPEC_BINS = 64;
const TRAIL_LEN = 32;
const TRAIL_MIN_STEP_DIST = 10;
const TRAIL_MAX_STEP_S = 0.25;

export type SlotReader = (slot: number, index: number) => number;

export type RtlSdrAirspaceScenery = {
  root: THREE.Group;
  update(read: SlotReader, dt: number): void;
  dispose(): void;
};

type TrailRing = {
  points: THREE.Vector3[];
  lastCommitT: number;
};

type RenderedSlot = {
  index: number;
  hash: number;
  mesh: THREE.Group;
  x: number;
  y: number;
  z: number;
  heading: number;
  pitch: number;
  roll: number;
  rssi: number;
  airframe: number;
  opacity: number;
  cr: number;
  cg: number;
  cb: number;
  trail: THREE.Vector3[];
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

  // 32-segment camera-facing tapered contrail ribbon mesh (per-vertex RGBA + Gaussian edge feather)
  const ribbonQuadsPerAir = TRAIL_LEN - 1;
  const ribbonVertsPerAir = TRAIL_LEN * 2;
  const ribbonPositions = new Float32Array(MAX_AIR * ribbonVertsPerAir * 3);
  const ribbonColors = new Float32Array(MAX_AIR * ribbonVertsPerAir * 4);
  const ribbonUvs = new Float32Array(MAX_AIR * ribbonVertsPerAir * 2);
  const ribbonIndices = new Uint16Array(MAX_AIR * ribbonQuadsPerAir * 6);
  for (let a = 0; a < MAX_AIR; a++) {
    const vBase = a * ribbonVertsPerAir;
    const iBase = a * ribbonQuadsPerAir * 6;
    for (let t = 0; t < TRAIL_LEN; t++) {
      const f = t / (TRAIL_LEN - 1);
      const uL = (vBase + t * 2) * 2;
      ribbonUvs[uL] = f;
      ribbonUvs[uL + 1] = 0;
      ribbonUvs[uL + 2] = f;
      ribbonUvs[uL + 3] = 1;
    }
    for (let q = 0; q < ribbonQuadsPerAir; q++) {
      const v0 = vBase + q * 2;
      const v1 = v0 + 1;
      const v2 = v0 + 2;
      const v3 = v0 + 3;
      const idx = iBase + q * 6;
      ribbonIndices[idx] = v0;
      ribbonIndices[idx + 1] = v2;
      ribbonIndices[idx + 2] = v1;
      ribbonIndices[idx + 3] = v1;
      ribbonIndices[idx + 4] = v2;
      ribbonIndices[idx + 5] = v3;
    }
  }
  const featherW = 4;
  const featherH = 32;
  const featherData = new Uint8Array(featherW * featherH * 4);
  for (let y = 0; y < featherH; y++) {
    const v = (y + 0.5) / featherH;
    const d = (v - 0.5) * 2;
    const a = Math.round(255 * Math.exp(-d * d * 4.2) * (1 - d * d));
    for (let x = 0; x < featherW; x++) {
      const off = (y * featherW + x) * 4;
      featherData[off] = 255;
      featherData[off + 1] = 255;
      featherData[off + 2] = 255;
      featherData[off + 3] = Math.max(0, Math.min(255, a));
    }
  }
  const trailTex = new THREE.DataTexture(featherData, featherW, featherH, THREE.RGBAFormat);
  trailTex.magFilter = THREE.LinearFilter;
  trailTex.minFilter = THREE.LinearFilter;
  trailTex.wrapS = THREE.ClampToEdgeWrapping;
  trailTex.wrapT = THREE.ClampToEdgeWrapping;
  trailTex.needsUpdate = true;

  const trailGeo = new THREE.BufferGeometry();
  trailGeo.setAttribute("position", new THREE.BufferAttribute(ribbonPositions, 3));
  trailGeo.setAttribute("color", new THREE.BufferAttribute(ribbonColors, 4));
  trailGeo.setAttribute("uv", new THREE.BufferAttribute(ribbonUvs, 2));
  trailGeo.setIndex(new THREE.BufferAttribute(ribbonIndices, 1));
  const trailMat = new THREE.MeshBasicMaterial({
    map: trailTex,
    vertexColors: true,
    transparent: true,
    opacity: 0.9,
    side: THREE.DoubleSide,
    depthWrite: false,
    depthTest: true,
    blending: THREE.NormalBlending,
  });
  const trails = new THREE.Mesh(trailGeo, trailMat);
  trails.name = "adsb-trails";
  trails.renderOrder = 6;
  trails.frustumCulled = false;
  root.add(trails);

  // Subtle crisp altitude drop-lines from aircraft belly to local terrain height
  const dropGeo = new THREE.BufferGeometry();
  const dropVerts = new Float32Array(MAX_AIR * 2 * 3);
  dropGeo.setAttribute("position", new THREE.BufferAttribute(dropVerts, 3));
  const dropMat = new THREE.LineBasicMaterial({
    color: 0x7cb8de,
    transparent: true,
    opacity: 0.28,
    depthWrite: false,
  });
  const dropLines = new THREE.LineSegments(dropGeo, dropMat);
  dropLines.name = "adsb-droplines";
  dropLines.renderOrder = 4;
  dropLines.frustumCulled = false;
  root.add(dropLines);

  // Flat ground rings seated on the Earth directly under each aircraft's drop-line
  const groundRingGeo = new THREE.RingGeometry(6, 10.5, 28);
  groundRingGeo.rotateX(-Math.PI / 2);
  const groundRingMat = new THREE.MeshBasicMaterial({
    color: 0x74bce6,
    transparent: true,
    opacity: 0.34,
    side: THREE.DoubleSide,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
  });
  const groundRings = new THREE.InstancedMesh(groundRingGeo, groundRingMat, MAX_AIR);
  groundRings.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  groundRings.count = 0;
  groundRings.name = "adsb-ground-rings";
  groundRings.renderOrder = 3;
  groundRings.frustumCulled = false;
  root.add(groundRings);

  // Spectrum waterfall ridge (FM / ISM spectrum mode)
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
    opacity: 0.62,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const ridge = new THREE.Mesh(ridgeGeo, ridgeMat);
  ridge.name = "spectrum-ridge";
  ridge.renderOrder = 5;
  ridge.frustumCulled = false;
  ridge.visible = false;
  root.add(ridge);

  const m = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const scale = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const idQuat = new THREE.Quaternion();
  const euler = new THREE.Euler();
  const vTan = new THREE.Vector3();
  const vView = new THREE.Vector3();
  const vSide = new THREE.Vector3();
  const vPrevSide = new THREE.Vector3();
  const worldUp = new THREE.Vector3(0, 1, 0);

  const motionRings = new Map<number, MotionSample[]>();
  const trailRings = new Map<number, TrailRing>();
  const displayScale = new Float32Array(MAX_AIR);
  const displayOpacity = new Float32Array(MAX_AIR);

  const director = new AirspaceCameraDirector();
  let activeAircraft: TrackedAircraft[] = [];
  let renderedSlots: RenderedSlot[] = [];
  let lastAudio = 0;
  let lastCamPos: [number, number, number] = [0, 720, 1850];
  let lastMode = 0;

  function applyCameraDependentVisuals(camPos: readonly [number, number, number], dt: number): void {
    lastCamPos = [camPos[0], camPos[1], camPos[2]];
    if (lastMode === 1 || renderedSlots.length === 0) {
      trailGeo.setDrawRange(0, 0);
      return;
    }

    const skyBright = weatherSky.skyBrightness();
    const audioBoost = Math.min(0.18, lastAudio * 0.16);
    const camX = camPos[0];
    const camY = camPos[1];
    const camZ = camPos[2];

    for (let idx = 0; idx < renderedSlots.length; idx++) {
      const slot = renderedSlots[idx]!;
      const dist = Math.hypot(slot.x - camX, slot.y - camY, slot.z - camZ);
      const targetScale = distanceAwareAircraftScale(dist, slot.rssi, slot.airframe);
      const prevScale = displayScale[idx] ?? 0;
      const nextScale = prevScale > 0.01 ? dampEase(prevScale, targetScale, dt, 0.22) : targetScale;
      displayScale[idx] = nextScale;
      const s = nextScale * (0.4 + slot.opacity * 0.6);
      slot.mesh.scale.set(s, s, s);

      // Anchor newest contrail vertex cleanly behind aircraft tail/exhaust
      const basis = aircraftBasisFromHeading(slot.heading, slot.pitch);
      const tailOffset = s * 2.15;
      const tailTip = slot.trail[TRAIL_LEN - 1]!;
      tailTip.set(
        slot.x - basis.fwd3[0] * tailOffset,
        slot.y - basis.fwd3[1] * tailOffset,
        slot.z - basis.fwd3[2] * tailOffset,
      );

      // Build camera-facing tapered contrail ribbon
      const vBase = idx * ribbonVertsPerAir;
      // Blend crisp vapour-white with subtle livery/altitude tint; cool slightly against bright clouds
      const vapourR = skyBright > 0.58 ? 0.86 : 0.94;
      const vapourG = skyBright > 0.58 ? 0.91 : 0.97;
      const vapourB = skyBright > 0.58 ? 0.98 : 1.0;
      const tintMix = skyBright > 0.58 ? 0.26 : 0.18;
      const colR = vapourR * (1 - tintMix) + slot.cr * tintMix;
      const colG = vapourG * (1 - tintMix) + slot.cg * tintMix;
      const colB = vapourB * (1 - tintMix) + slot.cb * tintMix;

      const baseWidth = Math.max(1.4, s * 0.22);
      // Soften alpha slightly up close in follow-cam so the feathered contrail reads as misty vapour
      const closeAlphaScale = dist < 350 ? 0.58 + 0.42 * Math.max(0, (dist - 100) / 250) : 1.0;
      let hasPrevSide = false;
      for (let t = 0; t < TRAIL_LEN; t++) {
        const pt = slot.trail[t]!;
        const pPrev = slot.trail[Math.max(0, t - 1)]!;
        const pNext = slot.trail[Math.min(TRAIL_LEN - 1, t + 1)]!;
        vTan.subVectors(pNext, pPrev);
        if (vTan.lengthSq() < 1e-6) {
          vTan.set(basis.fwd3[0], basis.fwd3[1], basis.fwd3[2]);
        } else {
          vTan.normalize();
        }
        vView.set(camX - pt.x, camY - pt.y, camZ - pt.z);
        if (vView.lengthSq() > 1e-6) vView.normalize();
        vSide.crossVectors(vTan, vView);
        if (vSide.lengthSq() < 0.02) {
          // Camera nearly collinear with wake: fall back smoothly to previous frame or wing-right axis
          if (hasPrevSide) {
            vSide.copy(vPrevSide);
          } else {
            vSide.set(basis.right[0], basis.right[1], basis.right[2]);
            if (vSide.lengthSq() < 1e-5) vSide.crossVectors(vTan, worldUp);
          }
        }
        if (vSide.lengthSq() < 1e-5) {
          vSide.set(1, 0, 0);
        } else {
          vSide.normalize();
        }
        // Parallel-transport sign continuity prevents any bowtie twist along curved wakes
        if (hasPrevSide && vSide.dot(vPrevSide) < 0) {
          vSide.negate();
        }
        vPrevSide.copy(vSide);
        hasPrevSide = true;

        // f = 0 at oldest dissipating tail, f = 1 right behind exhaust
        const f = t / (TRAIL_LEN - 1);
        // Taper profile: tight behind engines, billows gently mid-wake, feathers softly at tail
        const widthProfile = 0.58 + Math.sin(f * Math.PI) * 1.15 + (1 - f) * 0.42;
        const halfW = baseWidth * widthProfile;

        const alpha =
          Math.pow(f, 1.35) *
          (1 - Math.pow(f, 14) * 0.45) *
          slot.opacity *
          closeAlphaScale *
          (0.68 + audioBoost);

        const voL = (vBase + t * 2) * 3;
        const voR = voL + 3;
        ribbonPositions[voL] = pt.x - vSide.x * halfW;
        ribbonPositions[voL + 1] = pt.y - vSide.y * halfW;
        ribbonPositions[voL + 2] = pt.z - vSide.z * halfW;
        ribbonPositions[voR] = pt.x + vSide.x * halfW;
        ribbonPositions[voR + 1] = pt.y + vSide.y * halfW;
        ribbonPositions[voR + 2] = pt.z + vSide.z * halfW;

        const coL = (vBase + t * 2) * 4;
        const coR = coL + 4;
        ribbonColors[coL] = colR;
        ribbonColors[coL + 1] = colG;
        ribbonColors[coL + 2] = colB;
        ribbonColors[coL + 3] = alpha;
        ribbonColors[coR] = colR;
        ribbonColors[coR + 1] = colG;
        ribbonColors[coR + 2] = colB;
        ribbonColors[coR + 3] = alpha;
      }
    }

    trailGeo.setDrawRange(0, renderedSlots.length * ribbonQuadsPerAir * 6);
    trailGeo.attributes.position!.needsUpdate = true;
    trailGeo.attributes.color!.needsUpdate = true;
  }

  function update(read: SlotReader, dt: number): void {
    const mode = read(SLOT_META, 0) >= 0.5 ? 1 : 0;
    lastMode = mode;
    const reducedMotion = read(SLOT_META, 3) >= 0.5;
    const packClock = read(SLOT_META, 10) || performance.now() / 1000;
    lastAudio = read(SLOT_META, 8) || 0;
    const delay = reducedMotion ? DEFAULT_RENDER_DELAY_S * 0.6 : DEFAULT_RENDER_DELAY_S;
    const wx = parseWeatherMeta(read);
    weatherSky.update(wx, dt, reducedMotion, packClock);
    earthGround.updateReceiver(wx.receiverLat, wx.receiverLon, wx.solarElevationDeg);

    ridge.visible = mode === 1;
    trails.visible = mode === 0;
    dropLines.visible = mode === 0;
    groundRings.visible = mode === 0;

    if (mode === 1) {
      activeAircraft = [];
      renderedSlots = [];
      for (const g of [...pool.jets, ...pool.regionals]) g.visible = false;
      groundRings.count = 0;
      trailGeo.setDrawRange(0, 0);
      dropGeo.setDrawRange(0, 0);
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
        const y = read(slot, base + 1) * WORLD_SPAN + RS_ALT_BASE_Y;
        const z = read(slot, base + 2) * WORLD_SPAN;
        const rssi = read(slot, base + 3);
        if (Math.abs(x) + Math.abs(z) < 2 && rssi < 0.02) continue;

        const hash = read(slot, base + 8);
        const trackKey = Math.round(hash * 1e6);
        seenHashes.add(trackKey);
        const headingDeg = read(slot, base + 4) * 360;
        const vertFpm = (read(slot, base + 7) - 0.5) * 6000;
        const lifecycle = read(slot, base + 9);
        rows.push({
          hash: trackKey,
          x,
          y,
          z,
          heading: headingDeg,
          vert: vertFpm,
          lifecycle,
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
            heading: headingDeg,
            vertRate: vertFpm,
            lifecycle,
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
    const nextTracked: TrackedAircraft[] = [];
    const nextRendered: RenderedSlot[] = [];
    let count = 0;
    let dropI = 0;

    for (const row of rows) {
      if (count >= MAX_AIR) break;
      const pose = sampleDelayedPose(motionRings.get(row.hash) ?? [], packClock, delay, reducedMotion);
      if (!pose) continue;

      const prevOp = displayOpacity[count] ?? 0;
      const nextOp = prevOp > 0.001 ? dampEase(prevOp, row.lifecycle, dt, 0.45) : row.lifecycle;
      displayOpacity[count] = nextOp;

      const mesh = syncAircraftVisual(pool, count, row.livery, row.airframe);
      mesh.visible = nextOp > 0.04;

      // Exact aviation orientation: local +X nose, +Y up, +Z starboard; world North = -Z, East = +X.
      euler.set(
        (pose.roll * Math.PI) / 180,
        ((90 - pose.heading) * Math.PI) / 180,
        (pose.pitch * Math.PI) / 180,
        "YZX",
      );
      quat.setFromEuler(euler);
      pos.set(pose.x, pose.y, pose.z);
      mesh.matrixAutoUpdate = true;
      mesh.position.copy(pos);
      mesh.quaternion.copy(quat);

      updateAircraftLighting(
        mesh,
        nextOp,
        wx.solarElevationDeg,
        packClock,
        (row.hash % 997) / 997,
        reducedMotion,
      );

      // Distance/time-spaced 32-segment contrail spine anchored strictly behind tail exhaust
      const basis = aircraftBasisFromHeading(pose.heading, pose.pitch);
      const estScale =
        displayScale[count] && displayScale[count]! > 1
          ? displayScale[count]!
          : distanceAwareAircraftScale(
              Math.hypot(pose.x - lastCamPos[0], pose.y - lastCamPos[1], pose.z - lastCamPos[2]),
              row.rssi,
              row.airframe,
            );
      const tailBack = estScale * (0.4 + nextOp * 0.6) * 2.15;
      const exX = pose.x - basis.fwd3[0] * tailBack;
      const exY = pose.y - basis.fwd3[1] * tailBack;
      const exZ = pose.z - basis.fwd3[2] * tailBack;

      let tr = trailRings.get(row.hash);
      if (!tr) {
        const pts: THREE.Vector3[] = [];
        for (let i = 0; i < TRAIL_LEN; i++) {
          const back = (TRAIL_LEN - 1 - i) * 4.0;
          pts.push(
            new THREE.Vector3(
              exX - basis.fwd3[0] * back,
              exY - basis.fwd3[1] * back,
              exZ - basis.fwd3[2] * back,
            ),
          );
        }
        tr = { points: pts, lastCommitT: packClock };
        trailRings.set(row.hash, tr);
      } else {
        const anchor = tr.points[TRAIL_LEN - 2]!;
        const moved = Math.hypot(exX - anchor.x, exY - anchor.y, exZ - anchor.z);
        if (moved >= TRAIL_MIN_STEP_DIST || packClock - tr.lastCommitT >= TRAIL_MAX_STEP_S) {
          const recycled = tr.points.shift()!;
          recycled.set(exX, exY, exZ);
          tr.points.push(recycled);
          tr.lastCommitT = packClock;
        }
      }

      const groundY = earthGround.sampleElevationAt(pose.x, pose.z) + 2.0;
      dropVerts[dropI++] = pose.x;
      dropVerts[dropI++] = Math.max(groundY + 2, pose.y - 5);
      dropVerts[dropI++] = pose.z;
      dropVerts[dropI++] = pose.x;
      dropVerts[dropI++] = groundY;
      dropVerts[dropI++] = pose.z;

      const pulse = 0.88 + 0.12 * Math.sin(packClock * 2.2 + row.hash * 0.001);
      pos.set(pose.x, groundY + 0.4, pose.z);
      const ringS = 1.05 + row.rssi * 0.55 * pulse;
      scale.set(ringS, 1, ringS);
      m.compose(pos, idQuat, scale);
      groundRings.setMatrixAt(count, m);

      nextTracked.push({
        hash: row.hash,
        x: pose.x,
        y: pose.y,
        z: pose.z,
        heading: pose.heading,
        pitch: pose.pitch,
        roll: pose.roll,
        rssi: row.rssi,
        lifecycle: nextOp,
        visualScale: estScale,
      });
      nextRendered.push({
        index: count,
        hash: row.hash,
        mesh,
        x: pose.x,
        y: pose.y,
        z: pose.z,
        heading: pose.heading,
        pitch: pose.pitch,
        roll: pose.roll,
        rssi: row.rssi,
        airframe: row.airframe,
        opacity: nextOp,
        cr: row.cr,
        cg: row.cg,
        cb: row.cb,
        trail: tr.points,
      });

      count++;
    }

    for (let i = count; i < MAX_AIR; i++) {
      pool.jets[i]!.visible = false;
      pool.regionals[i]!.visible = false;
      displayOpacity[i] = dampEase(displayOpacity[i] ?? 0, 0, dt, 0.35);
      displayScale[i] = 0;
    }

    activeAircraft = nextTracked;
    renderedSlots = nextRendered;

    groundRings.count = count;
    groundRings.instanceMatrix.needsUpdate = true;
    dropGeo.setDrawRange(0, count * 2);
    dropGeo.attributes.position!.needsUpdate = true;

    // Refresh scale + contrail ribbons immediately (refined again with exact frame camera in cameraPose)
    applyCameraDependentVisuals(lastCamPos, dt);
  }

  function cameraPose(ctx: SceneryCameraContext): SceneryCameraPoseResult {
    const mode = ctx.read(SLOT_META, 0) >= 0.5 ? 1 : 0;
    const reducedMotion = ctx.read(SLOT_META, 3) >= 0.5;
    const yaw = ctx.read(SLOT_META, 6);
    const cameraMode = decodeCameraMode(ctx.read(SLOT_META, RS_META_CAMERA_MODE));

    const out = director.step({
      dt: ctx.dt,
      aspect: ctx.aspect,
      mode,
      cameraMode,
      reducedMotion,
      yaw,
      aircraft: activeAircraft,
      userActive: ctx.userActive,
      userInputSeq: ctx.manualSeq,
      userResetSeq: ctx.resetSeq,
      liveCameraPosition: ctx.currentPosition,
      liveCameraTarget: ctx.currentTarget,
      liveCameraFov: ctx.currentFov,
    });

    const camPos = out.userYielded ? ctx.currentPosition : out.position;
    applyCameraDependentVisuals(camPos, 0);

    // Keep altitude drop-lines refined and unobtrusive during close-up follow shots
    const isClose = out.phase === "follow" || out.phase === "to-follow";
    dropMat.opacity = dampEase(dropMat.opacity, isClose ? 0.14 : 0.28, Math.max(0.016, ctx.dt), 0.6);

    root.userData.cameraState = {
      phase: out.phase,
      followedHash: out.followedHash,
      shotKind: out.shotKind,
      followWeight: out.followWeight,
      userYielded: out.userYielded,
      cooldownRemaining: director.currentCooldownRemaining,
    };
    return {
      yielded: out.userYielded,
      position: out.position,
      target: out.target,
      near: out.near,
      fov: out.fov,
    };
  }

  function dispose(): void {
    pool.dispose();
    weatherSky.dispose();
    earthGround.dispose();
    overlays.dispose();
    ridgeGeo.dispose();
    ridgeMat.dispose();
    trailGeo.dispose();
    trailMat.dispose();
    trailTex.dispose();
    dropGeo.dispose();
    dropMat.dispose();
    groundRingGeo.dispose();
    groundRingMat.dispose();
  }

  root.userData.onSlots = update;
  root.userData.cameraPose = cameraPose;
  root.userData.dispose = dispose;

  return { root, update, dispose };
}

/** Fallback static overview pose (used by tests and before scenery mounts). */
export function rtlSdrStagePose(read: SlotReader, viewAspect?: number): {
  position: [number, number, number];
  target: [number, number, number];
  near: number;
  fov?: number;
} {
  const aspect =
    viewAspect !== undefined && Number.isFinite(viewAspect) && viewAspect > 0.1 ? viewAspect : 16 / 9;
  const mode = read(SLOT_META, 0) >= 0.5 ? 1 : 0;
  const yaw = read(SLOT_META, 6);
  const pose = computeOverviewPose(yaw, aspect, [], mode);
  return {
    position: pose.position,
    target: pose.target,
    near: pose.near,
    fov: pose.fov,
  };
}
