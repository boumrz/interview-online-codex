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
    pointerPinch: /const nextZoom = scaleFactor \? (.*) : this\.state\.zoom\.value;/,
    pointerPan: /this\.translateCanvas\((\{\s*zoom: zoomState\.zoom,[\s\S]+?shouldCacheIgnoreZoom: true\s*\})\);/,
    pointerPanNames: ["state", "nextZoom", "zoomState", "deltaX", "deltaY"],
    gesturePinch: /"onGestureChange",[\s\S]+?nextZoom: ([^\n]+)/,
    pointerNames: ["getNormalizedZoom", "initialScale", "scaleFactor"],
    gestureNames: ["getNormalizedZoom", "initialScale", "event", "state"],
    stateForZoom: /var getStateForZoom = ([\s\S]+?);\n\n\/\/ components\/Tooltip.tsx/,
    nativeOutDisabled: /className: "zoom-out-button zoom-button"[\s\S]+?disabled:\s*([^\n]+),/,
    wheel: /"handleWheel", withBatchedUpdates\(\s*([\s\S]+?)\n    \)\);/,
    wheelNames: ["HTMLCanvasElement", "HTMLTextAreaElement", "HTMLIFrameElement", "KEYS", "isPanning", "ZOOM_STEP", "getStateForZoom", "getNormalizedZoom"],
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
    pointerPinch: /\.initialDistance,T=x\?([^;]+):this\.state\.zoom\.value;/,
    pointerPan: /this\.translateCanvas\((\{zoom:w\.zoom,scrollX:[^{}]+,shouldCacheIgnoreZoom:!0\})\)/,
    pointerPanNames: ["E", "T", "w", "h", "f"],
    gesturePinch: /"onGestureChange",[\s\S]+?nextZoom:([^}]+)\},n\)/,
    pointerNames: ["Ao", "r", "x"],
    gestureNames: ["Ao", "r", "t", "n"],
    stateForZoom: /var Qo=([\s\S]+?);import\{useEffect as j2\}/,
    nativeOutDisabled: /className:"zoom-out-button zoom-button"[\s\S]+?disabled:([^,]+),/,
    wheel: /"handleWheel",Fe\(([\s\S]+?)\)\);C\(this,"savePointer"/,
    wheelNames: ["HTMLCanvasElement", "HTMLTextAreaElement", "HTMLIFrameElement", "y", "ll", "Fn", "Qo", "Ao"],
  },
};

function expression(source, pattern) {
  const result = source.match(pattern);
  assert.ok(result, `Pinned vendor expression ${pattern} must be present`);
  return result[1];
}

function evaluate(source, names, values, receiver) {
  return new Function(...names, `return (${source})`).call(receiver, ...values);
}

