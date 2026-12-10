import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFile, readFile } from "node:fs/promises";
import { issue, preview, readReport } from "../src/archive.js";
import { desk, splitReport } from "../src/copydesk.js";
import { issueLayerCheck, layerCheck, verifyLayerCheck } from "../src/layer-check.js";
import { traceLayer } from "../src/layer-trace.js";
import { layerReceipt, resolveReferences, type Demand } from "../src/layers.js";
import { checkPages } from "../src/page-proof.js";
import { catalogue, fixture, old } from "./fixture.js";

const atlas = (map: string, region: string, body: string, scope?: string) =>
  '<atlas map="' + map + '" region="' + region + '">'
  + (scope === undefined ? "" : '<scope sides="' + scope + '"/>') + body + "</atlas>";

const anchor = (place: string, side: string, x: number, y: number) =>
  '<anchor place="' + place + '" side="' + side + '" x="' + x + '" y="' + y + '"/>';

function receipts(...sources: { id: string; text: string }[]) {
  return sources.map(item => layerReceipt(item.id, Buffer.from(item.text), 7));
}

function demand(place: string, side: Demand["side"], region?: string): Demand {
  return { place, side, ...(region === undefined ? {} : { region }) };
}

test("the same location is only adopted jointly when both base maps confirm its side", () => {
  const twin = receipts(
    { id: "Old", text: atlas("OldMap", "Harbour", anchor("Mouth", "north", 4, 9), "north") },
    { id: "New", text: atlas("NewMap", "Harbour", anchor("Mouth", "north", 4, 9), "north") },
  );
  const both = resolveReferences([demand("Mouth", "north", "Harbour")], ["NewMap", "OldMap"], twin).get(
    "Mouth\u0000north\u0000Harbour")!;
  assert.equal(both.confirmed, true);
  assert.deepEqual(both.maps.map(row => [row.map, row.reason]), [
    ["NewMap", "confirmed"], ["OldMap", "confirmed"],
  ]);
  const asymmetric = receipts(
    { id: "Old", text: atlas("OldMap", "Harbour", anchor("Mouth", "north", 4, 9), "north") },
    { id: "New", text: atlas("NewMap", "Harbour", anchor("Mouth", "north", 4, 9), "south") },
  );
  const split = resolveReferences([demand("Mouth", "north", "Harbour")], ["NewMap", "OldMap"], asymmetric).get(
    "Mouth\u0000north\u0000Harbour")!;
  assert.equal(split.confirmed, false);
  assert.deepEqual(split.maps.map(row => [row.map, row.reason]), [
    ["NewMap", "side_uncovered"], ["OldMap", "confirmed"],
  ]);
});

test("a read block broken inside the scope note waits for the complete part", () => {
  const part = '<atlas map="OldMap" region="Harbour">' + anchor("Mouth", "north", 4, 9)
    + '<scope sides="nor';
  const pending = layerReceipt("Old", Buffer.from(part), 5);
  assert.match(pending.problem ?? "", /before tag close/);
  assert.deepEqual(pending.pending, [{ map: "OldMap", region: "Harbour", begin: 0, end: 37 }]);
  assert.deepEqual(pending.blocks, []);
  const complete = receipts(
    { id: "Old", text: atlas("OldMap", "Harbour", anchor("Mouth", "north", 4, 9), "north") },
    { id: "New", text: atlas("NewMap", "Harbour", anchor("Mouth", "north", 4, 9), "north") },
  );
  const incomplete = resolveReferences([demand("Mouth", "north", "Harbour")], ["NewMap", "OldMap"],
    [...complete.filter(row => row.source === "New"), pending]).get("Mouth\u0000north\u0000Harbour")!;
  assert.equal(incomplete.confirmed, false);
  assert.equal(incomplete.maps.find(row => row.map === "OldMap")?.reason, "incomplete");
});

