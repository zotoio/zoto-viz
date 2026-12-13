/** @vitest-environment happy-dom */
import { describe, expect, it } from "vitest";
import { LiveryId, getLiverySpec } from "../../../plugins/sdk/rtl-sdr-airspace-livery";
import {
  buildTexturedTailFinSide,
  tailFinUv,
} from "./rtl-sdr-airspace-aircraft";
import {
  disposeAllLiveryTextures,
  fuselageFlankPaintsMirroredText,
  getLiveryTextures,
  tailSideUsesMirroredTexture,
} from "./rtl-sdr-airspace-livery-textures";

/** Minimal 2d context so procedural livery canvases can paint under happy-dom. */
function installCanvas2dStub(): () => void {
  const proto = HTMLCanvasElement.prototype as HTMLCanvasElement & {
    getContext: typeof HTMLCanvasElement.prototype.getContext;
  };
  const original = proto.getContext;
  proto.getContext = function getContext(this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
    if (type === "2d") {
      const w = () => this.width || 512;
      const h = () => this.height || 512;
      // Store a simple RGBA buffer so mirror sampling can be asserted
      const key = "__liveryBuf";
      const store = this as unknown as Record<string, Uint8ClampedArray>;
      if (!store[key] || store[key]!.length !== w() * h() * 4) {
        store[key] = new Uint8ClampedArray(w() * h() * 4);
      }
      const buf = store[key]!;
      const idx = (x: number, y: number) => (Math.floor(y) * w() + Math.floor(x)) * 4;
      const ctx = {
        canvas: this,
        fillStyle: "#000000",
        strokeStyle: "#000000",
        lineWidth: 1,
        font: "10px sans-serif",
        textAlign: "left",
        textBaseline: "alphabetic",
        globalAlpha: 1,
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
          // mark a few asymmetric pixels so mirror detection has signal
          const i = idx(160, Math.floor(h() / 2));
          buf[i] = 200;
          buf[i + 1] = 40;
          buf[i + 2] = 40;
          buf[i + 3] = 255;
        },
        stroke() {},
        fillRect(x: number, y: number, rw: number, rh: number) {
          const color = String(this.fillStyle);
          let r = 20, g = 20, b = 20;
          if (color.startsWith("#") && color.length >= 7) {
            r = parseInt(color.slice(1, 3), 16);
            g = parseInt(color.slice(3, 5), 16);
            b = parseInt(color.slice(5, 7), 16);
          }
          for (let yy = Math.max(0, y); yy < Math.min(h(), y + rh); yy++) {
            for (let xx = Math.max(0, x); xx < Math.min(w(), x + rw); xx++) {
              const i = idx(xx, yy);
              buf[i] = r;
              buf[i + 1] = g;
              buf[i + 2] = b;
              buf[i + 3] = 255;
            }
          }
        },
        strokeRect() {},
        clearRect() {},
        translate() {},
        scale(sx: number, _sy: number) {
          (this as { __sx?: number }).__sx = sx;
        },
        rotate() {},
        createLinearGradient() {
          return { addColorStop() {} };
        },
        createRadialGradient() {
          return { addColorStop() {} };
        },
        fillText(text: string, x: number, y: number) {
          // Asymmetric text blob near (x,y)
          const i = idx(Math.max(0, x - 10), Math.max(0, y));
          buf[i] = 255;
          buf[i + 1] = text.charCodeAt(0) % 200;
          buf[i + 2] = 80;
          buf[i + 3] = 255;
        },
        drawImage(img: HTMLCanvasElement, dx: number, dy: number) {
          const src = (img as unknown as Record<string, Uint8ClampedArray>).__liveryBuf;
          if (!src) return;
          const sx = (this as { __sx?: number }).__sx ?? 1;
          if (sx === -1) {
            // Horizontal mirror copy into this canvas
            const sw = img.width || w();
            const sh = img.height || h();
            for (let yy = 0; yy < sh; yy++) {
              for (let xx = 0; xx < sw; xx++) {
                const si = (yy * sw + xx) * 4;
                const di = idx(sw - 1 - xx + dx, yy + dy);
                buf[di] = src[si]!;
                buf[di + 1] = src[si + 1]!;
                buf[di + 2] = src[si + 2]!;
                buf[di + 3] = src[si + 3]!;
              }
            }
          }
        },
        getImageData(x: number, y: number, _rw: number, _rh: number) {
          const i = idx(x, y);
          return { data: buf.slice(i, i + 4), width: 1, height: 1 };
        },
      };
      return ctx as unknown as CanvasRenderingContext2D;
    }
    return original.call(this, type as "2d", ...(rest as []));
  };
  return () => {
    proto.getContext = original;
  };
}

describe("rtl-sdr-airspace tail / fuselage text orientation", () => {
  it("assigns mirrored texture to starboard only (port keeps canonical)", () => {
    expect(tailSideUsesMirroredTexture(-1)).toBe(false);
    expect(tailSideUsesMirroredTexture(1)).toBe(true);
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

  it("builds per-side fin geometry with matching UVs and opposite Z flanks", () => {
    const port = buildTexturedTailFinSide(-1.12, -2.28, -1.92, -2.48, 1.24, 0.125, 0.045, -1);
    const stbd = buildTexturedTailFinSide(-1.12, -2.28, -1.92, -2.48, 1.24, 0.125, 0.045, 1);
    const pPos = port.getAttribute("position")!;
    const sPos = stbd.getAttribute("position")!;
    const pUv = port.getAttribute("uv")!;
    const sUv = stbd.getAttribute("uv")!;
    expect(pPos.count).toBe(sPos.count);
    expect(pUv.count).toBe(sUv.count);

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
    port.dispose();
    stbd.dispose();
  });

  it("provides a horizontally mirrored starboard tail canvas for text liveries", () => {
    const restore = installCanvas2dStub();
    try {
      disposeAllLiveryTextures();
      const spec = getLiverySpec(LiveryId.VirginAustralia);
      const tex = getLiveryTextures(spec);
      expect(tex.tailMapPort).not.toBeNull();
      expect(tex.tailMapStarboard).not.toBeNull();
      expect(tex.tailMapPort).not.toBe(tex.tailMapStarboard);
      expect(tex.tailMap).toBe(tex.tailMapPort);

      const portCanvas = tex.tailMapPort!.image as HTMLCanvasElement;
      const stbdCanvas = tex.tailMapStarboard!.image as HTMLCanvasElement;
      const portCtx = portCanvas.getContext("2d")!;
      const stbdCtx = stbdCanvas.getContext("2d")!;
      const portSample = portCtx.getImageData(160, 256, 1, 1).data;
      const stbdMirrorOfPort = stbdCtx.getImageData(512 - 1 - 160, 256, 1, 1).data;
      expect([...stbdMirrorOfPort]).toEqual([...portSample]);
    } finally {
      disposeAllLiveryTextures();
      restore();
    }
  });
});
