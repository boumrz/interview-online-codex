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
const names = ['Уменьшить масштаб', 'Сбросить масштаб', 'Увеличить масштаб', 'Вписать доску'];
const control = (page, index) => boardRegion(page).getByRole('button', { name: names[index], exact: true });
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
  await page.locator('[data-testid="room-connection-status"][data-state="online"]').waitFor();
  return page;
}

async function seedWhiteboard(browser) {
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
  const update = await owner.request.post(sent.url(), { headers: sent.headers(), data: {
    boardId: draft.boardId, baseSequence: sequence, operationId: randomUUID(), elements: [left, right],
  } });
  assert.equal(update.status(), 200, await update.text());
  await owner.context().close();
  return room;
}

async function zoom(page) {
  const readout = control(page, 1);
  const text = await readout.innerText();
  const value = Number(text.replace('%', '').replace(',', '.').trim());
  assert.ok(value > 0, `invalid zoom readout: ${text}`);
  return value;
}

async function assertControlsInView(page) {
  const viewport = page.viewportSize();
  for (const [index, name] of names.entries()) {
    const button = control(page, index);
    assert.equal(await button.count(), 1, `${name} is available without opening a submenu`);
    const rect = await button.boundingBox();
    assert.ok(rect && rect.width >= 40 && rect.height >= 40, `${name} has a useful touch target`);
    assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= viewport.width + 1 && rect.y + rect.height <= viewport.height + 1, `${name} fits the viewport: ${JSON.stringify(rect)}`);
  }
}

async function assertBothObjectsFit(page) {
  const visible = await page.waitForFunction(() => {
    const layer = document.querySelector('[data-testid="room-whiteboard-canvas"] canvas.static');
    const dock = document.querySelector('[data-testid="whiteboard-navigation"]');
    if (!layer?.width || !layer.height || !dock?.offsetHeight) return false;
    const layerBounds = layer.getBoundingClientRect();
    const dockTop = (dock.getBoundingClientRect().top - layerBounds.top) * layer.height / layerBounds.height;
    const buffer = layer.getContext('2d').getImageData(0, 0, layer.width, layer.height).data;
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (let offset = 0; offset < buffer.length; offset += 4) {
      const r = buffer[offset], g = buffer[offset + 1], b = buffer[offset + 2];
      if (buffer[offset + 3] < 240) continue;
      const red = r === 208 && g === 0 && b === 24;
      const blue = r === 0 && g === 87 && b === 194;
      if (!red && !blue) continue;
      const x = (offset / 4) % layer.width;
      const y = Math.floor((offset / 4) / layer.width);
      if (red) left = Math.min(left, x);
      if (blue) right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
    return left >= 4 && right > left && right <= layer.width - 5 && top >= 4 && bottom > top && bottom < dockTop
      ? { left, right, top, bottom } : false;
  }, undefined, { timeout: 5000 });
  return visible.jsonValue();
}

async function touchCanvas(page, fittedZoom) {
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
    await touch('touchStart', [finger(1, x - 65, y), finger(2, x + 65, y)]);
    await touch('touchMove', [finger(1, x - 49, y), finger(2, x + 49, y)]);
    await touch('touchMove', [finger(1, x - 39, y), finger(2, x + 39, y)]);
    await touch('touchEnd');
    assert.ok(await zoom(page) < fittedZoom, 'a real two-finger pinch zooms out below the old limit');
    const beforePan = await assertBothObjectsFit(page);
    await touch('touchStart', [finger(1, x - 40, y), finger(2, x + 40, y)]);
    await touch('touchMove', [finger(1, x - 32, y), finger(2, x + 48, y)]);
    await touch('touchMove', [finger(1, x - 26, y), finger(2, x + 54, y)]);
    await touch('touchEnd');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const afterPan = await assertBothObjectsFit(page);
    assert.ok(afterPan.left > beforePan.left + 3, 'two-finger dragging pans the visible drawing');

    await hand.tap();
    assert.equal(await hand.getAttribute('aria-pressed'), 'true');
    await touch('touchStart', [finger(1, x, y)]);
    await touch('touchMove', [finger(1, x - 12, y)]);
    await touch('touchMove', [finger(1, x - 26, y)]);
    await touch('touchEnd');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const afterHandPan = await assertBothObjectsFit(page);
    assert.ok(afterHandPan.left < afterPan.left - 3, 'one-finger dragging pans the board while Hand is active');
    assert.equal(writes, 0, 'camera gestures publish no whiteboard writes');
    await hand.tap();
    assert.equal(await hand.getAttribute('aria-pressed'), 'false');

    await control(page, 1).tap();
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

test(`широкая доска на телефоне и планшете помещается целиком и отдаляется ниже 10% (${engine.name()})`, async () => {
  const browser = await engine.launch({ headless: true });
  try {
    const room = await seedWhiteboard(browser);
    const desktop = await participant(browser, room, { owner: true });
    await boardRegion(desktop).getByRole('status').filter({ hasText: /^Сохранено$/ }).waitFor();
    const desktopZoom = surface(desktop).locator('.reset-zoom-button');
    await desktopZoom.waitFor();
    await desktopZoom.click();
    assert.equal(await desktopZoom.innerText(), '100%');
    for (const [viewport, owner] of [[{ width: 390, height: 844 }, false], [{ width: 820, height: 1180 }, true]]) {
      const page = await participant(browser, room, { owner, viewport, touch: true });
      const panel = boardRegion(page);
      await panel.getByRole('status').filter({ hasText: /^Сохранено$/ }).waitFor();
      await canvas(page).waitFor();
      await panel.getByRole('button', { name: 'На весь экран', exact: true }).tap();
      await panel.getByRole('button', { name: 'Вернуться в комнату', exact: true }).waitFor();
      await assertControlsInView(page);
      await control(page, 1).tap();
      assert.equal(await zoom(page), 100);
      await control(page, 3).tap();
      const fitted = await zoom(page);
      assert.ok(fitted < 10, `fit must go below 10%, got ${fitted}%`);
      await assertBothObjectsFit(page);
      await control(page, 0).tap();
      const zoomedOut = await zoom(page);
      assert.ok(zoomedOut < fitted, 'zoom out continues below the old limit');
      await control(page, 2).tap();
      assert.ok(await zoom(page) > zoomedOut, 'zoom in works in the same overview range');
      await control(page, 3).tap();
      await assertBothObjectsFit(page);
      await screenshot(page, owner ? 'tablet-fit' : 'phone-fit');
      if (!owner && engine === chromium) {
        await touchCanvas(page, fitted);
        await control(page, 3).tap();
        await assertBothObjectsFit(page);
      }
      if (owner) {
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
        await control(page, 3).tap();
        await assertBothObjectsFit(page);
        await screenshot(page, 'tablet-landscape-fit');
      }
      await panel.getByRole('button', { name: 'Вернуться в комнату', exact: true }).tap();
      await control(page, 3).scrollIntoViewIfNeeded();
      await assertControlsInView(page);
      await control(page, 3).tap();
      await assertBothObjectsFit(page);
      assert.equal(await desktopZoom.innerText(), '100%', 'the other participant keeps their own camera');
      await page.context().close();
    }

    const finish = await fetch(`${api}/rooms/${room.inviteCode}/verdict`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Room-Owner-Token': room.ownerToken }, body: JSON.stringify({ verdict: 'HIRE' }) });
    assert.equal(finish.status, 200);
    const candidate = await participant(browser, room, { viewport: { width: 390, height: 844 }, touch: true });
    await boardRegion(candidate).getByRole('status').filter({ hasText: /Только просмотр/ }).waitFor();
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