test("an anchor for an adjacent region never stands in for this one", () => {
  const adjacent = receipts(
    { id: "OldScope", text: atlas("OldMap", "Harbour", "", "north") },
    { id: "OldAnchors", text: atlas("OldMap", "Quay", anchor("Mouth", "north", 4, 9), "north") },
    { id: "New", text: atlas("NewMap", "Harbour", anchor("Mouth", "north", 4, 9), "north") },
  );
  const finding = resolveReferences([demand("Mouth", "north", "Harbour")], ["NewMap", "OldMap"], adjacent)
    .get("Mouth\u0000north\u0000Harbour")!;
  assert.equal(finding.confirmed, false);
  assert.deepEqual(finding.maps.map(row => [row.map, row.reason]), [
    ["NewMap", "confirmed"], ["OldMap", "region_mismatch"],
  ]);
});

test("a scope note for a different base map leaves the other sheet without coverage", () => {
  const mismatch = receipts(
    { id: "Old", text: atlas("OldMap", "Harbour", anchor("Mouth", "north", 4, 9), "north") },
    { id: "New", text: atlas("NewMap", "Quay", anchor("Mouth", "north", 4, 9), "north") },
  );
  const finding = resolveReferences([demand("Mouth", "north", "Harbour")], ["NewMap", "OldMap"], mismatch)
    .get("Mouth\u0000north\u0000Harbour")!;
  assert.equal(finding.confirmed, false);
  assert.equal(finding.maps.find(row => row.map === "NewMap")?.reason, "no_scope");
});

test("two originals claiming different grid positions stay unconfirmed, not guessed", () => {
  const clash = receipts(
    { id: "AOld", text: atlas("OldMap", "Harbour", anchor("Mouth", "north", 3, 9), "north") },
    { id: "BOld", text: atlas("OldMap", "Harbour", anchor("Mouth", "north", 6, 9), "north") },
    { id: "New", text: atlas("NewMap", "Harbour", anchor("Mouth", "north", 3, 9), "north") },
  );
  const finding = resolveReferences([demand("Mouth", "north", "Harbour")], ["NewMap", "OldMap"], clash)
    .get("Mouth\u0000north\u0000Harbour")!;
  assert.equal(finding.confirmed, false);
  assert.equal(finding.maps.find(row => row.map === "OldMap")?.reason, "ambiguous");
});

test("proof of a map citation is checked against the original annotation, not the coordinate digits", async t => {
  const w = await fixture();
  t.after(w.close);
  const placed = '<cite passage="Lead" from="1" to="4" media="Primary" alternate="Spare"'
    + ' place="Mouth" side="north" region="Harbour" start="15" stop="25"/>';
  await writeFile(w.get("old.xml"), old.replace(/<cite [^>]*\/>/, placed));
  const layers = [
    { id: "OL", file: "old-atlas.xml" }, { id: "NL", file: "new-atlas.xml" },
  ];
  await w.json("layers.json", { layers });
  const oldAtlas = atlas("OldMap", "Harbour", anchor("Mouth", "north", 4, 9), "north");
  const newAtlas = atlas("NewMap", "Harbour", anchor("Mouth", "north", 4, 9), "north");
  await Promise.all([writeFile(w.get("old-atlas.xml"), oldAtlas), writeFile(w.get("new-atlas.xml"), newAtlas)]);
  const inputs = { ...w.inputs, layers: w.get("layers.json") };
  await w.json("catalogue.json", { ...catalogue, maps: ["NewMap", "OldMap"] });
  const report = w.get("edition.json");
  const envelope = await issue({ ...inputs, width: 3 }, 22, report);
  const issued = await readReport(report);
  const placedRow = splitReport(issued.report).placements[0];
  assert.equal(placedRow.reference?.confirmed, true);
  assert.equal((await desk(report)).placements.length, 1);
  const reader = { ...placedRow.reference!.maps.find(row => row.map === "OldMap")!.anchor! };
  const proof = {
    article: "Canal", revision: 1, passage: "Lead", from: 1, to: 4, page: 26, panel: "Side",
    medium: "Primary", checkedAt: 24,
    layer: { map: "OldMap", source: "OL", checksum: reader.checksum, mark: reader.mark, x: 4, y: 9 },
  };
  const packet = w.get("proofs.json");
  await w.json("proofs.json", { schema: "gazette-pages/1", book: catalogue.book,
    report: envelope.checksum, proofs: [proof] });
  const clean = await checkPages(report, packet, 25);
  assert.deepEqual(clean.audit.map(row => row.code), ["verified"]);
  // A proof that took a different sheet which happens to print the same grid
  // numbers must still be rejected.
  await w.json("proofs.json", { schema: "gazette-pages/1", book: catalogue.book,
    report: envelope.checksum, proofs: [{ ...proof,
      layer: { ...proof.layer, source: "NL", checksum: "9".repeat(64), mark: "8".repeat(64) } }] });
  const wrong = await checkPages(report, packet, 25);
  assert.deepEqual(wrong.audit.map(row => row.code), ["wrong_layer"]);
  await w.json("proofs.json", { schema: "gazette-pages/1", book: catalogue.book,
    report: envelope.checksum, proofs: [{ ...proof, layer: undefined as unknown }] });
  const absent = await checkPages(report, packet, 25);
  assert.deepEqual(absent.audit.map(row => row.code), ["missing_layer"]);
});

