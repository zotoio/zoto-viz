/** @vitest-environment happy-dom */
/**
 * Live mesh path orientation: every livery × jet/regional pool variant used by
 * `syncAircraftVisual` must keep port/starboard fin maps distinct, tag fin sides,
 * and satisfy the same +U / camera-right LTR rule as the bare-fin unit test.
 */
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockPartial } from "../../test-support/mock-partial";
import {
  LiveryId,
  getLiverySpec,
  listLiveryIds,
  packLiverySlot,
} from "../../../plugins/sdk/rtl-sdr-airspace-livery";
import {
  createAircraftPool,
  listAircraftTailFins,
  sampleTailFinUvOrientation,
  syncAircraftVisual,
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

/** Minimal 2d stub so procedural livery canvases paint under happy-dom. */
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
    return mockPartial<Stub2d>({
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
      fill() {},
      stroke() {},
      fillRect(x: number, y: number, rw: number, rh: number) {
        for (let yy = Math.max(0, y); yy < Math.min(h(), y + rh); yy++) {
          for (let xx = Math.max(0, x); xx < Math.min(w(), x + rw); xx++) {
            const i = idx(xx, yy);
            buf![i] = 40;
            buf![i + 1] = 80;
            buf![i + 2] = 160;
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
        if (!src || this.__sx !== -1) return;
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
      },
      getImageData(x: number, y: number) {
        const i = idx(x, y);
        return mockPartial<ImageData>({ data: buf!.slice(i, i + 4), width: 1, height: 1 });
      },
    });
  });
  return () => {
    spy.mockRestore();
  };
}

describe("rtl-sdr-airspace live mesh livery orientation (all liveries × variants)", () => {
  afterEach(() => {
    disposeAllLiveryTextures();
  });

  it("fuselage port flank always paints mirrored titles; starboard stays upright", () => {
    expect(fuselageFlankPaintsMirroredText(false)).toBe(true);
    expect(fuselageFlankPaintsMirroredText(true)).toBe(false);
  });

  it(
    "every livery × jet/regional live mesh assigns mirrored port / canonical starboard maps and LTR UVs",
    () => {
      const restore = installCanvas2dStub();
      const pool = createAircraftPool(2);
      try {
        const ids = listLiveryIds();
        expect(ids.length).toBeGreaterThan(50);
        expect(ids).toContain(LiveryId.Scoot);
        expect(ids).toContain(LiveryId.Default);

        for (const id of ids) {
          const spec = getLiverySpec(id);
          // Do not dispose mid-loop — prototypes share CanvasTextures from the cache.
          const tex = getLiveryTextures(spec);
          expect(tex.tailMapPort, `${spec.airlineName} port map`).not.toBeNull();
          expect(tex.tailMapStarboard, `${spec.airlineName} stbd map`).not.toBeNull();
          expect(tex.tailMapPort).not.toBe(tex.tailMapStarboard);
          expect(spec.titleText.length).toBeGreaterThan(0);

          for (const airframe of [0, 1] as const) {
            const mesh = syncAircraftVisual(pool, airframe, packLiverySlot(id), airframe);
            const fins = listAircraftTailFins(mesh);
            expect(fins.length, `${spec.airlineName} airframe=${airframe} fin count`).toBe(2);
            const port = fins.find((f) => f.side === -1);
            const stbd = fins.find((f) => f.side === 1);
            expect(port, `${spec.airlineName} port fin`).toBeTruthy();
            expect(stbd, `${spec.airlineName} stbd fin`).toBeTruthy();

            const portMat = port!.mesh.material as THREE.MeshStandardMaterial;
            const stbdMat = stbd!.mesh.material as THREE.MeshStandardMaterial;
            // Cloned pool materials share the cached CanvasTexture references.
            expect(portMat.map).toBe(tex.tailMapPort);
            expect(stbdMat.map).toBe(tex.tailMapStarboard);
            expect(portMat.map).not.toBe(stbdMat.map);
            expect(tailSideUsesMirroredTexture(-1)).toBe(true);
            expect(tailSideUsesMirroredTexture(1)).toBe(false);

            for (const fin of fins) {
              const sample = sampleTailFinUvOrientation(fin.mesh.geometry, fin.side);
              expect(sample.windingOutward, `${spec.airlineName} side=${fin.side} winding`).toBe(true);
              expect(sample.plusUDotNose).toBeGreaterThan(0.7);
              expect(sample.effectiveReadingDotCameraRight).toBeGreaterThan(0.7);
              if (fin.side === -1) {
                expect(sample.plusUDotCameraRight).toBeLessThan(-0.7);
              } else {
                expect(sample.plusUDotCameraRight).toBeGreaterThan(0.7);
              }
            }
          }
        }
      } finally {
        pool.dispose();
        restore();
      }
    },
    60_000,
  );
});
