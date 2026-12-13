import { describe, expect, it } from "vitest";
import {
  airspaceLocationSyncKey,
  locationPatchFromPluginConfig,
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
    });
    expect(resolveAirspaceLocation({ location: "melbourne" })).toMatchObject({
      id: "melbourne",
      source: "virtual",
      lat: -37.669,
      lon: 144.841,
      name: "Melbourne",
    });
    expect(resolveAirspaceLocation({ location: "san-francisco" })).toMatchObject({
      id: "san-francisco",
      source: "virtual",
      lat: 37.7749,
      lon: -122.4194,
      name: "San Francisco",
    });
    expect(resolveAirspaceLocation({ location: "saigon" })).toMatchObject({
      id: "saigon",
      source: "virtual",
      lat: 10.8231,
      lon: 106.6297,
      name: "Ho Chi Minh City (Saigon)",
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
    });
  });

  it("builds a PUT body matching the resolved preset", () => {
    expect(locationPatchFromPluginConfig({ location: "sydney" })).toEqual({
      source: "virtual",
      lat: -33.874,
      lon: 151.206,
      name: "Sydney",
    });
    expect(locationPatchFromPluginConfig({ location: "local" }).source).toBe("local");
  });

  it("maps a backend location doc back onto plugin config keys", () => {
    expect(pluginConfigFromLocationDoc({ source: "local", lat: -33.874, lon: 151.206, name: "Sydney, Australia" })).toEqual({
      location: "local",
      locationLat: "-33.874",
      locationLon: "151.206",
      locationName: "Sydney, Australia",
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
      pluginConfigFromLocationDoc({ source: "virtual", lat: 51.47, lon: -0.4543, name: "London Heathrow" }),
    ).toMatchObject({
      location: "custom",
      locationLat: "51.47",
      locationLon: "-0.4543",
      locationName: "London Heathrow",
    });
  });

  it("fingerprints sync keys stably", () => {
    const a = airspaceLocationSyncKey({ location: "melbourne" });
    const b = airspaceLocationSyncKey({ location: "melbourne" });
    const c = airspaceLocationSyncKey({ location: "sydney" });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});
