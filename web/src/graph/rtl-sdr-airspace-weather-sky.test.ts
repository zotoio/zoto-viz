import { afterEach, describe, expect, it, vi } from "vitest";
import { solarPosition } from "../../../plugins/sdk/rtl-sdr-airspace-astro";
import type { ParsedWeatherMeta } from "../../../plugins/sdk/rtl-sdr-airspace-weather-meta";
import { createWeatherSkyScenery } from "./rtl-sdr-airspace-weather-sky";

const SYDNEY = { lat: -33.874, lon: 151.206 };

function baseWeather(patch: Partial<ParsedWeatherMeta> = {}): ParsedWeatherMeta {
  return {
    weatherCode: 1,
    cloudCover: 20,
    isDay: true,
    precipMm: 0,
    visibilityM: 20_000,
    windSpeedKmh: 12,
    solarElevationDeg: 44, // deliberately stale daytime reading from the feed
    description: "",
    receiverLat: SYDNEY.lat,
    receiverLon: SYDNEY.lon,
    stormPhase: 0,
    showGroundLabels: true,
    showAircraftLabels: true,
    rangeKm: 50,
    focusHash: 0,
    weatherOverride: "live",
    sourceMode: 0,
    playoutBufferS: 30,
    ...patch,
  };
}

describe("createWeatherSkyScenery effectiveSolarElevation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("exposes live ephemeris elevation — not the stale feed solarElevationDeg", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-13T09:37:00Z"));
    const trueEl = solarPosition(SYDNEY.lat, SYDNEY.lon, new Date()).altitudeDeg;
    expect(trueEl).toBeCloseTo(-7.26, 1);

    const sky = createWeatherSkyScenery();
    sky.update(baseWeather({ solarElevationDeg: 44, weatherOverride: "live" }), 1 / 60, false, 0);
    expect(sky.effectiveSolarElevation()).toBeCloseTo(trueEl, 4);
    expect(sky.effectiveSolarElevation()).not.toBeCloseTo(44, 0);
    sky.dispose();
  });

  it("pins elevation when a weather override is selected", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-13T09:37:00Z"));

    const sky = createWeatherSkyScenery();
    sky.update(
      baseWeather({ weatherOverride: "sunset", solarElevationDeg: 4.5 }),
      1 / 60,
      false,
      0,
    );
    expect(sky.effectiveSolarElevation()).toBeCloseTo(4.5, 5);

    sky.update(
      baseWeather({ weatherOverride: "night", solarElevationDeg: -28 }),
      1 / 60,
      false,
      0,
    );
    expect(sky.effectiveSolarElevation()).toBeCloseTo(-28, 5);
    sky.dispose();
  });
});
