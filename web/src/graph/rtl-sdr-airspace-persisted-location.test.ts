import { afterEach, describe, expect, it } from "vitest";
import { readPersistedAirspaceLocation } from "./rtl-sdr-airspace-scenery";

describe("readPersistedAirspaceLocation", () => {
  afterEach(() => {
    for (const key of [
      "location",
      "locationLat",
      "locationLon",
      "locationName",
      "locationAirport",
      "locationCity",
      "locationCountry",
    ]) {
      localStorage.removeItem(`zoto-viz.plugin.rtl-sdr-airspace.${key}`);
    }
  });

  it("returns null when Settings never persisted a location key", () => {
    expect(readPersistedAirspaceLocation()).toBeNull();
  });

  it("seeds San Francisco from Settings without waiting on /location", () => {
    localStorage.setItem("zoto-viz.plugin.rtl-sdr-airspace.location", "san-francisco");
    const seeded = readPersistedAirspaceLocation();
    expect(seeded).toMatchObject({
      id: "san-francisco",
      lat: 37.7749,
      lon: -122.4194,
      iata: "SFO",
      title: "San Francisco International (SFO) · San Francisco, United States",
    });
    expect(seeded?.name).not.toMatch(/Sydney/i);
  });
});
