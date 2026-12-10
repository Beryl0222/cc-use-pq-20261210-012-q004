import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fields, identifier, order, rows } from "./catalogue.js";
import { direction, key, minute, type Side } from "./edition.js";
import { jsonInput } from "./inputs.js";
import { Markup, type Mark, type Position } from "./markup.js";
import { sha } from "./receipts.js";

// Two base maps (an old picture book and a newer exhibition) are composited
// from a shared grid.  Cross-reference material arrives in parts: one part
// carries the scope (which base map and region were examined, and on which
// sides), another carries the recognisable anchor points for that region.  An
// anchor may stand behind a location only when a scope for the very same base
// map and the very same region examined its side.  Adjacent regions or a
// different base map never substitute for one another, and nothing may be
// borrowed from a part that has not finished arriving.

const maxLayerBytes = 8 * 1024 * 1024;
const maxLayersInFile = 64;
const maxAnchorsOnLayer = 4096;

export interface LayerAnchor extends Position {
  readonly place: string;
  readonly side: Side;
  readonly x: number;
  readonly y: number;
}

export interface LayerBlock extends Position {
  readonly map: string;
  readonly region: string;
  readonly sides: Side[];
  readonly anchors: LayerAnchor[];
}

export interface AtlasOpening {
  readonly map: string;
  readonly region: string;
  readonly begin: number;
  readonly end: number;
}

export interface AnchorReceipt extends LayerAnchor {
  /** digest of the exact original annotation bytes behind this anchor */
  readonly mark: string;
}

export interface LayerBlockReceipt extends Position {
  readonly map: string;
  readonly region: string;
  readonly sides: Side[];
  readonly anchors: AnchorReceipt[];
  readonly source: string;
  /** digest of the whole original atlas block, opening tag to closing tag */
  readonly checksum: string;
  readonly marks: readonly string[];
}

export interface LayerReceipt {
  readonly source: string;
  readonly checksum: string;
  readonly bytes: number;
  readonly blocks: LayerBlockReceipt[];
  /** atlases whose opening tag arrived but whose closing tag did not (yet) */
  readonly pending: AtlasOpening[];
  readonly problem?: string;
}

function sides(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw new Error("missing layer scope");
  const parts = value.split(",");
  if (parts.length > 4) throw new Error("too many layer sides");
  const seen = new Set<Side>();
  for (const part of parts) {
    const side = direction(part.trim(), "layer side");
    if (seen.has(side)) throw new Error("duplicate layer side");
    seen.add(side);
  }
  return [...seen].sort(order);
}

export class LayerReader {
  private current?: { map: string; region: string; begin: number; sides: Side[]; anchors: LayerAnchor[] };
  private closed = false;
  private readonly tokens: Markup;

  constructor(
    private readonly emit: (block: LayerBlock) => void,
    private readonly opened?: (atlas: AtlasOpening) => void,
  ) {
    this.tokens = new Markup(mark => this.process(mark));
  }

  private attributes(mark: Extract<Mark, { attributes: unknown }>, allowed: string[]) {
    for (const field of Object.keys(mark.attributes)) {
      if (!allowed.includes(field)) throw new Error("unknown " + mark.name + " attribute " + field);
    }
  }