for (const [build, contract] of Object.entries(builds)) {
  const chunk = loader(readFileSync(new URL(`${build}/${contract.chunk}`, sdk), "utf8"));
  const editor = loader(readFileSync(new URL(`${build}/index.js`, sdk), "utf8"));
  const constants = chunk.match(contract.constants);
  assert.ok(constants, `Pinned ${build} zoom limits and step must be present`);
  const [step, min, max] = constants.slice(1).map(Number);
  const normalize = evaluate(expression(chunk, contract.normalize), contract.normalizeNames, [clamp, round, min, max]);

  test(`${build} touch and Safari pinch stop at the local overview, while pinching in from below it stays smooth`, () => {
    const pointerPinch = (zoom, scale, floor) => evaluate(expression(editor, contract.pointerPinch), contract.pointerNames, [normalize, zoom, scale], {
      state: { interhubOverview: floor && { floor } },
    });
    const gesturePinch = (zoom, scale, floor) => evaluate(expression(editor, contract.gesturePinch), contract.gestureNames, [normalize, zoom, { scale }, {
      interhubOverview: floor && { floor },
    }]);
    for (const pinch of [pointerPinch, gesturePinch]) {
      assert.equal(pinch(.1, .8), .08);
      assert.equal(pinch(.1, .1), .05);
      assert.equal(pinch(.035, .5), .035);
      assert.equal(pinch(.035, 1.2), .042);
      assert.equal(pinch(10, 4), 30);
      assert.equal(pinch(.1, .1, .025), .025);
      assert.equal(pinch(.025, .5, .025), .025);
      assert.equal(pinch(.02, .5, .025), .02);
      assert.equal(pinch(.02, 1.2, .025), .024);
    }
  });

  test(`${build} modifier wheel scales smoothly to the local overview, while plain wheel pans`, () => {
    const Canvas = class {};
    const runWheel = new Function(...contract.wheelNames, `return (${expression(editor, contract.wheel)});`);
    const applyWheel = (zoom, deltaY, deltaMode = 0, modifier = { ctrlKey: true }, floor) => {
      const state = { zoom: { value: zoom }, scrollX: 4, scrollY: 8, height: 500, interhubOverview: floor && { floor } };
      const camera = { x: 95, y: 65 };
      const editor = {
        state, lastViewportPosition: camera,
        translateCanvas(update) { Object.assign(state, update(state)); },
        resetShouldCacheIgnoreZoomDebounced() {},
      };
      const stateForZoom = ({ viewportX, viewportY, nextZoom }) => {
        assert.deepEqual({ x: viewportX, y: viewportY }, camera);
        return { zoom: { value: nextZoom } };
      };
      runWheel.call(editor, Canvas, class {}, class {}, { CTRL_OR_CMD: "ctrlKey" }, false, step, stateForZoom, normalize)(
        { target: new Canvas(), deltaX: 0, deltaY, deltaMode, preventDefault() {}, ...modifier },
      );
      return state;
    };
    const firstStep = applyWheel(.1, 120).zoom.value;
    assert.ok(firstStep > .09 && firstStep < .1, `a fast wheel tick at 10% must stay above 9%, got ${firstStep}`);
    assert.ok(Math.abs(applyWheel(1, 120).zoom.value / 10 - firstStep) < 1e-6);
    assert.equal(applyWheel(.7, 2, 1).zoom.value, applyWheel(.7, 32).zoom.value);
    let zoom = .1;
    for (let tick = 0; tick < 100; tick++) zoom = applyWheel(zoom, 120, 0, { metaKey: true }).zoom.value;
    assert.equal(zoom, .05);
    for (let tick = 0; tick < 100; tick++) zoom = applyWheel(zoom, 120, 0, { metaKey: true }, .025).zoom.value;
    assert.equal(zoom, .025);
    assert.equal(applyWheel(.035, 120).zoom.value, .035);
    assert.ok(applyWheel(.035, -120).zoom.value > .035 && applyWheel(.035, -120).zoom.value < .05);
    assert.equal(applyWheel(30, -120).zoom.value, 30);
    const plain = applyWheel(.5, 20, 0, {});
    assert.equal(plain.zoom.value, .5);
    assert.equal(plain.scrollY, -32);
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
    const change = (name, zoom, floor) => evaluate(expression(editor, contract.action(name)), contract.actionNames, [normalize, step, {
      zoom: { value: zoom }, interhubOverview: floor && { floor },
    }]);
    assert.equal(Number(readout(.001)), .1);
    assert.equal(Number(readout(.03)), 3);
    assert.equal(Number(readout(.5)), 50);
    assert.equal(change("Out", .15), .1);
    assert.equal(change("Out", .1), .08);
    assert.equal(change("Out", .055), .05);
    assert.equal(change("Out", .05), .05);
    assert.equal(change("Out", .035), .035);
    assert.equal(change("In", .035), .04375);
    assert.equal(change("In", .08), .1);
    assert.equal(change("In", .1), .2);
    assert.equal(change("Out", .6), .5);
    assert.equal(change("Out", .03, .025), .025);
    assert.equal(change("Out", .01, .025), .01);
    const outDisabled = (zoom, floor) => evaluate(expression(editor, contract.nativeOutDisabled), [...contract.actionNames, "MIN_ZOOM", "Kd"], [
      normalize, step, { zoom: { value: zoom }, interhubOverview: floor && { floor } }, min, min,
    ]);
    assert.equal(outDisabled(.03, .025), false);
    assert.equal(outDisabled(.025, .025), true);
    assert.equal(outDisabled(.02, .025), true);
  });

  test(`${build} enters the centered overview once and preserves the camera anchor otherwise`, () => {
    const changeCamera = evaluate(expression(editor, contract.stateForZoom), [], []);
    const state = {
      offsetLeft: 10, offsetTop: 15, width: 300, height: 500,
      scrollX: 4, scrollY: 8, zoom: { value: .03 },
      interhubOverview: { floor: .025, centerX: 1000, centerY: 1500, bottomInset: 100 },
    };
    assert.deepEqual(changeCamera({ viewportX: 30, viewportY: 50, nextZoom: .025 }, state), {
      scrollX: 5000, scrollY: 6500, zoom: { value: .025 },
    });
    const anchor = (current, nextZoom) => changeCamera({ viewportX: 30, viewportY: 50, nextZoom }, {
      ...state, zoom: { value: current },
    });
    assert.deepEqual(anchor(.025, .025), { scrollX: 4, scrollY: 8, zoom: { value: .025 } });
    assert.deepEqual(anchor(.02, .02), { scrollX: 4, scrollY: 8, zoom: { value: .02 } });
    assert.notEqual(anchor(.035, .03).scrollX, 5000);

    const pinchPan = (current, nextZoom) => evaluate(expression(editor, contract.pointerPan), contract.pointerPanNames, [
      { ...state, zoom: { value: current } }, nextZoom, anchor(current, nextZoom), 3, -2,
    ]);
    assert.deepEqual(pinchPan(.03, .025), { scrollX: 5000, scrollY: 6500, zoom: { value: .025 }, shouldCacheIgnoreZoom: true });
    assert.deepEqual(pinchPan(.025, .025), { scrollX: 244, scrollY: -152, zoom: { value: .025 }, shouldCacheIgnoreZoom: true });
  });
}
