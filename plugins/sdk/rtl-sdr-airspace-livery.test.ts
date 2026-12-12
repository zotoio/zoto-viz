import { describe, expect, it } from "vitest";
import { AirframeClass, LiveryId, mapCallsignToLivery, trackHash01 } from "./rtl-sdr-airspace-livery";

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
});