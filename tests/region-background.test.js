import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_REGION_FALLBACK_MODEL, REGION_TRACE_URL } from "../lib/region-routing.js";

let instance = 0;
const LLM_URL = "https://openrouter.ai/api/v1/chat/completions";
const routingContext = { analysisRunId: 4, videoKey: "BVtest" };
const analysis = { type: "ANALYZE", bvid: "BVtest", timeline: "[00:01 - 00:03] 内容", duration: 120, metadata: { bvid: "BVtest" }, routingContext };

async function withBackground(settings, handleFetch, run) {
  const previous = { chrome: globalThis.chrome, fetch: globalThis.fetch, setTimeout: globalThis.setTimeout };
  const listeners = [];
  const events = [];
  const stores = { local: { openRouterApiKey: "test-key" }, sync: { model: "openai/gpt-5", ...settings }, session: {} };
  globalThis.chrome = {
    runtime: { onMessage: { addListener: (listener) => listeners.push(listener) } },
    tabs: { sendMessage: async (tabId, message) => { events.push({ tabId, ...message }); } },
    storage: Object.fromEntries(Object.entries(stores).map(([area, data]) => [area, {
      get: async (keys) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((key) => key in data).map((key) => [key, data[key]])),
      set: async (values) => Object.assign(data, structuredClone(values))
    }]))
  };
  globalThis.fetch = handleFetch;
  // Only shorten the local transcription polling delay, leaving network timeouts intact.
  globalThis.setTimeout = (callback, delay, ...args) => previous.setTimeout(callback, delay === 1200 ? 0 : delay, ...args);
  try {
    await import(`../background.js?region-test=${++instance}`);
    const send = (message) => new Promise((resolve, reject) => {
      try {
        const handled = listeners.some((listener) => listener(message, { tab: { id: 7 } }, resolve) === true);
        if (!handled) reject(new Error(`Unhandled message ${message.type}`));
      } catch (error) { reject(error); }
    });
    await run({ send, events, stores });
  } finally {
    globalThis.chrome = previous.chrome;
    globalThis.fetch = previous.fetch;
    globalThis.setTimeout = previous.setTimeout;
  }
}

function llmResponse(segments = []) {
  return Response.json({ choices: [{ message: { content: JSON.stringify({ segments }) } }], usage: { total_tokens: 10, cost: 0.001 } });
}

test("历史恢复与读取、删除按队列执行，读取等待写入完成", async () => {
  await withBackground({}, async () => { throw new Error("不应访问网络"); }, async ({ send, stores }) => {
    const write = chrome.storage.local.set;
    let release;
    let entered;
    const blocked = new Promise((resolve) => { release = resolve; });
    const started = new Promise((resolve) => { entered = resolve; });
    chrome.storage.local.set = async (updates) => { entered(); await blocked; return write(updates); };
    const restore = send({ type: "RESTORE_ANALYSIS_HISTORY", records: [{ aid: "1", recognizedAt: 1000, segments: [] }] });
    await started;
    let readCompleted = false;
    const read = send({ type: "GET_ANALYSIS_HISTORY" }).then((result) => { readCompleted = true; return result; });
    const remove = send({ type: "DELETE_ANALYSIS_HISTORY", id: "av1" });
    await Promise.resolve();
    assert.equal(readCompleted, false);
    release();
    assert.equal((await restore).added, 1);
    assert.equal((await read).records.length, 1);
    assert.equal((await remove).status, "completed");
    assert.deepEqual(stores.local.analysisHistory, []);
  });
});

test("历史恢复校验失败不写入，存储失败后队列仍支持恢复、读取和删除", async () => {
  await withBackground({}, async () => { throw new Error("不应访问网络"); }, async ({ send, stores }) => {
    const record = { aid: "1", recognizedAt: 1000, segments: [] };
    assert.equal((await send({ type: "RESTORE_ANALYSIS_HISTORY", records: [{ ...record, recognizedAt: null }] })).status, "failed");
    assert.equal(stores.local.analysisHistory, undefined);
    const write = chrome.storage.local.set;
    chrome.storage.local.set = async () => { throw new Error("quota"); };
    assert.equal((await send({ type: "RESTORE_ANALYSIS_HISTORY", records: [record] })).status, "failed");
    chrome.storage.local.set = write;
    assert.equal((await send({ type: "RESTORE_ANALYSIS_HISTORY", records: [record] })).added, 1);
    assert.equal((await send({ type: "RESTORE_ANALYSIS_HISTORY", records: [record] })).duplicates, 1);
    assert.equal((await send({ type: "RESTORE_ANALYSIS_HISTORY", records: [] })).removed, 0);
    assert.equal((await send({ type: "GET_ANALYSIS_HISTORY" })).records.length, 1);
    assert.equal((await send({ type: "DELETE_ANALYSIS_HISTORY", id: "av1" })).status, "completed");
  });
});

