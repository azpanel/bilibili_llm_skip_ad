import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_REGION_FALLBACK_MODEL } from "../lib/region-routing.js";
import { mergeHistoryBackup } from "../lib/history.js";

let instance = 0;
async function withOptions(sync, run, local = {}) {
  const keys = ["document", "chrome", "tabler", "setTimeout", "clearTimeout", "requestAnimationFrame"];
  const previous = Object.fromEntries(keys.map((key) => [key, globalThis[key]]));
  const nodes = new Map();
  const created = [];
  function element() {
    const children = new Map();
    const classes = new Set();
    return {
      value: "", checked: false, dataset: {}, listeners: {},
      classList: { toggle(name, force) { const enabled = force ?? !classes.has(name); if (enabled) classes.add(name); else classes.delete(name); }, remove(name) { classes.delete(name); }, add(name) { classes.add(name); }, contains(name) { return classes.has(name); } },
      setAttribute() {}, removeAttribute() {}, focus() {}, append(...items) { this.children.push(...items); }, replaceChildren() { this.children = []; },
      children: [], style: { setProperty() {} }, click() { this.clicked = true; }, remove() {},
      addEventListener(type, listener) { const previous = this.listeners[type]; this.listeners[type] = previous ? async (event) => { await previous(event); return listener(event); } : listener; },
      querySelector(selector) { if (!children.has(selector)) children.set(selector, element()); return children.get(selector); }
    };
  }
  const query = (selector) => { if (!nodes.has(selector)) nodes.set(selector, element()); return nodes.get(selector); };
  const radios = ["full", "headTail", "chunks"].map((value) => Object.assign(element(), { value }));
  const tabs = ["connection", "rules", "prompt", "skip-users", "interface", "statistics", "history", "transfer"].map((name) => {
    const tab = query(`#tab-${name}`); tab.dataset.tab = name; return tab;
  });
  globalThis.document = {
    querySelector: query,
    querySelectorAll: (selector) => selector === '[name="longVideoMode"]' ? radios : selector === '[data-bs-toggle="tab"]' ? tabs : [],
    createElement: (tag) => { const node = element(); node.tag = tag; created.push(node); return node; }, body: element()
  };
  globalThis.chrome = {
    runtime: { sendMessage: async (message) => {
      if (message.type === "GET_ANALYSIS_HISTORY") return { status: "completed", records: local.analysisHistory || [] };
      if (message.type === "RESTORE_ANALYSIS_HISTORY") {
        const { records, ...counts } = mergeHistoryBackup(local.analysisHistory || [], message.records);
        local.analysisHistory = records;
        return { status: "completed", ...counts };
      }
    } },
    storage: Object.fromEntries(Object.entries({ sync, local }).map(([area, values]) => [area, {
      get: async (requested) => Object.fromEntries(requested.filter((key) => key in values).map((key) => [key, values[key]])),
      set: async (updates) => Object.assign(values, structuredClone(updates))
    }]))
  };
  globalThis.tabler = { Tooltip: { getOrCreateInstance() {} }, Modal: { getOrCreateInstance: (node) => ({ show() { node.open = true; }, hide() { node.open = false; node.listeners["hidden.bs.modal"]?.(); } }) } };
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

test("导入导出隐藏保存区域并阻止表单提交，切回设置后恢复且保留输入", async () => {
  await withOptions({}, async ({ query, sync, submit }) => {
    query("#model").value = "unsaved/model";
    await query("#tab-transfer").listeners["shown.bs.tab"]();
    assert.equal(query("#settings-footer").classList.contains("d-none"), true);
    await submit();
    assert.equal(sync.model, undefined);
    await query("#tab-connection").listeners["shown.bs.tab"]();
    assert.equal(query("#settings-footer").classList.contains("d-none"), false);
    assert.equal(query("#model").value, "unsaved/model");
    await submit();
    assert.equal(sync.model, "unsaved/model");
  });
});

test("明文密钥提示仅在勾选时显示，导入结果留在对应卡片", async () => {
  await withOptions({}, async ({ query }) => {
    const option = query("#export-api-key");
    const warning = query("#export-key-warning");
    assert.equal(warning.classList.contains("d-none"), true);
    option.checked = true;
    option.listeners.change();
    assert.equal(warning.classList.contains("d-none"), false);
    option.checked = false;
    option.listeners.change();
    assert.equal(warning.classList.contains("d-none"), true);
    await selectConfig(query, "{bad");
    assert.match(query("#import-config-result").textContent, /导入失败/);
    assert.equal(query("#export-config-result").textContent || "", "");
    assert.equal(query("#status").textContent || "", "");
  });
});
async function selectConfig(query, text) {
  query("#import-config-file").files = [{ text: async () => text }];
  await query("#import-config-file").listeners.change();
}

test("版本2导入预览历史时间范围，确认合并并刷新列表，非法历史不写入", async () => {
  const local = { analysisHistory: [{ aid: "1", recognizedAt: 1000, segments: [] }] };
  await withOptions({}, async ({ query }) => {
    const text = configFile({ skippedUploaderMids: ["123"] }, { version: 2, analysisHistory: [{ aid: "2", recognizedAt: 2000, segments: [] }] });
    await selectConfig(query, text);
    assert.match(query("#import-config-summary").children.at(-1).textContent, /1 条.*500 条/);
    assert.equal(local.analysisHistory.length, 1);
    await query("#confirm-import-config").listeners.click();
    assert.equal(local.analysisHistory.length, 2);
    assert.equal(query("#history-list").children.length, 2);
    assert.match(query("#import-config-result").textContent, /历史新增 1 条/);
    await selectConfig(query, configFile({ model: "bad" }, { version: 2, analysisHistory: [{ aid: "2", segments: [] }] }));
    assert.match(query("#import-config-result").textContent, /识别历史无效/);
    assert.notEqual(query("#model").value, "bad");
  }, local);
});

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
    assert.equal(query("#import-config-result").textContent, "配置已导入并保存。");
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
    assert.match(query("#import-config-result").textContent, /无法解析/);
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
    await withOptions({ model: "stored/model", skippedUploaderMids: ["123"] }, async ({ query, created }) => {
      query("#model").value = "unsaved/model";
      query("#history-only-with-ads").checked = true;
      for (const include of [false, true]) {
        query("#export-api-key").checked = include;
        await query("#export-config").listeners.click();
        const file = JSON.parse(await blob.text());
        assert.equal(file.settings.model, "stored/model");
        assert.deepEqual(file.settings.skippedUploaderMids, ["123"]);
        assert.equal(file.analysisHistory.length, 2);
        assert.equal(file.statistics.daily.reduce((sum, row) => sum + row.recordCount, 0), 2);
        assert.equal(file.apiKey, include ? "secret" : undefined);
        assert.equal(created.findLast((node) => node.tag === "a").clicked, true);
      }
    }, { openRouterApiKey: "secret", analysisHistory: [{ aid: "1", recognizedAt: 1000, segments: [] }, { aid: "2", recognizedAt: 2000, segments: [{ start: 0, end: 1 }] }] });
  } finally { URL.createObjectURL = previous; }
});

test("历史读取失败时拒绝生成不完整备份", async () => {
  await withOptions({}, async ({ query, created }) => {
    chrome.runtime.sendMessage = async () => ({ status: "failed", error: "历史读取失败" });
    await query("#export-config").listeners.click();
    assert.match(query("#export-config-result").textContent, /导出失败.*历史读取失败/);
    assert.equal(created.some((node) => node.tag === "a"), false);
    assert.equal(query("#export-config").disabled, false);
  });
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
