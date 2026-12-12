import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import type { EarthGroundTextures } from "../../../plugins/sdk/rtl-sdr-airspace-earth";
import type { SceneryCameraContext, SceneryCameraPoseResult } from "./host-mesh-lane";
import { createAircraftPool, syncAircraftVisual } from "./rtl-sdr-airspace-aircraft";
import { createEarthGroundScenery } from "./rtl-sdr-airspace-earth-ground";
import { buildRtlSdrAirspaceScenery } from "./rtl-sdr-airspace-scenery";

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
  return { imagery, elevation, zoom: 10, lat, lon };
}

describe("rtl-sdr-airspace scenery", () => {
  it("shows aircraft ground rings and tapered contrail ribbons when air slots carry traffic", () => {
    const sc = buildRtlSdrAirspaceScenery();
    expect(sc.root.name).toBe("rtl-sdr-airspace-scenery");
    const slots: number[][] = Array.from({ length: 6 }, () => new Array(64).fill(0));
    slots[0]![0] = 0;
    slots[0]![4] = 1;
    slots[0]![10] = 12;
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
    expect(trails.geometry.drawRange.count).toBeGreaterThan(0);
    expect(trails.geometry.attributes.color!.itemSize).toBe(4);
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
    const slot0 = syncAircraftVisual(pool, 0, 0.1, 0); // Qantas jet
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
    syncAircraftVisual(pool, 0, 0.3, 0);

    for (const spy of matSpies) expect(spy).toHaveBeenCalledTimes(1);
    for (const spy of geoSpies) expect(spy).not.toHaveBeenCalled();

    pool.dispose();
  });
});
