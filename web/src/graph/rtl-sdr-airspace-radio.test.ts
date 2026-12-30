import { afterEach, describe, expect, it, vi } from "vitest";
import { liveSound } from "../audio/sound";
import { createAirspaceRadio, radioSource } from "./rtl-sdr-airspace-radio";

describe("Airspace radio", () => {
  afterEach(() => {
    liveSound.setOn(false, false);
    vi.restoreAllMocks();
  });

  it("accepts direct HTTPS or local receiver URLs, not credentials or arbitrary protocols", () => {
    expect(radioSource(" https://audio.example/tower ")).toBe("https://audio.example/tower");
    expect(radioSource("http://localhost:8000/air")).toBe("http://localhost:8000/air");
    for (const url of ["http://remote.example/", "file:///tmp/media", "https://user@example.org/", "bad"]) {
      expect(radioSource(url)).toBeNull();
    }
  });

  it("only plays on request; master mute, changing location, leaving ADS-B and disposal release audio", () => {
    const radio = createAirspaceRadio();
    const audio = document.createElement("audio");
    const play = vi.spyOn(audio, "play").mockResolvedValue();
    const pause = vi.spyOn(audio, "pause").mockImplementation(() => {});
    vi.spyOn(audio, "load").mockImplementation(() => {});
    const frame = radio.panel.querySelector("iframe")!;
    const doc = document.implementation.createHTMLDocument();
    doc.body.append(audio);
    vi.spyOn(frame, "contentDocument", "get").mockReturnValue(doc);
    frame.dispatchEvent(new Event("load"));
    radio.update("Sydney");
    const url = radio.panel.querySelector("input")!;
    const button = radio.panel.querySelector("button")!;
    url.value = "https://audio.example/tower";
    liveSound.setOn(false, false);
    button.click();
    liveSound.setOn(true, false);
    expect(play).not.toHaveBeenCalled();
    button.click();
    expect(play).toHaveBeenCalledOnce();
    expect(audio.volume).toBe(0.35);
    audio.dispatchEvent(new Event("playing"));
    expect(radio.button.classList.contains("playing")).toBe(true);
    radio.update("Sydney");
    expect(pause).not.toHaveBeenCalled();
    liveSound.setOn(false, false);
    expect(audio.hasAttribute("src")).toBe(false);
    liveSound.setOn(true, false);
    button.click();
    radio.update("London");
    expect(url.value).toBe("");
    expect(pause).toHaveBeenCalledTimes(2);
    url.value = "http://127.0.0.1:8000/air";
    button.click();
    radio.update("");
    expect(radio.button.hidden).toBe(true);
    expect(pause).toHaveBeenCalledTimes(3);
    radio.update("London");
    url.value = "https://audio.example/tower";
    button.click();
    radio.dispose();
    expect(pause).toHaveBeenCalledTimes(4);
    expect(audio.hasAttribute("src")).toBe(false);
  });

  it("fills the second-receiver address without opening the tuner", () => {
    const radio = createAirspaceRadio();
    radio.update("Sydney");
    const url = radio.panel.querySelector("input")!;
    radio.panel.querySelector<HTMLButtonElement>('[data-radio="local"]')!.click();
    expect(url.value).toBe("http://127.0.0.1:8771/stream");
    expect(radio.panel.textContent).toContain("Tuner 0");
    expect(radio.button.classList.contains("playing")).toBe(false);
    radio.dispose();
  });
});
