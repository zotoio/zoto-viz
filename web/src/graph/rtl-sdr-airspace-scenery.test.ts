import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import type { EarthGroundTextures } from "../../../plugins/sdk/rtl-sdr-airspace-earth";
import { aircraftBasisFromHeading } from "../../../plugins/sdk/rtl-sdr-airspace-camera";
import { RS_WORLD_SPAN } from "../../../plugins/sdk/rtl-sdr-airspace-geo";
import { LiveryId, packLiverySlot, trackKeyFromHash01 } from "../../../plugins/sdk/rtl-sdr-airspace-livery";
import { instruments, RS_META_INSTRUMENT, RS_META_SWEEP } from "../../../plugins/sdk/rtl-sdr-spectrum";
import { SweepHistory } from "./rtl-sdr-spectrum";
import { mockPartial } from "../../test-support/mock-partial";
import type { SceneryCameraContext, SceneryCameraPoseResult } from "./host-mesh-lane";
import { createAircraftPool, syncAircraftVisual, updateAircraftLighting } from "./rtl-sdr-airspace-aircraft";
import {
  classifyGroundNightMask,
  createEarthGroundScenery,
  nightLightAirportsForReceiver,
  paintAirportNightLights,
  shadeNightLights,
} from "./rtl-sdr-airspace-earth-ground";
import { buildRtlSdrAirspaceScenery, resolveSceneryReceiver } from "./rtl-sdr-airspace-scenery";

const AIR_FLOATS = 16;

function fillAircraft(slots: number[][], slot: number, index: number, patch: Partial<Record<number, number>>) {
  const base = index * AIR_FLOATS;
  for (const [k, v] of Object.entries(patch)) {
    slots[slot]![base + Number(k)] = v!;
  }
  slots[slot]![base + 8] = slots[slot]![base + 8] ?? 0.123 + index * 0.01;
  slots[slot]![base + 9] = 1;
}

function makeFakeEarthTextures(lat: number, lon: number): EarthGroundTextures {
  const imagery = document.createElement("canvas");
  imagery.width = 4;
  imagery.height = 4;
  const elevation = document.createElement("canvas");
  elevation.width = 4;
  elevation.height = 4;
  const midImagery = document.createElement("canvas");
  midImagery.width = 4;
  midImagery.height = 4;
  const midElevation = document.createElement("canvas");
  midElevation.width = 4;
  midElevation.height = 4;
  return { imagery, elevation, midImagery, midElevation, zoom: 11, lat, lon };
}

