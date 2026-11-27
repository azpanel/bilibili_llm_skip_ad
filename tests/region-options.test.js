import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_REGION_FALLBACK_MODEL } from "../lib/region-routing.js";

let instance = 0;
async function withOptions(sync, run, local = {}) {
  const keys = ["document", "chrome", "tabler", "setTimeout", "clearTimeout", "requestAnimationFrame"];
  const previous = Object.fromEntries(keys.map((key) => [key, globalThis[key]]));
  const nodes = new Map();
  const created = [];
  function element() {
    const children = new Map();
    return {
      value: "", checked: false, dataset: {}, listeners: {},
      classList: { toggle() {}, remove() {}, add() {} },
      setAttribute() {}, removeAttribute() {}, focus() {}, append(...items) { this.children.push(...items); }, replaceChildren() { this.children = []; },
      children: [], click() { this.clicked = true; }, remove() {},
      addEventListener(type, listener) { this.listeners[type] = listener; },
      querySelector(selector) { if (!children.has(selector)) children.set(selector, element()); return children.get(selector); }
    };
  }
  const query = (selector) => { if (!nodes.has(selector)) nodes.set(selector, element()); return nodes.get(selector); };
  const radios = ["full", "headTail", "chunks"].map((value) => Object.assign(element(), { value }));
  globalThis.document = {
    querySelector: query,
    querySelectorAll: (selector) => selector === '[name="longVideoMode"]' ? radios : [],
    createElement: (tag) => { const node = element(); node.tag = tag; created.push(node); return node; }, body: element()
  };
  globalThis.chrome = {
    storage: Object.fromEntries(Object.entries({ sync, local }).map(([area, values]) => [area, {
      get: async (requested) => Object.fromEntries(requested.filter((key) => key in values).map((key) => [key, values[key]])),
      set: async (updates) => Object.assign(values, structuredClone(updates))
    }]))
  };
  globalThis.tabler = { Modal: { getOrCreateInstance: (node) => ({ show() { node.open = true; }, hide() { node.open = false; node.listeners["hidden.bs.modal"]?.(); } }) } };
  globalThis.setTimeout = () => 1;
  globalThis.clearTimeout = () => {};
  globalThis.requestAnimationFrame = (callback) => callback();
  try {
    await import(`../options.js?region-options-test=${++instance}`);
    assert.equal(query("#status").textContent || "", "");
    await run({ query, sync, local, created, submit: () => query("#settings").listeners.submit({ preventDefault() {} }) });
  } finally {
    keys.forEach((key) => { globalThis[key] = previous[key]; });
  }
}

test("设置页从旧配置加载默认回退及继续策略，空白保存恢复默认模型", async () => {
  await withOptions({}, async ({ query, sync, submit }) => {
    assert.equal(query("#region-fallback-model").value, DEFAULT_REGION_FALLBACK_MODEL);
    assert.equal(query("#region-detection-failure-action").value, "continue");
    query("#region-fallback-model").value = "  ";
    await submit();
    assert.equal(sync.regionFallbackModel, DEFAULT_REGION_FALLBACK_MODEL);
    assert.equal(sync.regionDetectionFailureAction, "continue");
    assert.equal(query("#region-fallback-model").value, DEFAULT_REGION_FALLBACK_MODEL);
    assert.equal(query("#status").textContent, "设置已保存。");
  });
});

const configFile = (settings, extra = {}) => JSON.stringify({ format: "bilibili-ai-ad-skip-config", version: 1, settings, ...extra });
async function selectConfig(query, text) {
  query("#import-config-file").files = [{ text: async () => text }];
  await query("#import-config-file").listeners.change();
}

