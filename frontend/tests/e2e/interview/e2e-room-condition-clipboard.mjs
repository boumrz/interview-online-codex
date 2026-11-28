import "../support/require-isolated-api.mjs";
import assert from "node:assert/strict";
import { chromium } from "playwright";

const webBaseUrl = process.env.E2E_BASE_URL;
const conditionHeading = "Сложите значения в массиве";
const conditionBody = "Верните сумму элементов перед сортировкой.";
const conditionLink = "Ссылка на пример массива";
const conditionText = [conditionHeading, conditionBody, conditionLink];
const codeSnippet = "const result = 42;";
const clipboardMarker = "Предыдущее содержимое буфера";

async function exposedAXNodes(page) {
  const session = await page.context().newCDPSession(page);
  try {
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    return nodes.filter(node => !node.ignored);
  } finally {
    await session.detach();
  }
}

function exposesText(nodes, text) {
  return nodes.some(node => [node.name, node.value, node.description]
    .some(property => typeof property?.value === "string" && property.value.includes(text)));
}

async function assertCandidateReadingView(page, preview, mode, toolbarAction) {
  await Promise.all(conditionText.map(text => preview.getByText(text, { exact: true }).waitFor()));
  const link = preview.locator("a").filter({ hasText: conditionLink });
  assert.equal(await link.evaluate(element => {
    element.focus();
    return element === document.activeElement;
  }), false, `candidate ${mode} condition link cannot take focus`);
  const nodes = await exposedAXNodes(page);
  for (const text of conditionText) {
    assert.equal(exposesText(nodes, text), false, `candidate ${mode} exposes condition in Chromium's accessibility tree: ${text}`);
  }
  assert.ok(nodes.some(node => node.role?.value === "button" && node.name?.value === toolbarAction),
    `candidate ${mode} must expose its briefing toolbar action`);
  assert.ok(nodes.some(node => node.role?.value === "region" && node.name?.value === "Условие задачи"),
    `candidate ${mode} must expose the labelled reading region`);
  assert.ok(exposesText(nodes, "Текущий шаг"), `candidate ${mode} must expose other room text`);
}

async function selectText(locator) {
  await locator.evaluate((element) => {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
  });
}

async function copySelection(page) {
  await page.keyboard.press("ControlOrMeta+C");
  return page.evaluate(() => navigator.clipboard.readText());
}

async function assertClipboardUnchanged(page, select, label) {
  await page.bringToFront();
  await page.evaluate((marker) => navigator.clipboard.writeText(marker), clipboardMarker);
  await select();
  assert.equal(await copySelection(page), clipboardMarker, label);
  await page.evaluate(() => window.getSelection().removeAllRanges());
}

const browser = await chromium.launch({ headless: true });

