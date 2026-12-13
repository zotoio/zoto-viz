import * as THREE from "three";
import { RS_META_SWEEP, RS_SPECTRUM_BINS, type Instrument } from "../../../plugins/sdk/rtl-sdr-spectrum";
import type { SlotReader } from "./rtl-sdr-airspace-scenery";

const TAU = Math.PI * 2;
const DEPTH = 24;
type Pen = CanvasRenderingContext2D;

/** Keep history in receiver sweeps, not animation frames. */
export class SweepHistory {
  rows: number[][] = [];
  private key = "";
  private stamp = -1;

  reset(): void {
    this.key = "";
    this.rows.length = 0;
  }

  push(view: Instrument, live: boolean, read: SlotReader): boolean {
    const key = `${view.id}:${live}`;
    const stamp = read(0, RS_META_SWEEP);
    if (this.key !== key) this.reset();
    else if (stamp === this.stamp) return false;
    this.key = key;
    this.stamp = stamp;
    const n = Math.max(1, Math.min(RS_SPECTRUM_BINS, Math.round(read(5, 0))));
    if (this.rows[0]?.length !== n) this.rows.length = 0;
    this.rows.unshift(Array.from({ length: n }, (_, i) => Math.max(0, Math.min(1, read(5, i + 1)))));
    if (this.rows.length > DEPTH) this.rows.pop();
    return true;
  }
}

function disc(c: Pen, x: number, y: number, r: number, fill: string | CanvasGradient): void {
  c.fillStyle = fill;
  c.beginPath();
  c.arc(x, y, r, 0, TAU);
  c.fill();
}

function halo(c: Pen, x: number, y: number, r: number, color: string): void {
  const light = c.createRadialGradient(x, y, 0, x, y, r);
  light.addColorStop(0, color);
  light.addColorStop(1, "transparent");
  disc(c, x, y, r, light);
}

function text(c: Pen, s: string, x: number, y: number, size: number, color: string, align: CanvasTextAlign = "left"): void {
  c.fillStyle = color;
  c.font = `500 ${size}px ui-monospace, monospace`;
  c.textAlign = align;
  c.fillText(s, x, y);
}

function prism(c: Pen, w: number, h: number, rows: number[][], bins: number[], t: number): void {
  const r = Math.min(w * 0.415, h * 0.38);
  c.save();
  c.translate(w / 2, h * 0.52);
  halo(c, 0, 0, r * 1.65, "#31378e");
  const step = TAU / bins.length;
  for (let k = 1; k <= 10; k++) {
    c.strokeStyle = k % 5 ? "#9cc1ff21" : "#a8dfff60";
    c.beginPath();
    c.arc(0, 0, r * k / 10, 0, TAU);
    c.stroke();
  }
  bins.forEach((v, i) => {
    const hue = 165 + i / bins.length * 185;
    const ink = `hsl(${hue}, 98%, 72%)`;
    const tip = r * (0.43 + v * 0.52);
    const hold = Math.max(v, ...rows.slice(0, 8).map(row => row[i]!));
    const base = r * 0.16;
    const mid = (base + tip) / 2;
    const dx = mid * Math.tan(Math.min(0.2, step * 0.48));
    c.save();
    c.rotate((i + 0.5) * step);
    c.fillStyle = "#b0e4ff80";
    c.fillRect(0, -r * 1.02, 1, i % 3 ? 4 : 9);
    c.fillStyle = ink;
    c.fillRect(-dx / 2, -r * (0.46 + hold * 0.52), dx, 2);
    for (const side of [-1, 1]) {
      const fill = c.createLinearGradient(0, -base, 0, -tip);
      fill.addColorStop(0, "#241861");
      fill.addColorStop(0.55, `hsl(${hue}, 88%, ${20 + v * 40 + side * 10}%)`);
      fill.addColorStop(1, ink);
      c.fillStyle = fill;
      c.beginPath();
      c.moveTo(0, -base);
      c.lineTo(side * dx, -mid);
      c.lineTo(0, -tip);
      c.fill();
    }
    disc(c, 0, -tip, 1.5 + v, "#f1fcff");
    if (v > 0.38) {
      c.globalCompositeOperation = "lighter";
      halo(c, 0, -tip, r * 0.09, `hsla(${hue}, 95%, 55%, 0.52)`);
      disc(c, 0, -base - (tip - base) * ((t * 0.28 + i * 0.31) % 1), 1.6, "white");
    }
    c.restore();
  });
  disc(c, 0, 0, r * 0.16, "#0c1434");
  halo(c, 0, 0, r * 0.15, "#86efff");
  disc(c, 0, 0, r * 0.041, "#eeffff");
  for (let i = 0; i < 4; i++) {
    const a = i * TAU / 4;
    text(c, String(174 + i * 14), Math.sin(a) * r * 1.096, 5 - Math.cos(a) * r * 1.09, 15, "#c6ddff", "center");
  }
  c.restore();
}

