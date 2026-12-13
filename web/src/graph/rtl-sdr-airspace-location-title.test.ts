import * as THREE from "three";
import { afterEach, describe, expect, it } from "vitest";
import { createAirspaceOverlay } from "./rtl-sdr-airspace-overlay";

describe("rtl-sdr-airspace location title overlay", () => {
  let container: HTMLDivElement;
  let overlay: ReturnType<typeof createAirspaceOverlay>;

  afterEach(() => {
    overlay?.dispose();
    container?.remove();
  });

  function mountHud(hud: Parameters<ReturnType<typeof createAirspaceOverlay>["render"]>[0]["hud"]): void {
    container = document.createElement("div");
    Object.defineProperty(container, "clientWidth", { value: 1280 });
    Object.defineProperty(container, "clientHeight", { value: 720 });
    document.body.appendChild(container);
    overlay = createAirspaceOverlay();
    const cam = new THREE.PerspectiveCamera(46, 16 / 9, 2, 32000);
    cam.position.set(0, 400, 900);
    cam.lookAt(0, 80, 0);
    cam.updateMatrixWorld(true);
    overlay.render({
      container,
      camera: cam,
      aircraft: [],
      showAircraftLabels: false,
      showGroundLabels: false,
      isFollowShot: false,
      surfaceYAt: () => 0,
      hud,
    });
  }

  it("positions the title below --bar-h and scales for ultrawide readability", () => {
    document.documentElement.style.setProperty("--bar-h", "76px");
    mountHud({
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
  });

  it("shows a locating state instead of Sydney / LOCAL·DEMO while pending", () => {
    mountHud({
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
    });
    const pill = container.querySelector("[data-airspace-hud-badge='1']") as HTMLElement | null;
    expect(pill?.textContent).toContain("Resolving location");
    expect(pill?.textContent).toContain("LOCATING");
    expect(pill?.textContent || "").not.toMatch(/Sydney/i);
    expect(pill?.textContent || "").not.toContain("LOCAL · DEMO");
    const title = container.querySelector("[data-airspace-location-title='1']") as HTMLElement | null;
    expect(title?.hidden).toBe(true);
  });
});