test("恢复与实时识别并行时两者的历史都保留", async () => {
  await withBackground({}, async (url) => url === REGION_TRACE_URL ? new Response("loc=US") : llmResponse(), async ({ send, stores }) => {
    const results = await Promise.all([
      send({ type: "RESTORE_ANALYSIS_HISTORY", records: [{ aid: "1", recognizedAt: 1000, segments: [] }] }),
      send(analysis)
    ]);
    assert.ok(results.every((result) => result.status === "completed"));
    assert.deepEqual(new Set(stores.local.analysisHistory.map((record) => record.id)), new Set(["av1", "bvtest"]));
  });
});

test("后台先检测后请求，使用默认回退且历史、调试、实时消息与缓存一致", async () => {
  const calls = [];
  await withBackground({}, async (url, options) => {
    calls.push(url);
    if (url === REGION_TRACE_URL) return new Response("ip=127.0.0.1\nloc=HK\n");
    assert.equal(url, LLM_URL);
    assert.equal(JSON.parse(options.body).model, DEFAULT_REGION_FALLBACK_MODEL);
    return llmResponse();
  }, async ({ send, events, stores }) => {
    const result = await send(analysis);
    assert.equal(result.status, "completed");
    assert.deepEqual(calls, [REGION_TRACE_URL, LLM_URL]);
    assert.equal(result.model, DEFAULT_REGION_FALLBACK_MODEL);
    assert.equal(stores.sync.model, "openai/gpt-5");
    assert.equal(stores.local.analysisHistory[0].model, DEFAULT_REGION_FALLBACK_MODEL);
    assert.equal(JSON.parse(result.requestDebug).body.model, DEFAULT_REGION_FALLBACK_MODEL);
    assert.equal(result.requestDebug.includes("test-key"), false);
    assert.equal(JSON.stringify(result).includes("127.0.0.1"), false);
    assert.equal(events[0].type, "MODEL_ROUTING_UPDATE");
    assert.equal(events[0].analysisRunId, 4);
    assert.equal(events[0].videoKey, "BVtest");
    const cached = await send(analysis);
    assert.equal(cached.cached, true);
    assert.equal(cached.modelRouting[0].cached, true);
    assert.equal(events.at(-1).routing.cached, true);
    assert.equal(calls.length, 2);
    assert.equal(Object.values(stores.session)[0].modelRouting[0].cached, false);
  });
});

test("检测失败按设置继续、回退或停止，已知受限回退也禁止发送 LLM", async () => {
  for (const action of ["continue", "fallback", "stop"]) {
    let llmCalls = 0;
    await withBackground({ regionDetectionFailureAction: action, regionFallbackModel: "custom/model" }, async (url, options) => {
      if (url === REGION_TRACE_URL) throw new Error("offline");
      llmCalls += 1;
      assert.equal(JSON.parse(options.body).model, action === "fallback" ? "custom/model" : "openai/gpt-5");
      return llmResponse();
    }, async ({ send }) => {
      const result = await send(analysis);
      assert.equal(result.status, action === "stop" ? "failed" : "completed");
      assert.equal(result.modelRouting[0].reason, `detection-failed-${action}`);
      assert.equal(llmCalls, action === "stop" ? 0 : 1);
    });
  }
  await withBackground({ regionFallbackModel: "anthropic/claude-sonnet-4" }, async (url) => {
    assert.equal(url, REGION_TRACE_URL);
    return new Response("loc=CN");
  }, async ({ send }) => {
    const result = await send(analysis);
    assert.equal(result.status, "failed");
    assert.equal(result.modelRouting[0].reason, "fallback-restricted");
  });
});