function range(c: Pen, w: number, h: number, rows: number[][], bins: number[]): void {
  const sky = c.createLinearGradient(0, 0, 0, h * 0.59);
  sky.addColorStop(0, "#120e31");
  sky.addColorStop(0.55, "#60205d");
  sky.addColorStop(1, "#ff8469");
  c.fillStyle = sky;
  c.fillRect(0, -h, w, h * 2);
  const r = Math.min(w * 0.21, h * 0.18);
  const y = h * 0.38;
  halo(c, w / 2, y, r * 2.3, "#ff7030b0");
  const sun = c.createLinearGradient(0, y - r, 0, y + r);
  sun.addColorStop(0, "#fff7ab");
  sun.addColorStop(1, "#ff535e");
  c.save();
  c.beginPath();
  for (let i = 0; i < 24; i++) c.rect(w / 2 - r, y - r + i * r / 12, r * 2, r / 12 * (1 - (i / 24) ** 2));
  c.clip();
  disc(c, w / 2, y, r, sun);
  c.restore();

  // Perspective fans out from the horizon. Interpolate only between adjacent
  // measured bins; never invent extra history when the receiver starts up.
  for (let j = rows.length - 1; j >= 0; j--) {
    const row = j === 0 ? bins : rows[j]!;
    const z = j / Math.max(1, rows.length - 1);
    const base = h * (0.85 - 0.31 * z);
    const amp = h * (0.21 - 0.09 * z);
    const x = (i: number) => w * (0.5 + (i / (row.length - 1 || 1) - 0.5) * (0.88 - 0.16 * z));
    const path = new Path2D();
    path.moveTo(-2, base);
    for (let i = 0; i < row.length; i++) {
      const height = base - row[i]! * amp;
      const next = base - (row[i + 1] ?? row[i]!) * amp;
      path.quadraticCurveTo(x(i), height, (x(i) + x(i + 1)) / 2, (height + next) / 2);
    }
    path.lineTo(w + 2, base);
    c.lineWidth = j === 0 ? 3 : 1.6;
    c.strokeStyle = j === 0 ? "#99fcff" : `hsl(${251 + z * 110}, 98%, 76%)`;
    c.stroke(path);
    path.lineTo(w + 2, h * 2);
    path.lineTo(-2, h * 2);
    const mountain = c.createLinearGradient(0, base - amp, 0, base + h * 0.08);
    mountain.addColorStop(0, j ? `hsl(${261 + z * 72}, 64%, ${23 + z * 25}%)` : "#156587");
    mountain.addColorStop(1, "#100f2a");
    c.fillStyle = mountain;
    c.fill(path);
  }
  for (let i = 0; i <= 4; i++) {
    text(c, String(470 + i * 56), w * (0.06 + 0.22 * i), h * 0.885, 15, "#b2e8ff", "center");
  }
}

function loom(c: Pen, w: number, h: number, rows: number[][], bins: number[], t: number): void {
  halo(c, w * 0.34, h * 0.52, h * 0.7, "#083848");
  halo(c, w * 0.72, h * 0.5, h * 0.57, "#342052");
  const start = w * 0.11;
  const end = w * 0.94;
  for (let j = 0; j <= 48; j++) {
    c.fillStyle = j % 4 ? "#a4e7ff0a" : "#a4e7ff21";
    c.fillRect(start + (end - start) * j / 48, 0.18 * h, 1, 0.68 * h);
  }
  c.save();
  c.globalCompositeOperation = "lighter";
  bins.forEach((level, i) => {
    const f = (i + 0.5) / bins.length;
    const y = h * (0.84 - f * 0.64);
    const hue = 161 + 145 * f;
    const ink = `hsl(${hue}, 86%, 62%)`;
    disc(c, start, y, 1 + level * 2.5, ink);
    const path = new Path2D();
    for (let j = 0; j <= 120; j++) {
      const u = j / 120;
      const x = start + (end - start) * u;
      const age = u * (rows.length - 1);
      const a = Math.floor(age);
      const v0 = a === 0 ? level : rows[a]![i]!;
      const v = v0 + ((rows[a + 1]?.[i] ?? v0) - v0) * (age - a);
      const weave = Math.sin(10 * u - t * 0.52 + f * 8) * Math.sin(u * Math.PI);
      const py = y + h * (0.12 * weave + 0.06 * (v - 0.5) * Math.sin(24 * u - t) * Math.sin(u * Math.PI));
      path.lineTo(x, py);
      if (j === Math.floor((t * 16 + i * 67) % 120) && v > 0.3) {
        halo(c, x, py, 14, ink);
        disc(c, x, py, 2.2, "#ffffff");
      }
    }
    c.strokeStyle = ink;
    c.globalAlpha = 0.1 + level * 0.6;
    c.lineWidth = 0.6 + level * 2.4;
    c.stroke(path);
    c.globalAlpha *= 0.1;
    c.lineWidth *= 5;
    c.stroke(path);
    c.globalAlpha = 1;
  });
  c.restore();
  for (let i = 0; i <= 5; i++) {
    text(c, String(935 + i * 5), start - 14, h * (0.84 - i * 0.128) + 5, 15, "#b3ddea", "right");
  }
}

/** A camera-independent WebGL surface. Rasterize only while active, at most
 * 20 times/s (once per sweep with reduced motion), with no mipmap rebuilds. */
