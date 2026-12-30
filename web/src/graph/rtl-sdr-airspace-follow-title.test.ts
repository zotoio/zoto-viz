import { describe, expect, it } from "vitest";
import {
  cleanAirlineName,
  cleanAircraftType,
  cleanFollowText,
  cleanRegistration,
  formatFollowAltitudeFt,
  formatFollowCallsignLine,
  formatFollowGroundSpeedKt,
  formatFollowHeadingDeg,
  formatFollowIdentity,
  formatFollowLivePlain,
  formatFollowLiveSlots,
  formatFollowRouteLine,
  formatFollowTitleParts,
  formatVerticalTrend,
  hasFollowTitleIdentity,
} from "./rtl-sdr-airspace-follow-title";

describe("cleanFollowText / airline / type / registration", () => {
  it("trims and drops blank / placeholder junk", () => {
    expect(cleanFollowText(undefined)).toBe("");
    expect(cleanFollowText(null)).toBe("");
    expect(cleanFollowText("")).toBe("");
    expect(cleanFollowText("   ")).toBe("");
    expect(cleanFollowText("undefined")).toBe("");
    expect(cleanFollowText("null")).toBe("");
    expect(cleanFollowText("Unknown")).toBe("");
    expect(cleanFollowText("N/A")).toBe("");
    expect(cleanFollowText("-")).toBe("");
    expect(cleanFollowText("  QFA547  ")).toBe("QFA547");
  });

  it("omits generic airline placeholders", () => {
    expect(cleanAirlineName("Commercial Airliner")).toBe("");
    expect(cleanAirlineName("unknown")).toBe("");
    expect(cleanAirlineName("Qantas")).toBe("Qantas");
    expect(cleanAirlineName("  Virgin Australia ")).toBe("Virgin Australia");
  });

  it("normalises aircraft type and registration; omits missing", () => {
    expect(cleanAircraftType(undefined)).toBe("");
    expect(cleanAircraftType("?")).toBe("");
    expect(cleanAircraftType("b738")).toBe("B738");
    expect(cleanRegistration(undefined)).toBe("");
    expect(cleanRegistration("vh-vzx")).toBe("VH-VZX");
    expect(cleanRegistration("VH VZX")).toBe("VHVZX");
  });
});

describe("formatFollowCallsignLine", () => {
  it("shows callsign, or flight number, or both when distinct", () => {
    expect(formatFollowCallsignLine("qfa547")).toBe("QFA547");
    expect(formatFollowCallsignLine(undefined, "QF547")).toBe("QF547");
    expect(formatFollowCallsignLine("QFA547", "QF547")).toBe("QFA547 · QF547");
    expect(formatFollowCallsignLine("QFA547", "QFA547")).toBe("QFA547");
    expect(formatFollowCallsignLine("", "")).toBe("");
    expect(formatFollowCallsignLine(undefined, undefined)).toBe("");
  });
});

describe("formatFollowRouteLine", () => {
  it("formats both / one-sided / missing cities without placeholder junk", () => {
    expect(formatFollowRouteLine("Sydney", "Melbourne")).toBe("Sydney → Melbourne");
    expect(formatFollowRouteLine("Dubai", undefined)).toBe("Dubai →");
    expect(formatFollowRouteLine(undefined, "London")).toBe("→ London");
    expect(formatFollowRouteLine()).toBe("");
    expect(formatFollowRouteLine("", "")).toBe("");
    expect(formatFollowRouteLine("Unknown", "N/A")).toBe("");
  });
});

describe("live telemetry formatters", () => {
  it("formats altitude, speed, heading with tabular-friendly fixed patterns", () => {
    expect(formatFollowAltitudeFt(36120)).toBe("36,100 ft");
    expect(formatFollowAltitudeFt(undefined)).toBe("");
    expect(formatFollowAltitudeFt(Number.NaN)).toBe("");
    expect(formatFollowGroundSpeedKt(465.4)).toBe("465 kt");
    expect(formatFollowGroundSpeedKt(undefined)).toBe("");
    expect(formatFollowHeadingDeg(7)).toBe("007°");
    expect(formatFollowHeadingDeg(370)).toBe("010°");
    expect(formatFollowHeadingDeg(undefined)).toBe("");
  });

  it("maps vertical rate to trend glyphs with a calm deadband", () => {
    expect(formatVerticalTrend(400)).toBe("↗");
    expect(formatVerticalTrend(-400)).toBe("↘");
    expect(formatVerticalTrend(0)).toBe("→");
    expect(formatVerticalTrend(100)).toBe("→");
    expect(formatVerticalTrend(undefined)).toBe("→");
  });
});

describe("formatFollowIdentity / formatFollowTitleParts", () => {
  it("joins known identity fields and omits missing ones", () => {
    expect(
      formatFollowIdentity({
        callsign: "QFA547",
        airlineName: "Qantas",
        aircraftType: "B738",
        registration: "VH-VZX",
      }),
    ).toBe("QFA547 · Qantas · B738 VH-VZX");

    expect(
      formatFollowIdentity({
        callsign: "SIA321",
        airlineName: "Commercial Airliner",
        aircraftType: "",
        registration: undefined,
      }),
    ).toBe("SIA321");

    expect(formatFollowIdentity({})).toBe("");
  });

  it("builds parts with route and live slots; plain omits empties", () => {
    const parts = formatFollowTitleParts({
      callsign: "QFA547",
      flightNumber: "QF547",
      airlineName: "Qantas",
      aircraftType: "B738",
      registration: "VH-VZX",
      originCity: "Sydney",
      destinationCity: "Melbourne",
      altFt: 36000,
      gsKt: 465,
      heading: 170,
      vertRateFpm: 0,
    });
    expect(parts.identity).toBe("QFA547 · QF547 · Qantas · B738 VH-VZX");
    expect(parts.route).toBe("Sydney → Melbourne");
    expect(parts.live).toEqual({
      alt: "36,000 ft",
      trend: "→",
      gs: "465 kt",
      hdg: "170°",
    });
    expect(formatFollowLivePlain(parts.live)).toBe("36,000 ft · → · 465 kt · 170°");
    expect(parts.plain).toContain("QFA547");
    expect(parts.plain).toContain("Sydney → Melbourne");
    expect(parts.plain).toContain("36,000 ft");
  });

  it("handles sparse ADS-B (callsign + live only)", () => {
    const parts = formatFollowTitleParts({
      callsign: "ABC123",
      altFt: 12000,
      gsKt: 280,
      heading: 45,
      vertRateFpm: 800,
    });
    expect(parts.identity).toBe("ABC123");
    expect(parts.route).toBe("");
    expect(parts.live.trend).toBe("↗");
    expect(parts.plain).toBe("ABC123 · 12,000 ft · ↗ · 280 kt · 045°");
    expect(hasFollowTitleIdentity({ callsign: "ABC123" })).toBe(true);
    expect(hasFollowTitleIdentity({})).toBe(false);
  });

  it("returns empty live slot strings when telemetry is missing", () => {
    expect(formatFollowLiveSlots({})).toEqual({
      alt: "",
      trend: "→",
      gs: "",
      hdg: "",
    });
  });
});
