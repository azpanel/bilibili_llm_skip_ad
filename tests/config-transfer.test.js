import test from "node:test";
import assert from "node:assert/strict";
import { CONFIG_FORMAT, createConfig, parseConfig, configStorageUpdates, validateConfigSettings } from "../lib/config-transfer.js";

const defaults = {
  model: "test/model", prompt: "test prompt", regionFallbackModel: "fallback/model",
  regionDetectionFailureAction: "continue", skippedUploaderMids: [], hideOverlayInFullscreen: false,
  durationThresholdMinutes: 30, longVideoMode: "chunks", headTailMinutes: 5, chunkMinutes: 10, displayCurrency: "USD"
};
const encode = (settings, extra = {}) => JSON.stringify({ format: CONFIG_FORMAT, version: 1, settings, ...extra });

test("配置往返覆盖所有设置，默认不导出密钥和缓存", () => {
  const sync = { ...defaults, model: "custom/model", skippedUploaderMids: ["00123", "123"], displayCurrency: "CNY", history: [1] };
  const local = { modelCandidates: [" a/b ", "a/b"], openRouterApiKey: "secret", analysisHistory: [1] };
  const exported = createConfig(sync, local, defaults);
  assert.equal(exported.apiKey, undefined);
  assert.equal(exported.settings.history, undefined);
  assert.equal(exported.settings.analysisHistory, undefined);
  const parsed = parseConfig(JSON.stringify(exported));
  const updates = configStorageUpdates(parsed);
  assert.deepEqual(updates.sync, { ...defaults, model: "custom/model", skippedUploaderMids: ["123"], displayCurrency: "CNY" });
  assert.deepEqual(updates.local, { modelCandidates: ["a/b"] });
  assert.equal(parseConfig(JSON.stringify(createConfig(sync, local, defaults, true))).apiKey, "secret");
});

test("版本2备份包含历史与统计，版本1不恢复历史，统计快照不作为恢复依据", () => {
  const history = [{ bvid: "BVtest", recognizedAt: 1000, segments: [], usage: { totalTokens: 10, cost: 0.01 } }];
  const backup = createConfig({ skippedUploaderMids: ["123"] }, {}, defaults, false, history);
  assert.equal(backup.version, 2);
  assert.equal(backup.analysisHistory.length, 1);
  assert.equal(backup.statistics.daily[0].recordCount, 1);
  backup.statistics = { tampered: true };
  const restored = parseConfig(JSON.stringify(backup));
  assert.equal(restored.analysisHistory[0].recognizedAt, 1000);
  assert.deepEqual(restored.settings.skippedUploaderMids, ["123"]);
  assert.equal(restored.statistics, undefined);
  assert.equal(parseConfig(encode({ model: "old" }, { analysisHistory: history })).analysisHistory, undefined);
  assert.deepEqual(parseConfig(encode({}, { version: 2, analysisHistory: [] })).analysisHistory, []);
  assert.throws(() => parseConfig(encode({ model: "m" }, { version: 2, analysisHistory: [{ ...history[0], recognizedAt: null }] })));
});

test("新安装导出默认设置及候选模型", () => {
  assert.deepEqual(createConfig({}, {}, defaults).settings, { ...defaults, modelCandidates: [defaults.model] });
});

test("部分导入保留未指定字段和空密钥，忽略未知字段", () => {
  for (const apiKey of [undefined, "", "  "]) {
    const updates = configStorageUpdates(parseConfig(encode({ model: "new/model", cache: [1] }, { apiKey })));
    assert.deepEqual(updates, { sync: { model: "new/model" }, local: {} });
  }
  assert.deepEqual(configStorageUpdates(parseConfig(encode({}, { apiKey: " key " }))), { sync: {}, local: { openRouterApiKey: "key" } });
  assert.equal(parseConfig("\uFEFF" + encode({ model: "m" })).settings.model, "m");
});

test("拒绝损坏文件、错误格式版本及无有效设置", () => {
  for (const text of ["{", "null", "[]", "{}", encode({ model: "m" }, { version: 3 }), encode(null), encode([]), encode({}), encode({ model: "m" }, { apiKey: 42 })]) {
    assert.throws(() => parseConfig(text));
  }
});

test("拒绝无效字段，避免静默使用默认值覆盖设置", () => {
  for (const settings of [
    { model: " " }, { prompt: null }, { regionFallbackModel: 2 }, { regionDetectionFailureAction: "bad" },
    { longVideoMode: "bad" }, { hideOverlayInFullscreen: "true" }, { displayCurrency: "cny" },
    { durationThresholdMinutes: 0 }, { chunkMinutes: 1441 }, { headTailMinutes: 1.5 }, { chunkMinutes: "10" },
    { modelCandidates: [" "] }, { modelCandidates: "model" }, { skippedUploaderMids: ["0"] }, { skippedUploaderMids: [12] },
    { skippedUploaderMids: ["123x"] }
  ]) assert.throws(() => validateConfigSettings(settings));
});
