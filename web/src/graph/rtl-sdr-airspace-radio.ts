import { liveSound } from "../audio/sound";

export function radioSource(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.username || url.password) return null;
    const local = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
    return url.protocol === "https:" || local ? url.href : null;
  } catch {
    return null;
  }
}

/** User-started, browser-local audio, independent of the 1090 MHz decoder.
 * No URL in profiles, plugin frames, shared settings, or monitor requests. */
export function createAirspaceRadio() {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "rs-hud-pill rs-radio";
  button.textContent = "ATC audio";
  button.setAttribute("aria-expanded", "false");
  const panel = document.createElement("div");
  panel.className = "rs-hud-pop rs-radio-panel";
  panel.hidden = true;
  panel.innerHTML = `
    <strong>Pilot &amp; tower audio</strong>
    <p>1090 MHz tracking has no voice. Use a stream you are allowed to hear, or a second receiver. Tuner 0 stays on ADS-B.</p>
    <div class="rs-hud-search-row">
      <input class="rs-hud-input" type="url" aria-label="ATC stream URL" placeholder="https://… or http://127.0.0.1:8771/stream" autocomplete="off" spellcheck="false">
      <button class="rs-hud-chip" type="button">Play</button>
    </div>
    <button class="rs-hud-chip" type="button" data-radio="local">Radio 2</button>
    <label>Volume <input type="range" min="0" max="100" value="35"></label>
    <span role="status"></span>`;
  const url = panel.querySelector<HTMLInputElement>('input[type="url"]')!;
  const volume = panel.querySelector<HTMLInputElement>('input[type="range"]')!;
  const play = panel.querySelector("button")!;
  const status = panel.querySelector<HTMLElement>('[role="status"]')!;
  const player = document.createElement("iframe");
  player.hidden = true;
  player.title = "Airspace audio player";
  panel.append(player);

  let audio: HTMLAudioElement | null = null;
  let receiver: string | undefined;
  let active = false;
  let attempt = 0;

  function stop(reason = ""): void {
    attempt++;
    if (active && audio) {
      active = false;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    }
    url.disabled = false;
    play.textContent = "Play";
    button.textContent = "ATC audio";
    button.classList.remove("playing");
    status.textContent = reason || (liveSound.soundOn ? "" : "Turn on Sound in the header to play.");
  }

  function togglePlayback(): void {
    if (active || !liveSound.soundOn) return stop();
    const source = radioSource(url.value);
    if (!source) return stop("Enter an HTTPS or localhost audio URL.");
    if (!audio) return stop("Player not ready. Try again.");
    const id = ++attempt;
    active = true;
    audio.volume = volume.valueAsNumber / 100;
    audio.src = source;
    status.textContent = "Connecting…";
    url.disabled = true;
    play.textContent = "Stop";
    void audio.play().catch(() => {
      if (id === attempt) stop("Could not play this stream. Check the URL and format.");
    });
  }

  player.addEventListener("load", () => {
    audio = player.contentDocument?.querySelector("audio") ?? null;
    if (!audio) return;
    audio.onplaying = () => {
      if (!active) return;
      button.textContent = "● ATC audio";
      button.classList.add("playing");
      status.textContent = "Playing";
    };
    audio.onwaiting = () => { if (active) status.textContent = "Buffering…"; };
    audio.onerror = () => { if (active) stop("Stream unavailable. Check the URL and format."); };
    audio.onended = () => stop("Stream ended.");
  });
  const unsubscribe = liveSound.subscribe(on => {
    if (!on || !active) stop();
  });
  stop();
  function expand(open: boolean): void {
    panel.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    if (open) {
      if (!player.hasAttribute("src")) player.src = "/airspace-radio.html";
      (active ? play : url).focus();
    }
  }
  button.addEventListener("click", () => expand(!!panel.hidden));
  const controls: HTMLElement[] = [panel, button];
  for (const el of controls) {
    el.addEventListener("pointerdown", e => e.stopPropagation());
    el.addEventListener("click", e => e.stopPropagation());
    el.addEventListener("keydown", e => {
      e.stopPropagation();
      if (e.key === "Escape") {
        expand(false);
        button.focus();
      }
    });
  }
  play.addEventListener("click", togglePlayback);
  panel.querySelector<HTMLButtonElement>('[data-radio="local"]')!.addEventListener("click", () => {
    if (active) return;
    url.value = "http://127.0.0.1:8771/stream";
    status.textContent = "Tuner 0 stays on ADS-B. Start the airband helper on dongle 1 or later, then press Play.";
  });
  url.addEventListener("keydown", e => { if (e.key === "Enter") togglePlayback(); });
  volume.addEventListener("input", () => {
    if (audio) audio.volume = volume.valueAsNumber / 100;
  });
  return {
    button, panel,
    update(key: string) {
      if (receiver === key) return;
      receiver = key;
      stop();
      url.value = "";
      expand(false);
      button.hidden = !key;
    },
    dispose() {
      unsubscribe();
      stop();
      player.remove();
      audio = null;
    },
  };
}