test("导入预览不写入，取消保留设置，确认后刷新并持久化所有配置", async () => {
  const sync = { model: "old/model", prompt: "old prompt" };
  const local = { openRouterApiKey: "old-key", modelCandidates: ["old/model"] };
  await withOptions(sync, async ({ query }) => {
    const text = configFile({ model: "new/model", modelCandidates: ["new/model"], skippedUploaderMids: ["123"], displayCurrency: "CNY" });
    await selectConfig(query, text);
    assert.equal(sync.model, "old/model");
    assert.equal(query("#import-config-modal").open, true);
    query("#import-config-modal").listeners["hidden.bs.modal"]();
    await query("#confirm-import-config").listeners.click();
    assert.equal(sync.model, "old/model");
    await selectConfig(query, text);
    await query("#confirm-import-config").listeners.click();
    assert.equal(query("#model").value, "new/model");
    assert.equal(sync.prompt, "old prompt");
    assert.equal(sync.displayCurrency, "CNY");
    assert.deepEqual(sync.skippedUploaderMids, ["123"]);
    assert.deepEqual(local.modelCandidates, ["new/model"]);
    assert.equal(local.openRouterApiKey, "old-key");
    assert.equal(query("#status").textContent, "配置已导入并保存。");
  }, local);
  await withOptions(sync, async ({ query }) => {
    assert.equal(query("#model").value, "new/model");
    assert.equal(query("#statistics-currency-code").textContent, "CNY");
  }, local);
});

test("密钥预览不泄露明文，确认后覆盖密钥；非法文件不写入", async () => {
  await withOptions({}, async ({ query, local }) => {
    await selectConfig(query, configFile({}, { apiKey: "new-secret" }));
    assert.equal(query("#import-config-summary").children.some((node) => node.textContent.includes("new-secret")), false);
    await query("#confirm-import-config").listeners.click();
    assert.equal(local.openRouterApiKey, "new-secret");
    await selectConfig(query, "{ broken");
    assert.match(query("#status").textContent, /无法解析/);
    assert.equal(local.openRouterApiKey, "new-secret");
  });
});

test("存储失败显示部分保存提示并保留弹窗，恢复按钮", async () => {
  await withOptions({}, async ({ query }) => {
    await selectConfig(query, configFile({ model: "new/model" }));
    chrome.storage.sync.set = async () => { throw new Error("quota"); };
    await query("#confirm-import-config").listeners.click();
    assert.equal(query("#import-config-modal").open, true);
    assert.match(query("#import-config-notice").textContent, /部分配置可能已保存.*quota/);
    assert.equal(query("#confirm-import-config").disabled, false);
    assert.notEqual(query("#model").value, "new/model");
  });
});

test("导出读取已保存值，密钥默认排除、勾选后包含", async () => {
  const previous = URL.createObjectURL;
  let blob;
  URL.createObjectURL = (value) => { blob = value; return "blob:test"; };
  try {
    await withOptions({ model: "stored/model" }, async ({ query, created }) => {
      query("#model").value = "unsaved/model";
      for (const include of [false, true]) {
        query("#export-api-key").checked = include;
        await query("#export-config").listeners.click();
        const file = JSON.parse(await blob.text());
        assert.equal(file.settings.model, "stored/model");
        assert.equal(file.apiKey, include ? "secret" : undefined);
        assert.equal(created.findLast((node) => node.tag === "a").clicked, true);
      }
    }, { openRouterApiKey: "secret" });
  } finally { URL.createObjectURL = previous; }
});

test("设置页保存并重新加载三种失败策略和自定义回退模型", async () => {
  for (const action of ["continue", "fallback", "stop"]) {
    const settings = { model: "anthropic/claude-sonnet-4" };
    await withOptions(settings, async ({ query, submit }) => {
      query("#region-fallback-model").value = " custom/model ";
      query("#region-detection-failure-action").value = action;
      await submit();
      assert.equal(settings.regionFallbackModel, "custom/model");
      assert.equal(settings.regionDetectionFailureAction, action);
      assert.equal(settings.model, "anthropic/claude-sonnet-4");
    });
    await withOptions(settings, async ({ query }) => {
      assert.equal(query("#region-fallback-model").value, "custom/model");
      assert.equal(query("#region-detection-failure-action").value, action);
    });
  }
});
