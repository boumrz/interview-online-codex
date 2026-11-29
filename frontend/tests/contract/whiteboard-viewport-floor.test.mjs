import assert from "node:assert/strict";
import { test } from "node:test";
import * as viewport from "../../src/features/room/whiteboard/whiteboardViewport.ts";

test("manual overview fits the same wide board on a phone while retaining 5% on desktop", () => {
  const bounds = [-6000, -3000, 6000, 3000];
  assert.equal(viewport.getManualWhiteboardZoomFloor(1440, 900, bounds), 0.05);
  assert.equal(viewport.getManualWhiteboardZoomFloor(390, 690, bounds), 0.03055);
});

test("the shorter viewport axis or longer content axis sets the scale with room for the margins", () => {
  const bounds = [0, 0, 9999, 9999];
  assert.equal(viewport.getManualWhiteboardZoomFloor(300, 900, bounds), 0.028202);
  assert.equal(viewport.getManualWhiteboardZoomFloor(900, 300, bounds), 0.028202);
});

test("empty, hidden, or point-only boards retain the default 5% manual floor", () => {
  const floor = viewport.getManualWhiteboardZoomFloor;
  assert.equal(floor(390, 690), 0.05);
  assert.equal(floor(0, 690, [0, 0, 12000, 6000]), 0.05);
  assert.equal(floor(390, 0, [0, 0, 12000, 6000]), 0.05);
  assert.equal(floor(390, 690, [100, -200, 100, -200]), 0.05);
});

test("a straight stroke can need extra overview and giant scenes stay within the native 0.1% range", () => {
  const floor = viewport.getManualWhiteboardZoomFloor;
  assert.equal(floor(390, 690, [0, 0, 12000, 0]), 0.03055);
  assert.equal(floor(390, 690, [0, 0, 0, 24000]), 0.027025);
  assert.equal(floor(390, 690, [0, 0, 1000000, 1000000]), 0.001);
});

test("zoom buttons reach the adaptive floor, preserve an existing deeper overview and keep normal steps", () => {
  const step = viewport.stepWhiteboardZoom;
  assert.equal(step(0.035, -1, 0.03), 0.03);
  assert.equal(step(0.03, -1, 0.03), 0.03);
  assert.equal(step(0.02, -1, 0.03), 0.02);
  assert.equal(step(0.02, 1, 0.03), 0.025);
  assert.equal(step(1, -1, 0.03), 0.9);
  assert.equal(step(1, 1, 0.03), 1.1);
  assert.equal(step(0.05, -1), 0.05);
  assert.equal(step(30, 1, 0.03), 30);
});
