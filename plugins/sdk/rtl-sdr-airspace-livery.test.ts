import { describe, expect, it } from "vitest";
import {
  AirframeClass,
  CALLSIGN_PREFIX_LIVERY,
  LiveryId,
  RS_LIVERY_COUNT,
  RS_LIVERY_MAX_ID,
  getLiverySpec,
  listLiveryIds,
  liveryIdFromSlot,
  mapCallsignToLivery,
  packLiverySlot,
  trackHash01,
  trackKeyFromHash01,
} from "./rtl-sdr-airspace-livery";

describe("rtl-sdr-airspace livery mapping", () => {
  it.each([
    ["QFA547", LiveryId.Qantas, AirframeClass.Jet],
    ["QLK123", LiveryId.Qantas, AirframeClass.Jet],
    ["VOZ876", LiveryId.VirginAustralia, AirframeClass.Jet],
    ["JST414", LiveryId.Jetstar, AirframeClass.Jet],
    ["TGW779", LiveryId.Scoot, AirframeClass.Jet],
    ["RXA123", LiveryId.Rex, AirframeClass.Regional],
    ["SIA221", LiveryId.Singapore, AirframeClass.Jet],
    ["ANZ101", LiveryId.AirNewZealand, AirframeClass.Jet],
    ["UAE1", LiveryId.Emirates, AirframeClass.Jet],
    ["QTR908", LiveryId.Qatar, AirframeClass.Jet],
    ["CPA100", LiveryId.CathayPacific, AirframeClass.Jet],
    ["ETD12", LiveryId.Etihad, AirframeClass.Jet],
    ["UAL455", LiveryId.United, AirframeClass.Jet],
    ["AAL100", LiveryId.American, AirframeClass.Jet],
    ["DAL88", LiveryId.Delta, AirframeClass.Jet],
    ["SWA1234", LiveryId.Southwest, AirframeClass.Jet],
    ["ASA456", LiveryId.Alaska, AirframeClass.Jet],
    ["JBU612", LiveryId.JetBlue, AirframeClass.Jet],
    ["NKS901", LiveryId.Spirit, AirframeClass.Jet],
    ["FFT210", LiveryId.Frontier, AirframeClass.Jet],
    ["SKW3400", LiveryId.SkyWest, AirframeClass.Regional],
    ["ACA88", LiveryId.AirCanada, AirframeClass.Jet],
    ["WJA501", LiveryId.WestJet, AirframeClass.Jet],
    ["BAW15", LiveryId.BritishAirways, AirframeClass.Jet],
    ["AFR72", LiveryId.AirFrance, AirframeClass.Jet],
    ["DLH400", LiveryId.Lufthansa, AirframeClass.Jet],
    ["KLM36", LiveryId.KLM, AirframeClass.Jet],
    ["JAL12", LiveryId.JapanAirlines, AirframeClass.Jet],
    ["ANA8", LiveryId.AllNippon, AirframeClass.Jet],
    ["KAL82", LiveryId.KoreanAir, AirframeClass.Jet],
    ["AAR201", LiveryId.Asiana, AirframeClass.Jet],
    ["CES501", LiveryId.ChinaEastern, AirframeClass.Jet],
    ["CSN300", LiveryId.ChinaSouthern, AirframeClass.Jet],
    ["CCA981", LiveryId.AirChina, AirframeClass.Jet],
    ["EVA12", LiveryId.EvaAir, AirframeClass.Jet],
    ["CAL7", LiveryId.ChinaAirlines, AirframeClass.Jet],
    ["THA990", LiveryId.Thai, AirframeClass.Jet],
    ["MAS11", LiveryId.Malaysia, AirframeClass.Jet],
    ["GIA88", LiveryId.Garuda, AirframeClass.Jet],
    ["PAL102", LiveryId.Philippine, AirframeClass.Jet],
    ["VJC150", LiveryId.VietJet, AirframeClass.Jet],
    ["FDX12", LiveryId.FedEx, AirframeClass.Jet],
    ["UPS91", LiveryId.UPS, AirframeClass.Jet],
  ] as const)("maps %s", (callsign, liveryId, airframe) => {
    const mapped = mapCallsignToLivery(callsign);
    expect(mapped.liveryId).toBe(liveryId);
    expect(mapped.airframe).toBe(airframe);
  });

  it("uses harmony default for unknown callsigns", () => {
    const mapped = mapCallsignToLivery("ZZZ999");
    expect(mapped.liveryId).toBe(LiveryId.Default);
  });

  it("prefix table covers every CALLSIGN_PREFIX_LIVERY entry and round-trips through the slot pack", () => {
    const prefixes = Object.keys(CALLSIGN_PREFIX_LIVERY);
    expect(prefixes.length).toBeGreaterThanOrEqual(40);
    for (const prefix of prefixes) {
      expect(prefix).toHaveLength(3);
      const mapped = mapCallsignToLivery(`${prefix}123`);
      expect(mapped.liveryId).toBe(CALLSIGN_PREFIX_LIVERY[prefix]);
      const packed = packLiverySlot(mapped.liveryId);
      expect(liveryIdFromSlot(packed)).toBe(mapped.liveryId);
      // Float32 UBO packing must not collapse neighbouring ids
      expect(liveryIdFromSlot(Math.fround(packed))).toBe(mapped.liveryId);
    }
  });

  it("every livery id survives Float32 slot packing", () => {
    for (const id of listLiveryIds()) {
      expect(liveryIdFromSlot(Math.fround(packLiverySlot(id)))).toBe(id);
    }
  });

  it("every livery row has fuselage/belly/tail/accent/cheatline and tail logo text", () => {
    const ids = listLiveryIds();
    expect(ids.length).toBe(RS_LIVERY_MAX_ID + 1);
    expect(RS_LIVERY_COUNT).toBe(RS_LIVERY_MAX_ID);
    for (const id of ids) {
      const spec = getLiverySpec(id);
      expect(spec.fuselage).toMatch(/^#/);
      expect(spec.belly).toMatch(/^#/);
      expect(spec.tail).toMatch(/^#/);
      expect(spec.accent).toMatch(/^#/);
      expect(spec.cheatline).toMatch(/^#/);
      expect(spec.tailText.length).toBeGreaterThan(0);
      expect(spec.titleText.length).toBeGreaterThan(0);
      expect(["none", "text", "monogram", "stripe", "kangaroo", "koru", "kris", "flag-uae", "oryx", "brushwing", "star", "chevron"]).toContain(
        spec.tailEmblem,
      );
    }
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