  private process(mark: Mark) {
    if (mark.kind === "text") {
      if (mark.text.trim()) throw new Error("text outside a layer atlas");
      return;
    }
    if (mark.kind === "close") {
      if (mark.name !== "atlas" || !this.current) throw new Error("unexpected closing tag " + mark.name);
      const block: LayerBlock = { ...this.current, end: mark.end };
      if (!block.sides.length && !block.anchors.length) throw new Error("empty layer atlas");
      this.current = undefined;
      this.emit(block);
      return;
    }
    if (mark.name === "atlas" && mark.kind === "open") {
      if (this.current) throw new Error("nested layer atlas");
      this.attributes(mark, ["map", "region"]);
      const block = { map: key(mark.attributes.map, "layer map"),
        region: key(mark.attributes.region, "layer region"), begin: mark.begin,
        sides: [] as Side[], anchors: [] as LayerAnchor[] };
      this.current = block;
      this.opened?.({ map: block.map, region: block.region, begin: mark.begin, end: mark.end });
      return;
    }
    if (!this.current) throw new Error("layer detail outside an atlas");
    if (mark.name === "scope" && mark.kind === "self") {
      this.attributes(mark, ["sides"]);
      const present = new Set(this.current.sides);
      for (const side of sides(mark.attributes.sides)) {
        if (present.has(side)) throw new Error("duplicate layer side");
        present.add(side);
      }
      this.current.sides = [...present].sort(order);
      return;
    }
    if (mark.name === "anchor" && mark.kind === "self") {
      if (this.current.anchors.length >= maxAnchorsOnLayer) throw new Error("too many layer anchors");
      this.attributes(mark, ["place", "side", "x", "y"]);
      this.current.anchors.push({
        place: key(mark.attributes.place, "anchor place"),
        side: direction(mark.attributes.side, "anchor side"),
        x: minute(mark.attributes.x, "anchor column"),
        y: minute(mark.attributes.y, "anchor row"),
        begin: mark.begin, end: mark.end,
      });
      return;
    }
    throw new Error("unexpected layer tag " + mark.name);
  }

  push(chunk: Uint8Array) {
    if (this.closed) throw new Error("layer reader is closed");
    this.tokens.push(chunk);
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    this.tokens.finish();
    if (this.current) throw new Error("layer atlas was not closed");
  }
}

function receiptBlock(block: LayerBlock, input: Buffer, source: string): LayerBlockReceipt {
  const anchors = block.anchors.map(anchor => ({ ...anchor,
    mark: sha(input.subarray(anchor.begin, anchor.end)) }));
  return { ...block, source, checksum: sha(input.subarray(block.begin, block.end)), anchors,
    marks: anchors.map(anchor => anchor.mark) };
}

/** Parse one delivered layer file at any scan width; spans stay byte-exact. */
export function layerReceipt(source: string, input: Buffer, width: number): LayerReceipt {
  if (!Number.isSafeInteger(width) || width < 1 || width > 1024 * 1024) throw new Error("invalid chunk width");
  const base = { source, checksum: sha(input), bytes: input.length };
  const blocks: LayerBlock[] = [];
  const pending: AtlasOpening[] = [];
  const reader = new LayerReader(block => {
    if (blocks.length >= maxLayersInFile) throw new Error("too many layer atlases");
    blocks.push(block);
  }, item => pending.push(item));
  try {
    for (const offset of Array.from({ length: Math.ceil(input.length / width) },
      (_, index) => index * width)) {
      reader.push(input.subarray(offset, Math.min(offset + width, input.length)));
    }
    reader.finish();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    // Complete atlases delivered before a broken or unfinished part stay
    // usable; only the part that did not close is left pending.
    return { ...base, problem: error.message,
      pending: pending.filter(item => !blocks.some(block => block.begin === item.begin)),
      blocks: blocks.map(block => receiptBlock(block, input, source)) };
  }
  return { ...base, pending: [], blocks: blocks.map(block => receiptBlock(block, input, source)) };
}

async function layerFiles(manifest: string, embedded: boolean) {
  const root = await realpath(dirname(manifest));
  const value = fields(await jsonInput(manifest, 128 * 1024),
    embedded ? ["sources", "layers"] : ["layers"], "layer inventory");
  const declared = value.layers;
  if (declared === undefined && embedded) return new Map<string, string>();
  const entries = rows(declared, 48, item => {
    const row = fields(item, ["id", "file"], "layer");
    const file = row.file;
    if (typeof file !== "string" || isAbsolute(file) || file.includes("\0") ||
        file.split(/[\\/]/).some(part => !part || part === "." || part === "..")) {
      throw new Error("invalid local layer path");
    }
    return { id: identifier(row.id, "layer identity"), file };
  }).sort((a, b) => order(a.id, b.id));
  if (entries.length === 0 || new Set(entries.map(row => row.id)).size !== entries.length) {
    throw new Error("layer inventory needs unique layer identities");
  }
  const result = new Map<string, string>();
  for (const row of entries) {
    const actual = await realpath(resolve(root, row.file));
    const local = relative(root, actual);
    if (!local || isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) {
      throw new Error("layer is outside intake directory");
    }
    result.set(row.id, actual);
  }
  return result;
}