export function createSpectrumStage() {
  const canvas = document.createElement("canvas");
  const texture = new THREE.CanvasTexture(canvas);
  texture.generateMipmaps = false;
  texture.minFilter = THREE.LinearFilter;
  texture.colorSpace = THREE.SRGBColorSpace;
  const material = new THREE.ShaderMaterial({
    uniforms: { screen: { value: texture } },
    depthTest: false, depthWrite: false,
    vertexShader: `varying vec2 vUv;
      void main() { vUv = uv; gl_Position = vec4(position.xy, 0., 1.); }`,
    fragmentShader: `uniform sampler2D screen;
      varying vec2 vUv;
      void main() {
        gl_FragColor = texture2D(screen, vUv);
        #include <colorspace_fragment>
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  mesh.name = "spectrum-instrument";
  mesh.frustumCulled = false;
  mesh.visible = false;
  const history = new SweepHistory();
  let lastPaint = -1;
  let changedAt = 0;
  let lastLayout = "";
  function update(view: Instrument, read: SlotReader, time: number): void {
    const live = read(0, 1) === 1 && read(0, 2) === 0;
    const reduced = read(0, 3) === 1;
    const aspect = Math.max(0.4, Math.min(4, read(0, 7) || 16 / 9));
    const changed = history.push(view, live, read);
    if (changed) changedAt = time;
    // Solo stages extend *behind* the monitor's wrapping header. Mosaic tiles
    // already start below it. Keep the source badge and frequency axes visible.
    const style = document.documentElement.style;
    const solo = !document.body.classList.contains("mosaic");
    const bar = solo ? parseFloat(style.getPropertyValue("--bar-h")) || 0 : 0;
    const side = solo ? parseFloat(style.getPropertyValue("--bar-w")) || 0 : 0;
    const layout = `${aspect}:${bar}:${side}:${window.innerHeight}:${reduced}`;
    const settled = reduced || (view.band === "tv" && lastPaint - changedAt >= 0.4);
    if (!changed && layout === lastLayout && (settled || time - lastPaint < 0.05)) return;
    lastPaint = time;
    lastLayout = layout;
    const c = canvas.getContext("2d");
    if (!c) return;
    const width = Math.min(1600, Math.round(960 * aspect));
    const height = Math.round(width / aspect);
    if (canvas.width !== width || canvas.height !== height) {
      texture.dispose();
      canvas.width = width;
      canvas.height = height;
    }
    const scale = height / Math.max(1, window.innerHeight);
    const top = Math.min(height * 0.32, bar * scale);
    const left = Math.min(width * 0.35, side * scale);
    const w = width - left;
    const h = height - top - (solo ? Math.min(height * 0.1, 44 * scale) : 0);
    const rows = history.rows;
    const current = rows[0]!;
    const blend = reduced ? 1 : Math.min(1, (time - changedAt) * 2.5);
    const bins = current.map((v, i) => v + ((rows[1]?.[i] ?? v) - v) * (1 - blend));
    const t = reduced ? 0 : time;
    c.save();
    c.fillStyle = "#090e23";
    c.fillRect(0, 0, width, height);
    c.translate(document.body.dataset.chrome === "left" ? left : 0, top);
    c.lineWidth = 1;
    if (view.band === "dab") prism(c, w, h, rows, bins, t);
    else if (view.band === "tv") range(c, w, h, rows, bins);
    else loom(c, w, h, rows, bins, t);

    const pad = w * 0.05;
    const size = Math.min(19, w / 43, h / 35);
    const accent = view.band === "tv" ? "#ffc299" : "#81ece2";
    text(c, `${view.label}   /   ${view.low}–${view.high} MHz`, pad, h * 0.065, size, accent);
    c.font = `600 ${size * 2.4}px system-ui, sans-serif`;
    c.fillStyle = "#f6f8ff";
    c.fillText(view.title, pad, h * 0.065 + size * 3);
    text(c, live ? "●  LIVE  /  RTL-SDR" : "○  DEMO  /  SIMULATED", w - pad, h * 0.065, size, live ? "#79ffbd" : "#ffd18e", "right");
    const peak = Math.max(...current);
    const freq = view.low + (current.indexOf(peak) + 0.5) / current.length * (view.high - view.low);
    text(c, peak > 0 ? `PEAK  ≈ ${freq.toFixed(1)} MHz` : "QUIET", w - pad, h * 0.065 + size * 1.9, size, "#e7efff", "right");
    const guide = view.band === "dab" ? "CLOCKWISE  /  8-SWEEP PEAK HOLD"
      : view.band === "tv" ? "FRONT RIDGE  /  LATEST SWEEP" : "LOW → HIGH  /  BOTTOM TO TOP";
    text(c, guide, pad, h * 0.95, size * 0.86, accent);
    text(c, "RELATIVE POWER", w - pad, h * 0.95, size * 0.86, "#c2cbe5", "right");
    c.restore();
    texture.needsUpdate = true;
  }
  return {
    mesh, update, reset: () => history.reset(),
    dispose() {
      mesh.geometry.dispose();
      material.dispose();
      texture.dispose();
    },
  };
}
