import { digest, readReport, writeNew } from "./archive.js";
import { fields, identifier, integer, order, rows } from "./catalogue.js";
import { direction, key, type Side } from "./edition.js";
import { jsonInput } from "./inputs.js";
import { collectLayers, layerCatalogue, resolveReferences, type Demand } from "./layers.js";

// A look-up sheet pairs body references with the two base maps.  It never
// invents a location: every demand is re-derived from the issued report and
// from the delivered layer receipts, so the sheet cannot claim a confirmation
// that the material behind it does not support.  The result is independent of
// how the layer files were split into scan blocks.

export interface LayerCheckInput {
  report: string;
  layers: string;
  sheet: string;
  width: number;
}

interface Assignment {
  article: string;
  revision: number;
  passage: string;
  from: number;
  to: number;
  place: string;
  side: Side;
  region?: string;
}

function assignment(value: unknown): Assignment {
  const row = fields(value, ["article", "revision", "passage", "from", "to", "place", "side", "region"],
    "layer assignment");
  const from = integer(row.from, "text lower bound");
  return { article: identifier(row.article, "article"), revision: integer(row.revision, "edition", 1),
    passage: identifier(row.passage, "passage"), from, to: integer(row.to, "text upper bound", from + 1),
    place: identifier(row.place, "map place"), side: direction(row.side, "map side"),
    ...(row.region === undefined ? {} : { region: identifier(row.region, "layer region") }) };
}

function referenceId(item: Assignment) {
  return [item.article, item.passage, item.from, item.to].join("/");
}

export async function layerCheck(input: LayerCheckInput) {
  const { checksum, report } = await readReport(input.report);
  const sheet = fields(await jsonInput(input.sheet), ["schema", "report", "assignments"], "layer sheet");
  if (sheet.schema !== "gazette-layers/1" || sheet.report !== checksum) {
    throw new Error("layer sheet refers to another report");
  }
  const entries = rows(sheet.assignments, 4096, assignment);
  if (!Array.isArray(report.maps)) throw new Error("report has no map catalogue");
  const maps: string[] = report.maps.map(item => identifier(item, "map"));
  const material = await collectLayers(input.layers, input.width);
  const declared = layerCatalogue(maps, material);
  const locations = new Map<string, Set<string>>();
  for (const article of report.articles) {
    for (const finding of article.outcomes) {
      const id = [article.article, finding.passage, finding.from, finding.to].join("/");
      const revisions = locations.get(id) ?? new Set<string>();
      revisions.add(article.article + "/" + article.revision);
      locations.set(id, revisions);
    }
  }
  const byReference = new Map<string, Assignment>();
  for (const item of entries) {
    const id = referenceId(item);
    const versions = locations.get(id);
    if (!versions) throw new Error("layer assignment names an absent citation");
    if (versions.size > 1) throw new Error("citation applies to more than one edition");
    if (!versions.has(item.article + "/" + item.revision)) throw new Error("layer assignment names another edition");
    if (byReference.has(id)) throw new Error("duplicate layer assignment");
    byReference.set(id, item);
  }
  const demands: Demand[] = [...byReference.values()].map(item => ({ place: item.place, side: item.side,
    ...(item.region === undefined ? {} : { region: item.region }) }));
  const references = resolveReferences(demands, declared, material);
  const findings = [...byReference].map(([id, item]) => {
    const finding = references.get([item.place, item.side, item.region ?? ""].join("\u0000"));
    if (!finding) throw new Error("layer assignment was not resolved");
    return { reference: id, article: item.article, revision: item.revision,
      place: item.place, side: item.side,
      ...(item.region === undefined ? {} : { region: item.region }),
      maps: finding.maps, confirmed: finding.confirmed, reason: finding.reason };
  }).sort((a, b) => order(a.reference, b.reference));
  const confirmed = findings.filter(row => row.confirmed).length;
  return { schema: "gazette-layer-check/1", report: checksum, maps: declared,
    findings, confirmed, pending: findings.length - confirmed };
}

export async function issueLayerCheck(input: LayerCheckInput, out: string) {
  const checked = await layerCheck(input);
  const document = { checksum: digest(checked), check: checked };
  await writeNew(out, document);
  return document;
}

export async function verifyLayerCheck(input: LayerCheckInput, saved: string) {
  const document = fields(await jsonInput(saved), ["checksum", "check"], "layer check archive");
  if (document.checksum !== digest(document.check)) throw new Error("invalid layer check archive");
  const observed = await layerCheck(input);
  if (digest(observed) !== document.checksum) throw new Error("layer check has changed");
  return { verified: true, checksum: document.checksum as string };
}
