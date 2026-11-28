// Excalidraw 0.18.1 uses the same normalizer for touch, wheel, and the
// viewport actions. Keep its camera math and change the allowed overview.
module.exports = function extendViewport(source) {
  function replace(pattern, replacement) {
    if (source.match(pattern)?.length !== 1) {
      throw new Error("Pinned Excalidraw viewport changed; review the overview adapter");
    }
    source = source.replace(pattern, replacement);
  }

  if (source.includes("var getNormalizedZoom = (zoom) => {")) {
    replace(/var MIN_ZOOM = 0\.1;/g, "var MIN_ZOOM = 0.001;");
  } else if (source.includes("Js as aa,Ys as ba")) {
    replace(/var LE=100,DE=\.1,Js=\.1,Ys=30,SE=300;/g, "var LE=100,DE=.1,Js=.001,Ys=30,SE=300;");
  }

  if (!source.includes('"zoom-in-button zoom-button"')) return source;

  const dev = source.includes("var actionZoomIn = register");
  const zoom = dev ? "appState.zoom.value" : "o.zoom.value";
  const step = dev ? "ZOOM_STEP" : "Fn";
  const normalize = dev ? "getNormalizedZoom" : "Ao";
  const fit = dev ? "adjustedZoomValue" : "E";
  const roundFit = dev ? 'roundToStep(adjustedZoomValue, ZOOM_STEP, "floor")' : 'Ph(E,Fn,"floor")';

  // Retain native fit rounding in regular views. Rounding a fractional
  // overview by a full step would snap it to the minimum scale.
  replace(dev ? /roundToStep\(adjustedZoomValue, ZOOM_STEP, "floor"\)/g : /Ph\(E,Fn,"floor"\)/g,
    `${fit}<${step}?${fit}:${roundFit}`);

  // Regular steps stay the same, then shrink proportionally on the overview.
  replace(dev ? /getNormalizedZoom\(appState\.zoom\.value \+ ZOOM_STEP\)/g : /Ao\(o\.zoom\.value\+Fn\)/g,
    `${normalize}(${zoom}<${step}?Math.min(${step},${zoom}*1.25):${zoom}+${step})`);
  replace(dev ? /getNormalizedZoom\(appState\.zoom\.value - ZOOM_STEP\)/g : /Ao\(o\.zoom\.value-Fn\)/g,
    `${normalize}(${zoom}<=${step}?${zoom}*.8:Math.max(${step},${zoom}-${step}))`);
  replace(dev ? /\(appState\.zoom\.value \* 100\)\.toFixed\(0\)/g : /\(o\.zoom\.value\*100\)\.toFixed\(0\)/g,
    `Number((${zoom}*100).toFixed(${zoom}<${step}?2:0))`);
  return source;
};
