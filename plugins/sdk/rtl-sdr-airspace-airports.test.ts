import { describe, expect, it } from "vitest";
import {
  enrichLocationPlaceMeta,
  formatAirspaceLocationTitle,
  nearestMajorAirport,
} from "./rtl-sdr-airspace-airports";

describe("rtl-sdr-airspace airports table", () => {
  it("formats the Andrew demo titles", () => {
    expect(
      formatAirspaceLocationTitle({
        airport: "San Francisco International",
        iata: "SFO",
        city: "San Francisco",
        country: "United States",
      }),
    ).toBe("San Francisco International (SFO) · San Francisco, United States");
    expect(
      formatAirspaceLocationTitle({
        airport: "Tan Son Nhat International",
        iata: "SGN",
        city: "Ho Chi Minh City",
        country: "Vietnam",
      }),
    ).toBe("Tan Son Nhat International (SGN) · Ho Chi Minh City, Vietnam");
    expect(
      formatAirspaceLocationTitle({
        airport: "Sydney Kingsford Smith",
        iata: "SYD",
        city: "Sydney",
        country: "Australia",
      }),
    ).toBe("Sydney Kingsford Smith (SYD) · Sydney, Australia");
  });

  it("falls back to locationName when airport fields are thin", () => {
    expect(formatAirspaceLocationTitle({ name: "Somewhere" })).toBe("Somewhere");
  });

  it("enriches Custom coords from the bundled table without network", () => {
    const nearSfo = enrichLocationPlaceMeta(37.7749, -122.4194, { name: "SF downtown" });
    expect(nearSfo.iata).toBe("SFO");
    expect(nearSfo.airport).toContain("San Francisco");
    expect(nearSfo.name).toBe("SF downtown");

    const far = enrichLocationPlaceMeta(0, 0, { name: "Null Island" });
    expect(far.iata).toBe("");
    expect(far.name).toBe("Null Island");
  });

  it("respects the nearest-airport distance gate", () => {
    expect(nearestMajorAirport(51.47, -0.4543)?.iata).toBe("LHR");
    expect(nearestMajorAirport(51.47, -0.4543, 1)?.iata).toBe("LHR");
    // ~15 km north of Heathrow — outside a tight 5 km gate.
    expect(nearestMajorAirport(51.6, -0.4543, 5)).toBeNull();
  });
});
