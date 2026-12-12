import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { buildRtlSdrAirspaceScenery } from "./rtl-sdr-airspace-scenery";

describe("rtl-sdr-airspace scenery", () => {
  it("mounts beacons and updates from slots", () => {
    const sc = buildRtlSdrAirspaceScenery();
    expect(sc.root.name).toBe("rtl-sdr-airspace-scenery");
    const slots: number[][] = Array.from({ length: 6 }, () => new Array(64).fill(0));
    slots[0]![0] = 0;
    slots[0]![4] = 1;
    slots[1]![0] = 0.1;
    slots[1]![1] = 0.2;
    slots[1]![2] = 0.05;
    slots[1]![3] = 0.9;
    slots[1]![5] = 0.8;
    slots[1]![6] = 0.7;
    slots[1]![7] = 0.6;
    const read = (slot: number, index: number) => slots[slot]?.[index] ?? 0;
    sc.update(read, 1 / 60);
    const beacons = sc.root.getObjectByName("adsb-beacons") as THREE.InstancedMesh;
    expect(beacons.count).toBe(1);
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
  });
});