describe("rtl-sdr-airspace scenery", () => {
  it("keeps a boot /location pin until packed meta catches up from the Sydney idle seed", () => {
    const pin = { lat: -37.669, lon: 144.841 };
    const held = resolveSceneryReceiver(-33.874, 151.206, pin);
    expect(held.lat).toBeCloseTo(-37.669, 4);
    expect(held.lon).toBeCloseTo(144.841, 4);
    expect(held.pinned).toEqual(pin);
    const caught = resolveSceneryReceiver(-37.67, 144.84, pin);
    expect(caught.pinned).toBeNull();
    expect(caught.lat).toBeCloseTo(-37.67, 4);
  });

  it("abandons a stale pin when meta moves to a different non-idle city", () => {
    // Dubai pin + Singapore meta (Settings switch) must follow Singapore on the first change.
    const pin = { lat: 25.2532, lon: 55.3657 };
    const moved = resolveSceneryReceiver(1.3644, 103.9915, pin);
    expect(moved.pinned).toBeNull();
    expect(moved.lat).toBeCloseTo(1.3644, 4);
    expect(moved.lon).toBeCloseTo(103.9915, 4);
  });

  it("preserves a non-Sydney boot pin when the live feed is still idle Sydney", () => {
    // setLiveFeed uses the same helper — an early Sydney collector payload must not
    // yank terrain back to Sydney after GET /location pinned San Francisco.
    const pin = { lat: 37.7749, lon: -122.4194 };
    const held = resolveSceneryReceiver(-33.874, 151.206, pin);
    expect(held.pinned).toEqual(pin);
    expect(held.lat).toBeCloseTo(37.7749, 4);
  });

  it("retains distinct sweeps, clearing history on band or source changes", () => {
    const history = new SweepHistory();
    let stamp = 0;
    const read = (slot: number, i: number) => slot === 0 && i === RS_META_SWEEP ? stamp : 1;
    for (; stamp < 100; stamp++) {
      expect(history.push(instruments[0], true, read)).toBe(true);
      expect(history.push(instruments[0], true, read)).toBe(false);
    }
    expect(history.rows.length).toBe(24);
    history.push(instruments[1], true, read);
    expect(history.rows.length).toBe(1);
    stamp++;
    history.push(instruments[1], false, read);
    expect(history.rows.length).toBe(1);
  });

  it("shows ground rings and soft engine exhaust; contrails only at high cruise", () => {
    const sc = buildRtlSdrAirspaceScenery();
    expect(sc.root.name).toBe("rtl-sdr-airspace-scenery");
    const slots: number[][] = Array.from({ length: 6 }, () => new Array(64).fill(0));
    slots[0]![0] = 0;
    slots[0]![4] = 1;
    slots[0]![10] = 12;
    // Low altitude (~5000 ft via raw alt slot) — jet wash on the airframe, no condensation trail.
    fillAircraft(slots, 1, 0, {
      0: 0.1,
      1: 0.2,
      2: 0.05,
      3: 0.9,
      10: 0.8,
      11: 0.7,
      12: 0.6,
    });
    const read = (slot: number, index: number) => slots[slot]?.[index] ?? 0;
    for (let f = 0; f < 180; f++) sc.update(read, 1 / 60);

    const rings = sc.root.getObjectByName("adsb-ground-rings") as THREE.InstancedMesh;
    expect(rings.count).toBe(1);

    const trails = sc.root.getObjectByName("adsb-trails") as THREE.Mesh;
    expect(trails.isMesh).toBe(true);
    expect(trails.geometry.attributes.color!.itemSize).toBe(4);
    expect(trails.geometry.drawRange.count).toBe(0);

    // Soft radial exhaust sprites ride on the visible jet mesh (2 engines × blobs+heat).
    let exhaustGroups = 0;
    let exhaustSprites = 0;
    sc.root.traverse((o) => {
      if (o.name === "engine-exhaust") exhaustGroups += 1;
      if ((o as THREE.Sprite).isSprite && o.parent?.name === "engine-exhaust") exhaustSprites += 1;
    });
    expect(exhaustGroups).toBeGreaterThanOrEqual(2);
    expect(exhaustSprites).toBeGreaterThanOrEqual(8);

    // Climb to cruise (~36,000 ft via altFt slot) — thin white contrail ribbon appears.
    fillAircraft(slots, 1, 0, {
      0: 0.1,
      1: 0.2,
      2: 0.05,
      3: 0.9,
      10: 0.8,
      11: 0.7,
      12: 0.6,
      15: 36000 / 50000,
    });
    for (let f = 0; f < 120; f++) sc.update(read, 1 / 60);
    expect(trails.geometry.drawRange.count).toBeGreaterThan(0);
    sc.dispose();
  });

  it("places Sydney-scale demo slots inside the stage and drives follow-cam via cameraPose", () => {
    const sc = buildRtlSdrAirspaceScenery();
    const slots: number[][] = Array.from({ length: 6 }, () => new Array(64).fill(0));
    slots[0]![0] = 0;
    slots[0]![4] = 2;
    slots[0]![10] = 20;
    slots[0]![21] = 2; // cameraMode = follow
    fillAircraft(slots, 1, 0, {
      0: -0.15,
      1: 0.22,
      2: -0.47,
      3: 0.82,
      10: 0.8,
      11: 0.7,
      12: 0.6,
    });
    fillAircraft(slots, 1, 1, {
      0: 0.08,
      1: 0.16,
      2: 0.12,
      3: 0.55,
      5: 0.2,
      6: 0,
      10: 0.48,
      11: 0.62,
      12: 0.58,
    });
    const read = (slot: number, index: number) => slots[slot]?.[index] ?? 0;
    const camFn = sc.root.userData.cameraPose as (ctx: SceneryCameraContext) => SceneryCameraPoseResult;
    expect(typeof camFn).toBe("function");

    let lastPose: SceneryCameraPoseResult | null = null;
    for (let f = 0; f < 220; f++) {
      slots[0]![10] = 20 + f / 60;
      sc.update(read, 1 / 60);
      lastPose = camFn({
        read,
        dt: 1 / 60,
        aspect: 16 / 9,
        userActive: false,
        manualSeq: 0,
        resetSeq: 0,
        currentPosition: lastPose?.position ?? [0, 700, 1500],
        currentTarget: lastPose?.target ?? [0, 110, 0],
        currentFov: lastPose?.fov ?? 46,
      });
    }

    const rings = sc.root.getObjectByName("adsb-ground-rings") as THREE.InstancedMesh;
    expect(rings.count).toBe(2);
    expect(lastPose?.yielded).toBe(false);
    expect(sc.root.userData.cameraState?.phase).toBe("follow");
    sc.dispose();
  });

  it("shows spectrum ridge in spectrum mode", () => {
    const sc = buildRtlSdrAirspaceScenery();
    const slots: number[][] = Array.from({ length: 6 }, () => new Array(64).fill(0));
    slots[0]![0] = 1;
    slots[5]![0] = 8;
    for (let i = 0; i < 8; i++) slots[5]![i + 1] = 0.2 + i * 0.08;
    const read = (slot: number, index: number) => slots[slot]?.[index] ?? 0;
    sc.update(read, 1 / 60);
    const ridge = sc.root.getObjectByName("spectrum-ridge")!;
    expect(ridge.visible).toBe(true);
    sc.dispose();
  });
});