test("a map citation without joint coverage waits in the editing queue instead of being placed", async t => {
  const w = await fixture();
  t.after(w.close);
  const placed = '<cite passage="Lead" from="1" to="4" media="Primary" alternate="Spare"'
    + ' place="Mouth" side="north" region="Harbour" start="15" stop="25"/>';
  await writeFile(w.get("old.xml"), old.replace(/<cite [^>]*\/>/, placed));
  await w.json("catalogue.json", { ...catalogue, maps: ["NewMap", "OldMap"] });
  await w.json("layers.json", { layers: [{ id: "OL", file: "old-atlas.xml" }] });
  await writeFile(w.get("old-atlas.xml"), atlas("OldMap", "Harbour", anchor("Mouth", "north", 4, 9), "north"));
  const inputs = { ...w.inputs, layers: w.get("layers.json") };
  const out = w.get("edition.json");
  const envelope = await issue(inputs, 22, out);
  const work = await desk(out);
  assert.equal(work.placements.length, 0);
  assert.deepEqual(work.pending.map(row => row.reason), ["map_reference_unconfirmed"]);
  assert.deepEqual(work.totals, [{ reason: "map_reference_unconfirmed", count: 1, articles: ["Canal"] }]);
  const preview1 = await preview({ ...inputs, width: 1 }, 22);
  const preview9 = await preview({ ...inputs, width: 9 }, 22);
  assert.deepEqual(preview1.articles, preview9.articles);
  assert.deepEqual(preview1.layers, preview9.layers);
  assert.equal(preview1.layers[0].blocks[0].checksum, layerReceipt("OL",
    Buffer.from(atlas("OldMap", "Harbour", anchor("Mouth", "north", 4, 9), "north")), 9).blocks[0].checksum);
  const whole = await preview(inputs, 22);
  assert.equal(whole.articles[0].outcomes[0].reference?.confirmed, false);
  assert.equal(envelope.report.articles[0].outcomes[0].reference?.maps.length, 2);
});

async function mappedFixture() {
  const w = await fixture();
  const placed = '<cite passage="Lead" from="1" to="4" media="Primary" alternate="Spare"'
    + ' place="Mouth" side="north" region="Harbour" start="15" stop="25"/>';
  await writeFile(w.get("old.xml"), old.replace(/<cite [^>]*\/>/, placed));
  await w.json("catalogue.json", { ...catalogue, maps: ["NewMap", "OldMap"] });
  await w.json("layers.json", { layers: [{ id: "OL", file: "old-atlas.xml" },
    { id: "NL", file: "new-atlas.xml" }] });
  await Promise.all([
    writeFile(w.get("old-atlas.xml"), atlas("OldMap", "Harbour", anchor("Mouth", "north", 4, 9), "north")),
    writeFile(w.get("new-atlas.xml"), atlas("NewMap", "Harbour", anchor("Mouth", "north", 4, 9), "north")),
  ]);
  const out = w.get("edition.json");
  const envelope = await issue({ ...w.inputs, layers: w.get("layers.json") }, 22, out);
  const reference = "Canal/Lead/1/4";
  const sheet = w.get("sheet.json");
  await w.json("sheet.json", { schema: "gazette-layers/1", report: envelope.checksum,
    assignments: [{ article: "Canal", revision: 1, passage: "Lead", from: 1, to: 4,
      place: "Mouth", side: "north", region: "Harbour" }] });
  return { ...w, out, envelope, reference, sheet,
    input: { report: out, layers: w.get("layers.json"), sheet, width: 4096 } };
}

