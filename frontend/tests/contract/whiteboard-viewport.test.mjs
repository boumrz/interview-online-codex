import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const loader = require("../../scripts/excalidraw-local-assets-loader.cjs");
const sdk = new URL("../../node_modules/@excalidraw/excalidraw/dist/", import.meta.url);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const round = (value, precision) => Number(value.toFixed(precision));
const roundDown = (value, step) => Math.floor(value / step) * step;

const builds = {
  dev: {
    chunk: "chunk-4FTI6OG3.js",
    constants: /var ZOOM_STEP = ([\d.]+);\nvar MIN_ZOOM = ([\d.]+);\nvar MAX_ZOOM = ([\d.]+);/,
    normalize: /var getNormalizedZoom = ((?:\(zoom\) => \{)[\s\S]+?\n\});/,
    normalizeNames: ["clamp", "round", "MIN_ZOOM", "MAX_ZOOM"],
    fit: /var zoomToFitBounds = ([\s\S]+?);\nvar zoomToFit =/,
    fitNames: ["clamp", "roundToStep", "MIN_ZOOM", "MAX_ZOOM", "ZOOM_STEP", "getNormalizedZoom", "centerScrollOn", "CaptureUpdateAction"],
    action: name => new RegExp(`var actionZoom${name} = register\\([\\s\\S]+?nextZoom: ([^\\n]+)`),
    readout: /className: "reset-zoom-button zoom-button"[\s\S]+?children: \[\s*([^\n]+),\s*"%"/,
    actionNames: ["getNormalizedZoom", "ZOOM_STEP", "appState"],
    inputPaths: [/getNormalizedZoom\(initialScale \* scaleFactor\)/, /getNormalizedZoom\(initialScale \* event\.scale\)/, /getNormalizedZoom\(newZoom\)/],
  },
  prod: {
    chunk: "chunk-K2UTITRG.js",
    constants: /var LE=100,DE=([\d.]+),Js=([\d.]+),Ys=([\d.]+),SE=300;/,
    normalize: /var Oa=(e=>se\(To\(e,6\),Js,Ys\)),Aa=/,
    normalizeNames: ["se", "To", "Js", "Ys"],
    fit: /\$y=([\s\S]+?),Fa=\(/,
    fitNames: ["ot", "Ph", "Kd", "Xd", "Fn", "Ao", "HE", "L"],
    action: name => new RegExp(`name:"zoom${name}"[\\s\\S]+?nextZoom:([\\s\\S]+?)},o\\)`),
    readout: /className:"reset-zoom-button zoom-button"[\s\S]+?children:\[([^\n]+?),"%"\]/,
    actionNames: ["Ao", "Fn", "o"],
    inputPaths: [/\.initialDistance,T=x\?Ao\(r\*x\)/, /nextZoom:Ao\(r\*t\.scale\)/, /nextZoom:Ao\(c\)\},m\),shouldCacheIgnoreZoom:!0/],
  },
};

function expression(source, pattern) {
  const result = source.match(pattern);
  assert.ok(result, `Pinned vendor expression ${pattern} must be present`);
  return result[1];
}

function evaluate(source, names, values) {
  return new Function(...names, `return (${source})`)(...values);
}

for (const [build, contract] of Object.entries(builds)) {
  const chunk = loader(readFileSync(new URL(`${build}/${contract.chunk}`, sdk), "utf8"));
  const editor = loader(readFileSync(new URL(`${build}/index.js`, sdk), "utf8"));
  const constants = chunk.match(contract.constants);
  assert.ok(constants, `Pinned ${build} zoom limits and step must be present`);
  const [step, min, max] = constants.slice(1).map(Number);
  const normalize = evaluate(expression(chunk, contract.normalize), contract.normalizeNames, [clamp, round, min, max]);

  test(`${build} wheel and pinch share the native zoom range below 10%`, () => {
    for (const inputPath of contract.inputPaths) assert.match(editor, inputPath);
    assert.equal(normalize(.035), .035);
    assert.equal(normalize(0), .001);
    assert.equal(normalize(31), 30);
  });

  test(`${build} fit preserves a fractional overview scale and the normal larger step`, () => {
    const fit = evaluate(expression(editor, contract.fit), contract.fitNames, [
      clamp, roundDown, min, max, step, normalize, () => ({ scrollX: 0, scrollY: 0 }), { EVENTUALLY: "eventually" },
    ]);
    const fitZoom = width => fit({ bounds: [0, 0, width, width], appState: { width: 360, height: 360 }, fitToViewport: true }).appState.zoom.value;
    assert.equal(fitZoom(9_000), .04);
    assert.equal(fitZoom(900_000), .001);
    assert.equal(fitZoom(2_500), .1);
  });

  test(`${build} desktop actions approach 10%, step below it and show fractions in the readout`, () => {
    const readout = zoom => evaluate(expression(editor, contract.readout), contract.actionNames, [normalize, step, { zoom: { value: zoom } }]);
    const change = (name, zoom) => evaluate(expression(editor, contract.action(name)), contract.actionNames, [normalize, step, { zoom: { value: zoom } }]);
    assert.equal(Number(readout(.001)), .1);
    assert.equal(Number(readout(.03)), 3);
    assert.equal(Number(readout(.5)), 50);
    assert.equal(change("Out", .15), .1);
    assert.equal(change("Out", .1), .08);
    assert.equal(change("In", .08), .1);
    assert.equal(change("In", .1), .2);
    assert.equal(change("Out", .6), .5);
  });
}
