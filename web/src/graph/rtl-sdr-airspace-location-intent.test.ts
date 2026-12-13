import { afterEach, describe, expect, it } from "vitest";
import {
  clearAirspaceLocationIntent,
  clearAirspaceLocationIntentIfNear,
  peekAirspaceLocationIntent,
  setAirspaceLocationIntent,
} from "./rtl-sdr-airspace-location-intent";

describe("rtl-sdr-airspace location intent", () => {
  afterEach(() => {
    clearAirspaceLocationIntent();
  });

  it("stores a Settings/HUD origin so scenery can move on the same switch", () => {
    setAirspaceLocationIntent({
      lat: 1.3644,
      lon: 103.9915,
      name: "Singapore",
      title: "Singapore Changi (SIN) · Singapore, Singapore",
      iata: "SIN",
      source: "virtual",
    });
    expect(peekAirspaceLocationIntent()).toMatchObject({
      lat: 1.3644,
      lon: 103.9915,
      iata: "SIN",
      source: "virtual",
    });
  });

  it("clears once packed meta catches up to the intent", () => {
    setAirspaceLocationIntent({ lat: 25.2532, lon: 55.3657, name: "Dubai" });
    clearAirspaceLocationIntentIfNear(37.7749, -122.4194);
    expect(peekAirspaceLocationIntent()).not.toBeNull();
    clearAirspaceLocationIntentIfNear(25.25, 55.37);
    expect(peekAirspaceLocationIntent()).toBeNull();
  });
});