test("a layer check is re-computable at a different scan width and from the current sheet", async t => {
  const w = await mappedFixture();
  t.after(w.close);
  const first = await layerCheck(w.input);
  assert.equal(first.confirmed, 1);
  assert.deepEqual(first.maps, ["NewMap", "OldMap"]);
  assert.deepEqual(first.findings[0].maps.map(row => [row.map, row.status]), [
    ["NewMap", "confirmed"], ["OldMap", "confirmed"],
  ]);
  const rotated = await layerCheck({ ...w.input, width: 1 });
  assert.deepEqual(rotated, first);
  const saved = w.get("check.json");
  const issued = await issueLayerCheck(w.input, saved);
  assert.deepEqual(issued.check, first);
  assert.equal((await verifyLayerCheck({ ...w.input, width: 5 }, saved)).checksum, issued.checksum);
  await w.json("sheet.json", { ...JSON.parse(await readFile(w.sheet, "utf8")), assignments: [] });
  await assert.rejects(verifyLayerCheck(w.input, saved), /changed/);
});

test("the adopted annotation is traced through its original bytes, not through block splits", async t => {
  const w = await mappedFixture();
  t.after(w.close);
  const evidence = await traceLayer({ report: w.out, manifest: w.get("layers.json"), reference: w.reference });
  assert.equal(evidence.place, "Mouth");
  assert.equal(evidence.excerpts.length, 2);
  assert.deepEqual(evidence.excerpts.map(row => row.original).sort(),
    [anchor("Mouth", "north", 4, 9), anchor("Mouth", "north", 4, 9)]);
  assert.ok(evidence.excerpts.every(row => row.original === anchor("Mouth", "north", 4, 9)));
  await assert.rejects(traceLayer({ report: w.out, manifest: w.get("layers.json"),
    reference: "Canal/Lead/0/1" }), /absent/);
  await writeFile(w.get("old-atlas.xml"), atlas("OldMap", "Harbour",
    anchor("Mouth", "north", 4, 9).replace('x="4"', 'x="5"'), "north"));
  await assert.rejects(traceLayer({ report: w.out, manifest: w.get("layers.json"),
    reference: w.reference }), /changed/);
});

test("layer inventory rejects escaping or missing files without blocking other material", async t => {
  const w = await fixture();
  t.after(w.close);
  await w.json("layers.json", { layers: [{ id: "Escape", file: "../outside.xml" }] });
  await assert.rejects(preview({ ...w.inputs, layers: w.get("layers.json") }, 22), /invalid local layer/);
  await w.json("layers.json", { layers: [{ id: "Gone", file: "gone.xml" }] });
  await assert.rejects(preview({ ...w.inputs, layers: w.get("layers.json") }, 22), /ENOENT|no such file/);
  await w.json("layers.json", { layers: [{ id: "One", file: "a.xml" }, { id: "One", file: "b.xml" }] });
  await assert.rejects(preview({ ...w.inputs, layers: w.get("layers.json") }, 22), /unique layer/);
});

test("an unconfirmed side on either map keeps the pair from joint adoption", () => {
  const query = [
    { id: "OldNorth", text: atlas("OldMap", "Harbour", anchor("Mouth", "north", 4, 9), "north") },
    { id: "NewSouth", text: atlas("NewMap", "Harbour", anchor("Mouth", "south", 4, 9), "south") },
  ];
  const table = receipts(...query);
  const north = resolveReferences([demand("Mouth", "north", "Harbour")], ["NewMap", "OldMap"], table)
    .get("Mouth\u0000north\u0000Harbour")!;
  assert.equal(north.confirmed, false);
  assert.deepEqual(north.maps.map(row => [row.map, row.reason]), [
    ["NewMap", "side_uncovered"], ["OldMap", "confirmed"],
  ]);
  const south = resolveReferences([demand("Mouth", "south", "Harbour")], ["NewMap", "OldMap"], table)
    .get("Mouth\u0000south\u0000Harbour")!;
  assert.equal(south.confirmed, false);
  assert.deepEqual(south.maps.map(row => [row.map, row.reason]), [
    ["NewMap", "confirmed"], ["OldMap", "side_uncovered"],
  ]);
});
