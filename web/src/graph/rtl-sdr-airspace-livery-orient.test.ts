/** @vitest-environment happy-dom */
import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { mockPartial } from "../../test-support/mock-partial";
import {
  LiveryId,
  getLiverySpec,
  listLiveryIds,
} from "../../../plugins/sdk/rtl-sdr-airspace-livery";
import {
  AIRCRAFT_NOSE,
  buildTexturedTailFinSide,
  sampleTailFinUvOrientation,
  tailFinUv,
} from "./rtl-sdr-airspace-aircraft";
import {
  disposeAllLiveryTextures,
  fuselageFlankPaintsMirroredText,
  getLiveryTextures,
  tailSideUsesMirroredTexture,
} from "./rtl-sdr-airspace-livery-textures";

/** Pixel buffers keyed by canvas — avoids attaching private fields via casts. */
const liveryBufs = new WeakMap<HTMLCanvasElement, Uint8ClampedArray>();

type Stub2d = CanvasRenderingContext2D & { __sx: number };

/** Minimal 2d context so procedural livery canvases can paint under happy-dom. */
function installCanvas2dStub(): () => void {
  const original = HTMLCanvasElement.prototype.getContext;
  const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
    this: HTMLCanvasElement,
    type: string,
    ...rest: unknown[]
  ) {
    if (type !== "2d") {
      return original.apply(this, [type, ...rest] as Parameters<typeof original>);
    }
    const w = () => this.width || 512;
    const h = () => this.height || 512;
    let buf = liveryBufs.get(this);
    if (!buf || buf.length !== w() * h() * 4) {
      buf = new Uint8ClampedArray(w() * h() * 4);
      liveryBufs.set(this, buf);
    }
    const idx = (x: number, y: number) => (Math.floor(y) * w() + Math.floor(x)) * 4;
    const ctx = mockPartial<Stub2d>({
      canvas: this,
      fillStyle: "#000000",
      strokeStyle: "#000000",
      lineWidth: 1,
      font: "10px sans-serif",
      textAlign: "left",
      textBaseline: "alphabetic",
      globalAlpha: 1,
      __sx: 1,
      save() {},
      restore() {},
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      quadraticCurveTo() {},
      bezierCurveTo() {},
      arc() {},
      ellipse() {},
      fill() {
        const i = idx(160, Math.floor(h() / 2));
        buf![i] = 200;
        buf![i + 1] = 40;
        buf![i + 2] = 40;
        buf![i + 3] = 255;
      },
      stroke() {},
      fillRect(x: number, y: number, rw: number, rh: number) {
        const color = String(this.fillStyle);
        let r = 20;
        let g = 20;
        let b = 20;
        if (color.startsWith("#") && color.length >= 7) {
          r = parseInt(color.slice(1, 3), 16);
          g = parseInt(color.slice(3, 5), 16);
          b = parseInt(color.slice(5, 7), 16);
        }
        for (let yy = Math.max(0, y); yy < Math.min(h(), y + rh); yy++) {
          for (let xx = Math.max(0, x); xx < Math.min(w(), x + rw); xx++) {
            const i = idx(xx, yy);
            buf![i] = r;
            buf![i + 1] = g;
            buf![i + 2] = b;
            buf![i + 3] = 255;
          }
        }
      },
      strokeRect() {},
      clearRect() {},
      translate() {},
      scale(sx: number) {
        this.__sx = sx;
      },
      rotate() {},
      createLinearGradient() {
        return mockPartial<CanvasGradient>({ addColorStop() {} });
      },
      createRadialGradient() {
        return mockPartial<CanvasGradient>({ addColorStop() {} });
      },
      fillText(text: string, x: number, y: number) {
        const i = idx(Math.max(0, x - 10), Math.max(0, y));
        buf![i] = 255;
        buf![i + 1] = text.charCodeAt(0) % 200;
        buf![i + 2] = 80;
        buf![i + 3] = 255;
      },
      drawImage(img: CanvasImageSource, dx: number, dy: number) {
        if (!(img instanceof HTMLCanvasElement)) return;
        const src = liveryBufs.get(img);
        if (!src) return;
        const sx = this.__sx ?? 1;
        if (sx === -1) {
          const sw = img.width || w();
          const sh = img.height || h();
          for (let yy = 0; yy < sh; yy++) {
            for (let xx = 0; xx < sw; xx++) {
              const si = (yy * sw + xx) * 4;
              const di = idx(sw - 1 - xx + dx, yy + dy);
              buf![di] = src[si]!;
              buf![di + 1] = src[si + 1]!;
              buf![di + 2] = src[si + 2]!;
              buf![di + 3] = src[si + 3]!;
            }
          }
        }
      },
      getImageData(x: number, y: number) {
        const i = idx(x, y);
        return mockPartial<ImageData>({ data: buf!.slice(i, i + 4), width: 1, height: 1 });
      },
    });
    return ctx;
  });
  return () => {
    spy.mockRestore();
  };
}