try {
  const contextOptions = {
    viewport: { width: 1440, height: 900 },
    permissions: ["clipboard-read", "clipboard-write"],
  };
  const owner = await browser.newPage(contextOptions);
  owner.setDefaultTimeout(15_000);
  await owner.goto(webBaseUrl);
  await owner.getByRole("button", { name: "Создать комнату" }).click();
  await owner.getByRole("dialog", { name: "Новая комната" })
    .getByRole("button", { name: "Создать и войти" }).click();
  await owner.waitForURL(/\/room\//);
  await owner.locator('[data-testid="room-connection-status"][data-state="online"]').waitFor();

  const condition = owner.getByRole("region", { name: "Условие", exact: true });
  const source = condition.getByTestId("room-markdown-editor").locator(".cm-content");
  await source.click();
  await owner.keyboard.press("ControlOrMeta+A");
  await owner.keyboard.insertText(`# ${conditionHeading}\n\n${conditionBody}\n\n[${conditionLink}](https://example.org/)`);
  const ownerHeading = condition.getByRole("heading", { name: conditionHeading, exact: true });
  await ownerHeading.waitFor();
  const ownerAX = await exposedAXNodes(owner);
  assert.ok(ownerAX.some(node => node.role?.value === "heading" && node.name?.value === conditionHeading), "owner's condition heading remains exposed");
  assert.ok(ownerAX.some(node => node.role?.value === "link" && node.name?.value === conditionLink), "owner's condition link remains exposed");
  assert.ok(exposesText(ownerAX, conditionBody), "owner's condition body remains exposed");

  const candidate = await browser.newPage(contextOptions);
  candidate.setDefaultTimeout(15_000);
  await candidate.goto(owner.url());
  const namePrompt = candidate.getByText("Представьтесь перед входом в комнату");
  await namePrompt.waitFor();
  await candidate.getByLabel("Ваше имя").fill("Кандидат проверки буфера");
  await candidate.getByRole("button", { name: "Войти в комнату", exact: true }).click();
  await namePrompt.waitFor({ state: "hidden" });
  const preview = candidate.getByTestId("room-markdown-preview");
  const heading = preview.getByText(conditionHeading, { exact: true });
  const candidateCode = candidate.getByTestId("room-code-editor-host").getByRole("textbox");
  await candidateCode.waitFor();
  await assertCandidateReadingView(candidate, preview, "Code", "Развернуть markdown");

  await assertClipboardUnchanged(candidate, () => selectText(heading), "candidate condition cannot be copied in Code");
  const headingBox = await heading.boundingBox();
  await candidate.mouse.dblclick(headingBox.x + 8, headingBox.y + 8);
  const pointerSelection = await candidate.evaluate(() => window.getSelection().toString());
  assert.ok(!pointerSelection.includes(conditionHeading.split(" ")[0]), "mouse selection skips the candidate condition");
  await assertClipboardUnchanged(candidate, async () => {
    await selectText(candidate.locator("body"));
    const selectedRange = await candidate.evaluate(() => window.getSelection().getRangeAt(0).toString());
    assert.ok(selectedRange.includes(conditionHeading) && selectedRange.includes("Текущий шаг"), "selection spans the condition and other room text");
  }, "selecting the page cannot copy the candidate condition");

  await candidateCode.click();
  await candidate.keyboard.press("ControlOrMeta+A");
  await candidate.keyboard.insertText(codeSnippet);
  await candidate.keyboard.press("ControlOrMeta+A");
  assert.equal(await copySelection(candidate), codeSnippet, "candidate can still copy code");

  const otherText = candidate.getByTestId("room-current-published-step-title");
  await otherText.click();
  await selectText(otherText);
  assert.equal(await copySelection(candidate), await otherText.innerText(), "candidate can still copy other room text");

  await candidate.getByRole("button", { name: "Развернуть markdown", exact: true }).click();
  await assertCandidateReadingView(candidate, preview, "fullscreen", "Свернуть markdown");
  await assertClipboardUnchanged(candidate, () => selectText(heading), "candidate condition cannot be copied in local fullscreen");
  await candidate.keyboard.press("Escape");

  await owner.bringToFront();
  await ownerHeading.click();
  await selectText(ownerHeading);
  assert.equal(await copySelection(owner), conditionHeading, "owner can copy the condition");

  await owner.getByTestId("room-editor-mode-switch").click();
  await owner.locator(".ant-select-dropdown:visible").getByText("Markdown", { exact: true }).click();
  await owner.getByRole("dialog", { name: "Изменить режим комнаты?" })
    .getByRole("button", { name: "Изменить режим", exact: true }).click();
  await candidateCode.waitFor({ state: "hidden" });
  await assertCandidateReadingView(candidate, preview, "Markdown", "Развернуть markdown");
  await assertClipboardUnchanged(candidate, () => selectText(heading), "candidate condition cannot be copied in Markdown");

  console.log("ROOM_CONDITION_CLIPBOARD_AND_AX_OK");
} finally {
  await browser.close();
}