async function stableLayer(path: string, remaining: number) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maxLayerBytes)) throw new Error("expected bounded regular layer");
    if (before.size > BigInt(remaining)) throw new Error("aggregate layer budget exceeded");
    const size = Number(before.size);
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const part = await handle.read(bytes, offset, size - offset, offset);
      if (!part.bytesRead) throw new Error("layer changed during read");
      offset += part.bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("layer changed during read");
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function collectLayers(manifest: string, width: number, embedded = false) {
  if (!Number.isSafeInteger(width) || width < 1 || width > 1024 * 1024) throw new Error("invalid chunk width");
  const files = await layerFiles(manifest, embedded);
  if (!files.size) return [];
  let remaining = 32 * 1024 * 1024;
  const receipts: LayerReceipt[] = [];
  for (const [id, path] of files) {
    const bytes = await stableLayer(path, remaining);
    remaining -= bytes.length;
    receipts.push(layerReceipt(id, bytes, width));
  }
  return receipts;
}

export interface Demand {
  place: string;
  side: Side;
  region?: string;
}

export type MapReason = "confirmed" | "no_layer_material" | "no_scope" |
  "side_uncovered" | "no_anchor" | "region_mismatch" | "incomplete" | "ambiguous";

export interface AnchorEvidence extends Position {
  map: string;
  region: string;
  x: number;
  y: number;
  source: string;
  /** digest of the whole atlas block that carries this annotation */
  checksum: string;
  /** digest of the original annotation bytes themselves */
  mark: string;
  blockBegin: number;
  blockEnd: number;
}

export interface MapFinding {
  map: string;
  status: "confirmed" | "unconfirmed";
  reason: MapReason;
  anchor?: AnchorEvidence;
}

export interface ReferenceFinding {
  place: string;
  side: Side;
  region?: string;
  maps: MapFinding[];
  confirmed: boolean;
  reason: "confirmed" | "unconfirmed";
}

interface ScopeRecord {
  map: string;
  region: string;
  sides: Side[];
}

interface Index {
  scopes: Map<string, ScopeRecord>;
  anchors: (AnchorEvidence & { side: Side; place: string })[];
  pending: Map<string, Set<string>>;
  maps: Set<string>;
}

function scopeKey(map: string, region: string) {
  return map + "\u0000" + region;
}

export function referenceKey(value: Demand) {
  return value.place + "\u0000" + value.side + "\u0000" + (value.region ?? "");
}

function index(receipts: readonly LayerReceipt[]): Index {
  const scopes = new Map<string, ScopeRecord>();
  const anchors: Index["anchors"] = [];
  const pending = new Map<string, Set<string>>();
  const maps = new Set<string>();
  for (const receipt of receipts) {
    for (const item of receipt.pending) {
      maps.add(item.map);
      const sources = pending.get(scopeKey(item.map, item.region)) ?? new Set<string>();
      sources.add(receipt.source);
      pending.set(scopeKey(item.map, item.region), sources);
    }
    for (const block of receipt.blocks) {
      maps.add(block.map);
      if (block.sides.length) {
        const id = scopeKey(block.map, block.region);
        const record = scopes.get(id) ?? { map: block.map, region: block.region, sides: [] };
        record.sides = [...new Set([...record.sides, ...block.sides])].sort(order);
        scopes.set(id, record);
      }
      for (const anchor of block.anchors) {
        anchors.push({ map: block.map, region: block.region, place: anchor.place,
          side: anchor.side, x: anchor.x, y: anchor.y, begin: anchor.begin, end: anchor.end,
          source: receipt.source, checksum: block.checksum, mark: anchor.mark,
          blockBegin: block.begin, blockEnd: block.end });
      }
    }
  }
  return { scopes, anchors, pending, maps };
}

function usable(table: Index, anchor: Index["anchors"][number]) {
  const scope = table.scopes.get(scopeKey(anchor.map, anchor.region));
  return !!scope && scope.sides.includes(anchor.side);
}

function choose(rows: Index["anchors"]) {
  return rows.slice().sort((a, b) => order(a.source, b.source) || order(a.checksum, b.checksum)
    || a.begin - b.begin || a.x - b.x || a.y - b.y)[0];
}

