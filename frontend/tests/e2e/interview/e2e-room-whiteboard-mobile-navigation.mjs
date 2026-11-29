import '../support/require-isolated-api.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium, webkit } from 'playwright';

const web = process.env.E2E_BASE_URL;
const api = process.env.E2E_API_URL;
const screens = process.env.MOBILE_WHITEBOARD_SCREENSHOTS_DIR;
const engine = process.env.MOBILE_WHITEBOARD_WEBKIT === 'true' ? webkit : chromium;
const boardRegion = page => page.getByRole('region', { name: 'Доска интервью', exact: true });
const surface = page => boardRegion(page).getByTestId('room-whiteboard-canvas');
const canvas = page => surface(page).locator('canvas.interactive');
const names = ['Уменьшить масштаб', 'Сбросить масштаб к 100%', 'Увеличить масштаб', 'Вписать доску', 'Вернуться к содержимому'];
const control = (page, index) => boardRegion(page).getByRole('button', { name: names[index], exact: true });
const zoomReadout = page => boardRegion(page).getByTestId('whiteboard-zoom-value');
const sceneChange = response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/whiteboard/changes');
const screenshot = (page, name) => screens && page.screenshot({ path: join(screens, `${name}.png`) });

async function participant(browser, room, { owner = false, viewport = { width: 1440, height: 1000 }, touch = false } = {}) {
  const context = await browser.newContext({ viewport, isMobile: touch, hasTouch: touch, deviceScaleFactor: touch ? 2 : 1 });
  await context.addInitScript(({ inviteCode, ownerToken, owner }) => {
    if (owner) localStorage.setItem(`owner_token_${inviteCode}`, ownerToken);
    localStorage.setItem(`guest_display_name_${inviteCode}`, owner ? 'Интервьюер' : 'Кандидат');
    localStorage.setItem('display_name', owner ? 'Интервьюер' : 'Кандидат');
    localStorage.setItem('interview-online:ui-theme', 'light');
  }, { inviteCode: room.inviteCode, ownerToken: owner ? room.ownerToken : null, owner });
  const page = await context.newPage();
  page.on('pageerror', error => console.info('MOBILE_WHITEBOARD_PAGE_ERROR', error.message));
  page.setDefaultTimeout(15000);
  await page.goto(`${web}/room/${room.inviteCode}`, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid="room-connection-status"][data-state="online"]').waitFor({ state: 'attached' });
  return page;
}