describe("rtl-sdr-airspace satellite earth ground loader", () => {
  it("only lights measured land and keeps the pattern stable", () => {
    const ground = new Uint8ClampedArray([140, 124, 115, 255, 14, 38, 61, 255, 170, 160, 155, 255]);
    const lights = new Uint8ClampedArray([240, 240, 240, 255, 230, 230, 230, 255, 255, 255, 255, 0]);
    const again = lights.slice();
    shadeNightLights(lights, ground, { width: 3, height: 1 });
    shadeNightLights(again, ground, { width: 3, height: 1 });
    expect(lights).toEqual(again);
    // Warm sodium bias on lit land (R and/or warm mix beats deep blue).
    expect(lights[0]! + lights[1]!).toBeGreaterThan(lights[2]!);
    expect(lights[0]).toBeGreaterThan(0);
    expect([...lights.slice(4)]).toEqual([0, 0, 0, 255, 0, 0, 0, 255]);
  });

  it("classifies water, parks, roads and built fabric for urban night structure", () => {
    expect(classifyGroundNightMask(20, 40, 70).water).toBe(true);
    expect(classifyGroundNightMask(40, 90, 35).park).toBe(true);
    expect(classifyGroundNightMask(110, 108, 105).road).toBeGreaterThan(0.4);
    expect(classifyGroundNightMask(160, 140, 120).built).toBeGreaterThan(0.3);
    expect(classifyGroundNightMask(20, 40, 70).urban).toBe(0);
  });

  it("falls back to imagery-driven lights when VIIRS is empty and keeps parks dark", () => {
    const w = 8;
    const h = 8;
    const ground = new Uint8ClampedArray(w * h * 4);
    const lights = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        lights[i] = lights[i + 1] = lights[i + 2] = 0;
        lights[i + 3] = 255;
        if (x < 3) {
          // water
          ground[i] = 18;
          ground[i + 1] = 42;
          ground[i + 2] = 70;
        } else if (y < 2) {
          // park
          ground[i] = 36;
          ground[i + 1] = 92;
          ground[i + 2] = 40;
        } else {
          // built / road fabric
          ground[i] = 120 + (x % 3) * 8;
          ground[i + 1] = 118 + (y % 2) * 4;
          ground[i + 2] = 112;
        }
        ground[i + 3] = 255;
      }
    }
    const glow = shadeNightLights(lights, ground, { width: w, height: h, allowProcedural: true });
    expect(glow).toBeGreaterThan(0);
    // Water column stays dark.
    expect(lights[0]! + lights[1]! + lights[2]!).toBe(0);
    // Built fabric emits some sodium/LED energy.
    let lit = 0;
    for (let i = 0; i < lights.length; i += 4) lit += lights[i]! + lights[i + 1]! + lights[i + 2]!;
    expect(lit).toBeGreaterThan(200);
  });

  it("resolves Tan Son Nhat (SGN) inside a Ho Chi Minh City ground span", () => {
    const airports = nightLightAirportsForReceiver(10.8231, 106.6297, 60_000);
    expect(airports.some((a) => a.u > 0.4 && a.u < 0.7 && a.v > 0.3 && a.v < 0.7)).toBe(true);
  });

  it("paints runway marks with compass heading and consistent physical length across spans", () => {
    const w = 256;
    const h = 256;
    const paint = (spanM: number) => {
      const out = new Float32Array(w * h * 3);
      paintAirportNightLights(
        out,
        w,
        h,
        [{ u: 0.5, v: 0.5, headingDeg: 90, scale: 1 }],
        0,
        spanM,
      );
      return out;
    };
    const near = paint(60_000);
    const mid = paint(400_000);
    // heading 90° (east) → lights extend along +U, not +V
    const c = ((h / 2) | 0) * w + ((w / 2) | 0);
    const east = near[(c + 8) * 3]! + near[(c + 8) * 3 + 1]! + near[(c + 8) * 3 + 2]!;
    const south = near[(c + 8 * w) * 3]! + near[(c + 8 * w) * 3 + 1]! + near[(c + 8 * w) * 3 + 2]!;
    expect(east).toBeGreaterThan(south);

    const litCount = (buf: Float32Array) => {
      let n = 0;
      for (let i = 0; i < buf.length; i += 3) if (buf[i]! + buf[i + 1]! + buf[i + 2]! > 0.2) n += 1;
      return n;
    };
    // Mid span (coarser m/px) must paint fewer pixels for the same physical runway.
    expect(litCount(mid)).toBeLessThan(litCount(near));
    expect(litCount(mid)).toBeGreaterThan(4);
  });

  it("reddens and dims far-ring lights via aerialWarmth without changing near determinism", () => {
    const ground = new Uint8ClampedArray(16);
    const near = new Uint8ClampedArray([255, 255, 255, 255, 200, 200, 200, 255, 0, 0, 0, 0, 0, 0, 0, 0]);
    ground.set([150, 140, 130, 255, 145, 138, 132, 255, 20, 40, 70, 255, 20, 40, 70, 255]);
    const far = near.slice();
    shadeNightLights(near, ground, { width: 2, height: 2, aerialWarmth: 0 });
    shadeNightLights(far, ground, { width: 2, height: 2, aerialWarmth: 0.85 });
    const nearSum = near[0]! + near[1]! + near[2]!;
    const farSum = far[0]! + far[1]! + far[2]!;
    if (nearSum > 0) {
      expect(farSum).toBeLessThanOrEqual(nearSum);
      // Far ring is warmer (less blue relative to red).
      expect(far[2]! / Math.max(1, far[0]!)).toBeLessThanOrEqual(near[2]! / Math.max(1, near[0]!) + 0.05);
    }
  });

  it("loads lights only at dusk, fades them by day and drops the previous receiver's map", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const data = new Uint8ClampedArray([255, 255, 255, 255]);
    vi.spyOn(canvas, "getContext").mockReturnValue(
      mockPartial<CanvasRenderingContext2D>({
        getImageData: () => mockPartial<ImageData>({ data: data.slice(), width: 1, height: 1 }),
        putImageData: vi.fn(),
      }),
    );
    const loader = vi.fn(async (lat: number, lon: number) => ({ ...makeFakeEarthTextures(lat, lon), imagery: canvas }));
    const lightLoader = vi.fn(async () => canvas);
    const earth = createEarthGroundScenery({ enabled: true, loader, lightLoader });
    const mat = earth.mesh.material as THREE.MeshStandardMaterial;
    earth.updateReceiver(-33, 151, 30);
    await Promise.resolve();
    expect(lightLoader).not.toHaveBeenCalled();
    earth.updateReceiver(-33, 151, -20);
    await Promise.resolve();
    expect(mat.emissiveMap).not.toBeNull();
    const dispose = vi.spyOn(mat.emissiveMap!, "dispose");
    const night = mat.emissiveIntensity;
    earth.updateReceiver(-33, 151, -3);
    expect(mat.emissiveIntensity).toBeGreaterThan(0);
    expect(mat.emissiveIntensity).toBeLessThan(night);
    earth.updateReceiver(-33, 151, 25);
    expect(mat.emissiveIntensity).toBe(0);
    // Inner + mid DEM rings each request a lights overlay once dusk is confirmed.
    expect(lightLoader).toHaveBeenCalledTimes(2);
    earth.updateReceiver(51, 0, 25);
    expect(dispose).toHaveBeenCalledOnce();
    expect(mat.emissiveMap).toBeNull();
    earth.dispose();
  });

  it("deduplicates in-flight and completed receiver updates so repeated ticks fire only one fetch batch", async () => {
    let resolveLoad!: (tex: EarthGroundTextures) => void;
    let firstSignal: AbortSignal | undefined;
    const loader = vi.fn(
      (lat: number, lon: number, _spanM: number, opts?: { signal?: AbortSignal }) => {
        if (!firstSignal) firstSignal = opts?.signal;
        return new Promise<EarthGroundTextures>((resolve) => {
          resolveLoad = resolve;
          void lat;
          void lon;
        });
      },
    );

    const earth = createEarthGroundScenery({ enabled: true, loader });
    const mat = earth.mesh.material as THREE.MeshStandardMaterial;
    expect(mat.map).toBeNull();

    // Simulate 60 animation frames at identical & sub-threshold coordinates while load is still in flight
    for (let i = 0; i < 60; i++) {
      const jitter = (i % 5) * 0.0002;
      earth.updateReceiver(-33.874 + jitter, 151.206 - jitter, 32);
    }

    expect(loader).toHaveBeenCalledTimes(1);
    expect(firstSignal?.aborted).toBe(false);

    // Complete the single in-flight fetch batch
    resolveLoad(makeFakeEarthTextures(-33.874, 151.206));
    await Promise.resolve();
    await Promise.resolve();

    expect(mat.map).not.toBeNull();

    // Subsequent updates at identical or sub-threshold coords still trigger zero extra loads
    for (let i = 0; i < 30; i++) {
      earth.updateReceiver(-33.874 + 0.0004, 151.206 - 0.0004, 32);
    }
    expect(loader).toHaveBeenCalledTimes(1);

    // Genuine receiver move beyond 0.002 deg triggers one clean reload
    earth.updateReceiver(-33.92, 151.25, 32);
    expect(loader).toHaveBeenCalledTimes(2);

    earth.dispose();
  });

  it("applies bounded backoff after a loader failure instead of retrying every frame", async () => {
    let clockMs = 10_000;
    const loader = vi.fn(() => Promise.reject(new Error("network down")));
    const earth = createEarthGroundScenery({
      enabled: true,
      loader,
      now: () => clockMs,
    });

    earth.updateReceiver(-33.874, 151.206, 25);
    await Promise.resolve();
    await Promise.resolve();
    expect(loader).toHaveBeenCalledTimes(1);

    // Repeated calls inside backoff window do NOT hammer the endpoint
    for (let i = 0; i < 20; i++) {
      clockMs += 100;
      earth.updateReceiver(-33.874, 151.206, 25);
    }
    expect(loader).toHaveBeenCalledTimes(1);

    // Once backoff elapses, one retry is permitted
    clockMs += 5_000;
    earth.updateReceiver(-33.874, 151.206, 25);
    expect(loader).toHaveBeenCalledTimes(2);

    earth.dispose();
  });

  it("disposes outgoing cloned aircraft materials on livery swap without disposing shared prototype geometries", () => {
    const pool = createAircraftPool(2);
    const slot0 = syncAircraftVisual(pool, 0, packLiverySlot(LiveryId.Qantas), 0); // Qantas jet
    const matSpies: ReturnType<typeof vi.spyOn>[] = [];
    const geoSpies: ReturnType<typeof vi.spyOn>[] = [];
    slot0.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      if (m.geometry) geoSpies.push(vi.spyOn(m.geometry, "dispose"));
      if (Array.isArray(m.material)) {
        m.material.forEach((mat) => matSpies.push(vi.spyOn(mat, "dispose")));
      } else if (m.material) {
        matSpies.push(vi.spyOn(m.material, "dispose"));
      }
    });
    expect(matSpies.length).toBeGreaterThan(0);

    // Swap livery on the same pool index (e.g. RSSI rank swap with Jetstar)
    syncAircraftVisual(pool, 0, packLiverySlot(LiveryId.Jetstar), 0);

    for (const spy of matSpies) expect(spy).toHaveBeenCalledTimes(1);
    for (const spy of geoSpies) expect(spy).not.toHaveBeenCalled();

    pool.dispose();
  });

  it("renders concentric curved Earth layers and seats aircraft at clearly separated heights above curved ground", () => {
    const earth = createEarthGroundScenery({ enabled: false });
    expect(earth.group.getObjectByName("earth-ground")).toBeDefined();
    expect(earth.group.getObjectByName("earth-ground-mid")).toBeDefined();
    expect(earth.group.getObjectByName("earth-ground-far")).toBeDefined();
    expect(earth.group.getObjectByName("earth-ground-outer")).toBeDefined();
    expect(earth.sampleSurfaceYAt(0, 0)).toBeGreaterThan(earth.sampleSurfaceYAt(1200, 0));
    earth.dispose();

    const sc = buildRtlSdrAirspaceScenery();
    const slots: number[][] = Array.from({ length: 6 }, () => new Array(64).fill(0));
    slots[0]![0] = 0;
    slots[0]![4] = 2;
    slots[0]![16] = -33.874;
    slots[0]![17] = 151.206;
    // Low aircraft (3,200 ft) vs high cruise aircraft (36,000 ft) at the same (x, z)
    fillAircraft(slots, 1, 0, { 0: 0.2, 1: 0.04, 2: 0.1, 3: 0.9, 5: 0.4, 6: 1, 8: 0.11, 14: 0.35, 15: 3200 / 50000 });
    fillAircraft(slots, 1, 1, { 0: 0.2, 1: 0.36, 2: 0.1, 3: 0.85, 5: 0.1, 6: 0, 8: 0.22, 14: 0.78, 15: 36000 / 50000 });
    const read = (slot: number, index: number) => slots[slot]?.[index] ?? 0;
    for (let f = 0; f < 30; f++) sc.update(read, 1 / 60);

    const dropLines = sc.root.getObjectByName("adsb-drop-lines") as THREE.LineSegments;
    const posAttr = dropLines.geometry.getAttribute("position") as THREE.BufferAttribute;
    // Aircraft 0 (highest RSSI = low 3,200 ft) vs Aircraft 1 (36,000 ft): true-scale vertical separation
    // (~136 wu at RS_VERTICAL_SCALE=0.85 — same metres-per-world-unit as DEM).
    const lowTopY = posAttr.getY(0);
    const highTopY = posAttr.getY(2);
    expect(highTopY - lowTopY).toBeGreaterThan(120);
    expect(highTopY - lowTopY).toBeLessThan(160);
    // Drop-line bottoms seat on curved ground at each aircraft's own (x, z). Seeded demo
    // playout may place different airspeeds at different lagged offsets, so feet need not share Y.
    expect(posAttr.getY(1)).toBeLessThan(posAttr.getY(0));
    expect(posAttr.getY(3)).toBeLessThan(posAttr.getY(2));
    expect(Math.abs(posAttr.getY(1))).toBeLessThan(80);
    expect(Math.abs(posAttr.getY(3))).toBeLessThan(80);
    sc.dispose();
  });

  it("renders per-aircraft telemetry labels and decluttered ground town labels on stalks, and respects toggle flags", () => {
    const sc = buildRtlSdrAirspaceScenery();
    const container = document.createElement("div");
    Object.defineProperty(container, "clientWidth", { value: 1280 });
    Object.defineProperty(container, "clientHeight", { value: 720 });
    document.body.appendChild(container);

    const slots: number[][] = Array.from({ length: 6 }, () => new Array(64).fill(0));
    slots[0]![0] = 0;
    slots[0]![4] = 1;
    slots[0]![16] = -33.874;
    slots[0]![17] = 151.206;
    slots[0]![22] = 1; // showGroundLabels = true
    slots[0]![23] = 1; // showAircraftLabels = true
    fillAircraft(slots, 1, 0, {
      0: 0.05,
      1: 0.24,
      2: -0.05,
      3: 0.9,
      4: 0.25,
      5: 0.1,
      6: 0,
      8: 0.31,
      14: 420 / 600,
      15: 24000 / 50000,
    });
    const read = (slot: number, index: number) => slots[slot]?.[index] ?? 0;
    sc.update(read, 1 / 60);

    const cam = new THREE.PerspectiveCamera(46, 16 / 9, 2, 32000);
    cam.position.set(0, 720, 1460);
    cam.lookAt(0, 80, 0);
    cam.updateMatrixWorld(true);

    const setLiveFeed = sc.root.userData.setLiveFeed as (feed: unknown) => void;
    setLiveFeed({
      mode: "adsb",
      live: false,
      simulated: true,
      source: "local",
      locationName: "Sydney, Australia",
      locationTitle: "Sydney Kingsford Smith (SYD) · Sydney, Australia",
      receiver: { lat: -33.874, lon: 151.206 },
      aircraft: [],
      spectrum: [],
    });
    const updateOverlay = sc.root.userData.updateOverlay as (c: THREE.Camera, el: HTMLElement) => void;
    updateOverlay(cam, container);

    const acTags = container.querySelectorAll("[data-airspace-aircraft-label='1']");
    const townTags = container.querySelectorAll("[data-airspace-town-label='1']");
    const hudBadge = container.querySelector("[data-airspace-hud-badge='1']");
    expect(acTags.length).toBeGreaterThanOrEqual(1);
    expect(acTags[0]!.textContent).toContain("FL240");
    expect(acTags[0]!.textContent).toContain("420 kt");
    expect(townTags.length).toBeGreaterThanOrEqual(3);
    expect(hudBadge?.textContent).toContain("Sydney");

    const stalks = sc.root.getObjectByName("ground-place-stalks") as THREE.LineSegments;
    expect(stalks.visible).toBe(true);
    expect(stalks.geometry.drawRange.count).toBeGreaterThanOrEqual(6);

    // Toggle both off via meta slots 22 & 23
    slots[0]![22] = 2; // off
    slots[0]![23] = 2; // off
    sc.update(read, 1 / 60);
    updateOverlay(cam, container);
    expect(stalks.visible).toBe(false);
    expect(stalks.geometry.drawRange.count).toBe(0);
    expect((acTags[0] as HTMLElement).style.display).toBe("none");

    for (const view of instruments) {
      slots[0]![RS_META_INSTRUMENT] = view.id;
      sc.update(read, 1 / 60);
      updateOverlay(cam, container);
      expect(sc.root.getObjectByName("spectrum-instrument")!.visible).toBe(true);
      expect(sc.root.getObjectByName("airspace-globe")!.visible).toBe(false);
      expect(hudBadge!.closest("[hidden]")).not.toBeNull();
    }
    slots[0]![RS_META_INSTRUMENT] = 0;
    sc.update(read, 1 / 60);
    expect(sc.root.getObjectByName("airspace-globe")!.visible).toBe(true);
    expect(hudBadge!.closest("[hidden]")).toBeNull();

    sc.dispose();
    container.remove();
  });

  it("keeps aircraft meshes in the transparent render pass even at full opacity so depthTest=false sky domes never paint over liveries", () => {
    const pool = createAircraftPool(1);
    const qantas = syncAircraftVisual(pool, 0, 0.0, 0);
    updateAircraftLighting(qantas, 1.0, 42, 12.5, 0.25, false);
    let meshCount = 0;
    qantas.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || Array.isArray(m.material)) return;
      meshCount += 1;
      const mat = m.material as THREE.MeshStandardMaterial;
      expect(mat.transparent).toBe(true);
      expect(m.renderOrder).toBeGreaterThanOrEqual(5);
    });
    expect(meshCount).toBeGreaterThan(10);
  });

  it("scales curved satellite ground geometry and elevation sampling to match selected rangeKm", async () => {
    // Build a synthetic Terrarium elevation canvas with a distinct 800m ridge at u = 0.69 (~+20 km east on a 106 km tile)
    const size = 64;
    const ridgeRgba = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const isRidge = Math.abs(x / size - (0.5 + 20_000 / 106_000)) < 0.04;
        const elevM = isRidge ? 800 : 0;
        const v = elevM + 32768;
        const r = Math.floor(v / 256);
        const g = Math.floor(v - r * 256);
        const b = Math.floor((v - Math.floor(v)) * 256);
        const i = (y * size + x) * 4;
        ridgeRgba[i] = r;
        ridgeRgba[i + 1] = g;
        ridgeRgba[i + 2] = b;
        ridgeRgba[i + 3] = 255;
      }
    }
    // happy-dom canvases often lack 2d contexts — stub getImageData for Terrarium decode.
    const elevCanvas = document.createElement("canvas");
    elevCanvas.width = size;
    elevCanvas.height = size;
    vi.spyOn(elevCanvas, "getContext").mockReturnValue(
      mockPartial<CanvasRenderingContext2D>({
        getImageData: () => mockPartial<ImageData>({ data: ridgeRgba, width: size, height: size }),
      }),
    );
    const imgCanvas = document.createElement("canvas");
    imgCanvas.width = 4;
    imgCanvas.height = 4;

    const earth = createEarthGroundScenery({
      enabled: true,
      // Keep the historic 106 km span so the synthetic ridge at +20 km stays inside the inner DEM.
      spanM: 106_000,
      loader: async () => ({
        imagery: imgCanvas,
        elevation: elevCanvas,
        zoom: 10,
        lat: -33.874,
        lon: 151.206,
      }),
    });

    earth.updateReceiver(-33.874, 151.206, 30, undefined, 50);
    await Promise.resolve();
    await Promise.resolve();

    const pos = earth.mesh.geometry.attributes.position as THREE.BufferAttribute;
    let maxX50 = 0;
    for (let i = 0; i < pos.count; i++) maxX50 = Math.max(maxX50, Math.abs(pos.getX(i)));
    const elevAt20kmIn50Range = earth.sampleElevationAt((20_000 / 50_000) * RS_WORLD_SPAN, 0);
    expect(elevAt20kmIn50Range).toBeGreaterThan(8);

    // Switch to 100 km radar range: 20 km east now maps to half the world X
    earth.updateReceiver(-33.874, 151.206, 30, undefined, 100);
    let maxX100 = 0;
    for (let i = 0; i < pos.count; i++) maxX100 = Math.max(maxX100, Math.abs(pos.getX(i)));
    expect(maxX100).toBeCloseTo(maxX50 * 0.5, 2);

    const elevAt20kmIn100Range = earth.sampleElevationAt((20_000 / 100_000) * RS_WORLD_SPAN, 0);
    expect(elevAt20kmIn100Range).toBeCloseTo(elevAt20kmIn50Range, 4);
    earth.dispose();
  });

  it("BUG 1: pool orientation stays keyed by aircraft hash across RSSI rank swaps", () => {
    const sc = buildRtlSdrAirspaceScenery();
    const slots: number[][] = Array.from({ length: 6 }, () => new Array(64).fill(0));
    slots[0]![0] = 0;
    slots[0]![4] = 2;
    slots[0]![10] = 20;
    slots[0]![16] = -33.874;
    slots[0]![17] = 151.206;

    // Three aircraft with distinct hashes, headings (0°/90°/180°), and positions.
    const craft = [
      { idx: 0, hash01: 0.11, hdg: 0 / 360, x: -0.2, z: -0.2, rssi: 0.9 },
      { idx: 1, hash01: 0.22, hdg: 90 / 360, x: 0.0, z: 0.15, rssi: 0.7 },
      { idx: 2, hash01: 0.33, hdg: 180 / 360, x: 0.2, z: -0.1, rssi: 0.5 },
    ].map((c) => ({ ...c, key: trackKeyFromHash01(c.hash01) }));
    for (const c of craft) {
      fillAircraft(slots, 1, c.idx, {
        0: c.x,
        1: 0.22,
        2: c.z,
        3: c.rssi,
        4: c.hdg,
        5: 0.1,
        6: 0,
        7: 0.5, // vertRateNorm mid = 0 fpm (level) — avoid default 0 → −3000 fpm pitch
        8: c.hash01,
        14: 400 / 600,
        15: 24_000 / 50_000,
      });
    }

    const read = (slot: number, index: number) => slots[slot]?.[index] ?? 0;
    const nose = new THREE.Vector3();
    const expected = new THREE.Vector3();
    const prevQ = new Map<number, THREE.Quaternion>();

    function meshForKey(key: number): THREE.Object3D | null {
      let found: THREE.Object3D | null = null;
      sc.root.traverse((o) => {
        if (o.userData?.airHash === key && o.visible) found = o;
      });
      return found;
    }

    function angleDeg(a: THREE.Vector3, b: THREE.Vector3): number {
      return (Math.acos(Math.max(-1, Math.min(1, a.dot(b)))) * 180) / Math.PI;
    }

    // Warm up tracks / orientation.
    for (let f = 0; f < 90; f++) sc.update(read, 1 / 60);

    const rssiPerms = [
      [0.9, 0.7, 0.5],
      [0.4, 0.95, 0.6],
      [0.55, 0.45, 0.98],
      [0.8, 0.85, 0.3],
      [0.2, 0.5, 0.9],
      [0.95, 0.4, 0.7],
    ];

    for (let p = 0; p < rssiPerms.length; p++) {
      const perm = rssiPerms[p]!;
      for (let i = 0; i < craft.length; i++) {
        const base = craft[i]!.idx * AIR_FLOATS;
        slots[1]![base + 3] = perm[i]!;
      }
      // Periodically swap physical slot rows so order ≠ identity either.
      if (p % 2 === 1) {
        const a = 0 * AIR_FLOATS;
        const b = 2 * AIR_FLOATS;
        for (let k = 0; k < AIR_FLOATS; k++) {
          const tmp = slots[1]![a + k]!;
          slots[1]![a + k] = slots[1]![b + k]!;
          slots[1]![b + k] = tmp;
        }
        const tmpIdx = craft[0]!.idx;
        craft[0]!.idx = craft[2]!.idx;
        craft[2]!.idx = tmpIdx;
      }

      sc.update(read, 1 / 60);

      for (const c of craft) {
        const mesh = meshForKey(c.key);
        expect(mesh).toBeInstanceOf(THREE.Object3D);
        if (!(mesh instanceof THREE.Object3D)) continue;
        const headingDeg = c.hdg * 360;
        const basis = aircraftBasisFromHeading(headingDeg, 0);
        expected.set(basis.fwd3[0], basis.fwd3[1], basis.fwd3[2]).normalize();
        nose.set(1, 0, 0).applyQuaternion(mesh.quaternion).normalize();
        expect(angleDeg(nose, expected)).toBeLessThan(1);

        const prev = prevQ.get(c.key);
        if (prev) {
          const stepDeg = (prev.angleTo(mesh.quaternion) * 180) / Math.PI;
          expect(stepDeg).toBeLessThan(3);
        }
        prevQ.set(c.key, mesh.quaternion.clone());
      }
    }

    // Removing aircraft 0.11 leaves remaining aircraft quaternions continuous.
    const dropKey = trackKeyFromHash01(0.11);
    const keep = craft.filter((c) => c.key !== dropKey);
    for (const c of craft) {
      if (c.key === dropKey) {
        const base = c.idx * AIR_FLOATS;
        for (let k = 0; k < AIR_FLOATS; k++) {
          const row = slots[1];
          if (row) row[base + k] = 0;
        }
      }
    }
    const before = new Map<number, THREE.Quaternion>();
    for (const c of keep) {
      const m = meshForKey(c.key);
      expect(m).toBeInstanceOf(THREE.Object3D);
      if (!(m instanceof THREE.Object3D)) continue;
      before.set(c.key, m.quaternion.clone());
    }
    for (let f = 0; f < 30; f++) sc.update(read, 1 / 60);
    for (const c of keep) {
      const m = meshForKey(c.key);
      const prior = before.get(c.key);
      expect(m).toBeInstanceOf(THREE.Object3D);
      expect(prior).toBeInstanceOf(THREE.Quaternion);
      if (!(m instanceof THREE.Object3D) || !(prior instanceof THREE.Quaternion)) continue;
      const stepDeg = (prior.angleTo(m.quaternion) * 180) / Math.PI;
      // 30 frames at ≤90°/s cap → bound; with stable pool should stay tiny for straight flight.
      expect(stepDeg).toBeLessThan(5);
    }

    sc.dispose();
  });
});