describe("rtl-sdr-airspace tail / fuselage text orientation", () => {
  it("assigns mirrored texture to port only (starboard keeps canonical)", () => {
    expect(tailSideUsesMirroredTexture(-1)).toBe(true);
    expect(tailSideUsesMirroredTexture(1)).toBe(false);
  });

  it("paints fuselage titles mirrored on the port flank only", () => {
    expect(fuselageFlankPaintsMirroredText(false)).toBe(true);
    expect(fuselageFlankPaintsMirroredText(true)).toBe(false);
  });

  it("keeps identical trailing→leading UVs on both fin sides (orientation via texture, not UV flip)", () => {
    for (const side of [-1, 1] as const) {
      expect(tailFinUv(side, 0, 0)).toEqual({ u: 0, v: 0 });
      expect(tailFinUv(side, 1, 1)).toEqual({ u: 1, v: 1 });
      expect(tailFinUv(side, 0.35, 0.6)).toEqual({ u: 0.35, v: 0.6 });
    }
  });

  it.each([-1, 1] as const)(
    "fin side %s: mesh +U points toward the nose, outward normal matches flank, LTR after mirror",
    (side) => {
      const geo = buildTexturedTailFinSide(-1.12, -2.28, -1.92, -2.48, 1.24, 0.125, 0.045, side);
      const sample = sampleTailFinUvOrientation(geo, side);

      // Outward normal must face the flank (port −Z / starboard +Z) from winding alone —
      // FrontSide culling uses projected winding, so a silent flip would hide the bug.
      expect(sample.windingOutward).toBe(true);
      expect(Math.sign(sample.outwardNormal.z) || Math.sign(side)).toBe(Math.sign(side));
      expect(sample.outwardNormal.z * side).toBeGreaterThan(0.5);

      // Mesh texture +U runs trailing→leading ≈ toward the nose
      expect(sample.plusUDotNose).toBeGreaterThan(0.7);
      expect(sample.plusUWorld.dot(AIRCRAFT_NOSE)).toBeGreaterThan(0.7);

      // Port: nose is screen-left → mesh +U · cameraRight < 0 (needs mirrored albedo).
      // Starboard: nose is screen-right → mesh +U · cameraRight > 0 (canonical albedo).
      if (side === -1) {
        expect(sample.plusUDotCameraRight).toBeLessThan(-0.7);
        expect(tailSideUsesMirroredTexture(side)).toBe(true);
      } else {
        expect(sample.plusUDotCameraRight).toBeGreaterThan(0.7);
        expect(tailSideUsesMirroredTexture(side)).toBe(false);
      }

      // After applying the mirrored-albedo rule, glyph reading is LTR from outside on BOTH sides
      expect(sample.effectiveReadingDotCameraRight).toBeGreaterThan(0.7);

      geo.dispose();
    },
  );

  it("text/monogram liveries ship distinct port/starboard maps (port = mirror of starboard)", () => {
    const restore = installCanvas2dStub();
    try {
      disposeAllLiveryTextures();
      // Representative text/monogram carriers (full table covered by prefix + UV tests)
      const withText = [
        LiveryId.Default,
        LiveryId.Scoot,
        LiveryId.VirginAustralia,
        LiveryId.AirAsia,
        LiveryId.VirginAtlantic,
        LiveryId.United,
        LiveryId.BritishAirways,
        LiveryId.EasyJet,
      ];
      expect(withText.length).toBeGreaterThan(5);

      for (const id of withText) {
        disposeAllLiveryTextures();
        const spec = getLiverySpec(id);
        expect(spec.tailText.trim().length).toBeGreaterThan(0);
        const tex = getLiveryTextures(spec);
        expect(tex.tailMapPort, `${spec.airlineName} port`).not.toBeNull();
        expect(tex.tailMapStarboard, `${spec.airlineName} stbd`).not.toBeNull();
        expect(tex.tailMapPort).not.toBe(tex.tailMapStarboard);

        const portCanvas = tex.tailMapPort!.image as HTMLCanvasElement;
        const stbdCanvas = tex.tailMapStarboard!.image as HTMLCanvasElement;
        const portCtx = portCanvas.getContext("2d")!;
        const stbdCtx = stbdCanvas.getContext("2d")!;
        const x = 160;
        const y = 256;
        const stbdSample = stbdCtx.getImageData(x, y, 1, 1).data;
        const portMirrorOfStbd = portCtx.getImageData(portCanvas.width - 1 - x, y, 1, 1).data;
        expect([...portMirrorOfStbd], `${spec.airlineName} port=mirror(stbd)`).toEqual([...stbdSample]);
      }

      // Fuselage titles: port paints mirrored, starboard upright
      expect(fuselageFlankPaintsMirroredText(false)).toBe(true);
      expect(fuselageFlankPaintsMirroredText(true)).toBe(false);
      expect(listLiveryIds().every((id) => getLiverySpec(id).titleText.length > 0)).toBe(true);
    } finally {
      disposeAllLiveryTextures();
      restore();
    }
  }, 20_000);

  it("provides a horizontally mirrored port tail canvas for Virgin text", () => {
    const restore = installCanvas2dStub();
    try {
      disposeAllLiveryTextures();
      const spec = getLiverySpec(LiveryId.VirginAustralia);
      const tex = getLiveryTextures(spec);
      expect(tex.tailMapPort).not.toBeNull();
      expect(tex.tailMapStarboard).not.toBeNull();
      expect(tex.tailMap).toBe(tex.tailMapStarboard);

      const portCanvas = tex.tailMapPort!.image as HTMLCanvasElement;
      const stbdCanvas = tex.tailMapStarboard!.image as HTMLCanvasElement;
      const portCtx = portCanvas.getContext("2d")!;
      const stbdCtx = stbdCanvas.getContext("2d")!;
      // Port is the horizontal mirror of the canonical starboard canvas
      const stbdSample = stbdCtx.getImageData(160, 256, 1, 1).data;
      const portMirrorOfStbd = portCtx.getImageData(512 - 1 - 160, 256, 1, 1).data;
      expect([...portMirrorOfStbd]).toEqual([...stbdSample]);
    } finally {
      disposeAllLiveryTextures();
      restore();
    }
  });

  it("builds per-side fin geometry with matching UVs and opposite Z flanks", () => {
    const port = buildTexturedTailFinSide(-1.12, -2.28, -1.92, -2.48, 1.24, 0.125, 0.045, -1);
    const stbd = buildTexturedTailFinSide(-1.12, -2.28, -1.92, -2.48, 1.24, 0.125, 0.045, 1);
    const pPos = port.getAttribute("position")!;
    const sPos = stbd.getAttribute("position")!;
    const pUv = port.getAttribute("uv")!;
    const sUv = stbd.getAttribute("uv")!;
    expect(pPos.count).toBe(sPos.count);

    let sawNegZ = false;
    let sawPosZ = false;
    for (let i = 0; i < pPos.count; i++) {
      if (pPos.getZ(i) < -0.001) sawNegZ = true;
      if (sPos.getZ(i) > 0.001) sawPosZ = true;
      expect(pUv.getX(i)).toBeCloseTo(sUv.getX(i), 6);
      expect(pUv.getY(i)).toBeCloseTo(sUv.getY(i), 6);
    }
    expect(sawNegZ).toBe(true);
    expect(sawPosZ).toBe(true);
    // Sanity: THREE still available for vector helpers used above
    expect(new THREE.Vector3(1, 0, 0).dot(AIRCRAFT_NOSE)).toBe(1);
    port.dispose();
    stbd.dispose();
  });
});
