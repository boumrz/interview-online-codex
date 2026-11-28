import '../support/require-isolated-api.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';

const web = process.env.E2E_BASE_URL;
const api = process.env.E2E_API_URL;
const headed = process.env.E2E_CANVAS_HEADED === 'true';

async function createRoom(title) {
  const response = await fetch(`${api}/public/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, ownerDisplayName: 'Интервьюер', language: 'nodejs' }) });
  assert.equal(response.status, 200);
  return response.json();
}

async function participant(browser, room, name, owner = false, theme = 'light', device = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, ...device });
  await context.route('**/drawio/js/app.min.js', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()) + ';var __captureCursorUi=EditorUi.prototype.initializeEmbedMode;EditorUi.prototype.initializeEmbedMode=function(){window.__cursorUi=this;return __captureCursorUi.apply(this,arguments);};' });
  });
  await context.addInitScript(({ room, name, owner, theme }) => {
    if (owner) localStorage.setItem(`owner_token_${room.inviteCode}`, room.ownerToken);
    localStorage.setItem(`guest_display_name_${room.inviteCode}`, name);
    localStorage.setItem('display_name', name);
    localStorage.setItem('interview-online:ui-theme', theme);
  }, { room, name, owner, theme });
  const page = await context.newPage();
  if (headed) {
    // Playwright enables focus emulation for every page by default. Disable
    // that automation shortcut so the actual OS window focus drives presence.
    const session = await context.newCDPSession(page);
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  }
  page.setDefaultTimeout(20000);
  await page.goto(`${web}/room/${room.inviteCode}`);
  await page.locator('[data-testid="room-connection-status"][data-state="online"]').waitFor();
  return page;
}
async function mode(page, label) {
  if (headed) await page.bringToFront();
  const control = page.getByTestId('room-editor-mode-switch');
  await control.click();
  const listbox = await control.getByRole('combobox').getAttribute('aria-controls');
  await page.locator('.ant-select-dropdown').filter({ has: page.locator(`[id=${JSON.stringify(listbox)}]`) }).getByText(label, { exact: true }).click();
  await page.getByRole('dialog', { name: 'Изменить режим комнаты?' }).getByRole('button', { name: 'Изменить режим', exact: true }).click();
  await page.getByRole('dialog', { name: 'Изменить режим комнаты?' }).waitFor({ state: 'hidden' });
}
function cursor(page, name) { return page.locator('[data-testid="canvas-cursors"]').filter({ visible: true }).getByText(name, { exact: true }); }
function isPresenceRequest(request, canvas) {
  if (request.method() !== 'POST' || !request.url().endsWith('/events')) return false;
  const message = request.postDataJSON();
  return message?.type === 'canvas_cursor_update' && message.canvasType === canvas;
}
async function moveOn(page, locator, x = .5, y = .5) {
  if (headed) await page.bringToFront();
  const box = await locator.boundingBox();
  assert.ok(box);
  const point = { x: box.x + box.width * x, y: box.y + box.height * y };
  await page.mouse.move(point.x, point.y);
  return point;
}
async function checkFocusReturn(owner, receiver, canvas) {
  const marker = cursor(receiver, 'Интервьюер');
  const before = await marker.locator('..').boundingBox();
  assert.ok(before);
  await receiver.bringToFront();
  await owner.waitForFunction(() => !document.hasFocus() && !document.hidden);
  await marker.waitFor({ state: 'hidden', timeout: 5_000 });
  await owner.bringToFront();
  await owner.waitForFunction(() => document.hasFocus());
  await marker.waitFor({ timeout: 5_000 }).catch(error => {
    throw new Error(`Не вернулся неподвижный курсор после фокуса: ${canvas}`, { cause: error });
  });
  const restored = await marker.locator('..').boundingBox();
  assert.ok(restored && Math.abs(restored.x - before.x) < 2 && Math.abs(restored.y - before.y) < 2,
    'refocus restores the same model position without pointer input');
}
async function snapshot(room, canvas) {
  const response = await fetch(`${api}/rooms/${room.inviteCode}/${canvas}`);
  assert.equal(response.status, 200);
  return response.json();
}
async function diagramFrame(page) {
  const element = await page.getByTitle('Редактор схемы', { exact: true }).elementHandle();
  const frame = await element.contentFrame();
  await frame.waitForFunction(() => window.__cursorUi?.editor.graph);
  return frame;
}

async function tabletPoints(page, canvas) {
  const locator = canvas === 'whiteboard'
    ? page.getByTestId('room-whiteboard-canvas').locator('canvas.interactive')
    : page.getByTitle('Редактор схемы', { exact: true });
  await locator.scrollIntoViewIfNeeded();
  const viewport = page.viewportSize();
  const box = await locator.boundingBox();
  assert.ok(box && viewport);
  let bounds = { left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height };
  if (canvas === 'diagram') {
    const frame = await diagramFrame(page);
    const graph = await frame.evaluate(() => {
      const { left, top, right, bottom } = window.__cursorUi.editor.graph.container.getBoundingClientRect();
      return { left, top, right, bottom };
    });
    bounds = { left: box.x + graph.left, top: box.y + graph.top, right: box.x + graph.right, bottom: box.y + graph.bottom };
  }
  const left = Math.max(0, bounds.left);
  const top = Math.max(0, bounds.top);
  const width = Math.min(viewport.width, bounds.right) - left;
  const height = Math.min(viewport.height, bounds.bottom) - top;
  assert.ok(width > 100 && height > 100, 'the tablet has a visible editing area');
  const y = Math.round(top + height * .45);
  return [.30, .43, .56, .69].map(x => ({ x: Math.round(left + width * x), y }));
}

async function trackTabletEvents(scope) {
  await scope.evaluate(() => {
    window.__tabletPointers = [];
    for (const type of ['pointermove', 'pointerdown', 'pointerup', 'pointercancel']) document.addEventListener(type, event => {
      window.__tabletPointers.push({ type, pointerType: event.pointerType, buttons: event.buttons,
        pressure: event.pressure, trusted: event.isTrusted });
      if (window.__tabletPointers.length > 80) window.__tabletPointers.shift();
    }, true);
  });
}

async function markerMoved(page, marker, interact) {
  const node = marker.locator('..');
  const previous = await node.boundingBox();
  const id = await node.getAttribute('data-cursor-id');
  assert.ok(previous && id);
  await interact();
  await page.waitForFunction(({ id, previous }) => {
    const position = document.querySelector(`[data-cursor-id="${CSS.escape(id)}"]`)?.getBoundingClientRect();
    return position && Math.hypot(position.x - previous.x, position.y - previous.y) > 10;
  }, { id, previous }, { timeout: 5_000 });
}

for (const [canvas, title, region] of [
  ['whiteboard', 'Доска', 'Доска интервью'],
  ['diagram', 'Редактор диаграмм', 'Схема интервью'],
]) test(`Планшет: курсоры пера и пальца — ${title}`, async () => {
  const browser = await chromium.launch({ headless: !headed });
  try {
    const room = await createRoom(`Указатели планшета — ${title}`);
    const owner = await participant(browser, room, 'Интервьюер', true);
    const candidate = await participant(browser, room, 'Кандидат', false, 'light', {
      viewport: { width: 1180, height: 820 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    });
    await mode(owner, title);
    for (const page of [owner, candidate]) {
      await page.getByRole('region', { name: region, exact: true }).getByRole('status').filter({ hasText: /^Сохранено$/ }).waitFor();
    }
    const scope = canvas === 'diagram' ? await diagramFrame(candidate) : candidate;
    await trackTabletEvents(scope);
    const cdp = await candidate.context().newCDPSession(candidate);
    await candidate.bringToFront();
    const [start, next, third, end] = await tabletPoints(candidate, canvas);
    const peer = cursor(owner, 'Кандидат');
    const pen = (point, options = {}) => cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', pointerType: 'pen', buttons: 0, force: 0, ...point, ...options,
    });
    const touch = (type, point) => cdp.send('Input.dispatchTouchEvent', {
      type, touchPoints: point ? [{ ...point, id: 1, radiusX: 9, radiusY: 9, force: .5 }] : [],
    });

    try {
      const touchSaved = canvas === 'whiteboard' && candidate.waitForResponse(response =>
        response.ok() && response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/whiteboard/changes'),
      { timeout: 10_000 });
      const touchStroke = async () => {
        await touch('touchStart', start);
        await peer.waitFor({ timeout: 5_000 });
        await markerMoved(owner, peer, () => touch('touchMove', next));
        await touch('touchEnd');
        await peer.waitFor({ state: 'hidden', timeout: 5_000 });
      };
      await Promise.all([touchStroke(), touchSaved]);
      if (canvas === 'whiteboard') {
        await candidate.getByRole('region', { name: region, exact: true }).getByRole('status').filter({ hasText: /^Сохранено$/ }).waitFor();
        assert.ok((await snapshot(room, canvas)).elements.some(item => item.type === 'freedraw' && !item.isDeleted), 'finger draws before any pen input');
      }

      const before = await snapshot(room, canvas);
      await pen(start);
      await peer.waitFor({ timeout: 5_000 });
      await markerMoved(owner, peer, () => pen(next));
      assert.equal((await snapshot(room, canvas)).sequence, before.sequence, 'pen hover changes no document');
      await pen(next, { type: 'mousePressed', button: 'left', buttons: 1, force: .25, clickCount: 1 });
      await markerMoved(owner, peer, () => pen(third, { buttons: 1, force: .65 }));
      await pen(end, { buttons: 1, force: .8 });
      await pen(end, { type: 'mouseReleased', button: 'left', clickCount: 1 });
      if (canvas === 'whiteboard') {
        await candidate.getByRole('region', { name: region, exact: true }).getByRole('status').filter({ hasText: /^Сохранено$/ }).waitFor();
        const previous = new Set(before.elements.map(item => item.id));
        assert.ok((await snapshot(room, canvas)).elements.some(item => item.type === 'freedraw' && !item.isDeleted && !previous.has(item.id)), 'pen contact draws and saves a new stroke');
      }
      await pen({ x: 2, y: 2 });
      await peer.waitFor({ state: 'hidden', timeout: 5_000 });
      await touch('touchStart', end);
      await peer.waitFor({ timeout: 5_000 });
      await touch('touchCancel');
      await peer.waitFor({ state: 'hidden', timeout: 5_000 });

      const events = await scope.evaluate(() => window.__tabletPointers);
      for (const [pointerType, type, buttons] of [
        ['pen', 'pointermove', 0], ['pen', 'pointerdown', 1], ['pen', 'pointerup', 0],
        ['touch', 'pointerdown', 1], ['touch', 'pointerup', 0], ['touch', 'pointercancel', 0],
      ]) assert.ok(events.some(event => event.trusted && event.pointerType === pointerType && event.type === type && event.buttons === buttons),
        `Chromium delivers a trusted ${pointerType} ${type} event`);
    } catch (error) {
      console.info('TABLET_POINTERS', canvas, await scope.evaluate(() => window.__tabletPointers));
      throw error;
    }
  } finally { await browser.close(); }
});

test('курсор доски следует за наведением над нативным элементом поверх холста без нажатия', async () => {
  const browser = await chromium.launch({ headless: !headed });
  try {
    const room = await createRoom('Курсор над холстом');
    const owner = await participant(browser, room, 'Интервьюер', true);
    const candidate = await participant(browser, room, 'Кандидат');
    await mode(owner, 'Доска');
    for (const page of [owner, candidate]) await page.getByRole('region', { name: 'Доска интервью', exact: true }).getByRole('status').filter({ hasText: /^Сохранено$/ }).waitFor();
    const surface = owner.getByTestId('room-whiteboard-canvas');
    const board = surface.locator('canvas.excalidraw__canvas.interactive');
    const before = await snapshot(room, 'whiteboard');
    await moveOn(owner, board);
    const remote = cursor(candidate, 'Интервьюер').locator('..');
    await remote.waitFor();
    const previousBounds = await remote.boundingBox();
    const id = await remote.getAttribute('data-cursor-id');
    assert.ok(previousBounds && id);
    const zoom = surface.locator('.zoom-in-button').filter({ visible: true });
    const point = await moveOn(owner, zoom);
    const canvasBounds = await board.boundingBox();
    assert.ok(canvasBounds && point.x >= canvasBounds.x && point.x < canvasBounds.x + canvasBounds.width &&
      point.y >= canvasBounds.y && point.y < canvasBounds.y + canvasBounds.height, 'overlay lies within the canvas viewport');
    assert.equal(await owner.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest('.zoom-in-button')), point), true,
      'the real pointer target is an Excalidraw overlay, not a canvas element');
    await candidate.waitForFunction(({ id, previousBounds }) => {
      const marker = document.querySelector(`[data-cursor-id="${CSS.escape(id)}"]`);
      const bounds = marker?.getBoundingClientRect();
      return bounds && (Math.abs(bounds.x - previousBounds.x) > 10 || Math.abs(bounds.y - previousBounds.y) > 10);
    }, { id, previousBounds }, { timeout: 5_000 });
    assert.equal((await snapshot(room, 'whiteboard')).sequence, before.sequence, 'passive hover leaves the document intact');
  } finally { await browser.close(); }
});

test('именные курсоры видны другим участникам на обоих холстах и при readonly просмотре', async () => {
  const browser = await chromium.launch({ headless: !headed });
  try {
    const room = await createRoom('Курсоры');
    const owner = await participant(browser, room, 'Интервьюер', true, 'dark');
    const candidate = await participant(browser, room, 'Кандидат');
    const guest = await participant(browser, room, 'Гость', false, 'dark');
    const recentPresence = new Map();
    if (headed) for (const [name, page] of [['owner', owner], ['candidate', candidate], ['guest', guest]]) page.on('request', request => {
      if (request.method() !== 'POST' || !request.url().endsWith('/events')) return;
      const data = request.postDataJSON();
      if (data?.type !== 'canvas_cursor_update') return;
      const recent = recentPresence.get(name) ?? [];
      recent.push({ canvas: data.canvasType, active: data.canvasActive, subscribed: data.canvasSubscribed, visible: data.canvasVisible, x: data.canvasX, y: data.canvasY });
      recentPresence.set(name, recent.slice(-8));
    });
    let receiverPresenceUpdates = 0;
    candidate.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/events') && request.postDataJSON()?.type === 'canvas_cursor_update') receiverPresenceUpdates += 1;
    });
    await mode(owner, 'Доска');
    for (const page of [owner, candidate, guest]) await page.getByRole('region', { name: 'Доска интервью', exact: true }).getByRole('status').filter({ hasText: /^Сохранено$/ }).waitFor();
    const before = await snapshot(room, 'whiteboard');
    const board = owner.getByTestId('room-whiteboard-canvas').locator('canvas.excalidraw__canvas.interactive');
    await moveOn(owner, board);
    if (headed) {
      assert.equal(await owner.evaluate(() => document.hasFocus()), true, 'sender window has real focus');
      assert.deepEqual(await candidate.evaluate(() => ({ focused: document.hasFocus(), hidden: document.hidden })),
        { focused: false, hidden: false }, 'visible receiver window remains unfocused without a focus override');
    }
    await Promise.all([cursor(candidate, 'Интервьюер').waitFor(), cursor(guest, 'Интервьюер').waitFor()]);
    if (headed) {
      await candidate.screenshot({ path: '/tmp/interhub-canvas-unfocused-whiteboard.png' });
      await guest.screenshot({ path: '/tmp/interhub-canvas-dark-whiteboard.png' });
      await checkFocusReturn(owner, candidate, 'Доска');
    }
    assert.equal(await cursor(owner, 'Интервьюер').count(), 0);
    const receiverUpdatesBeforeHeartbeat = receiverPresenceUpdates;
    // The backend room presence lease lasts 60 seconds.
    await owner.waitForTimeout(headed ? 61_000 : 5_500);
    assert.equal(await cursor(candidate, 'Интервьюер').isVisible(), true, 'stationary pointer is renewed');
    if (headed) assert.ok(receiverPresenceUpdates > receiverUpdatesBeforeHeartbeat, 'visible unfocused receiver renews its authorized canvas scope');
    assert.equal((await snapshot(room, 'whiteboard')).sequence, before.sequence);
    // Chromium may restore the physical OS cursor's hit target independently
    // of Playwright's last coordinates when the sender window regains focus.
    await moveOn(owner, board, .65, .55);
    await owner.mouse.move(2, 2);
    await cursor(candidate, 'Интервьюер').waitFor({ state: 'hidden' });
    if (headed) {
      await candidate.bringToFront();
      await owner.waitForFunction(() => !document.hasFocus());
      const [resume] = await Promise.all([
        owner.waitForRequest(request => isPresenceRequest(request, 'whiteboard') &&
          request.postDataJSON().canvasActive, { timeout: 5_000 }),
        owner.bringToFront(),
      ]);
      assert.equal((await resume.response())?.status(), 204);
      assert.equal(resume.postDataJSON().canvasVisible, false, 'refocus outside the canvas leaves the pointer hidden');
      assert.equal(await cursor(candidate, 'Интервьюер').count(), 0);
    }
    await mode(owner, 'Редактор диаграмм');
    for (const page of [owner, candidate, guest]) await page.getByRole('region', { name: 'Схема интервью', exact: true }).getByRole('status').filter({ hasText: /^Сохранено$/ }).waitFor();
    const frame = await diagramFrame(owner);
    await frame.evaluate(() => {
      const graph = window.__cursorUi.editor.graph;
      const cell = graph.insertVertex(graph.getDefaultParent(), null, 'Объект', 100, 100, 160, 70);
      graph.scrollCellToVisible(cell);
    });
    await owner.getByRole('region', { name: 'Схема интервью', exact: true }).getByRole('status').filter({ hasText: /^Сохранено$/ }).waitFor();
    const candidateFrame = await diagramFrame(candidate);
    await candidateFrame.evaluate(() => { const graph = window.__cursorUi.editor.graph; graph.view.scaleAndTranslate(.75, 40, 30); });
    const modelPoint = await frame.evaluate(() => {
      const graph = window.__cursorUi.editor.graph, rect = graph.container.getBoundingClientRect();
      return { x: rect.left + (180 + graph.view.translate.x) * graph.view.scale - graph.container.scrollLeft,
        y: rect.top + (135 + graph.view.translate.y) * graph.view.scale - graph.container.scrollTop,
        bounds: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } };
    });
    assert.ok(modelPoint.x > modelPoint.bounds.left && modelPoint.x < modelPoint.bounds.right &&
      modelPoint.y > modelPoint.bounds.top && modelPoint.y < modelPoint.bounds.bottom, `fixture object must be inside the actual graph viewport: ${JSON.stringify(modelPoint)}`);
    const frameBox = await owner.getByTitle('Редактор схемы', { exact: true }).boundingBox();
    if (headed) {
      await owner.bringToFront();
      assert.equal(await owner.evaluate(() => document.hasFocus()), true, 'diagram sender window has real focus');
    }
    await owner.mouse.move(frameBox.x + modelPoint.x, frameBox.y + modelPoint.y);
    await Promise.all([cursor(candidate, 'Интервьюер').waitFor(), cursor(guest, 'Интервьюер').waitFor()]).catch(async error => {
      console.info('CANVAS_PRESENCE', Object.fromEntries(recentPresence));
      console.info('CANVAS_FOCUS', await Promise.all([owner, candidate, guest].map(page => page.evaluate(() => ({ focus: document.hasFocus(), hidden: document.hidden, active: document.activeElement?.tagName })))));
      console.info('CANVAS_POINT', modelPoint, frameBox, await frame.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.outerHTML?.slice(0, 300), modelPoint));
      await owner.screenshot({ path: '/tmp/interhub-canvas-owner-debug.png' });
      await candidate.screenshot({ path: '/tmp/interhub-canvas-candidate-debug.png' });
      throw error;
    });
    if (headed) {
      await candidate.screenshot({ path: '/tmp/interhub-canvas-unfocused-diagram.png' });
      await guest.screenshot({ path: '/tmp/interhub-canvas-dark-diagram.png' });
      await frame.evaluate(() => {
        const container = window.__cursorUi.editor.graph.container;
        container.tabIndex = -1;
        container.focus({ preventScroll: true });
      });
      await owner.waitForFunction(() => document.hasFocus() && document.activeElement?.tagName === 'IFRAME');
      await owner.getByTestId('room-editor-mode-switch').getByRole('combobox').focus();
      assert.deepEqual(await owner.evaluate(() => ({ active: document.activeElement?.getAttribute('role'), focus: document.hasFocus() })),
        { active: 'combobox', focus: true });
      const heartbeat = await owner.waitForRequest(request => isPresenceRequest(request, 'diagram'), { timeout: 7_500 });
      assert.equal(heartbeat.postDataJSON().canvasVisible, true, 'focus within the room preserves the diagram pointer');
      await cursor(candidate, 'Интервьюер').waitFor();
      await checkFocusReturn(owner, candidate, 'Редактор диаграмм');
    }
    const expectedPoint = await candidateFrame.evaluate(() => {
      const graph = window.__cursorUi.editor.graph, rect = graph.container.getBoundingClientRect();
      return { x: rect.left + (180 + graph.view.translate.x) * graph.view.scale - graph.container.scrollLeft,
        y: rect.top + (135 + graph.view.translate.y) * graph.view.scale - graph.container.scrollTop };
    });
    const candidateFrameBox = await candidate.getByTitle('Редактор схемы', { exact: true }).boundingBox();
    const marker = await cursor(candidate, 'Интервьюер').locator('..').boundingBox();
    assert.ok(Math.abs(marker.x - candidateFrameBox.x - expectedPoint.x) < 2, 'cursor stays on the same model x at another zoom');
    assert.ok(Math.abs(marker.y - candidateFrameBox.y - expectedPoint.y) < 2, 'cursor stays on the same model y at another zoom');
    await candidateFrame.evaluate(() => {
      const graph = window.__cursorUi.editor.graph;
      graph.container.scrollLeft = graph.container.scrollWidth;
      graph.container.scrollTop = graph.container.scrollHeight;
    });
    await candidate.locator('[data-testid="canvas-cursors"] [data-offscreen="true"]').waitFor().catch(async error => {
      console.info('CURSOR_VIEW', await candidateFrame.evaluate(() => { const g = window.__cursorUi.editor.graph; return { scale: g.view.scale, translate: g.view.translate, scroll: [g.container.scrollLeft, g.container.scrollTop], size: [g.container.clientWidth, g.container.clientHeight] }; }));
      console.info('CURSOR_MARKERS', await candidate.locator('[data-testid="canvas-cursors"]').allTextContents());
      await candidate.screenshot({ path: '/tmp/interhub-cursor-edge-debug.png' });
      throw error;
    });
    await candidateFrame.evaluate(() => window.__cursorUi.editor.graph.view.scaleAndTranslate(.75, 40, 30));
    const finished = await fetch(`${api}/rooms/${room.inviteCode}/verdict`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Room-Owner-Token': room.ownerToken }, body: JSON.stringify({ verdict: 'HIRE' }) });
    assert.equal(finished.status, 200);
    const preview = candidate.getByAltText('Сохранённая схема интервью', { exact: true });
    await preview.waitFor({ state: 'visible' });
    await moveOn(candidate, preview);
    await cursor(owner, 'Кандидат').waitFor();
    await candidate.screenshot({ path: '/tmp/interhub-canvas-cursors-readonly.png' });
  } finally { await browser.close(); }
});
