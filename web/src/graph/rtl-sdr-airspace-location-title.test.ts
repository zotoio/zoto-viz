import { describe, expect, it } from "vitest";
import { createAirspaceOverlay } from "./rtl-sdr-airspace-overlay";

describe("rtl-sdr-airspace location title overlay", () => {
  it("positions the title below --bar-h and scales for ultrawide readability", () => {
    document.documentElement.style.setProperty("--bar-h", "76px");
    const style = document.getElementById("rtl-sdr-airspace-overlay-css") as HTMLStyleElement | null;
    // Mount once so ensureOverlayStyles injects the stylesheet.
    const overlay = createAirspaceOverlay();
    const container = document.createElement("div");
    document.body.appendChild(container);
    overlay.render({
      container,
      camera: { projectionMatrix: { elements: new Array(16).fill(0) } } as never,
      aircraft: [],
      showAircraftLabels: false,
      showGroundLabels: false,
      isFollowShot: false,
      surfaceYAt: () => 0,
      hud: {
        source: "virtual",
        live: true,
        simulated: false,
        locationName: "London",
        locationTitle: "London Heathrow (LHR) · London, United Kingdom",
        lat: 51.47,
        lon: -0.4543,
        aircraftCount: 0,
        cameraPhase: "overview",
        mode: "adsb",
        rangeKm: 50,
      },
    });
    const css = (document.getElementById("rtl-sdr-airspace-overlay-css") as HTMLStyleElement | null)
      ?.textContent;
    expect(css, "stylesheet injected").toBeTruthy();
    expect(css).toContain("top: calc(var(--bar-h, 76px) + 12px)");
    expect(css).toMatch(/font-size:\s*clamp\(15px/);
    expect(css).toContain("text-shadow:");
    const title = container.querySelector("[data-airspace-location-title='1']") as HTMLElement | null;
    expect(title?.textContent).toBe("London Heathrow (LHR) · London, United Kingdom");
    expect(title?.hidden).toBe(false);
    overlay.dispose();
    container.remove();
    void style;
  });

  it("shows a locating state instead of Sydney / LOCAL·DEMO while pending", () => {
    const overlay = createAirspaceOverlay();
    const container = document.createElement("div");
    document.body.appendChild(container);
    overlay.render({
      container,
      camera: { projectionMatrix: { elements: new Array(16).fill(0) } } as never,
      aircraft: [],
      showAircraftLabels: false,
      showGroundLabels: false,
      isFollowShot: false,
      surfaceYAt: () => 0,
      hud: {
        source: "sim",
        live: false,
        simulated: true,
        locationPending: true,
        locationName: "",
        lat: Number.NaN,
        lon: Number.NaN,
        aircraftCount: 0,
        cameraPhase: "overview",
        mode: "adsb",
        rangeKm: 50,
      },
    });
    const pill = container.querySelector("[data-airspace-hud-badge='1']") as HTMLElement | null;
    expect(pill?.textContent).toContain("Resolving location");
    expect(pill?.textContent).toContain("LOCATING");
    expect(pill?.textContent || "").not.toMatch(/Sydney/i);
    expect(pill?.textContent || "").not.toContain("LOCAL · DEMO");
    const title = container.querySelector("[data-airspace-location-title='1']") as HTMLElement | null;
    expect(title?.hidden).toBe(true);
    overlay.dispose();
    container.remove();
  });
});
