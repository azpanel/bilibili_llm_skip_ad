import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { resolveModelRouting } from "../lib/region-routing.js";

async function contentHarness() {
  const nodes = new Map();
  const listeners = [];
  const timers = [];
  function element(id = "") {
    const node = {
      textContent: "", children: [], dataset: {}, style: { setProperty() {} },
      classList: { toggle() {}, remove() {}, add() {} },
      setAttribute() {}, getAttribute: () => "", addEventListener() {},
      replaceChildren() { this.children = []; },
      append(...children) { children.forEach((child) => { child.parentElement = this; }); this.children.push(...children); },
      remove() { nodes.delete(this.id); },
      querySelector(selector) {
        if (!nodes.has(selector)) nodes.set(selector, element());
        return nodes.get(selector);
      }
    };
    Object.defineProperty(node, "id", { get: () => id, set: (value) => { id = value; nodes.set(id, node); } });
    if (id) nodes.set(id, node);
    return node;
  }
  const panel = element("bili-ai-ad-skip-panel");
  const orb = element("bili-ai-ad-skip-orb");
  const root = element("bili-ai-ad-skip-root");
  const context = {
    URL, console,
    document: {
      title: "测试视频", documentElement: root,
      getElementById: (id) => nodes.get(id) || null,
      querySelector: (selector) => selector === "video" ? { duration: 120 } : null,
      querySelectorAll: () => [], createElement: () => element(), addEventListener() {}
    },
    window: { __INITIAL_STATE__: {} },
    location: { href: "https://www.bilibili.com/video/BVtest", pathname: "/video/BVtest" },
    chrome: { runtime: { onMessage: { addListener: (listener) => listeners.push(listener) } }, storage: { onChanged: { addListener() {} } } },
    setTimeout: (_callback, delay) => { timers.push(delay); return timers.length; }, clearTimeout() {}
  };
  const source = (await readFile(new URL("../content.js", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  const bootstrap = "  ensurePanel();\n  checkPage();\n  pageCheckTimer = setInterval(checkPage, 1000);";
  assert.ok(source.includes(bootstrap));
  vm.runInNewContext(source.replace(bootstrap, `
    globalThis.contentTest = {
      applyModelRouting, render, invalidateAnalysisRun,
      startRun(runId, key, requestId = null) { analysisRunId = runId; currentBvid = key; localRequestId = requestId; },
      state: () => state
    };`), context);
  context.contentTest.startRun(4, "BVtest");
  return { ...context.contentTest, panel, orb, nodes, timers, receive: (message) => listeners[0](message), context };
}

test("面板和悬浮球显示实际模型及回退原因，重复分片和最终结果不重复弹窗", async () => {
  const harness = await contentHarness();
  const routing = resolveModelRouting("openai/gpt-5", {}, { loc: "HK" });
  const message = { type: "MODEL_ROUTING_UPDATE", analysisRunId: 4, videoKey: "BVtest", routing };
  harness.receive(message);
  assert.equal(harness.panel.querySelector("#bili-ai-model").textContent, routing.effectiveModel);
  assert.match(harness.panel.querySelector("#bili-ai-region-notice").textContent, /香港（HK）.*受地区限制/);
  assert.match(harness.orb.title, /香港（HK）/);
  assert.match(harness.nodes.get("bili-ai-ad-skip-toast").textContent, /本次使用/);
  harness.receive(message);
  harness.applyModelRouting({ model: routing.effectiveModel, modelRouting: [routing, routing] });
  harness.render();
  assert.equal(harness.timers.filter((delay) => delay === 6000).length, 1);
  assert.equal(harness.panel.querySelector("#bili-ai-region-notice").textContent.split("\n").length, 1);
});

test("过期任务、切换视频和失效本机请求的路由及进度消息被忽略", async () => {
  const harness = await contentHarness();
  const routing = resolveModelRouting("openai/gpt-5", {}, { loc: "CN" });
  for (const stale of [
    { analysisRunId: 3, videoKey: "BVtest" },
    { analysisRunId: 4, videoKey: "BVother" },
    { analysisRunId: 4, videoKey: "BVtest", localRequestId: "old-request" }
  ]) {
    harness.receive({ type: "MODEL_ROUTING_UPDATE", routing, ...stale });
    harness.receive({ type: "ANALYSIS_RANGE_PROGRESS", index: 1, total: 2, ...stale });
  }
  assert.equal(harness.state().model, "读取中");
  assert.equal(harness.state().analysis, "未开始");
  assert.equal(harness.timers.length, 0);
  harness.context.location = { href: "https://www.bilibili.com/video/BVother", pathname: "/video/BVother" };
  harness.receive({ type: "MODEL_ROUTING_UPDATE", analysisRunId: 4, videoKey: "BVtest", routing });
  assert.equal(harness.timers.length, 0);
});

test("缓存明确标注历史地区，新分析清空旧提示和弹窗", async () => {
  const harness = await contentHarness();
  const routing = { ...resolveModelRouting("openai/gpt-5", {}, { loc: "HK" }), cached: true };
  harness.applyModelRouting({ model: routing.effectiveModel, modelRouting: [routing] });
  harness.render();
  assert.match(harness.panel.querySelector("#bili-ai-region-notice").textContent, /^缓存结果.*当时/);
  harness.invalidateAnalysisRun();
  harness.render();
  assert.equal(harness.panel.querySelector("#bili-ai-region-notice").hidden, true);
  assert.equal(harness.nodes.has("bili-ai-ad-skip-toast"), false);
});

test("检测失败提示明确区分继续、回退和停止", async () => {
  const harness = await contentHarness();
  for (const [action, expected] of [["continue", /继续使用所选模型/], ["fallback", /使用回退模型/], ["stop", /停止本次分析/]]) {
    const routing = resolveModelRouting("openai/gpt-5", { regionDetectionFailureAction: action }, { detectionError: "offline" });
    harness.applyModelRouting({ model: routing.effectiveModel, modelRouting: [routing] });
    harness.render();
    assert.match(harness.panel.querySelector("#bili-ai-region-notice").textContent, expected);
    assert.match(harness.panel.querySelector("#bili-ai-region-notice").textContent, /offline/);
    if (action === "stop") assert.equal(harness.panel.querySelector("#bili-ai-model").textContent, "未发送请求");
  }
});