test("正常地区和 Gemma 沿用主模型，LLM 错误保留路由且不重试", async () => {
  for (const [model, loc] of [["openai/gpt-5", "US"], ["google/gemma-3", "CN"]]) {
    let llmCalls = 0;
    await withBackground({ model }, async (url, options) => {
      if (url === REGION_TRACE_URL) return new Response(`loc=${loc}`);
      llmCalls += 1;
      assert.equal(JSON.parse(options.body).model, model);
      return new Response("upstream error", { status: 503 });
    }, async ({ send }) => {
      const result = await send(analysis);
      assert.equal(result.status, "failed");
      assert.equal(result.model, model);
      assert.equal(result.modelRouting[0].reason, "selected");
      assert.equal(llmCalls, 1);
    });
  }
});

test("未配置模型或密钥以及旧缓存命中时不发起地区检测", async () => {
  await withBackground({}, async () => { assert.fail("unexpected network request"); }, async ({ send, stores }) => {
    delete stores.local.openRouterApiKey;
    assert.equal((await send(analysis)).status, "needs-settings");
    stores.local.openRouterApiKey = "test-key";
    delete stores.sync.model;
    assert.equal((await send(analysis)).status, "needs-settings");
    stores.session["analysis:BVtest"] = { status: "completed", model: "old/model", segments: [] };
    const result = await send(analysis);
    assert.equal(result.cached, true);
    assert.equal(result.model, "old/model");
    assert.deepEqual(result.modelRouting, []);
  });
});

test("官方字幕每片重新检测并汇总网络出口切换前后的模型", async () => {
  const calls = [];
  const locations = ["CN", "US"];
  await withBackground({ durationThresholdMinutes: 1, chunkMinutes: 1 }, async (url) => {
    calls.push(url);
    return url === REGION_TRACE_URL ? new Response(`loc=${locations.shift()}`) : llmResponse();
  }, async ({ send }) => {
    const result = await send({ ...analysis, type: "ANALYZE_SUBTITLE_RANGES", subtitleItems: [{ start: 1, end: 3, text: "第一片" }, { start: 65, end: 68, text: "第二片" }] });
    assert.deepEqual(calls, [REGION_TRACE_URL, LLM_URL, REGION_TRACE_URL, LLM_URL]);
    assert.equal(result.checkedRanges, 2);
    assert.equal(result.model, "openai/gpt-5");
    assert.deepEqual(result.modelRouting.map((entry) => entry.loc), ["CN", "US"]);
    assert.deepEqual(result.modelRouting.map((entry) => entry.effectiveModel), [DEFAULT_REGION_FALLBACK_MODEL, "openai/gpt-5"]);
  });
});

test("本机转写每片重新检测，全部无广告仍保留路由和最终实际模型", async () => {
  const locations = ["HK", "SG"];
  const completedRanges = [
    { segments: [{ start: 1, end: 3, text: "第一片" }] },
    { segments: [{ start: 65, end: 68, text: "第二片" }] }
  ];
  let polls = 0;
  let cancelled = false;
  await withBackground({ durationThresholdMinutes: 1, chunkMinutes: 1 }, async (url, options = {}) => {
    if (url === REGION_TRACE_URL) return new Response(`loc=${locations.shift()}`);
    if (url === LLM_URL) return llmResponse();
    if (url.endsWith("/v1/health")) return Response.json({ ready: true });
    if (url.endsWith("/v1/transcriptions")) return Response.json({ jobId: "job1" });
    if (options.method === "DELETE") { cancelled = true; return Response.json({}); }
    if (url.endsWith("/continue")) return Response.json({});
    polls += 1;
    return Response.json({ status: polls === 1 ? "awaiting_continue" : "completed", completedRanges: completedRanges.slice(0, polls) });
  }, async ({ send, events }) => {
    const result = await send({ ...analysis, type: "TRANSCRIBE_AND_ANALYZE_LOCAL", requestId: "req1", identity: { bvid: "BVtest" }, audioUrls: [], force: true, routingContext: { ...routingContext, localRequestId: "req1" } });
    assert.equal(result.status, "completed");
    assert.equal(result.checkedRanges, 2);
    assert.deepEqual(result.segments, []);
    assert.equal(result.model, "openai/gpt-5");
    assert.deepEqual(result.modelRouting.map((entry) => entry.loc), ["HK", "SG"]);
    assert.equal(events.filter((event) => event.type === "MODEL_ROUTING_UPDATE").length, 2);
    assert.equal(events.find((event) => event.type === "MODEL_ROUTING_UPDATE").localRequestId, "req1");
    assert.equal(cancelled, true);
  });
});
