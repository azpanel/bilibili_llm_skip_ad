import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_REGION_FALLBACK_MODEL, REGION_TRACE_URL, detectRegion, isRegionRestricted,
  normalizeRegionSettings, parseTraceLoc, resolveModelRouting, summarizeModelRouting
} from "../lib/region-routing.js";

test("trace 解析兼容空白、换行和小写，拒绝缺失或重复字段", () => {
  assert.equal(parseTraceLoc("ip=127.0.0.1\r\n loc = hk \r\ncolo=HKG"), "HK");
  assert.equal(parseTraceLoc("loc=cn\n"), "CN");
  for (const trace of ["", "location=CN", "loc=China", "loc=C", "loc=CN\nloc=HK", "<html>loc=CN</html>"]) {
    assert.throws(() => parseTraceLoc(trace), /loc/);
  }
});

test("CN/HK 规则识别模型系列与后缀，并排除其他地区及 Gemma", () => {
  for (const loc of ["CN", "HK"]) {
    for (const model of ["openai/gpt-5", "anthropic/claude-sonnet-4:thinking", "google/gemini-2.5-pro:free", " OpenAI/GPT-5 "]) {
      assert.equal(isRegionRestricted(model, loc), true);
    }
    for (const model of [DEFAULT_REGION_FALLBACK_MODEL, "google/gemma-3-27b-it", "other/openai-model"]) {
      assert.equal(isRegionRestricted(model, loc), false);
    }
  }
  for (const loc of ["US", "SG", "TW", null]) assert.equal(isRegionRestricted("openai/gpt-5", loc), false);
});

test("地区配置兼容旧设置、空白回退及无效失败策略", () => {
  const defaults = { regionFallbackModel: DEFAULT_REGION_FALLBACK_MODEL, regionDetectionFailureAction: "continue" };
  assert.deepEqual(normalizeRegionSettings(), defaults);
  assert.deepEqual(normalizeRegionSettings({ regionFallbackModel: "  ", regionDetectionFailureAction: "bad" }), defaults);
  assert.deepEqual(normalizeRegionSettings({ regionFallbackModel: " custom/model ", regionDetectionFailureAction: "stop" }), {
    regionFallbackModel: "custom/model", regionDetectionFailureAction: "stop"
  });
});

test("已知受限地区只回退一次，拒绝同样受限的回退模型", () => {
  const detection = { loc: "HK" };
  const fallback = resolveModelRouting("anthropic/claude-sonnet-4", {}, detection);
  assert.equal(fallback.effectiveModel, DEFAULT_REGION_FALLBACK_MODEL);
  assert.equal(fallback.reason, "region-restricted");
  assert.equal(resolveModelRouting("google/gemma-3", {}, detection).reason, "selected");
  const blocked = resolveModelRouting("openai/gpt-5", { regionFallbackModel: "google/gemini-2.5-flash" }, detection);
  assert.equal(blocked.effectiveModel, null);
  assert.equal(blocked.reason, "fallback-restricted");
});

test("地区检测失败遵守三种策略，汇总保留每片模型及最后一次停止状态", () => {
  for (const [action, expected] of [["continue", "openai/gpt-5"], ["fallback", "custom/model"], ["stop", null]]) {
    const routing = resolveModelRouting("openai/gpt-5", { regionFallbackModel: "custom/model", regionDetectionFailureAction: action }, { detectionError: "offline" });
    assert.equal(routing.effectiveModel, expected);
    assert.equal(routing.reason, `detection-failed-${action}`);
    assert.equal(routing.loc, null);
  }
  const results = [
    { modelRouting: [resolveModelRouting("openai/gpt-5", {}, { loc: "CN" })] },
    { modelRouting: [resolveModelRouting("openai/gpt-5", { regionDetectionFailureAction: "stop" }, { detectionError: "offline" })] }
  ];
  const summary = summarizeModelRouting(results);
  assert.equal(summary.modelRouting.length, 2);
  assert.equal(summary.model, null);
});

test("地区检测不带认证、不缓存，覆盖超时、HTTP 错误和无效响应", async () => {
  const detected = await detectRegion(async (url, options) => {
    assert.equal(url, REGION_TRACE_URL);
    assert.equal(options.credentials, "omit");
    assert.equal(options.cache, "no-store");
    assert.equal(options.headers, undefined);
    return new Response("ip=127.0.0.1\nloc=CN\n");
  });
  assert.deepEqual(detected, { loc: "CN", detectionError: "" });
  assert.match((await detectRegion(async () => new Response("bad", { status: 503 }))).detectionError, /503/);
  assert.match((await detectRegion(async () => new Response("bad"))).detectionError, /loc/);
  assert.equal((await detectRegion(async () => { throw new Error("offline"); })).detectionError, "offline");
  const timeout = await detectRegion((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  }), 1);
  assert.match(timeout.detectionError, /超时/);
  // The timeout also covers reading the response body.
  const bodyTimeout = await detectRegion(async (_url, { signal }) => ({
    ok: true,
    text: () => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }))
  }), 1);
  assert.match(bodyTimeout.detectionError, /超时/);
});