function evidence(anchor: Index["anchors"][number]): AnchorEvidence {
  return { map: anchor.map, region: anchor.region, x: anchor.x, y: anchor.y, begin: anchor.begin,
    end: anchor.end, source: anchor.source, checksum: anchor.checksum, mark: anchor.mark,
    blockBegin: anchor.blockBegin, blockEnd: anchor.blockEnd };
}

function locate(table: Index, map: string, demand: Demand): MapFinding {
  const scopes = [...table.scopes.values()].filter(row => row.map === map
    && (demand.region === undefined || row.region === demand.region));
  const pending = [...table.pending].some(([id]) => {
    const split = id.indexOf("\u0000");
    return id.slice(0, split) === map && (demand.region === undefined || id.slice(split + 1) === demand.region);
  });
  if (pending) return { map, status: "unconfirmed", reason: "incomplete" };
  const sameMap = table.anchors.filter(row => row.map === map && row.place === demand.place
    && row.side === demand.side);
  const backed = sameMap.filter(row => usable(table, row)
    && (demand.region === undefined || row.region === demand.region));
  if (backed.length) {
    const distinct = new Map(backed.map(row => [row.region + "/" + row.x + "/" + row.y, row]));
    if (distinct.size > 1) return { map, status: "unconfirmed", reason: "ambiguous" };
    return { map, status: "confirmed", reason: "confirmed", anchor: evidence(choose(backed)) };
  }
  if (!table.maps.has(map)) return { map, status: "unconfirmed", reason: "no_layer_material" };
  if (!scopes.length) return { map, status: "unconfirmed", reason: "no_scope" };
  if (!scopes.some(row => row.sides.includes(demand.side))) {
    return { map, status: "unconfirmed", reason: "side_uncovered" };
  }
  if (sameMap.length) {
    // An anchor names this place and side, but no scope for its own region
    // examined that side: it belongs to an adjacent region and cannot stand
    // behind this location.
    return { map, status: "unconfirmed", reason: "region_mismatch" };
  }
  return { map, status: "unconfirmed", reason: "no_anchor" };
}

export function resolveReferences(demands: readonly Demand[], maps: readonly string[],
  receipts: readonly LayerReceipt[]) {
  const unique = [...new Map(demands.map(item => [referenceKey(item), item])).entries()]
    .sort(([a], [b]) => order(a, b));
  const table = index(receipts);
  const result = new Map<string, ReferenceFinding>();
  for (const [key, demand] of unique) {
    const findings: MapFinding[] = maps.map(map => locate(table, map, demand));
    // Both maps must stand behind the location from within their confirmed
    // coverage before either may be adopted for the joint grid.
    const confirmed = maps.length >= 2 && findings.every(row => row.status === "confirmed");
    result.set(key, { place: demand.place, side: demand.side,
      ...(demand.region === undefined ? {} : { region: demand.region }), maps: findings,
      confirmed, reason: confirmed ? "confirmed" : "unconfirmed" });
  }
  return result;
}

/** The catalogue may name the two base maps; otherwise discovered maps are used. */
export function layerCatalogue(declared: readonly string[], receipts: readonly LayerReceipt[]) {
  if (declared.length) return [...declared].sort(order);
  return [...new Set(receipts.flatMap(row => [...row.blocks.map(block => block.map),
    ...row.pending.map(item => item.map)]))].sort(order);
}

export function layerSummary(receipts: readonly LayerReceipt[]) {
  return receipts.map(row => ({
    source: row.source, checksum: row.checksum, bytes: row.bytes,
    ...(row.problem === undefined ? {} : { problem: row.problem }),
    pending: row.pending.map(item => ({ map: item.map, region: item.region,
      begin: item.begin, end: item.end })),
    blocks: row.blocks.map(block => ({
      map: block.map, region: block.region, sides: block.sides, begin: block.begin, end: block.end,
      checksum: block.checksum, marks: block.marks,
      anchors: block.anchors.map(anchor => ({ place: anchor.place, side: anchor.side,
        x: anchor.x, y: anchor.y, begin: anchor.begin, end: anchor.end, mark: anchor.mark })),
    })),
  }));
}

/** Identity of the delivered layer material, independent of scan width. */
export function layerDigest(receipts: readonly LayerReceipt[]) {
  return sha(JSON.stringify(layerSummary(receipts)));
}
