import { describe, expect, it } from "vitest";
import {
  AirframeClass,
  LiveryId,
  mapCallsignToLivery,
  trackHash01,
  trackKeyFromHash01,
} from "./rtl-sdr-airspace-livery";

describe("rtl-sdr-airspace livery mapping", () => {
  it.each([
    ["QFA547", LiveryId.Qantas, AirframeClass.Jet],
    ["QLK123", LiveryId.Qantas, AirframeClass.Jet],
    ["VOZ876", LiveryId.VirginAustralia, AirframeClass.Jet],
    ["JST414", LiveryId.Jetstar, AirframeClass.Jet],
    ["RXA123", LiveryId.Rex, AirframeClass.Regional],
    ["SIA221", LiveryId.Singapore, AirframeClass.Jet],
    ["ANZ101", LiveryId.AirNewZealand, AirframeClass.Jet],
    ["UAE1", LiveryId.Emirates, AirframeClass.Jet],
    ["QTR908", LiveryId.Qatar, AirframeClass.Jet],
    ["CPA100", LiveryId.CathayPacific, AirframeClass.Jet],
  ] as const)("maps %s", (callsign, liveryId, airframe) => {
    const mapped = mapCallsignToLivery(callsign);
    expect(mapped.liveryId).toBe(liveryId);
    expect(mapped.airframe).toBe(airframe);
  });

  it("uses harmony default for unknown callsigns", () => {
    const mapped = mapCallsignToLivery("ZZZ999");
    expect(mapped.liveryId).toBe(LiveryId.Default);
  });

  it("track hash is stable in 0..1", () => {
    const a = trackHash01("7c6db2");
    const b = trackHash01("7c6db2");
    expect(a).toBe(b);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThanOrEqual(1);
  });

  it("Float32-rounded track keys match across double and slot packing", () => {
    // Regression: without Math.fround, ~3–6% of ICAOs miss live metadata after Float32Array packing.
    const icaos = [
      "7c6db2", "a1b2c3", "40093b", "c0172e", "8963a8", "ab1234", "dead01", "beef42",
      "012345", "ffffff", "000001", "7cf7c0", "3c6444", "4ca1a1", "e48c0d", "88044a",
    ];
    for (const icao of icaos) {
      const h = trackHash01(icao);
      expect(h).toBe(Math.fround(h));
      const fromDouble = trackKeyFromHash01(h);
      // Simulate Float32Array slot pack → host read (value already Float32)
      const packed = new Float32Array([h])[0]!;
      expect(trackKeyFromHash01(packed)).toBe(fromDouble);
    }
  });
});