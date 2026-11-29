// Excalidraw 0.18.1 uses the same normalizer for manual zoom and Fit. Give the
// overview its full range while limiting direct input at the point of use.
const MANUAL_MIN_ZOOM = 0.05;
const WHEEL_MAX_DELTA = 48;
const WHEEL_ZOOM_SENSITIVITY = 700;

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
  const actionState = dev ? "appState" : "o";
  const manualFloor = state => `(${state}.interhubOverview?.floor??${MANUAL_MIN_ZOOM})`;
  // An explicit Fit can already be below the manual limit. Use the initial
  // scale as the floor for that input so outward movement never jumps in.
  const manualZoom = (state, start, target) => `${normalize}(Math.max(Math.min(${start},${manualFloor(state)}),${target}))`;
  const fit = dev ? "adjustedZoomValue" : "E";
  const roundFit = dev ? 'roundToStep(adjustedZoomValue, ZOOM_STEP, "floor")' : 'Ph(E,Fn,"floor")';

  // Retain native fit rounding in regular views. Rounding a fractional
  // overview by a full step would snap it to the minimum scale.
  replace(dev ? /roundToStep\(adjustedZoomValue, ZOOM_STEP, "floor"\)/g : /Ph\(E,Fn,"floor"\)/g,
    `${fit}<${step}?${fit}:${roundFit}`);

  // Regular steps stay the same, then shrink proportionally on the overview.
  replace(dev ? /getNormalizedZoom\(appState\.zoom\.value \+ ZOOM_STEP\)/g : /Ao\(o\.zoom\.value\+Fn\)/g,
    manualZoom(actionState, zoom, `${zoom}<${step}?Math.min(${step},${zoom}*1.25):${zoom}+${step}`));
  replace(dev ? /getNormalizedZoom\(appState\.zoom\.value - ZOOM_STEP\)/g : /Ao\(o\.zoom\.value-Fn\)/g,
    manualZoom(actionState, zoom, `${zoom}<=${step}?${zoom}*.8:Math.max(${step},${zoom}-${step})`));
  replace(dev ? /disabled: appState\.zoom\.value <= MIN_ZOOM,/g : /disabled:o\.zoom\.value<=Kd,/g,
    `disabled:${zoom}<=${manualFloor(actionState)},`);
  replace(dev ? /\(appState\.zoom\.value \* 100\)\.toFixed\(0\)/g : /\(o\.zoom\.value\*100\)\.toFixed\(0\)/g,
    `Number((${zoom}*100).toFixed(${zoom}<${step}?2:0))`);

  // Keep the normal cursor anchor until the last zoom-out step. Entering the
  // overview centers the full drawing without trapping later panning there.
  const enteringOverview = (state, next) => `${state}.zoom.value>${next}&&${state}.interhubOverview?.floor===${next}`;
  const centeredViewport = (state, next) => `if(${enteringOverview(state, next)}){const {centerX,centerY,bottomInset}=${state}.interhubOverview;return{scrollX:${state}.width/2/${next}-centerX,scrollY:(${state}.height-bottomInset)/2/${next}-centerY,zoom:{value:${next}}};}`;
  replace(dev ? /\}, appState\) => \{\n  const appLayerX = viewportX - appState\.offsetLeft;/g
    : /var Qo=\(\{viewportX:e,viewportY:o,nextZoom:t\},r\)=>\{let n=e-r\.offsetLeft,/g,
  dev ? `}, appState) => {\n  ${centeredViewport("appState", "nextZoom")}\n  const appLayerX = viewportX - appState.offsetLeft;`
    : `var Qo=({viewportX:e,viewportY:o,nextZoom:t},r)=>{${centeredViewport("r", "t")}let n=e-r.offsetLeft,`);

  const pinchStart = dev ? "initialScale" : "r";
  const pointerRatio = dev ? "scaleFactor" : "x";
  const safariRatio = dev ? "event.scale" : "t.scale";
  replace(dev ? /getNormalizedZoom\(initialScale \* scaleFactor\)/g : /Ao\(r\*x\)(?=:this\.state\.zoom\.value)/g,
    manualZoom("this.state", pinchStart, `${pinchStart}*${pointerRatio}`));
  replace(dev ? /getNormalizedZoom\(initialScale \* event\.scale\)/g : /Ao\(r\*t\.scale\)/g,
    manualZoom(dev ? "state" : "n", pinchStart, `${pinchStart}*${safariRatio}`));
  // The touch handler normally adds the two-finger translation after zooming.
  // Only skip its translation on the single frame that centers the overview.
  replace(dev ? /scrollX: zoomState\.scrollX \+ 2 \* \(deltaX \/ nextZoom\),\s+scrollY: zoomState\.scrollY \+ 2 \* \(deltaY \/ nextZoom\),/g
    : /scrollX:w\.scrollX\+2\*\(h\/T\),scrollY:w\.scrollY\+2\*\(f\/T\),/g,
  dev ? `scrollX:zoomState.scrollX+(${enteringOverview("state", "nextZoom")}?0:2*(deltaX/nextZoom)),scrollY:zoomState.scrollY+(${enteringOverview("state", "nextZoom")}?0:2*(deltaY/nextZoom)),`
    : `scrollX:w.scrollX+(${enteringOverview("E", "T")}?0:2*(h/T)),scrollY:w.scrollY+(${enteringOverview("E", "T")}?0:2*(f/T)),`);

  // The SDK's absolute delta can subtract 10 percentage points per tick.
  // Keep its pointer anchor and cache handling, but use a bounded ratio.
  const wheelEvent = dev ? "event" : "t";
  const wheelDelta = dev ? "deltaY" : "n";
  const wheelState = dev ? "state" : "m";
  const wheelZoom = `${wheelState}.zoom.value`;
  const wheelPixels = `${wheelDelta}*(${wheelEvent}.deltaMode===1?16:${wheelEvent}.deltaMode===2?${wheelState}.height:1)`;
  const wheelRatio = `Math.exp(-Math.max(-${WHEEL_MAX_DELTA},Math.min(${WHEEL_MAX_DELTA},${wheelPixels}))/${WHEEL_ZOOM_SENSITIVITY})`;
  replace(dev ? /const sign = Math\.sign\(deltaY\);[\s\S]+?(?=this\.translateCanvas\(\(state\))/g
    : /let i=Math\.sign\(n\),a=Fn\*100,l=Math\.abs\(n\),s=n;l>a&&\(s=a\*i\);let c=this\.state\.zoom\.value-s\/100;c\+=Math\.log10\(Math\.max\(1,this\.state\.zoom\.value\)\)\*-i\*Math\.min\(1,l\/20\),/g, "");
  replace(dev ? /getNormalizedZoom\(newZoom\)/g : /Ao\(c\)(?=\},m\),shouldCacheIgnoreZoom:!0)/g,
    manualZoom(wheelState, wheelZoom, `${wheelZoom}*${wheelRatio}`));
  return source;
};
