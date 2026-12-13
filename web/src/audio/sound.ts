/** Header / Settings speaker master switch. Off by default — plugin SFX, arcade, and TTS stay silent. */

export const SOUND_STORE_KEY = "zoto-viz.sound";

export function parseSoundOn(raw: string | boolean | null | undefined): boolean {
  return raw === true || raw === "1" || raw === "on";
}

class LiveSound {
  private readonly listeners = new Set<(on: boolean) => void>();
  private on = parseSoundOn(
    typeof localStorage !== "undefined" ? localStorage.getItem(SOUND_STORE_KEY) : null,
  );

  get soundOn(): boolean { return this.on; }

  subscribe(listener: (on: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setOn(next: boolean, persist = true): void {
    this.on = next;
    for (const listener of this.listeners) listener(next);
    if (persist && typeof localStorage !== "undefined") localStorage.setItem(SOUND_STORE_KEY, next ? "1" : "0");
  }
}

export const liveSound = new LiveSound();

export function soundAllowed(on: boolean = liveSound.soundOn): boolean {
  return on;
}
