import { readReport } from "./archive.js";
import { fields, identifier } from "./catalogue.js";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { jsonInput, readBounded } from "./inputs.js";
import { sha } from "./receipts.js";

// Re-read the delivered layer files and reproduce the exact original
// annotation bytes behind each adopted anchor.  The digest must match the one
// recorded at signoff no matter how the scanner split the file into blocks.

export interface LayerTraceInput {
  report: string;
  manifest: string;
  reference: string;
}

async function inventory(manifest: string) {
  const root = await realpath(dirname(manifest));
  const value = fields(await jsonInput(manifest, 128 * 1024), ["layers"], "layer inventory");
  const entries = (value.layers as unknown[]).map(item => {
    const row = fields(item, ["id", "file"], "layer");
    if (typeof row.file !== "string" || isAbsolute(row.file) || row.file.includes("\0") ||
        row.file.split(/[\\/]/).some(part => !part || part === "." || part === "..")) {
      throw new Error("invalid local layer path");
    }
    return { id: identifier(row.id, "layer identity"), file: row.file };
  });
  const map = new Map<string, string>();
  for (const row of entries) {
    const actual = await realpath(resolve(root, row.file));
    const local = relative(root, actual);
    if (!local || isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) {
      throw new Error("layer is outside intake directory");
    }
    map.set(row.id, actual);
  }
  return map;
}

export async function traceLayer(input: LayerTraceInput) {
  const { checksum, report } = await readReport(input.report);
  const [article, passage, from, to] = input.reference.split("/");
  const finding = report.articles.flatMap(article => article.outcomes.map(outcome => ({ article, outcome })))
    .find(item => item.article.article === article && item.outcome.passage === passage
      && String(item.outcome.from) === from && String(item.outcome.to) === to);
  if (!finding) throw new Error("reference is absent from report");
  const reference = finding.outcome.reference;
  if (!reference?.confirmed) throw new Error("reference has no joint location");
  const files = await inventory(input.manifest);
  if (files.size === 0) throw new Error("layer inventory is empty");
  const recorded = report.layers as unknown as { source: string; checksum: string;
    blocks: { map: string; begin: number; end: number; checksum: string }[] }[];
  const excerpts = [];
  for (const map of reference.maps) {
    const anchor = map.anchor!;
    const path = files.get(anchor.source);
    const source = recorded.find(row => row.source === anchor.source);
    if (!path || !source) throw new Error("adopted layer source is absent");
    const bytes = await readBounded(path, 8 * 1024 * 1024);
    if (sha(bytes) !== source.checksum) throw new Error("layer source changed");
    const span = bytes.subarray(anchor.begin, anchor.end);
    if (sha(span) !== anchor.mark) throw new Error("adopted annotation changed");
    const block = source.blocks.find(row => row.begin === anchor.blockBegin && row.end === anchor.blockEnd);
    if (!block || sha(bytes.subarray(anchor.blockBegin, anchor.blockEnd)) !== block.checksum) {
      throw new Error("adopted atlas block changed");
    }
    excerpts.push({ map: map.map, source: anchor.source, begin: anchor.begin, end: anchor.end,
      mark: anchor.mark, block: block.checksum, x: anchor.x, y: anchor.y,
      original: span.toString("utf-8") });
  }
  return { checksum, reference: input.reference, place: reference.place, side: reference.side,
    ...(reference.region === undefined ? {} : { region: reference.region }), excerpts };
}
