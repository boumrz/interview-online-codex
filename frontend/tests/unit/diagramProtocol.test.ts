import assert from "node:assert/strict";
import test from "node:test";
import { createDiagramQueue, parseDiagramDocument, parseDiagramOperation, buildDiagramOrderPatch, diagramInsertOrderPatch, readDrawioChecksum } from "../../src/features/room/diagram/diagramProtocol.ts";

const diagramId = "7f8284e9-77f0-4e27-b3b7-3e0bea9f282c";
const operationId = "cc4eb4e9-fcc9-4975-8a24-4ea0394f8375";
const document = () => ({ diagramId, sequence: 2, xml: "<mxfile/>", canEdit: true, editor: "drawio", schemaVersion: 1, operations: [{ diagramId, operationId, sequence: 2, sessionId: "candidate", xml: "<mxfile/>", patch: { u: { page: {} } } }], requiresSnapshot: false });

test("accepts the current server document and its ordered operations", () => {
  const result = parseDiagramDocument(document());
  assert.equal(result.diagramId, diagramId);
  assert.equal(result.sequence, 2);
  assert.equal(result.operations[0]?.operationId, operationId);
});

test("rejects malformed server boundaries and unsupported formats", () => {
  for (const input of [null, [], {}, { ...document(), sequence: -1 }, { ...document(), sequence: 1.5 }, { ...document(), canEdit: "true" }, { ...document(), editor: "external" }, { ...document(), schemaVersion: 9 }, { ...document(), operations: [{ diagramId, operationId, sequence: 3, sessionId: "candidate", xml: "x" }] }, { ...document(), operations: [{ diagramId, operationId, sequence: 1, sessionId: "candidate", xml: "x" }, { diagramId, operationId, sequence: 1, sessionId: "candidate", xml: "x" }] }]) {
    assert.throws(() => parseDiagramDocument(input), /Некорректный/);
  }
});

test("rejects a receipt or recovery operation from a different diagram", () => {
  const foreign = { ...document().operations[0], diagramId: "another-diagram" };
  assert.throws(() => parseDiagramOperation(foreign, diagramId), /Некорректный/);
  assert.throws(() => parseDiagramDocument({ ...document(), operations: [foreign] }), /Некорректный/);
});

test("acknowledgement removes only the accepted head and preserves the next local edit", () => {
  const queue = createDiagramQueue();
  queue.enqueue({ operationId: "first", patch: { u: { first: {} } } });
  queue.enqueue({ operationId: "second", patch: { u: { second: {} } } });
  assert.equal(queue.acknowledge("late-or-foreign"), false);
  assert.equal(queue.nextBatch(() => "unused")?.operationId, "first");
  assert.equal(queue.acknowledge("first"), true);
  assert.equal(queue.nextBatch(() => "unused")?.operationId, "second");
  assert.equal(queue.size, 1);
});

test("duplicate local identity is retained once and revocation clears and fences the queue", () => {
  const queue = createDiagramQueue();
  const operation = { operationId: "same", patch: { u: { first: {} } } };
  queue.enqueue(operation); queue.enqueue(operation);
  assert.equal(queue.size, 1);
  assert.equal(queue.nextBatch(() => "unused")?.operationId, "same");
  queue.revoke();
  assert.equal(queue.nextBatch(() => "unused"), undefined);
  assert.equal(queue.acknowledge("same"), false);
  assert.equal(queue.enqueue(operation), false);
  assert.equal(queue.size, 0);
});

test("a definite rejection holds the draft until a correction and then batches a fresh attempt", () => {
  const queue = createDiagramQueue();
  const first = { operationId: "first", patch: { u: { first: {} } } };
  const correction = { operationId: "correction", patch: { u: { correction: {} } } };
  queue.enqueue(first);
  assert.deepEqual(queue.nextBatch(() => "unused"), { operationId: "first", changes: [first] });
  assert.equal(queue.reject("stale-operation"), false);
  assert.equal(queue.reject("first"), true);
  assert.deepEqual(queue.changes, [first]);
  assert.equal(queue.nextBatch(() => "unused"), undefined, "unchanged refused work does not loop");
  queue.enqueue(correction);
  const attempt = queue.nextBatch(() => "combined");
  assert.deepEqual(attempt, { operationId: "combined", changes: [first, correction] });
  const later = { operationId: "later", patch: { u: { later: {} } } };
  queue.enqueue(later);
  assert.equal(queue.nextBatch(() => "unused"), attempt, "an unconfirmed send remains immutable");
  assert.equal(queue.acknowledge("combined"), true);
  assert.deepEqual(queue.changes, [later]);
  assert.deepEqual(queue.nextBatch(() => "unused"), { operationId: "later", changes: [later] });
});

