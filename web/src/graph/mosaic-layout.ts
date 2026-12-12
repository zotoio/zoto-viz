import { remapSavedViewId } from "../core/saved-view-id";
import { VIZ_MAX_ACTIVE_TILES } from "../plugins/viz-tile-constants";
import type { HeroPos, MosaicSize } from "./scene";
import { mosaicTileViewId, mosaicViewKeys, uniqueMosaicViews } from "./mosaic-tile-id";

let viewPool: () => readonly string[] = () => [];
/** Views a duplicate pane may be refilled from (graph/mosaic.ts registers the catalog pane pool). */
export function setMosaicViewPool(fn: () => readonly string[]): void {
  viewPool = fn;
}
function poolNow(): readonly string[] {
  try { return viewPool(); } catch { return []; }
}

/** Horizontal = left/right. Vertical = top/bottom. */
export type MosaicDir = "h" | "v";

export type MosaicLeaf = { type: "leaf"; id: string };
export type MosaicSplit = {
  type: "split";
  dir: MosaicDir;
  ratio: number;
  a: MosaicNode;
  b: MosaicNode;
};
export type MosaicNode = MosaicLeaf | MosaicSplit;

export const RATIO_MIN = 0.12;
export const RATIO_MAX = 0.88;
/** Matches the old 2.2fr / 1fr hero split. */
export const HERO_RATIO = 2.2 / 3.2;

export function clampRatio(n: number): number {
  if (!Number.isFinite(n)) return 0.5;
  return Math.min(RATIO_MAX, Math.max(RATIO_MIN, n));
}

export function isLeaf(n: MosaicNode): n is MosaicLeaf {
  return n.type === "leaf";
}

export function leafIds(n: MosaicNode | null | undefined): string[] {
  if (!n) return [];
  if (n.type === "leaf") return [n.id];
  return [...leafIds(n.a), ...leafIds(n.b)];
}

export function cloneNode(n: MosaicNode): MosaicNode {
  if (n.type === "leaf") return { type: "leaf", id: n.id };
  return { type: "split", dir: n.dir, ratio: n.ratio, a: cloneNode(n.a), b: cloneNode(n.b) };
}

/** Structure + leaf ids, not ratios — resize must not look like a new wall. */
export function structureKey(n: MosaicNode | null | undefined): string {
  if (!n) return "";
  if (n.type === "leaf") return `L:${n.id}`;
  return `S:${n.dir}(${structureKey(n.a)}|${structureKey(n.b)})`;
}

export function parseMosaicNode(raw: unknown, depth = 0): MosaicNode | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || depth > 8) return null;
  const s = raw as Record<string, unknown>;
  if (s.type === "leaf" && typeof s.id === "string" && s.id.trim()) {
    return { type: "leaf", id: s.id.trim().slice(0, 80) };
  }
  if (s.type === "split" && (s.dir === "h" || s.dir === "v")) {
    const a = parseMosaicNode(s.a, depth + 1);
    const b = parseMosaicNode(s.b, depth + 1);
    if (!a || !b) return null;
    return { type: "split", dir: s.dir, ratio: clampRatio(Number(s.ratio)), a, b };
  }
  return null;
}

