import * as THREE from "three";
import { LiveryId, type LiverySpec } from "../../../plugins/sdk/rtl-sdr-airspace-livery";

export type LiveryTextureSet = {
  fuselageMap: THREE.CanvasTexture | null;
  fuselageRoughnessMap: THREE.CanvasTexture | null;
  fuselageMetalnessMap: THREE.CanvasTexture | null;
  fuselageEmissiveMap: THREE.CanvasTexture | null;
  /**
   * Port (−Z) tail face — horizontally mirrored albedo so titles read LTR from outside
   * (nose sits screen-left on that view). Same mesh UVs as starboard; do not use DoubleSide.
   */
  tailMapPort: THREE.CanvasTexture | null;
  /** Starboard (+Z) tail face — canonical orientation (leading edge = +U). */
  tailMapStarboard: THREE.CanvasTexture | null;
  /** Alias for the canonical (starboard) map. */
  tailMap: THREE.CanvasTexture | null;
  wingMap: THREE.CanvasTexture | null;
  fanBladeMap: THREE.CanvasTexture | null;
  propBlurMap: THREE.CanvasTexture | null;
  dispose(): void;
};

/**
 * Port (−Z) is viewed looking along +Z: nose (+X) falls on screen-left, so a canonical LTR
 * albedo reads backwards. That flank therefore samples a horizontally mirrored albedo.
 * Starboard (+Z) uses the canonical texture (nose on screen-right → LTR naturally).
 * Do not flip mesh UVs — that would reverse forward-facing emblems (kangaroo / koru / kris).
 */
export function tailSideUsesMirroredTexture(side: 1 | -1): boolean {
  return side === -1;
}

/**
 * Fuselage port flank paints titles with `scale(-1,1)` so cylindrical UVs read nose→tail
 * left-to-right from outside; starboard paints upright.
 */
export function fuselageFlankPaintsMirroredText(isStarboard: boolean): boolean {
  return !isStarboard;
}

function makeCanvas(w: number, h: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  return { canvas, ctx };
}

function makeTex(canvas: HTMLCanvasElement, srgb = true): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.anisotropy = 4;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Draw realistic airline fuselage side details onto a local upright coordinate frame:
 *   x in [0, W]: 0 = nose (+X on aircraft), W = tail (-X on aircraft)  [looking at left/port side]
 *   y in [-bandH/2, +bandH/2]: -bandH/2 = top crown, +bandH/2 = belly edge
 */
