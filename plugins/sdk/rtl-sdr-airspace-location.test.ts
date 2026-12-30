import { describe, expect, it } from "vitest";
import {
  airspaceLocationSyncKey,
  formatAirspaceLocationTitle,
  locationPatchFromPluginConfig,
  nearestMajorAirport,
  pluginConfigFromLocationDoc,
  resolveAirspaceLocation,
} from "./rtl-sdr-airspace-location";

describe("rtl-sdr-airspace location presets", () => {
  it("resolves local / city presets and custom coords", () => {
    expect(resolveAirspaceLocation({ location: "local" })).toMatchObject({
      id: "local",
      source: "local",
      lat: -33.874,
      lon: 151.206,
      airport: "Sydney Kingsford Smith",
      iata: "SYD",
      city: "Sydney",
      country: "Australia",
      title: "Sydney Kingsford Smith (SYD) · Sydney, Australia",
    });
    expect(resolveAirspaceLocation({ location: "melbourne" })).toMatchObject({
      id: "melbourne",
      source: "virtual",
      lat: -37.669,
      lon: 144.841,
      name: "Melbourne",
      airport: "Melbourne Tullamarine",
      iata: "MEL",
    });
    expect(resolveAirspaceLocation({ location: "san-francisco" })).toMatchObject({
      id: "san-francisco",
      source: "virtual",
      lat: 37.7749,
      lon: -122.4194,
      name: "San Francisco",
      airport: "San Francisco International",
      iata: "SFO",
      title: "San Francisco International (SFO) · San Francisco, United States",
    });
    expect(resolveAirspaceLocation({ location: "saigon" })).toMatchObject({
      id: "saigon",
      source: "virtual",
      lat: 10.8231,
      lon: 106.6297,
      airport: "Tan Son Nhat International",
      iata: "SGN",
      city: "Ho Chi Minh City",
      country: "Vietnam",
      title: "Tan Son Nhat International (SGN) · Ho Chi Minh City, Vietnam",
    });
    expect(resolveAirspaceLocation({ location: "london" }).iata).toBe("LHR");
    expect(resolveAirspaceLocation({ location: "new-york" }).iata).toBe("JFK");
    expect(resolveAirspaceLocation({ location: "tokyo" }).iata).toBe("HND");
    expect(resolveAirspaceLocation({ location: "dubai" }).iata).toBe("DXB");
    expect(resolveAirspaceLocation({ location: "singapore" })).toMatchObject({
      iata: "SIN",
      title: "Singapore Changi (SIN) · Singapore, Singapore",
    });
    const custom = resolveAirspaceLocation({
      location: "custom",
      locationLat: "51.47",
      locationLon: "-0.4543",
      locationName: "Heathrow",
    });
    expect(custom).toMatchObject({
      id: "custom",
      source: "virtual",
      lat: 51.47,
      lon: -0.4543,
      name: "Heathrow",
      airport: "London Heathrow",
      iata: "LHR",
      city: "London",
      country: "United Kingdom",
    });
  });

  it("honours explicit custom airport / city / country fields", () => {
    const custom = resolveAirspaceLocation({
      location: "custom",
      locationLat: "0",
      locationLon: "0",
      locationName: "Mid-Atlantic",
      locationAirport: "Research Station",
      locationCity: "Null Island",
      locationCountry: "International Waters",
    });
    expect(custom.airport).toBe("Research Station");
    expect(custom.city).toBe("Null Island");
    expect(custom.country).toBe("International Waters");
    expect(custom.title).toContain("Research Station");
    expect(custom.title).toContain("Null Island, International Waters");
  });

  it("builds a PUT body matching the resolved preset", () => {
    expect(locationPatchFromPluginConfig({ location: "sydney" })).toEqual({
      source: "virtual",
      lat: -33.874,
      lon: 151.206,
      name: "Sydney",
      airport: "Sydney Kingsford Smith",
      iata: "SYD",
      city: "Sydney",
      country: "Australia",
    });
    expect(locationPatchFromPluginConfig({ location: "local" }).source).toBe("local");
  });

  it("maps a backend location doc back onto plugin config keys", () => {
    expect(pluginConfigFromLocationDoc({ source: "local", lat: -33.874, lon: 151.206, name: "Sydney, Australia" })).toEqual({
      location: "local",
      locationLat: "-33.874",
      locationLon: "151.206",
      locationName: "Sydney, Australia",
      locationAirport: "Sydney Kingsford Smith",
      locationCity: "Sydney",
      locationCountry: "Australia",
    });
    expect(
      pluginConfigFromLocationDoc({ source: "virtual", lat: 37.7749, lon: -122.4194, name: "San Francisco" }),
    ).toMatchObject({ location: "san-francisco" });
    // Nearby-but-not-exact must stay custom so HUD coords are not snapped to a preset.
    expect(
      pluginConfigFromLocationDoc({ source: "virtual", lat: 37.785, lon: -122.41, name: "Near SF" }),
    ).toMatchObject({
      location: "custom",
      locationLat: "37.785",
      locationLon: "-122.41",
      locationName: "Near SF",
    });
    expect(
      pluginConfigFromLocationDoc({ source: "virtual", lat: 51.47, lon: -0.4543, name: "London" }),
    ).toMatchObject({
      location: "london",
      locationAirport: "London Heathrow",
    });
  });

  it("fingerprints sync keys stably", () => {
    const a = airspaceLocationSyncKey({ location: "melbourne" });
    const b = airspaceLocationSyncKey({ location: "melbourne" });
    const c = airspaceLocationSyncKey({ location: "sydney" });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("formats titles and finds nearest major airports offline", () => {
    expect(
      formatAirspaceLocationTitle({
        airport: "Sydney Kingsford Smith",
        iata: "SYD",
        city: "Sydney",
        country: "Australia",
      }),
    ).toBe("Sydney Kingsford Smith (SYD) · Sydney, Australia");
    expect(nearestMajorAirport(37.7749, -122.4194)?.iata).toBe("SFO");
    expect(nearestMajorAirport(10.8231, 106.6297)?.iata).toBe("SGN");
    expect(nearestMajorAirport(0, 0)).toBeNull();
  });
});