export function parseMosaicTiles(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const row of raw.slice(0, VIZ_MAX_ACTIVE_TILES)) {
    if (typeof row !== "string" || !row.trim()) continue;
    const id = mosaicTileViewId(remapSavedViewId(row.trim().slice(0, 96)));
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function rowTree(ids: string[]): MosaicNode {
  if (ids.length === 1) return { type: "leaf", id: ids[0]! };
  const mid = Math.ceil(ids.length / 2);
  return {
    type: "split",
    dir: "h",
    ratio: ids.length === 2 ? 0.5 : mid / ids.length,
    a: rowTree(ids.slice(0, mid)),
    b: rowTree(ids.slice(mid)),
  };
}

function stackRows(rows: MosaicNode[]): MosaicNode {
  if (rows.length === 1) return rows[0]!;
  const mid = Math.ceil(rows.length / 2);
  return {
    type: "split",
    dir: "v",
    ratio: rows.length === 2 ? 0.5 : mid / rows.length,
    a: stackRows(rows.slice(0, mid)),
    b: stackRows(rows.slice(mid)),
  };
}

/** Equal-ish CSS grid: `cols` across, remaining cells wrap. */
export function gridTree(ids: string[], cols: number): MosaicNode {
  if (!ids.length) return { type: "leaf", id: "" };
  const n = Math.max(1, Math.min(4, cols | 0));
  const rows: MosaicNode[] = [];
  for (let i = 0; i < ids.length; i += n) rows.push(rowTree(ids.slice(i, i + n)));
  return stackRows(rows);
}

function gridCols(count: number): number {
  if (count <= 2) return count || 1;
  if (count <= 4) return 2;
  if (count <= 6) return 3;
  return 4;
}

/** Center-hero leftover: 4→2+2, 6→4+2, 8→4+4 (same as the old wall). */
export function centerSplit(n: number): [number, number] {
  if (n <= 0) return [0, 0];
  if (n === 6) return [4, 2];
  if (n === 8 || n === 4) return [n / 2, n / 2];
  const left = Math.ceil(n / 2);
  return [left, n - left];
}

/** Which tile is the full-height hero pane for this split tree (not always leafIds()[0]). */
export function heroLeafId(tree: MosaicNode | null, hero: HeroPos): string {
  if (!tree || hero === "off") return "";
  if (tree.type === "leaf") return tree.id;
  if (hero === "left" && tree.dir === "h") {
    return tree.a.type === "leaf" ? tree.a.id : heroLeafId(tree.a, "off") || leafIds(tree.a)[0] || "";
  }
  if (hero === "right" && tree.dir === "h") {
    return tree.b.type === "leaf" ? tree.b.id : heroLeafId(tree.b, "off") || leafIds(tree.b).slice(-1)[0] || "";
  }
  if (hero === "center" && tree.dir === "h" && tree.b.type === "split" && tree.b.dir === "h") {
    const inner = tree.b;
    if (inner.a.type === "leaf") return inner.a.id;
  }
  const ids = leafIds(tree);
  return ids[Math.floor(ids.length / 2)] ?? ids[0] ?? "";
}

export function defaultTree(raw: string[], hero: HeroPos = "off"): MosaicNode | null {
  const ids = uniqueMosaicViews(raw, poolNow()).filter((x): x is string => !!x);
  if (!ids.length) return null;
  if (ids.length === 1 || hero === "off") return gridTree(ids, gridCols(ids.length));
  const heroId = ids[0]!;
  const rest = ids.slice(1);
  const heroLeaf: MosaicLeaf = { type: "leaf", id: heroId };
  if (!rest.length) return heroLeaf;
  if (hero === "left") {
    return { type: "split", dir: "h", ratio: HERO_RATIO, a: heroLeaf, b: gridTree(rest, rest.length > 3 ? 2 : 1) };
  }
  if (hero === "right") {
    return { type: "split", dir: "h", ratio: 1 - HERO_RATIO, a: gridTree(rest, rest.length > 3 ? 2 : 1), b: heroLeaf };
  }
  const [leftN] = centerSplit(rest.length);
  const left = rest.slice(0, leftN);
  const right = rest.slice(leftN);
  const leftNode = left.length ? gridTree(left, left.length > 2 ? 2 : 1) : null;
  const rightNode = right.length ? gridTree(right, right.length > 2 ? 2 : 1) : null;
  if (leftNode && rightNode) {
    return {
      type: "split",
      dir: "h",
      ratio: 1 / (1 + 2.2 + 1),
      a: leftNode,
      b: { type: "split", dir: "h", ratio: HERO_RATIO, a: heroLeaf, b: rightNode },
    };
  }
  if (leftNode) return { type: "split", dir: "h", ratio: 1 - HERO_RATIO, a: leftNode, b: heroLeaf };
  if (rightNode) return { type: "split", dir: "h", ratio: HERO_RATIO, a: heroLeaf, b: rightNode };
  return heroLeaf;
}

/** Neighbour swallows the closed leaf so the wall stays gapless. */
export function closeLeaf(n: MosaicNode, id: string): MosaicNode | null {
  if (n.type === "leaf") return n.id === id ? null : cloneNode(n);
  if (n.a.type === "leaf" && n.a.id === id) return cloneNode(n.b);
  if (n.b.type === "leaf" && n.b.id === id) return cloneNode(n.a);
  const a = closeLeaf(n.a, id);
  const b = closeLeaf(n.b, id);
  if (!a) return b;
  if (!b) return a;
  return { type: "split", dir: n.dir, ratio: n.ratio, a, b };
}

export function swapLeaves(n: MosaicNode, a: string, b: string): MosaicNode {
  if (a === b) return cloneNode(n);
  const walk = (node: MosaicNode): MosaicNode => {
    if (node.type === "leaf") {
      if (node.id === a) return { type: "leaf", id: b };
      if (node.id === b) return { type: "leaf", id: a };
      return { type: "leaf", id: node.id };
    }
    return { type: "split", dir: node.dir, ratio: node.ratio, a: walk(node.a), b: walk(node.b) };
  };
  return walk(n);
}

export function mapLeaves(n: MosaicNode, ids: string[]): MosaicNode {
  let i = 0;
  const walk = (node: MosaicNode): MosaicNode => {
    if (node.type === "leaf") return { type: "leaf", id: ids[i++] ?? node.id };
    return { type: "split", dir: node.dir, ratio: node.ratio, a: walk(node.a), b: walk(node.b) };
  };
  return walk(cloneNode(n));
}

/** Swap two tile slots (leaf ids). */
export function movePaneTileView(ids: string[], fromSlot: string, otherSlot: string): string[] {
  const i = ids.indexOf(fromSlot);
  const j = ids.indexOf(otherSlot);
  if (i < 0 || j < 0 || i === j) return ids;
  const next = ids.slice();
  next[i] = otherSlot;
  next[j] = fromSlot;
  return next;
}

/** Pane ids whose view changed between two tile lists (replacement or swap). */
export function mosaicPaneIdsWithViewChange(prev: string[], next: string[]): string[] {
  const out = new Set<string>();
  const prevSet = new Set(prev);
  const nextSet = new Set(next);
  for (const id of prev) if (!nextSet.has(id)) out.add(id);
  for (const id of next) if (!prevSet.has(id)) out.add(id);
  const n = Math.max(prev.length, next.length);
  for (let i = 0; i < n; i++) {
    if (prev[i] !== next[i]) {
      if (prev[i]) out.add(prev[i]);
      if (next[i]) out.add(next[i]);
    }
  }
  return [...out];
}

/**
 * Set one pane to a view id. A view already on another pane is never copied: the two panes swap,
 * so every view stays on at most one pane.
 */
export function placePaneTileView(ids: string[], fromSlot: string, viewId: string): string[] {
  const i = ids.indexOf(fromSlot);
  const want = mosaicTileViewId(viewId);
  if (i < 0 || !want) return ids;
  const next = ids.slice();
  const wantKeys = new Set(mosaicViewKeys(want));
  const j = ids.findIndex((id, k) => k !== i && mosaicViewKeys(id).some((key) => wantKeys.has(key)));
  next[i] = want;
  if (j >= 0 && !mosaicViewKeys(fromSlot).some((key) => wantKeys.has(key))) next[j] = mosaicTileViewId(fromSlot);
  return next;
}

/** Set one pane. A view already on another pane swaps with this one; nothing is duplicated. */
export function nextPaneTiles(ids: string[], fromSlot: string, viewId: string): string[] {
  if (!viewId || fromSlot === viewId) return ids;
  const out = placePaneTileView(ids, fromSlot, viewId);
  // Anything still repeated (e.g. a legacy wall) is normalised in the same step.
  const uniq = uniqueMosaicViews(out, poolNow());
  return uniq.every(Boolean) ? (uniq as string[]) : ids;
}

/** Slot id this pane will show after `nextPaneTiles` (catalog id, or `view!n` when duplicated). */
export function placedPaneSlot(ids: string[], fromSlot: string, viewId: string): string {
  const next = nextPaneTiles(ids, fromSlot, viewId);
  const i = ids.indexOf(fromSlot);
  if (i < 0) return viewId;
  return next[i] ?? viewId;
}

/** Settings drawer slot picker. Same independent place as the tile menu. */
export function nextPaneTilesForPicker(ids: string[], fromSlot: string, viewId: string): string[] {
  return nextPaneTiles(ids, fromSlot, viewId);
}

/**
 * Put `want` onto existing cells in order. Extra / missing ids keep the leftover leaves. The result
 * never shows a view twice: `!n` suffixes are dropped, a repeat is refilled from the view pool, and
 * a repeat with nothing left to show is closed.
 */
export function assignTiles(n: MosaicNode, want: string[], pool: readonly string[] = poolNow()): MosaicNode {
  const cur = leafIds(n);
  const clean = Array.isArray(want)
    ? want.slice(0, VIZ_MAX_ACTIVE_TILES).map((row) =>
      typeof row === "string" && row.trim() ? remapSavedViewId(row.trim().slice(0, 96)) : "")
    : [];
  const merged = cur.map((id, i) => clean[i] || id);
  const uniq = uniqueMosaicViews(merged, pool);
  const drop: string[] = [];
  const ids = uniq.map((id, i) => {
    if (id) return id;
    const tmp = `\u0000drop${i}`;
    drop.push(tmp);
    return tmp;
  });
  let tree: MosaicNode | null = mapLeaves(n, ids);
  for (const id of drop) tree = tree ? closeLeaf(tree, id) : null;
  return tree ?? { type: "leaf", id: ids.find((x) => !drop.includes(x)) ?? mosaicTileViewId(cur[0] ?? "") };
}

export function equalize(n: MosaicNode): MosaicNode {
  if (n.type === "leaf") return { type: "leaf", id: n.id };
  return { type: "split", dir: n.dir, ratio: 0.5, a: equalize(n.a), b: equalize(n.b) };
}

export function setRatio(n: MosaicNode, path: string, ratio: number): MosaicNode {
  if (n.type === "leaf" || !path) return n.type === "split" ? { ...n, ratio: clampRatio(ratio) } : cloneNode(n);
  const step = path[0];
  const rest = path.slice(1);
  if (step === "a") return { ...n, a: setRatio(n.a, rest, ratio), dir: n.dir, ratio: n.ratio, type: "split" };
  if (step === "b") return { ...n, b: setRatio(n.b, rest, ratio), dir: n.dir, ratio: n.ratio, type: "split" };
  return { ...n, ratio: clampRatio(ratio) };
}

export function presetCount(size: MosaicSize): number {
  if (size === "off") return 0;
  const n = Number(size);
  return Number.isFinite(n) ? n : 0;
}
