import "../support/require-isolated-api.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";

const recordedCode = '\n  const example = "<em>строка 😀</em>";\n\treturn example;  ';
const clipboardMarker = "Предыдущее содержимое буфера";
const summaryLabel = "Копирование кода";
const detailButtonLabel = "Показать скопированный код";

function copyPost(response) {
  const request = response.request();
  return request.method() === "POST" && new URL(request.url()).pathname.endsWith("/events")
    && request.postDataJSON()?.eventKind === "copy";
}

async function observeCopy(page, action, expectedStatus = 204) {
  await page.bringToFront();
  await page.evaluate(marker => navigator.clipboard.writeText(marker), clipboardMarker);
  const [response] = await Promise.all([page.waitForResponse(copyPost, { timeout: 7_000 }), action()]);
  assert.equal(response.status(), expectedStatus);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), recordedCode,
    "copy still writes the unmodified editor output to the real clipboard");
  return response.request().postDataJSON();
}

test("candidate editor copy by shortcut and by browser command appears with private expandable text", async () => {
  const browser = await chromium.launch();
  try {
    const options = { viewport: { width: 1440, height: 900 }, permissions: ["clipboard-read", "clipboard-write"] };
    const ownerContext = await browser.newContext(options);
    const owner = await ownerContext.newPage();
    await owner.goto(process.env.E2E_BASE_URL);
    await owner.getByRole("button", { name: "Создать комнату" }).click();
    await owner.getByRole("dialog", { name: "Новая комната", exact: true })
      .getByRole("button", { name: "Создать и войти", exact: true }).click();
    await owner.waitForURL(/\/room\//);
    await owner.locator('[data-testid="room-connection-status"][data-state="online"]').waitFor();

    const guest = await browser.newPage(options);
    await guest.goto(owner.url());
    const namePrompt = guest.getByText("Представьтесь перед входом в комнату");
    await namePrompt.waitFor();
    await guest.getByLabel("Ваше имя").fill("Кандидат копирования");
    await guest.getByRole("button", { name: "Войти в комнату", exact: true }).click();
    await namePrompt.waitFor({ state: "hidden" });
    await guest.locator('[data-testid="room-connection-status"][data-state="online"]').waitFor();
    const editor = guest.getByTestId("room-code-editor-host").getByRole("textbox");
    await editor.click();
    await guest.keyboard.press("ControlOrMeta+A");
    await guest.keyboard.insertText(recordedCode);
    await guest.keyboard.press("ControlOrMeta+A");

    const relay = "**/api/realtime/rooms/*/events";
    const rejectCopy = route => route.request().postDataJSON()?.eventKind === "copy"
      ? route.fulfill({ status: 400, json: { error: "Rejected candidate activity" } })
      : route.continue();
    await guest.route(relay, rejectCopy);
    const rejectedEvent = await observeCopy(guest, () => guest.keyboard.press("ControlOrMeta+C"), 400);
    await guest.unroute(relay, rejectCopy);
    await guest.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await guest.getByText(/Не удалось отправить действие в комнату|Rejected candidate activity/).count(), 0,
      "an activity validation error is not rendered to the candidate");

    const keyboardEvent = await observeCopy(guest, () => guest.keyboard.press("ControlOrMeta+C"));
    assert.notEqual(keyboardEvent.sourceEventId, rejectedEvent.sourceEventId, "the next copy advances past the rejected event");
    const menuEvent = await observeCopy(guest, async () => {
      // Run the browser's native editing command with a trusted click and a
      // retained CodeMirror selection. This exercises the same copy event
      // without sending the Ctrl/Cmd+C keystroke.
      await guest.evaluate(() => {
        const button = document.createElement("button");
        button.textContent = "Invoke browser copy command";
        Object.assign(button.style, { position: "fixed", top: "4px", right: "4px", zIndex: "3000" });
        button.addEventListener("mousedown", event => event.preventDefault());
        button.addEventListener("click", () => {
          button.dataset.copied = String(document.execCommand("copy"));
        });
        document.body.append(button);
      });
      const command = guest.getByRole("button", { name: "Invoke browser copy command", exact: true });
      await command.click();
      assert.equal(await command.getAttribute("data-copied"), "true");
      await command.evaluate(element => element.remove());
    });

    for (const payload of [keyboardEvent, menuEvent]) {
      assert.equal(payload.copyText, recordedCode);
      assert.equal(payload.copyLength, recordedCode.length);
    }
    assert.notEqual(keyboardEvent.sourceEventId, menuEvent.sourceEventId);

    const inviteCode = new URL(owner.url()).pathname.split("/").at(-1);
    const historyPath = `/api/rooms/${encodeURIComponent(inviteCode)}/activity-history`;
    const copyPath = `${historyPath}/${keyboardEvent.sourceEventId}/copy`;
    const guestStatus = await guest.evaluate(async ({ path, eventToken }) => (
      await fetch(path, { headers: { "X-Room-Event-Token": eventToken } })
    ).status, { path: copyPath, eventToken: keyboardEvent.eventToken });
    assert.equal(guestStatus, 403, "a candidate cannot read captured text even with a live room token");
    assert.equal(await guest.getByRole("tab", { name: "Активность", exact: true }).count(), 0);

    const detailRequests = [];
    owner.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith(historyPath + "/") && path.endsWith("/copy")) detailRequests.push(path);
    });
    await owner.bringToFront();
    const activityTab = owner.getByRole("tab", { name: "Активность", exact: true });
    await activityTab.click();
    const entries = owner.getByTestId("activity-timeline-entry").filter({ hasText: summaryLabel });
    const eventIds = entries.getByTestId("activity-timeline-source-id");
    await eventIds.filter({ hasText: keyboardEvent.sourceEventId }).waitFor({ state: "attached" });
    await eventIds.filter({ hasText: menuEvent.sourceEventId }).waitFor({ state: "attached" });
    assert.equal(await owner.getByTestId("activity-copy-text").count(), 0, "collapsed timeline has no copied code");

    const history = await owner.evaluate(async ({ path, invite }) => {
      const token = localStorage.getItem(`owner_token_${invite}`);
      const response = await fetch(path, { headers: { "X-Room-Owner-Token": token } });
      return { status: response.status, page: await response.json() };
    }, { path: historyPath, invite: inviteCode });
    assert.equal(history.status, 200);
    const copies = history.page.events.filter(event => event.eventKind === "copy");
    assert.equal(copies.length, 2);
    assert.ok(copies.every(event => event.copyLength === recordedCode.length && !("copyText" in event && event.copyText != null)),
      "history pages include copy counts but no captured text");

    await entries.first().getByText(/^События \(/).click();
    assert.equal(detailRequests.length, 0, "expanding the group does not fetch the copied text");
    await entries.first().getByRole("button", { name: detailButtonLabel, exact: true }).first().click();
    const detail = owner.getByTestId("activity-copy-text");
    await detail.waitFor();
    assert.equal(await detail.textContent(), recordedCode);
    assert.equal(await detail.locator("em").count(), 0, "clipboard text is rendered literally");
    await entries.first().getByRole("button", { name: "Скрыть скопированный код", exact: true }).click();
    await detail.waitFor({ state: "detached" });

    await owner.reload();
    await owner.locator('[data-testid="room-connection-status"][data-state="online"]').waitFor();
    const otherTab = await ownerContext.newPage();
    await otherTab.goto(new URL("/privacy", owner.url()).href);
    await owner.bringToFront();
    await activityTab.click();
    await entries.first().getByText(/^События \(/).click();
    await entries.first().getByRole("button", { name: detailButtonLabel, exact: true }).first().click();
    await detail.waitFor();
    assert.equal(await detail.textContent(), recordedCode, "copied text survives a new manager session");

    await otherTab.evaluate(invite => {
      const key = `owner_token_${invite}`;
      const token = localStorage.getItem(key);
      if (token == null) throw new Error("Expected room owner credential");
      localStorage.removeItem(key);
      localStorage.setItem(key, token);
    }, inviteCode);
    await detail.waitFor({ state: "detached", timeout: 3_000 });
  } finally {
    await browser.close();
  }
});