function paintFuselageFlank(
  ctx: CanvasRenderingContext2D,
  spec: LiverySpec,
  W: number,
  bandH: number,
  isStarboard: boolean,
): void {
  const lid = spec.id;
  // Coordinate system: lx in [0..W] where lx=0 is TAIL, lx=W is NOSE; ly=0 is centerline, ly<0 is UP (crown).
  // Looking from outside:
  //   - Starboard (+Z): nose (+X) is to the RIGHT -> text draws naturally at (lx, ly).
  //   - Port (-Z): nose (+X) is to the LEFT -> flip horizontally around lx=W/2 so text reads nose-to-tail left-to-right.
  const drawTextAt = (
    text: string,
    noseToTailFrac: number, // 0 = nose, 1 = tail
    ly: number,
    font: string,
    color: string,
    align: CanvasTextAlign = "left",
  ) => {
    const lx = (1 - noseToTailFrac) * W;
    ctx.save();
    ctx.translate(lx, ly);
    if (!isStarboard) {
      // On port flank the texture u-axis runs right-to-left on screen, so flip X to keep letters un-mirrored.
      ctx.scale(-1, 1);
    }
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.textBaseline = "middle";
    ctx.fillText(text, 0, 0);
    ctx.restore();
  };

  // Subtle brushed/panel sheen gradient from crown (top) to belly (bottom)
  const grad = ctx.createLinearGradient(0, -bandH * 0.55, 0, bandH * 0.55);
  grad.addColorStop(0, spec.fuselage);
  grad.addColorStop(0.56, spec.fuselage);
  grad.addColorStop(0.62, spec.belly);
  grad.addColorStop(1, spec.belly);
  ctx.fillStyle = grad;
  ctx.fillRect(0, -bandH * 0.55, W, bandH * 1.1);

  // Subtle metallic brushed longitudinal grain for Jetstar aluminum fuselage
  if (lid === LiveryId.Jetstar) {
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,0.08)";
    ctx.lineWidth = 1;
    for (let y = -bandH * 0.45; y <= bandH * 0.45; y += 3) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(W, y);
      ctx.stroke();
    }
    ctx.restore();
  }

  // Livery-specific sweeping tail wraps & cheatlines on fuselage
  if (lid === LiveryId.Qantas) {
    // Diagonal Qantas Red aft fuselage wrap with Marc Newson silver separating band
    ctx.fillStyle = "#e40000";
    ctx.beginPath();
    ctx.moveTo(0, -bandH * 0.55);
    ctx.lineTo(W * 0.27, -bandH * 0.55);
    ctx.lineTo(W * 0.14, bandH * 0.55);
    ctx.lineTo(0, bandH * 0.55);
    ctx.closePath();
    ctx.fill();

    // Metallic silver diagonal ribbon separating Qantas Red from white
    ctx.strokeStyle = "#c9d0d8";
    ctx.lineWidth = 11;
    ctx.beginPath();
    ctx.moveTo(W * 0.275, -bandH * 0.55);
    ctx.lineTo(W * 0.145, bandH * 0.55);
    ctx.stroke();

    // Forward italic bold QANTAS titles & Spirit of Australia subtitle
    drawTextAt("QANTAS", 0.34, -bandH * 0.17, "italic 800 32px 'Helvetica Neue', Arial, sans-serif", "#1b1f26", "center");
    drawTextAt("Spirit of Australia", 0.34, bandH * 0.08, "italic 600 13px 'Helvetica Neue', Arial, sans-serif", "#b80018", "center");
    // Small red kangaroo emblem near nose door
    ctx.fillStyle = "#e40000";
    ctx.beginPath();
    ctx.arc(W * 0.83, -bandH * 0.03, 7, 0, Math.PI * 2);
    ctx.fill();
  } else if (lid === LiveryId.VirginAustralia) {
    // Sweeping crimson aft tail transition + silver dynamic flourish
    ctx.fillStyle = "#d80b27";
    ctx.beginPath();
    ctx.moveTo(0, -bandH * 0.55);
    ctx.lineTo(W * 0.24, -bandH * 0.55);
    ctx.quadraticCurveTo(W * 0.18, 0, W * 0.09, bandH * 0.55);
    ctx.lineTo(0, bandH * 0.55);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = "#d5dbe3";
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.moveTo(W * 0.248, -bandH * 0.55);
    ctx.quadraticCurveTo(W * 0.188, 0, W * 0.098, bandH * 0.55);
    ctx.stroke();

    drawTextAt("virgin australia", 0.35, -bandH * 0.16, "600 26px 'Helvetica Neue', Arial, sans-serif", "#b60c24", "center");
  } else if (lid === LiveryId.Jetstar) {
    // A321neo style vibrant orange aft tail sweep + forward orange belly wingbox accent
    ctx.fillStyle = "#ff5100";
    ctx.beginPath();
    ctx.moveTo(0, -bandH * 0.55);
    ctx.lineTo(W * 0.25, -bandH * 0.55);
    ctx.lineTo(W * 0.16, bandH * 0.55);
    ctx.lineTo(0, bandH * 0.55);
    ctx.closePath();
    ctx.fill();

    // Bold Jetstar forward titles + signature orange 5-point star
    drawTextAt("Jetstar", 0.33, -bandH * 0.16, "800 30px 'Helvetica Neue', Arial, sans-serif", "#141820", "center");
    drawStar(ctx, W * (1 - 0.21), -bandH * 0.18, 12, 5, "#ff5100");
  } else if (lid === LiveryId.Rex) {
    // Royal navy blue + warm gold flowing fuselage cheatlines & aft diagonal wrap
    ctx.fillStyle = "#00338d";
    ctx.beginPath();
    ctx.moveTo(0, -bandH * 0.55);
    ctx.lineTo(W * 0.23, -bandH * 0.55);
    ctx.lineTo(W * 0.13, bandH * 0.55);
    ctx.lineTo(0, bandH * 0.55);
    ctx.closePath();
    ctx.fill();

    // Flowing gold & navy side cheatline
    ctx.fillStyle = "#00338d";
    ctx.fillRect(W * 0.12, bandH * 0.08, W * 0.72, 9);
    ctx.fillStyle = "#f2b705";
    ctx.fillRect(W * 0.14, bandH * 0.04, W * 0.68, 5);

    drawTextAt("rex.", 0.34, -bandH * 0.17, "900 34px 'Helvetica Neue', Arial, sans-serif", "#00338d", "center");
    drawTextAt("Regional Express", 0.62, -bandH * 0.15, "600 13px 'Helvetica Neue', Arial, sans-serif", "#1e3a6e", "center");
  } else if (lid === LiveryId.Singapore) {
    // Iconic deep navy + warm metallic gold full-length double cheatline
    ctx.fillStyle = "#0b2972";
    ctx.fillRect(0, bandH * 0.02, W * 0.92, 11);
    ctx.fillStyle = "#d4a43a";
    ctx.fillRect(0, -bandH * 0.03, W * 0.9, 5);
    ctx.fillRect(0, bandH * 0.1, W * 0.9, 3);
    drawTextAt("SINGAPORE AIRLINES", 0.39, -bandH * 0.19, "700 20px Georgia, serif", "#0b2972", "center");
  } else if (lid === LiveryId.AirNewZealand) {
    // Sweeping jet-black aft fuselage + silver fern diagonal wave
    ctx.fillStyle = "#111317";
    ctx.beginPath();
    ctx.moveTo(0, -bandH * 0.55);
    ctx.lineTo(W * 0.44, -bandH * 0.55);
    ctx.quadraticCurveTo(W * 0.32, 0, W * 0.24, bandH * 0.55);
    ctx.lineTo(0, bandH * 0.55);
    ctx.closePath();
    ctx.fill();

    // Crisp silver fern stem sweeping along the black aft body
    ctx.strokeStyle = "rgba(235,242,250,0.85)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(W * 0.04, bandH * 0.18);
    ctx.quadraticCurveTo(W * 0.22, -bandH * 0.05, W * 0.35, -bandH * 0.25);
    ctx.stroke();

    drawTextAt("AIR NEW ZEALAND", 0.33, -bandH * 0.18, "700 20px 'Helvetica Neue', Arial, sans-serif", "#141820", "center");
  } else if (lid === LiveryId.Emirates) {
    // Iconic gold Emirates forward title + crimson lower belly band
    ctx.fillStyle = "#d21034";
    ctx.fillRect(W * 0.12, bandH * 0.22, W * 0.74, bandH * 0.34);
    drawTextAt("Emirates", 0.35, -bandH * 0.18, "700 32px Georgia, serif", "#c59835", "center");
  } else if (lid === LiveryId.Qatar) {
    // Sleek silver-grey body with bold burgundy QATAR titles + diagonal tail transition
    ctx.fillStyle = "#5c0632";
    ctx.beginPath();
    ctx.moveTo(0, -bandH * 0.55);
    ctx.lineTo(W * 0.22, -bandH * 0.55);
    ctx.lineTo(W * 0.14, bandH * 0.55);
    ctx.lineTo(0, bandH * 0.55);
    ctx.closePath();
    ctx.fill();
    drawTextAt("QATAR", 0.34, -bandH * 0.17, "800 30px 'Helvetica Neue', Arial, sans-serif", "#5c0632", "center");
  } else if (lid === LiveryId.CathayPacific) {
    // Clean pearl white with teal forward brushwing bar & CATHAY PACIFIC titles
    ctx.fillStyle = "#006564";
    ctx.fillRect(0, -bandH * 0.55, W * 0.17, bandH * 1.1);
    ctx.fillStyle = "#006564";
    ctx.fillRect(W * 0.18, bandH * 0.08, W * 0.65, 5);
    drawTextAt("CATHAY PACIFIC", 0.36, -bandH * 0.18, "700 22px 'Helvetica Neue', Arial, sans-serif", "#005a59", "center");
  } else if (lid === LiveryId.AirAsia) {
    // Bold AirAsia red sweep
    ctx.fillStyle = "#e30613";
    ctx.beginPath();
    ctx.moveTo(0, -bandH * 0.55);
    ctx.lineTo(W * 0.32, -bandH * 0.55);
    ctx.lineTo(W * 0.18, bandH * 0.55);
    ctx.lineTo(0, bandH * 0.55);
    ctx.closePath();
    ctx.fill();
    drawTextAt("AirAsia", 0.33, -bandH * 0.16, "italic 800 32px 'Helvetica Neue', Arial, sans-serif", "#e30613", "center");
  } else {
    // Data-driven commercial / cargo / regional: cheatline + title from the livery table
    ctx.fillStyle = spec.cheatline;
    ctx.fillRect(W * 0.08, bandH * 0.04, W * 0.78, 7);
    ctx.fillStyle = spec.accent;
    ctx.fillRect(W * 0.08, -bandH * 0.01, W * 0.78, 3);
    // Soft aft colour wrap using tail colour
    ctx.fillStyle = spec.tail;
    ctx.globalAlpha = 0.92;
    ctx.beginPath();
    ctx.moveTo(0, -bandH * 0.55);
    ctx.lineTo(W * 0.2, -bandH * 0.55);
    ctx.lineTo(W * 0.12, bandH * 0.55);
    ctx.lineTo(0, bandH * 0.55);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1;
    const title = spec.titleText || "AIRLINE";
    const fontSize = title.length > 12 ? 18 : title.length > 8 ? 22 : 28;
    drawTextAt(
      title,
      0.36,
      -bandH * 0.17,
      `700 ${fontSize}px 'Helvetica Neue', Arial, sans-serif`,
      spec.cheatline,
      "center",
    );
    if (spec.subtitleText) {
      drawTextAt(
        spec.subtitleText,
        0.36,
        bandH * 0.06,
        "600 12px 'Helvetica Neue', Arial, sans-serif",
        spec.accent,
        "center",
      );
    }
  }

  // Subtle fuselage station panel lines (aircraft skin seams)
  ctx.strokeStyle = "rgba(40,55,75,0.12)";
  ctx.lineWidth = 1;
  for (let i = 1; i <= 14; i++) {
    const px = (i / 15) * W;
    ctx.beginPath();
    ctx.moveTo(px, -bandH * 0.5);
    ctx.lineTo(px, bandH * 0.5);
    ctx.stroke();
  }

  // Passenger doors (L1/R1 forward, L2/R2 aft) with metallic frames + safety outline
  const doorXs = [W * 0.78, W * 0.24];
  for (const dx of doorXs) {
    ctx.strokeStyle = "rgba(35,45,60,0.55)";
    ctx.lineWidth = 1.6;
    ctx.strokeRect(dx - 8, -bandH * 0.14, 16, bandH * 0.32);
    // Tiny door porthole window
    ctx.fillStyle = "#182436";
    ctx.fillRect(dx - 3, -bandH * 0.07, 6, 8);
  }

  // Overwing emergency exit outline
  ctx.strokeStyle = "rgba(180,35,35,0.45)";
  ctx.lineWidth = 1.2;
  ctx.strokeRect(W * 0.49, -bandH * 0.11, 14, bandH * 0.22);

  // Crisp oval passenger window row (nose-to-tail cabin)
  const winCount = lid === LiveryId.Rex ? 11 : 22;
  const winStart = W * 0.28;
  const winEnd = W * 0.73;
  for (let i = 0; i < winCount; i++) {
    const f = i / Math.max(1, winCount - 1);
    const wx = winStart + (winEnd - winStart) * f;
    // Outer window bezel
    ctx.fillStyle = "rgba(25,35,50,0.75)";
    ctx.beginPath();
    ctx.ellipse(wx, -bandH * 0.04, 4.4, 6.2, 0, 0, Math.PI * 2);
    ctx.fill();
    // Dark tinted glass pane with tiny upper specular catchlight
    ctx.fillStyle = "#162438";
    ctx.beginPath();
    ctx.ellipse(wx, -bandH * 0.04, 3.2, 4.8, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "rgba(180,220,255,0.35)";
    ctx.beginPath();
    ctx.ellipse(wx - 0.8, -bandH * 0.06, 1.2, 1.8, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  // Realistic angled 6-pane Boeing/Airbus cockpit windshield wrap near nose (lx ~ 0.86..0.93)
  ctx.fillStyle = "#0b192c";
  ctx.beginPath();
  ctx.moveTo(W * 0.935, -bandH * 0.16);
  ctx.lineTo(W * 0.895, -bandH * 0.21);
  ctx.lineTo(W * 0.845, -bandH * 0.16);
  ctx.lineTo(W * 0.848, -bandH * 0.04);
  ctx.lineTo(W * 0.932, -bandH * 0.05);
  ctx.closePath();
  ctx.fill();
  // Metallic cockpit window mullions (structural divider frames)
  ctx.strokeStyle = "#cfd8e3";
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(W * 0.902, -bandH * 0.2);
  ctx.lineTo(W * 0.905, -bandH * 0.04);
  ctx.moveTo(W * 0.872, -bandH * 0.185);
  ctx.lineTo(W * 0.875, -bandH * 0.04);
  ctx.stroke();

  // Subtle nose radome dielectric seam ring (lx ~ 0.945)
  ctx.strokeStyle = "rgba(40,55,70,0.45)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(W * 0.945, -bandH * 0.5);
  ctx.lineTo(W * 0.945, bandH * 0.5);
  ctx.stroke();
}

function drawStar(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  outerR: number,
  points: number,
  color: string,
): void {
  const innerR = outerR * 0.42;
  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  for (let i = 0; i < points * 2; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const a = (i * Math.PI) / points - Math.PI / 2;
    const px = cx + Math.cos(a) * r;
    const py = cy + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function buildFuselageTextures(spec: LiverySpec): {
  albedo: THREE.CanvasTexture | null;
  roughness: THREE.CanvasTexture | null;
  metalness: THREE.CanvasTexture | null;
  emissive: THREE.CanvasTexture | null;
} {
  const W = 1024;
  const H = 512;
  const alb = makeCanvas(W, H);
  const rgh = makeCanvas(512, 256);
  const met = makeCanvas(512, 256);
  const ems = makeCanvas(W, H);
  if (!alb || !rgh || !met || !ems) {
    return { albedo: null, roughness: null, metalness: null, emissive: null };
  }

  // Base fill
  alb.ctx.fillStyle = spec.fuselage;
  alb.ctx.fillRect(0, 0, W, H);

  // Belly strips at top (v=1 -> y=0) and bottom (v=0 -> y=H) of canvas
  alb.ctx.fillStyle = spec.belly;
  alb.ctx.fillRect(0, 0, W, H * 0.12);
  alb.ctx.fillRect(0, H * 0.88, W, H * 0.12);

  // Port flank centered at v = 0.25 -> canvasY = 0.75 * H (standard Y-up)
  alb.ctx.save();
  alb.ctx.translate(0, H * 0.75);
  paintFuselageFlank(alb.ctx, spec, W, H * 0.36, false);
  alb.ctx.restore();

  // Starboard flank centered at v = 0.75 -> canvasY = 0.25 * H (mirrored Y so crown is at v=0.5 / canvasY=0.5*H)
  alb.ctx.save();
  alb.ctx.translate(0, H * 0.25);
  alb.ctx.scale(1, -1);
  paintFuselageFlank(alb.ctx, spec, W, H * 0.36, true);
  alb.ctx.restore();

  // Crown paint strip (v = 0.5 -> canvasY = 0.5 * H)
  alb.ctx.fillStyle = spec.fuselage;
  alb.ctx.fillRect(W * 0.27, H * 0.44, W * 0.73, H * 0.12);

  // Roughness map (glossy clearcoat paint vs brushed metal vs ultra-glossy glass windows)
  const rVal = Math.round(spec.fuselageRoughness * 255);
  rgh.ctx.fillStyle = `rgb(${rVal},${rVal},${rVal})`;
  rgh.ctx.fillRect(0, 0, 512, 256);
  // Subtle panel variation
  rgh.ctx.strokeStyle = "rgba(180,180,180,0.22)";
  for (let i = 1; i <= 14; i++) {
    const x = (i / 15) * 512;
    rgh.ctx.beginPath();
    rgh.ctx.moveTo(x, 0);
    rgh.ctx.lineTo(x, 256);
    rgh.ctx.stroke();
  }
  // Matte dielectric nose radome tip
  rgh.ctx.fillStyle = "rgb(145,145,145)";
  rgh.ctx.fillRect(512 * 0.945, 0, 512 * 0.06, 256);

  // Metalness map (high metallic for Jetstar silver body & bare belly strips)
  const mVal = Math.round(spec.fuselageMetalness * 255);
  met.ctx.fillStyle = `rgb(${mVal},${mVal},${mVal})`;
  met.ctx.fillRect(0, 0, 512, 256);
  // Non-metallic dielectric nose radome
  met.ctx.fillStyle = "rgb(15,15,15)";
  met.ctx.fillRect(512 * 0.945, 0, 512 * 0.06, 256);

  // Emissive cabin window + cockpit warm night glow map
  ems.ctx.fillStyle = "#000000";
  ems.ctx.fillRect(0, 0, W, H);
  const winCount = spec.id === LiveryId.Rex ? 11 : 22;
  const winStart = W * 0.28;
  const winEnd = W * 0.73;
  const drawWindowGlow = (centerY: number, dirY: number) => {
    ems.ctx.fillStyle = "#ffe2a8";
    for (let i = 0; i < winCount; i++) {
      const f = i / Math.max(1, winCount - 1);
      const wx = winStart + (winEnd - winStart) * f;
      ems.ctx.beginPath();
      ems.ctx.ellipse(wx, centerY + dirY * (-H * 0.36 * 0.04), 3.3, 4.9, 0, 0, Math.PI * 2);
      ems.ctx.fill();
    }
    // Subtle instrument glow inside cockpit glass
    ems.ctx.fillStyle = "#3c7ea8";
    ems.ctx.fillRect(W * 0.86, centerY + dirY * (-H * 0.36 * 0.14), W * 0.06, 12);
  };
  drawWindowGlow(H * 0.75, 1);
  drawWindowGlow(H * 0.25, -1);

  return {
    albedo: makeTex(alb.canvas, true),
    roughness: makeTex(rgh.canvas, false),
    metalness: makeTex(met.canvas, false),
    emissive: makeTex(ems.canvas, true),
  };
}

/**
 * Paint vertical tail fin texture (512×512):
 *   x=0 is trailing edge (-X), x=W is leading edge (+X, forward)
 *   y=0 is tip, y=H is root (v increases root→tip in mesh UVs — canvas y is flipped at sample via vf).
 *
 * When `mirrorX` is true the finished canvas is flipped horizontally for the port face so
 * titles read correctly from outside without DoubleSide or flipped mesh UVs.
 */
function buildTailTexture(spec: LiverySpec, mirrorX = false): THREE.CanvasTexture | null {
  const S = 512;
  const res = makeCanvas(S, S);
  if (!res) return null;
  const { canvas, ctx } = res;
  const lid = spec.id;
  const emblem = spec.tailEmblem;

  // Tail base colour + subtle vertical lighting shading
  const bg = ctx.createLinearGradient(0, 0, S, S);
  bg.addColorStop(0, spec.tail);
  bg.addColorStop(1, spec.tail);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, S, S);

  if (lid === LiveryId.Qantas || lid === LiveryId.QantasFreight || emblem === "kangaroo") {
    // Iconic Qantas leaping white Flying Kangaroo silhouette on Qantas Red tail
    ctx.save();
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    // Tail sweep from lower-left sweeping dynamically up toward top-right (leaping forward!)
    ctx.moveTo(S * 0.08, S * 0.86);
    ctx.quadraticCurveTo(S * 0.28, S * 0.76, S * 0.44, S * 0.56);
    // Hind leg & back arch
    ctx.quadraticCurveTo(S * 0.55, S * 0.42, S * 0.72, S * 0.3);
    // Head & ears
    ctx.lineTo(S * 0.79, S * 0.21);
    ctx.lineTo(S * 0.83, S * 0.27);
    ctx.lineTo(S * 0.88, S * 0.31);
    ctx.lineTo(S * 0.78, S * 0.35);
    // Forepaws tucked forward
    ctx.quadraticCurveTo(S * 0.74, S * 0.45, S * 0.67, S * 0.52);
    // Lower chest & powerful leaping legs
    ctx.quadraticCurveTo(S * 0.56, S * 0.64, S * 0.52, S * 0.82);
    ctx.lineTo(S * 0.43, S * 0.86);
    ctx.quadraticCurveTo(S * 0.42, S * 0.72, S * 0.34, S * 0.74);
    ctx.quadraticCurveTo(S * 0.2, S * 0.82, S * 0.08, S * 0.86);
    ctx.closePath();
    ctx.fill();

    // Subtle Marc Newson silver highlight along kangaroo back
    ctx.strokeStyle = "#d6dde6";
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(S * 0.24, S * 0.75);
    ctx.quadraticCurveTo(S * 0.48, S * 0.55, S * 0.74, S * 0.32);
    ctx.stroke();

    // Metallic silver leading-edge root band
    ctx.strokeStyle = "#cfd6df";
    ctx.lineWidth = 22;
    ctx.beginPath();
    ctx.moveTo(S * 0.76, S * 0.98);
    ctx.lineTo(S * 0.99, S * 0.72);
    ctx.stroke();
    ctx.restore();
  } else if (lid === LiveryId.VirginAustralia) {
    // Sweeping dynamic silver/white swoosh + iconic italic Virgin script on crimson tail
    ctx.save();
    ctx.strokeStyle = "rgba(235,240,248,0.45)";
    ctx.lineWidth = 34;
    ctx.beginPath();
    ctx.moveTo(S * 0.06, S * 0.92);
    ctx.bezierCurveTo(S * 0.3, S * 0.68, S * 0.55, S * 0.44, S * 0.94, S * 0.14);
    ctx.stroke();

    ctx.translate(S * 0.5, S * 0.52);
    ctx.rotate(-0.34);
    ctx.fillStyle = "#ffffff";
    ctx.font = "italic 900 108px Georgia, serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("Virgin", 0, 0);
    ctx.restore();
  } else if (lid === LiveryId.Jetstar) {
    // Bold bright Jetstar orange tail with large crisp white/dark star & 'Jet' highlight
    ctx.save();
    drawStar(ctx, S * 0.54, S * 0.48, S * 0.28, 5, "#ffffff");
    drawStar(ctx, S * 0.54, S * 0.48, S * 0.19, 5, "#ff7d2a");
    ctx.fillStyle = "#181d24";
    ctx.font = "italic 900 72px 'Helvetica Neue', Arial, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("Jet", S * 0.38, S * 0.84);
    ctx.restore();
  } else if (lid === LiveryId.Rex) {
    // Royal navy tail with dynamic sweeping gold & coral-orange diagonal stripes
    ctx.save();
    ctx.fillStyle = "#f2b705";
    ctx.beginPath();
    ctx.moveTo(S * 0.1, S);
    ctx.lineTo(S * 0.42, S);
    ctx.lineTo(S * 0.95, S * 0.18);
    ctx.lineTo(S * 0.72, S * 0.18);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = "#e84a1c";
    ctx.beginPath();
    ctx.moveTo(S * 0.42, S);
    ctx.lineTo(S * 0.58, S);
    ctx.lineTo(S * 0.98, S * 0.36);
    ctx.lineTo(S * 0.86, S * 0.36);
    ctx.closePath();
    ctx.fill();

    // Crisp white speed chevron accent matching Rex's bilateral tail stripe without mirrored text
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.moveTo(S * 0.04, S);
    ctx.lineTo(S * 0.12, S);
    ctx.lineTo(S * 0.72, S * 0.18);
    ctx.lineTo(S * 0.65, S * 0.18);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  } else if (lid === LiveryId.Singapore) {
    // Deep navy tail with iconic golden Kris stylized bird emblem & gold trim
    ctx.save();
    ctx.fillStyle = "#d4a43a";
    ctx.fillRect(0, S * 0.88, S, 18);
    ctx.beginPath();
    ctx.moveTo(S * 0.22, S * 0.74);
    ctx.quadraticCurveTo(S * 0.38, S * 0.32, S * 0.78, S * 0.18);
    ctx.quadraticCurveTo(S * 0.64, S * 0.48, S * 0.84, S * 0.54);
    ctx.quadraticCurveTo(S * 0.52, S * 0.66, S * 0.22, S * 0.74);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  } else if (lid === LiveryId.AirNewZealand) {
    // Jet-black tail with crisp white Māori Koru spiral emblem
    ctx.save();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 30;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(S * 0.16, S * 0.88);
    ctx.bezierCurveTo(S * 0.24, S * 0.36, S * 0.78, S * 0.22, S * 0.76, S * 0.54);
    ctx.bezierCurveTo(S * 0.74, S * 0.72, S * 0.48, S * 0.74, S * 0.46, S * 0.56);
    ctx.bezierCurveTo(S * 0.45, S * 0.45, S * 0.6, S * 0.44, S * 0.6, S * 0.53);
    ctx.stroke();
    ctx.restore();
  } else if (lid === LiveryId.Emirates) {
    // Flowing 3D UAE flag ribbons (red vertical hoist + green / white / black waves)
    ctx.save();
    ctx.fillStyle = "#007a3d";
    ctx.fillRect(0, 0, S, S * 0.34);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, S * 0.34, S, S * 0.33);
    ctx.fillStyle = "#16191e";
    ctx.fillRect(0, S * 0.67, S, S * 0.33);
    // Vertical red stripe on leading hoist
    ctx.fillStyle = "#d21034";
    ctx.fillRect(S * 0.68, 0, S * 0.32, S);
    // Subtle wave fabric highlight
    const wave = ctx.createLinearGradient(0, 0, S, 0);
    wave.addColorStop(0, "rgba(0,0,0,0.18)");
    wave.addColorStop(0.35, "rgba(255,255,255,0.22)");
    wave.addColorStop(0.7, "rgba(0,0,0,0.12)");
    wave.addColorStop(1, "rgba(255,255,255,0.14)");
    ctx.fillStyle = wave;
    ctx.fillRect(0, 0, S, S);
    ctx.restore();
  } else if (lid === LiveryId.Qatar) {
    // Burgundy tail with sleek pearl-white Arabian Oryx silhouette
    ctx.save();
    ctx.fillStyle = "#e9edf2";
    ctx.beginPath();
    ctx.moveTo(S * 0.22, S * 0.92);
    ctx.quadraticCurveTo(S * 0.32, S * 0.52, S * 0.52, S * 0.38);
    ctx.lineTo(S * 0.78, S * 0.16);
    ctx.lineTo(S * 0.68, S * 0.44);
    ctx.lineTo(S * 0.85, S * 0.48);
    ctx.quadraticCurveTo(S * 0.62, S * 0.62, S * 0.58, S * 0.92);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  } else if (lid === LiveryId.CathayPacific) {
    // Jade green tail with sweeping white calligraphic Brushwing
    ctx.save();
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.moveTo(S * 0.18, S * 0.76);
    ctx.bezierCurveTo(S * 0.34, S * 0.54, S * 0.6, S * 0.38, S * 0.88, S * 0.24);
    ctx.bezierCurveTo(S * 0.66, S * 0.5, S * 0.54, S * 0.62, S * 0.42, S * 0.82);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  } else if (lid === LiveryId.AirAsia) {
    ctx.save();
    ctx.fillStyle = "#ffffff";
    ctx.font = "italic 900 100px 'Helvetica Neue', Arial, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(spec.tailText || "AirAsia", S * 0.5, S * 0.56);
    ctx.restore();
  } else if (emblem === "text") {
    ctx.save();
    ctx.fillStyle = "#ffffff";
    const label = spec.tailText || spec.titleText || "AIR";
    const size = label.length > 8 ? 64 : label.length > 4 ? 88 : 108;
    ctx.font = `italic 900 ${size}px 'Helvetica Neue', Arial, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.translate(S * 0.5, S * 0.5);
    ctx.rotate(-0.28);
    ctx.fillText(label, 0, 0);
    ctx.restore();
  } else if (emblem === "monogram") {
    ctx.save();
    ctx.fillStyle = "#ffffff";
    ctx.font = "900 140px 'Helvetica Neue', Arial, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(spec.tailText || "XX", S * 0.52, S * 0.48);
    ctx.fillStyle = spec.accent;
    ctx.fillRect(S * 0.18, S * 0.78, S * 0.64, 14);
    ctx.restore();
  } else if (emblem === "chevron") {
    ctx.save();
    ctx.fillStyle = spec.accent;
    ctx.beginPath();
    ctx.moveTo(S * 0.1, S);
    ctx.lineTo(S * 0.42, S);
    ctx.lineTo(S * 0.95, S * 0.18);
    ctx.lineTo(S * 0.72, S * 0.18);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.moveTo(S * 0.04, S);
    ctx.lineTo(S * 0.12, S);
    ctx.lineTo(S * 0.72, S * 0.18);
    ctx.lineTo(S * 0.65, S * 0.18);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  } else {
    // Crisp modern diagonal stripe + optional monogram for generic commercial traffic
    ctx.fillStyle = spec.accent;
    ctx.beginPath();
    ctx.moveTo(S * 0.12, S);
    ctx.lineTo(S * 0.44, S);
    ctx.lineTo(S * 0.9, S * 0.15);
    ctx.lineTo(S * 0.62, S * 0.15);
    ctx.closePath();
    ctx.fill();
    if (spec.tailText) {
      ctx.fillStyle = "#ffffff";
      ctx.font = "800 72px 'Helvetica Neue', Arial, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(spec.tailText, S * 0.48, S * 0.42);
    }
  }

  // Authentic vertical rudder hinge seam & control horn trim lines
  ctx.strokeStyle = "rgba(12,18,28,0.42)";
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(S * 0.24, 0);
  ctx.lineTo(S * 0.24, S);
  ctx.stroke();

  // Bare metallic anti-ice leading-edge strip along right edge (x ~ S)
  const le = ctx.createLinearGradient(S * 0.92, 0, S, 0);
  le.addColorStop(0, "rgba(210,220,232,0)");
  le.addColorStop(0.5, "rgba(225,232,240,0.75)");
  le.addColorStop(1, "rgba(240,245,250,0.95)");
  ctx.fillStyle = le;
  ctx.fillRect(S * 0.92, 0, S * 0.08, S);

  if (mirrorX) {
    const flipped = makeCanvas(S, S);
    if (flipped) {
      flipped.ctx.translate(S, 0);
      flipped.ctx.scale(-1, 1);
      flipped.ctx.drawImage(canvas, 0, 0);
      return makeTex(flipped.canvas, true);
    }
    // Fail closed: never hand the port flank an unflipped albedo (that reads as mirrored
    // glyphs from outside). Fall back to a GPU-side horizontal mirror of the same canvas.
    const tex = makeTex(canvas, true);
    tex.wrapS = THREE.RepeatWrapping;
    tex.repeat.x = -1;
    tex.offset.x = 1;
    tex.needsUpdate = true;
    return tex;
  }

  return makeTex(canvas, true);
}

/** Paint realistic metallic airliner upper/lower wing skin with leading-edge slats & walkways. */
function buildWingTexture(spec: LiverySpec): THREE.CanvasTexture | null {
  const S = 512;
  const res = makeCanvas(S, S);
  if (!res) return null;
  const { canvas, ctx } = res;

  // Aircraft light grey corogard wing surface
  ctx.fillStyle = "#d5dce4";
  ctx.fillRect(0, 0, S, S);

  // Darker center spar corogard panel
  ctx.fillStyle = "#bcc5d0";
  ctx.fillRect(S * 0.08, S * 0.22, S * 0.78, S * 0.44);

  // Polished bare aluminum anti-ice leading edge slats (top edge v -> y=0..65)
  const le = ctx.createLinearGradient(0, 0, 0, S * 0.14);
  le.addColorStop(0, "#eef3f8");
  le.addColorStop(0.6, "#cdd6e0");
  le.addColorStop(1, "#a6b1be");
  ctx.fillStyle = le;
  ctx.fillRect(0, 0, S, S * 0.14);

  // Trailing-edge flaps & ailerons seams
  ctx.strokeStyle = "rgba(30,42,58,0.45)";
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(0, S * 0.74);
  ctx.lineTo(S, S * 0.74);
  ctx.moveTo(0, S * 0.14);
  ctx.lineTo(S, S * 0.14);
  ctx.stroke();

  // Chordwise rib panel seams
  ctx.strokeStyle = "rgba(40,52,68,0.22)";
  ctx.lineWidth = 1.5;
  for (let i = 1; i < 10; i++) {
    const x = (i / 10) * S;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, S);
    ctx.stroke();
  }

  // Overwing emergency escape walkway outline near root (left side x = 0..0.38)
  ctx.strokeStyle = "#343b46";
  ctx.lineWidth = 4;
  ctx.strokeRect(S * 0.04, S * 0.24, S * 0.3, S * 0.42);
  ctx.strokeStyle = spec.accent;
  ctx.lineWidth = 2;
  ctx.strokeRect(S * 0.06, S * 0.26, S * 0.26, S * 0.38);

  return makeTex(canvas, true);
}

/** Realistic dark titanium wide-chord turbofan blades + white safety spinner spiral. */
function buildFanBladeTexture(): THREE.CanvasTexture | null {
  const S = 256;
  const res = makeCanvas(S, S);
  if (!res) return null;
  const { canvas, ctx } = res;
  const c = S * 0.5;

  ctx.fillStyle = "#0b0f16";
  ctx.fillRect(0, 0, S, S);

  const blades = 22;
  for (let i = 0; i < blades; i++) {
    const a = (i / blades) * Math.PI * 2;
    ctx.save();
    ctx.translate(c, c);
    ctx.rotate(a);
    const grad = ctx.createLinearGradient(0, -14, c * 0.92, 14);
    grad.addColorStop(0, "#1d2430");
    grad.addColorStop(0.55, "#4c5869");
    grad.addColorStop(0.92, "#9aa6b5");
    grad.addColorStop(1, "#262f3d");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(14, -4);
    ctx.quadraticCurveTo(c * 0.55, -14, c * 0.95, -5);
    ctx.lineTo(c * 0.95, 6);
    ctx.quadraticCurveTo(c * 0.55, 2, 14, 5);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // Dark metallic spinner hub + authentic white swirl safety spiral
  ctx.fillStyle = "#161c24";
  ctx.beginPath();
  ctx.arc(c, c, 28, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = "#f2f5f8";
  ctx.lineWidth = 4;
  ctx.beginPath();
  for (let t = 0; t < 3.6; t += 0.12) {
    const r = t * 6.5;
    const x = c + Math.cos(t * 2.1) * r;
    const y = c + Math.sin(t * 2.1) * r;
    if (t === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();

  return makeTex(canvas, true);
}

/** Realistic translucent spinning 4-blade turboprop blur disc with yellow tip warning band. */
function buildPropBlurTexture(): THREE.CanvasTexture | null {
  const S = 256;
  const res = makeCanvas(S, S);
  if (!res) return null;
  const { canvas, ctx } = res;
  const c = S * 0.5;
  ctx.clearRect(0, 0, S, S);

  // Subtle circular rotor wash haze
  const wash = ctx.createRadialGradient(c, c, 12, c, c, c * 0.96);
  wash.addColorStop(0, "rgba(30,40,55,0.42)");
  wash.addColorStop(0.75, "rgba(50,62,78,0.18)");
  wash.addColorStop(0.92, "rgba(245,205,40,0.48)");
  wash.addColorStop(0.97, "rgba(255,255,255,0.32)");
  wash.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = wash;
  ctx.beginPath();
  ctx.arc(c, c, c * 0.96, 0, Math.PI * 2);
  ctx.fill();

  // 4 motion-blurred propeller blade sweeps
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2;
    ctx.save();
    ctx.translate(c, c);
    ctx.rotate(a);
    const bladeGrad = ctx.createLinearGradient(0, -24, 0, 24);
    bladeGrad.addColorStop(0, "rgba(18,24,34,0)");
    bladeGrad.addColorStop(0.5, "rgba(18,24,34,0.52)");
    bladeGrad.addColorStop(1, "rgba(18,24,34,0)");
    ctx.fillStyle = bladeGrad;
    ctx.beginPath();
    ctx.moveTo(14, -6);
    ctx.lineTo(c * 0.94, -22);
    ctx.lineTo(c * 0.94, 22);
    ctx.lineTo(14, 6);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  return makeTex(canvas, true);
}

const textureCache = new Map<LiveryId, LiveryTextureSet>();
let sharedFanTex: THREE.CanvasTexture | null | undefined;
let sharedPropTex: THREE.CanvasTexture | null | undefined;

export function getLiveryTextures(spec: LiverySpec): LiveryTextureSet {
  const existing = textureCache.get(spec.id);
  if (existing) return existing;

  if (sharedFanTex === undefined) sharedFanTex = buildFanBladeTexture();
  if (sharedPropTex === undefined) sharedPropTex = buildPropBlurTexture();

  const fuse = buildFuselageTextures(spec);
  // Port needs the mirrored albedo; starboard keeps the canonical paint.
  const tailMapPort = buildTailTexture(spec, true);
  const tailMapStarboard = buildTailTexture(spec, false);
  const wingMap = buildWingTexture(spec);

  const set: LiveryTextureSet = {
    fuselageMap: fuse.albedo,
    fuselageRoughnessMap: fuse.roughness,
    fuselageMetalnessMap: fuse.metalness,
    fuselageEmissiveMap: fuse.emissive,
    tailMapPort,
    tailMapStarboard,
    tailMap: tailMapStarboard,
    wingMap,
    fanBladeMap: sharedFanTex,
    propBlurMap: sharedPropTex,
    dispose() {
      fuse.albedo?.dispose();
      fuse.roughness?.dispose();
      fuse.metalness?.dispose();
      fuse.emissive?.dispose();
      tailMapPort?.dispose();
      tailMapStarboard?.dispose();
      wingMap?.dispose();
    },
  };
  textureCache.set(spec.id, set);
  return set;
}

export function disposeAllLiveryTextures(): void {
  textureCache.forEach((t) => t.dispose());
  textureCache.clear();
  sharedFanTex?.dispose();
  sharedFanTex = undefined;
  sharedPropTex?.dispose();
  sharedPropTex = undefined;
}