test("each explicit retry after a rejection gets a fresh identity and an unchanged rejection stays held", () => {
  const queue = createDiagramQueue();
  const draft = { operationId: "draft", patch: { u: { first: {} } } };
  queue.enqueue(draft);
  assert.equal(queue.nextBatch(() => "unused")?.operationId, "draft");
  assert.equal(queue.reject("draft"), true);
  queue.retry();
  assert.deepEqual(queue.nextBatch(() => "retry"), { operationId: "retry", changes: [draft] });
  assert.equal(queue.reject("retry"), true);
  assert.equal(queue.nextBatch(() => "unused"), undefined);
  assert.deepEqual(queue.changes, [draft]);
  queue.revoke();
  queue.retry();
  assert.equal(queue.nextBatch(() => "unused"), undefined);
  assert.equal(queue.size, 0);
});

test("canonical sibling order is expressed without dropping unknown pending local cells", () => {
  assert.deepEqual(buildDiagramOrderPatch([{ id: "stable-page", cells: [{ id: "0", parent: null }, { id: "1", parent: "0" }, { id: "client", parent: "1" }, { id: "db", parent: "1" }, { id: "nested", parent: "client" }] }]), { u: { "stable-page": { cells: { u: { "1": { parent: "0", previous: "" }, client: { parent: "1", previous: "" }, db: { parent: "1", previous: "client" }, nested: { parent: "client", previous: "" } } } } } });
});

test("document supplied IDs cannot change the prototype of canonical order records", () => {
  const result = buildDiagramOrderPatch([{ id: "__proto__", cells: [{ id: "__proto__", parent: "layer" }] }]);
  const encoded = JSON.stringify(result);
  assert.ok(encoded.includes('"__proto__"'), "unusual IDs remain an own serialized field");
  assert.deepEqual(JSON.parse(encoded), { u: JSON.parse('{"__proto__":{"cells":{"u":{"__proto__":{"parent":"layer","previous":""}}}}}') });
});

test("accepts a compacted duplicate receipt without treating it as an empty document", () => {
  const receipt = parseDiagramOperation({ diagramId, operationId, sequence: 1, sessionId: "candidate", xml: null }, diagramId);
  assert.equal(receipt.xml, null);
  assert.equal(receipt.operationId, operationId);
  assert.throws(() => parseDiagramDocument({ ...document(), operations: [receipt] }), /Некорректный/);
  const omittedXml = parseDiagramOperation({ diagramId, operationId, sequence: 1, sessionId: "candidate" }, diagramId);
  assert.equal(omittedXml.xml, null);
});

test("normalizes actual native signed integer checksums including zero", () => {
  for (const checksum of [277012328, -1161370145, 0]) assert.equal(readDrawioChecksum(checksum), String(checksum));
  assert.equal(readDrawioChecksum("-1161370145"), "-1161370145");
  for (const invalid of [null, undefined, false, NaN, Infinity, 1.25, {}, ""]) assert.throws(() => readDrawioChecksum(invalid), /согласованность/);
});


test("reads contiguous diagram operations and empty permission refreshes without XML", () => {
  const patch = { u: { "room-diagram": { cells: { r: ["deleted"] } } } };
  const operation = { diagramId, sequence: 2, operationId, sessionId: "peer", patch };
  const { xml: ignored, ...metadata } = document();
  assert.equal(typeof ignored, "string");
  const delta = parseDiagramDocument({ ...metadata, sequence: 2, operations: [operation], requiresSnapshot: false });
  assert.equal(delta.xml, null);
  assert.deepEqual(delta.operations[0]?.patch, patch);
  assert.equal(parseDiagramDocument({ ...metadata, operations: [], requiresSnapshot: false }).xml, null);
  assert.throws(() => parseDiagramDocument({ ...metadata, operations: [], requiresSnapshot: true }), /Некорректный/);
  assert.throws(() => parseDiagramDocument({ ...metadata, sequence: 2, operations: [{ ...operation, patch: undefined }], requiresSnapshot: false }), /Некорректный/);
});


test("replays native insert placement for local cells already present during a rebase", () => {
  const patch = { u: { "room-diagram": { cells: { i: [
    { id: "new", parent: "1", previous: "anchor", vertex: 1 },
    { id: "first-child", parent: "new", vertex: 1 },
  ] } } } };
  assert.deepEqual(diagramInsertOrderPatch(patch), { u: { "room-diagram": { cells: { u: {
    new: { parent: "1", previous: "anchor" }, "first-child": { parent: "new", previous: "" },
  } } } } });
  assert.equal(diagramInsertOrderPatch({ u: { "room-diagram": { cells: { r: ["gone"] } } } }), undefined);
});
