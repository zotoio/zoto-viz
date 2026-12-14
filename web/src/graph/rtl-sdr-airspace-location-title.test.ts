import * as THREE from "three";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAirspaceOverlay,
  LOCATION_TITLE_BELOW_BAR_PX,
  type AircraftLabelInput,
} from "./rtl-sdr-airspace-overlay";

describe("rtl-sdr-airspace location title overlay", () => {
  let container: HTMLDivElement;
  let overlay: ReturnType<typeof createAirspaceOverlay>;

  afterEach(() => {
    overlay?.dispose();
    container?.remove();
  });

  function mountHud(
    hud: Parameters<ReturnType<typeof createAirspaceOverlay>["render"]>[0]["hud"],
    aircraft: AircraftLabelInput[] = [],
    isFollowShot = false,
  ): void {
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
      aircraft,
      showAircraftLabels: false,
      showGroundLabels: false,
      isFollowShot,
      surfaceYAt: () => 0,
      hud,
    });
  }

  it("positions the title below --bar-h with extra breathing room and ultrawide type", () => {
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
    expect(css).toContain(`top: calc(var(--bar-h, 76px) + ${LOCATION_TITLE_BELOW_BAR_PX}px)`);
    expect(LOCATION_TITLE_BELOW_BAR_PX).toBeGreaterThanOrEqual(22);
    expect(LOCATION_TITLE_BELOW_BAR_PX).toBeLessThanOrEqual(26);
    expect(css).toMatch(/font-size:\s*clamp\(15px/);
    expect(css).toContain("text-shadow:");
    expect(css).toContain("font-variant-numeric: tabular-nums");
    const title = container.querySelector("[data-airspace-location-title='1']") as HTMLElement | null;
    const airport = container.querySelector("[data-airspace-title-airport='1']") as HTMLElement | null;
    expect(airport?.textContent).toBe("London Heathrow (LHR) · London, United Kingdom");
    expect(airport?.classList.contains("is-active")).toBe(true);
    expect(airport?.getAttribute("aria-hidden")).toBe("false");
    const followIdle = container.querySelector("[data-airspace-title-follow='1']") as HTMLElement | null;
    expect(followIdle?.getAttribute("aria-hidden")).toBe("true");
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

  it("cross-fades to follow flight details and reverts when follow ends", () => {
    const airportHud = {
      source: "virtual" as const,
      live: true,
      simulated: false,
      locationName: "Ho Chi Minh City",
      locationTitle: "Tan Son Nhat International (SGN) · Ho Chi Minh City, Vietnam",
      lat: 10.8188,
      lon: 106.6519,
      aircraftCount: 1,
      cameraPhase: "overview",
      mode: "adsb" as const,
      rangeKm: 50,
    };
    const followed: AircraftLabelInput = {
      hash: 42,
      callsign: "HVN123",
      airlineName: "Vietnam Airlines",
      aircraftType: "A321",
      registration: "VN-A123",
      hudAccent: "#ff0",
      x: 0,
      y: 120,
      z: 0,
      altFt: 28000,
      gsKt: 420,
      heading: 95,
      vertRateFpm: 200,
      lat: 10.9,
      lon: 106.7,
      originCity: "Ho Chi Minh City",
      destinationCity: "Hanoi",
      isFollowed: true,
      opacity: 1,
    };
    mountHud(airportHud);
    const title = container.querySelector("[data-airspace-location-title='1']") as HTMLElement;
    const airport = container.querySelector("[data-airspace-title-airport='1']") as HTMLElement;
    const follow = container.querySelector("[data-airspace-title-follow='1']") as HTMLElement;
    expect(airport.classList.contains("is-active")).toBe(true);
    expect(follow.classList.contains("is-active")).toBe(false);

    const cam = new THREE.PerspectiveCamera(46, 16 / 9, 2, 32000);
    cam.position.set(0, 400, 900);
    cam.lookAt(0, 80, 0);
    cam.updateMatrixWorld(true);
    overlay.render({
      container,
      camera: cam,
      aircraft: [followed],
      showAircraftLabels: false,
      showGroundLabels: false,
      isFollowShot: true,
      surfaceYAt: () => 0,
      hud: {
        ...airportHud,
        cameraPhase: "follow",
        followedCallsign: "HVN123",
        followedRoute: "Ho Chi Minh City → Hanoi",
      },
    });
    expect(follow.classList.contains("is-active")).toBe(true);
    expect(airport.classList.contains("is-active")).toBe(false);
    expect(follow.getAttribute("aria-hidden")).toBe("false");
    expect(airport.getAttribute("aria-hidden")).toBe("true");
    expect(title.hidden).toBe(false);
    expect(follow.textContent).toContain("HVN123");
    expect(follow.textContent).toContain("Vietnam Airlines");
    expect(follow.textContent).toContain("A321");
    expect(follow.textContent).toContain("VN-A123");
    expect(follow.textContent).toContain("Ho Chi Minh City → Hanoi");
    expect(follow.textContent).toContain("ft");
    expect(follow.textContent).toContain("kt");
    expect(follow.textContent).not.toContain("undefined");

    overlay.render({
      container,
      camera: cam,
      aircraft: [{ ...followed, isFollowed: false }],
      showAircraftLabels: false,
      showGroundLabels: false,
      isFollowShot: false,
      surfaceYAt: () => 0,
      hud: airportHud,
    });
    expect(airport.classList.contains("is-active")).toBe(true);
    expect(follow.classList.contains("is-active")).toBe(false);
    expect(airport.getAttribute("aria-hidden")).toBe("false");
    expect(follow.getAttribute("aria-hidden")).toBe("true");
    expect(airport.textContent).toBe("Tan Son Nhat International (SGN) · Ho Chi Minh City, Vietnam");
  });
});
