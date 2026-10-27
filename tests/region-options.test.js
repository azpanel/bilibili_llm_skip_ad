import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_REGION_FALLBACK_MODEL } from "../lib/region-routing.js";

let instance = 0;
async function withOptions(sync, run) {
  const keys = ["document", "chrome", "tabler", "setTimeout", "clearTimeout", "requestAnimationFrame"];
  const previous = Object.fromEntries(keys.map((key) => [key, globalThis[key]]));
  const nodes = new Map();
  const local = {};
  function element() {
    const children = new Map();
    return {
      value: "", checked: false, dataset: {}, listeners: {},
      classList: { toggle() {}, remove() {}, add() {} },
      setAttribute() {}, removeAttribute() {}, focus() {}, append() {}, replaceChildren() {},
      addEventListener(type, listener) { this.listeners[type] = listener; },
      querySelector(selector) { if (!children.has(selector)) children.set(selector, element()); return children.get(selector); }
    };
  }
  const query = (selector) => { if (!nodes.has(selector)) nodes.set(selector, element()); return nodes.get(selector); };
  const radios = ["full", "headTail", "chunks"].map((value) => Object.assign(element(), { value }));
  globalThis.document = {
    querySelector: query,
    querySelectorAll: (selector) => selector === '[name="longVideoMode"]' ? radios : [],
    createElement: element
  };
  globalThis.chrome = {
    storage: Object.fromEntries(Object.entries({ sync, local }).map(([area, values]) => [area, {
      get: async (requested) => Object.fromEntries(requested.filter((key) => key in values).map((key) => [key, values[key]])),
      set: async (updates) => Object.assign(values, structuredClone(updates))
    }]))
  };
  globalThis.tabler = { Modal: { getOrCreateInstance: () => ({}) } };
  globalThis.setTimeout = () => 1;
  globalThis.clearTimeout = () => {};
  globalThis.requestAnimationFrame = (callback) => callback();
  try {
    await import(`../options.js?region-options-test=${++instance}`);
    assert.equal(query("#status").textContent || "", "");
    await run({ query, sync, submit: () => query("#settings").listeners.submit({ preventDefault() {} }) });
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
