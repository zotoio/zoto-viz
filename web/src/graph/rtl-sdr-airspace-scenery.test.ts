import * as THREE from "three";
import { describe, expect, it } from "vitest";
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

describe("rtl-sdr-airspace scenery", () => {
  it("shows aircraft ground rings when air slots carry traffic", () => {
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
    sc.dispose();
  });

  it("places Sydney-scale demo slots inside the stage", () => {
    const sc = buildRtlSdrAirspaceScenery();
    const slots: number[][] = Array.from({ length: 6 }, () => new Array(64).fill(0));
    slots[0]![0] = 0;
    slots[0]![4] = 2;
    slots[0]![10] = 20;
    fillAircraft(slots, 1, 0, {
      0: -0.15,
      1: 0.8,
      2: -0.47,
      3: 0.82,
      10: 0.8,
      11: 0.7,
      12: 0.6,
    });
    fillAircraft(slots, 1, 1, {
      0: 0.08,
      1: 0.55,
      2: 0.12,
      3: 0.55,
      5: 0.2,
      6: 0,
      10: 0.48,
      11: 0.62,
      12: 0.58,
    });
    const read = (slot: number, index: number) => slots[slot]?.[index] ?? 0;
    for (let f = 0; f < 200; f++) sc.update(read, 1 / 60);
    const rings = sc.root.getObjectByName("adsb-ground-rings") as THREE.InstancedMesh;
    expect(rings.count).toBe(2);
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