async function seedWhiteboard(browser, { largeOutline = false } = {}) {
  const created = await fetch(`${api}/public/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Навигация мобильной доски', ownerDisplayName: 'Интервьюер', language: 'nodejs' }) });
  assert.equal(created.status, 200);
  const room = await created.json();
  const owner = await participant(browser, room, { owner: true });
  const switcher = owner.getByTestId('room-editor-mode-switch');
  await switcher.click();
  const listbox = await switcher.getByRole('combobox').getAttribute('aria-controls');
  await owner.locator('.ant-select-dropdown').filter({ has: owner.locator(`[id=${JSON.stringify(listbox)}]`) }).getByText('Доска', { exact: true }).click();
  const confirm = owner.getByRole('dialog', { name: 'Изменить режим комнаты?' });
  await confirm.getByRole('button', { name: 'Изменить режим', exact: true }).click();
  await owner.waitForFunction(() => document.querySelector('[data-testid="room-editor-mode-switch"]')?.textContent.includes('Доска'));
  await owner.locator('.ant-modal-wrap').filter({ has: owner.getByText('Изменить режим комнаты?', { exact: true }) }).waitFor({ state: 'hidden' });
  await boardRegion(owner).getByRole('status').filter({ hasText: /^Сохранено$/ }).waitFor();
  await boardRegion(owner).getByRole('group', { name: 'Инструменты доски', exact: true }).getByTestId('toolbar-rectangle').locator('..').click();
  const bounds = await canvas(owner).boundingBox();
  assert.ok(bounds);
  const x = bounds.x + bounds.width * .4;
  const y = bounds.y + bounds.height * .45;
  const persisted = owner.waitForResponse(response => response.ok() && sceneChange(response));
  await owner.mouse.move(x, y);
  await owner.mouse.down();
  await owner.mouse.move(x + 90, y + 60, { steps: 8 });
  await owner.mouse.up();
  const reply = await persisted;
  const sent = reply.request();
  const draft = sent.postDataJSON();
  const { sequence } = await reply.json();
  const rectangle = draft.elements.find(element => element.type === 'rectangle');
  assert.ok(rectangle, 'fixture captures valid native Excalidraw rectangle structure');
  const options = { width: 220, height: 220, angle: 0, fillStyle: 'solid', roughness: 0, roundness: null };
  const left = { ...rectangle, ...options, x: 0, y: 0, version: rectangle.version + 10, strokeColor: '#d00018', backgroundColor: '#d00018' };
  const right = { ...rectangle, ...options, id: randomUUID(), index: 'a1', x: 9000, y: 1150, strokeColor: '#0057c2', backgroundColor: '#0057c2' };
  const elements = largeOutline
    ? [{ ...left, width: 2400, height: 2400, angle: Math.PI / 7, backgroundColor: 'transparent' }]
    : [left, right];
  const update = await owner.request.post(sent.url(), { headers: sent.headers(), data: {
    boardId: draft.boardId, baseSequence: sequence, operationId: randomUUID(), elements,
  } });
  assert.equal(update.status(), 200, await update.text());
  await owner.context().close();
  return room;
}

async function zoom(page) {
  const text = await zoomReadout(page).textContent();
  const value = Number(text.replace('%', '').replace(',', '.').trim());
  assert.ok(value > 0, `invalid zoom readout: ${text}`);
  return value;
}

async function waitForMarker(page, { visible = true, redOnly = false } = {}) {
  const marker = await page.waitForFunction(({ visible, redOnly }) => {
    const layer = document.querySelector('[data-testid="room-whiteboard-canvas"] canvas.static');
    if (!layer?.width || !layer.height) return false;
    const buffer = layer.getContext('2d').getImageData(0, 0, layer.width, layer.height).data;
    let left = Infinity;
    for (let offset = 0; offset < buffer.length; offset += 4) {
      const red = buffer[offset] === 208 && buffer[offset + 1] === 0 && buffer[offset + 2] === 24;
      const blue = buffer[offset] === 0 && buffer[offset + 1] === 87 && buffer[offset + 2] === 194;
      if ((red || (!redOnly && blue)) && buffer[offset + 3] >= 240) {
        left = Math.min(left, (offset / 4) % layer.width);
      }
    }
    if (visible) return Number.isFinite(left) ? { left } : false;
    return !Number.isFinite(left);
  }, { visible, redOnly }, { timeout: 5000 });
  return marker.jsonValue();
}

async function assertInitialCamera(page) {
  assert.equal(await zoom(page), 100, 'the saved board opens at 100%');
  await waitForMarker(page);
}

async function assertReturnAfterPan(page, touch = false) {
  const bounds = await canvas(page).boundingBox();
  assert.ok(bounds);
  const before = await zoom(page);
  if (touch && engine === webkit) {
    // Playwright does not provide mouse.wheel in its mobile WebKit profile.
    await canvas(page).dispatchEvent('wheel', { deltaX: -bounds.width * 2, bubbles: true, cancelable: true });
  } else {
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await page.mouse.wheel(-bounds.width * 2, 0);
  }
  await waitForMarker(page, { visible: false });
  if (touch) await control(page, 4).tap();
  else await control(page, 4).click();
  assert.equal(await zoom(page), before, 'return to content preserves the current zoom');
  await waitForMarker(page);
}

async function resetToActualSize(page, touch = false) {
  const reset = control(page, 1);
  assert.match(await reset.innerText(), /100%/, '100% is visible on the reset button');
  if (touch) await reset.tap();
  else await reset.click();
  assert.equal(await zoom(page), 100, 'the reset button restores 100%');
  await waitForMarker(page);
}

async function manuallyZoomOut(page, stopAt) {
  const decrease = control(page, 0);
  for (let index = 0; index < 25 && await zoom(page) > stopAt; index++) await decrease.tap();
  assert.ok(await zoom(page) <= stopAt, 'manual controls reach the requested overview');
}

async function zoomOutToManualLimit(page) {
  const decrease = control(page, 0);
  for (let index = 0; index < 35 && await decrease.isEnabled(); index++) await decrease.tap();
  assert.ok(await decrease.isDisabled(), 'manual zoom out stops at the local limit');
  return zoom(page);
}

async function assertWheelZoomIsBounded(page) {
  const bounds = await canvas(page).boundingBox();
  assert.ok(bounds);
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.keyboard.down('Control');
  try {
    for (let index = 0; index < 3; index++) await page.mouse.wheel(0, 1000);
    let value = await zoom(page);
    assert.ok(value >= 50 && value < 100, `a short wheel burst keeps a usable zoom, got ${value}%`);
    for (let index = 0; index < 60 && await zoom(page) > 5; index++) await page.mouse.wheel(0, 1000);
    value = await zoom(page);
    assert.equal(value, 5, 'the desktop stops at 5% when it can show the whole drawing at that scale');
    return value;
  } finally { await page.keyboard.up('Control'); }
}

async function assertControlsInView(page) {
  const viewport = page.viewportSize();
  const dock = await boardRegion(page).getByTestId('whiteboard-navigation').boundingBox();
  assert.ok(dock);
  for (const [index, name] of names.entries()) {
    const button = control(page, index);
    assert.equal(await button.count(), 1, `${name} is available without opening a submenu`);
    const rect = await button.boundingBox();
    assert.ok(rect && rect.width >= 40 && rect.height >= 40, `${name} has a useful touch target`);
    assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= viewport.width + 1 && rect.y + rect.height <= viewport.height + 1, `${name} fits the viewport: ${JSON.stringify(rect)}`);
  }
  for (const operation of ['undo', 'redo']) {
    const history = surface(page).getByTestId(`button-${operation}`).filter({ visible: true });
    for (const button of await history.all()) {
      const rect = await button.boundingBox();
      assert.ok(rect && (rect.x + rect.width <= dock.x || rect.x >= dock.x + dock.width ||
        rect.y + rect.height <= dock.y || rect.y >= dock.y + dock.height), `navigation does not overlap ${operation}: ${JSON.stringify({ viewport, rect, dock })}`);
    }
  }
}

async function assertBothObjectsFit(page, { centered = false, includeNewStroke = false } = {}) {
  const visible = await page.waitForFunction(({ centered, includeNewStroke }) => {
    const layer = document.querySelector('[data-testid="room-whiteboard-canvas"] canvas.static');
    const dock = document.querySelector('[data-testid="whiteboard-navigation"]');
    if (!layer?.width || !layer.height || !dock?.offsetHeight) return false;
    const layerBounds = layer.getBoundingClientRect();
    const dockTop = (dock.getBoundingClientRect().top - layerBounds.top) * layer.height / layerBounds.height;
    const buffer = layer.getContext('2d').getImageData(0, 0, layer.width, layer.height).data;
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity, blueRight = -Infinity, greenLeft = Infinity;
    for (let offset = 0; offset < buffer.length; offset += 4) {
      const r = buffer[offset], g = buffer[offset + 1], b = buffer[offset + 2];
      if (buffer[offset + 3] < 240) continue;
      const red = r === 208 && g === 0 && b === 24;
      const blue = r === 0 && g === 87 && b === 194;
      const green = includeNewStroke && r === 0 && g === 128 && b === 0;
      if (!red && !blue && !green) continue;
      const x = (offset / 4) % layer.width;
      const y = Math.floor((offset / 4) / layer.width);
      if (red) left = Math.min(left, x);
      if (blue) blueRight = Math.max(blueRight, x);
      if (green) greenLeft = Math.min(greenLeft, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
    const isCentered = Math.abs(left + right - layer.width) <= layer.width * .1;
    const allMarkersVisible = Number.isFinite(left) && blueRight > left && (!includeNewStroke || (greenLeft > blueRight && Number.isFinite(greenLeft)));
    return allMarkersVisible && (!centered || isCentered) && left >= 4 && right <= layer.width - 5 && top >= 1 && bottom > top && bottom < dockTop
      ? { left, right, top, bottom } : false;
  }, { centered, includeNewStroke }, { timeout: 5000 });
  return visible.jsonValue();
}

async function touchCanvas(page, manualMinimum) {
  const cdp = await page.context().newCDPSession(page);
  const bounds = await canvas(page).boundingBox();
  assert.ok(bounds);
  const x = Math.round(bounds.x + bounds.width / 2);
  const y = Math.round(bounds.y + bounds.height / 2);
  const finger = (id, x, y) => ({ id, x, y, radiusX: 8, radiusY: 8, force: .5 });
  const touch = (type, touchPoints = []) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  const hand = boardRegion(page).getByRole('button', { name: 'Перемещение по доске', exact: true });
  let writes = 0;
  const countWrites = request => { if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/whiteboard/changes')) writes++; };
  page.on('request', countWrites);
  try {
    await resetToActualSize(page, true);
    await manuallyZoomOut(page, 10);
    const beforePinch = await zoom(page);
    await touch('touchStart', [finger(1, x - 65, y), finger(2, x + 65, y)]);
    await touch('touchMove', [finger(1, x - 49, y), finger(2, x + 49, y)]);
    await touch('touchMove', [finger(1, x - 22, y), finger(2, x + 22, y)]);
    await touch('touchEnd');
    const afterPinch = await zoom(page);
    assert.ok(afterPinch < beforePinch, `a real pinch goes below 10%, got ${afterPinch}%`);
    assert.equal(afterPinch, manualMinimum, 'a strong pinch stops at the same local limit as the minus button');
    await assertBothObjectsFit(page, { centered: true });
    await control(page, 3).tap();
    const beforePan = await waitForMarker(page, { redOnly: true });
    await touch('touchStart', [finger(1, x - 40, y), finger(2, x + 40, y)]);
    await touch('touchMove', [finger(1, x - 32, y), finger(2, x + 48, y)]);
    await touch('touchMove', [finger(1, x - 26, y), finger(2, x + 54, y)]);
    await touch('touchEnd');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const afterPan = await waitForMarker(page, { redOnly: true });
    assert.ok(afterPan.left > beforePan.left + 3, 'two-finger dragging pans the visible drawing');

    await hand.tap();
    assert.equal(await hand.getAttribute('aria-pressed'), 'true');
    await touch('touchStart', [finger(1, x, y)]);
    await touch('touchMove', [finger(1, x - 12, y)]);
    await touch('touchMove', [finger(1, x - 26, y)]);
    await touch('touchEnd');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const afterHandPan = await waitForMarker(page, { redOnly: true });
    assert.ok(afterHandPan.left < afterPan.left - 3, 'one-finger dragging pans the board while Hand is active');
    assert.equal(writes, 0, 'camera gestures publish no whiteboard writes');
    await hand.tap();
    assert.equal(await hand.getAttribute('aria-pressed'), 'false');

    await resetToActualSize(page, true);
    const saved = page.waitForResponse(response => response.ok() && sceneChange(response) &&
      response.request().postDataJSON().elements.some(item => item.type === 'freedraw' && !item.isDeleted));
    await touch('touchStart', [finger(1, x - 30, y)]);
    await touch('touchMove', [finger(1, x - 10, y - 10)]);
    await touch('touchMove', [finger(1, x + 12, y + 8)]);
    await touch('touchMove', [finger(1, x + 30, y)]);
    await touch('touchEnd');
    await saved;
  } finally {
    page.off('request', countWrites);
    await cdp.detach();
  }
}

test(`камера доски открывается на 100%, возвращается к объектам и вписывает широкую доску (${engine.name()})`, async () => {
  const browser = await engine.launch({ headless: true });
  try {
    const room = await seedWhiteboard(browser);
    const desktop = await participant(browser, room, { owner: true });
    await boardRegion(desktop).getByRole('status').filter({ hasText: /^Сохранено$/ }).waitFor();
    await assertInitialCamera(desktop);
    await assertReturnAfterPan(desktop);
    const desktopMinimum = await assertWheelZoomIsBounded(desktop);
    await assertBothObjectsFit(desktop, { centered: true });
    await resetToActualSize(desktop);
    const phone = { width: 390, height: 844 };
    const tablet = { width: 820, height: 1180 };
    for (const [viewport, owner] of [[phone, false], [tablet, true], [phone, true], [tablet, false]]) {
      const layout = `${viewport === phone ? 'phone' : 'tablet'}-${owner ? 'interviewer' : 'candidate'}`;
      const page = await participant(browser, room, { owner, viewport, touch: true });
      const panel = boardRegion(page);
      await panel.getByRole('status').filter({ hasText: /^Сохранено$/ }).waitFor();
      await canvas(page).waitFor();
      await assertInitialCamera(page);
      await panel.getByRole('button', { name: 'На весь экран', exact: true }).tap();
      await panel.getByRole('button', { name: 'Вернуться в комнату', exact: true }).waitFor();
      await assertControlsInView(page);
      await control(page, 0).tap();
      await assertReturnAfterPan(page, true);
      const manualMinimum = await zoomOutToManualLimit(page);
      if (viewport === phone) {
        assert.ok(manualMinimum < desktopMinimum, `the shared wide drawing needs less than ${desktopMinimum}% on a phone, got ${manualMinimum}%`);
      } else {
        assert.equal(manualMinimum, desktopMinimum, 'the tablet can still show the wide drawing at the desktop limit');
      }
      await assertBothObjectsFit(page, { centered: true });
      if (viewport === phone && !owner) {
        await page.setViewportSize({ width: viewport.height, height: viewport.width });
        await assertControlsInView(page);
        await resetToActualSize(page, true);
        assert.equal(await zoomOutToManualLimit(page), desktopMinimum, 'the landscape phone has room for the desktop scale');
        await assertBothObjectsFit(page, { centered: true });
        await page.setViewportSize(viewport);
        await assertControlsInView(page);
        await assertBothObjectsFit(page, { centered: true });
        assert.equal(await zoom(page), manualMinimum, 'the overview adapts on returning to portrait without another action');
      }
      await control(page, 3).tap();
      const fitted = await zoom(page);
      assert.ok(fitted < 10, `fit must go below 10%, got ${fitted}%`);
      await assertBothObjectsFit(page);
      await control(page, 2).tap();
      assert.ok(await zoom(page) > fitted, 'the overview can be enlarged again');
      await control(page, 3).tap();
      await assertBothObjectsFit(page);
      await screenshot(page, `${layout}-fit`);
      if (viewport === phone && !owner && engine === chromium) {
        await touchCanvas(page, manualMinimum);
        await control(page, 3).tap();
        await assertBothObjectsFit(page);
      }
      if (viewport === tablet && owner) {
        const rectangle = panel.getByRole('group', { name: 'Инструменты доски', exact: true }).getByRole('radio', { name: 'Прямоугольник' });
        const hand = panel.getByRole('button', { name: 'Перемещение по доске', exact: true });
        await rectangle.locator('..').tap();
        assert.ok(await rectangle.isChecked());
        await surface(page).locator('.excalidraw').focus();
        await page.keyboard.press('h');
        assert.equal(await hand.getAttribute('aria-pressed'), 'true', 'the hardware keyboard Hand shortcut activates the same control');
        await hand.tap();
        assert.ok(await rectangle.isChecked(), 'leaving keyboard-selected Hand restores the rectangle tool');
        await page.setViewportSize({ width: viewport.height, height: viewport.width });
        await assertControlsInView(page);
        await resetToActualSize(page, true);
        await zoomOutToManualLimit(page);
        await assertBothObjectsFit(page, { centered: true });
        await control(page, 3).tap();
        await assertBothObjectsFit(page);
        await screenshot(page, 'tablet-landscape-fit');
      }
      await panel.getByRole('button', { name: 'Вернуться в комнату', exact: true }).tap();
      await control(page, 3).scrollIntoViewIfNeeded();
      await assertControlsInView(page);
      await resetToActualSize(page, true);
      await zoomOutToManualLimit(page);
      await assertBothObjectsFit(page, { centered: true });
      await control(page, 3).tap();
      await screenshot(page, `${layout}-inline-fit`);
      await assertBothObjectsFit(page);
      assert.equal(await zoom(desktop), 100, 'the other participant keeps their own camera');
      await page.context().close();
    }

    const finish = await fetch(`${api}/rooms/${room.inviteCode}/verdict`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Room-Owner-Token': room.ownerToken }, body: JSON.stringify({ verdict: 'HIRE' }) });
    assert.equal(finish.status, 200);
    const candidate = await participant(browser, room, { viewport: { width: 390, height: 844 }, touch: true });
    await boardRegion(candidate).getByRole('status').filter({ hasText: /Только просмотр/ }).waitFor();
    await assertInitialCamera(candidate);
    await control(candidate, 3).tap();
    await assertBothObjectsFit(candidate);
    await screenshot(candidate, 'phone-readonly-inline');
    await boardRegion(candidate).getByRole('button', { name: 'На весь экран', exact: true }).tap();
    await assertControlsInView(candidate);
    assert.equal(await boardRegion(candidate).getByRole('button', { name: 'Перемещение по доске', exact: true }).count(), 0);
    await control(candidate, 3).tap();
    await assertBothObjectsFit(candidate);
    await screenshot(candidate, 'phone-readonly-fit');
  } finally { await browser.close(); }
});

test(`рисунок с компьютера расширяет обзор на телефоне и сохраняет обычный вид у другого участника (${engine.name()})`, async () => {
  const browser = await engine.launch({ headless: true });
  try {
    const room = await seedWhiteboard(browser);
    const desktop = await participant(browser, room, { owner: true });
    const phone = await participant(browser, room, { viewport: { width: 390, height: 844 }, touch: true });
    const workingPeer = await participant(browser, room, { owner: true });
    for (const page of [desktop, phone, workingPeer]) {
      await boardRegion(page).getByRole('status').filter({ hasText: /^Сохранено$/ }).waitFor();
      await assertInitialCamera(page);
    }

    await boardRegion(phone).getByRole('button', { name: 'На весь экран', exact: true }).tap();
    const phoneOverview = await zoomOutToManualLimit(phone);
    await assertBothObjectsFit(phone, { centered: true });
    const workingMarkerBefore = await waitForMarker(workingPeer, { redOnly: true });
    await assertWheelZoomIsBounded(desktop);

    const tools = boardRegion(desktop).getByRole('group', { name: 'Инструменты доски', exact: true });
    await tools.getByLabel('Цвет рисования').fill('#008000');
    await tools.getByRole('button', { name: /^Толщина линии:/ }).click();
    const widthDialog = desktop.getByRole('dialog', { name: 'Толщина линии', exact: true });
    const widthField = widthDialog.getByRole('spinbutton', { name: 'Толщина в пикселях', exact: true });
    await widthField.fill('128');
    await widthField.press('Enter');
    await widthDialog.waitFor({ state: 'hidden' });
    const bounds = await canvas(desktop).boundingBox();
    assert.ok(bounds);
    const isNewStroke = element => element.type === 'freedraw' && element.strokeColor === '#008000' && !element.isDeleted;
    const saved = desktop.waitForResponse(response => response.ok() && sceneChange(response) &&
      response.request().postDataJSON().elements.some(isNewStroke));
    const deliveredToWorkingPeer = workingPeer.waitForResponse(async response =>
      response.ok() && response.request().method() === 'GET' && new URL(response.url()).pathname.endsWith('/whiteboard') &&
      (await response.json()).elements.some(isNewStroke));
    const x = bounds.x + bounds.width * .88, y = bounds.y + bounds.height * .45;
    await desktop.mouse.move(x, y);
    await desktop.mouse.down();
    await desktop.mouse.move(bounds.x + bounds.width * .95, y + bounds.height * .08, { steps: 10 });
    await desktop.mouse.up();
    const stroke = (await saved).request().postDataJSON().elements.find(isNewStroke);
    assert.ok(stroke.x > 9220, 'the desktop user drew beyond the previously visible right-hand object');

    await deliveredToWorkingPeer;
    await assertBothObjectsFit(phone, { centered: true, includeNewStroke: true });
    assert.ok(await zoom(phone) < phoneOverview, 'the phone overview expands to contain the new contribution');
    assert.equal(await zoom(workingPeer), 100, 'a peer working at 100% keeps their own scale');
    assert.deepEqual(await waitForMarker(workingPeer, { redOnly: true }), workingMarkerBefore, 'a peer working at 100% keeps their own position');
    await screenshot(phone, 'phone-overview-with-desktop-stroke');
  } finally { await browser.close(); }
});

test(`при 100% виден контур фигуры больше холста (${engine.name()})`, async () => {
  const browser = await engine.launch({ headless: true });
  try {
    const room = await seedWhiteboard(browser, { largeOutline: true });
    const desktop = await participant(browser, room, { owner: true });
    await boardRegion(desktop).getByRole('status').filter({ hasText: /^Сохранено$/ }).waitFor();
    await assertInitialCamera(desktop);
    await control(desktop, 3).click();
    assert.ok(await zoom(desktop) < 100, 'Fit changed the scale of the oversized outline');
    await resetToActualSize(desktop);

    const phone = await participant(browser, room, { viewport: { width: 390, height: 844 }, touch: true });
    await boardRegion(phone).getByRole('status').filter({ hasText: /^Сохранено$/ }).waitFor();
    await assertInitialCamera(phone);
    await control(phone, 3).tap();
    assert.ok(await zoom(phone) < 100, 'the outline also fits in the candidate canvas');
    await resetToActualSize(phone, true);
  } finally { await browser.close(); }
});
