import test from "node:test";
import assert from "node:assert/strict";
import { validateHistoryBackup, mergeHistoryBackup } from "../lib/history.js";
import { buildBackupStatistics } from "../lib/statistics.js";

const record = (aid, recognizedAt = 1000, extra = {}) => ({ aid: String(aid), recognizedAt, segments: [], ...extra });

test("历史合并保留较新版本，同时间保留本地，重复导入不增加记录", () => {
  const local = [record(1, 1000, { title: "本地" }), record(2, 3000), record(4, 1000)];
  const incoming = [record(1, 1000, { title: "备份" }), record(2, 2000), record(3, 3000), record(4, 2000)];
  const merged = mergeHistoryBackup(local, incoming);
  assert.equal(merged.added, 1);
  assert.equal(merged.updated, 1);
  assert.equal(merged.duplicates, 2);
  assert.equal(merged.records.find((r) => r.aid === "1").title, "本地");
  assert.equal(merged.records.find((r) => r.aid === "2").recognizedAt, 3000);
  assert.deepEqual(mergeHistoryBackup(merged.records, incoming).records, merged.records);
});

test("合并按时间降序保留最新500条，空历史不清空已有记录", () => {
  const local = Array.from({ length: 500 }, (_, i) => record(i + 1, i + 1));
  const result = mergeHistoryBackup(local, [record(501, 501), record(502, 502)]);
  assert.equal(result.records.length, 500);
  assert.equal(result.removed, 2);
  assert.equal(result.records[0].aid, "502");
  assert.equal(result.records.at(-1).aid, "3");
  assert.equal(mergeHistoryBackup(local, []).records.length, 500);
});

test("拒绝无效标识、时间、片段和用量，不丢弃错误片段或补识别日期", () => {
  for (const value of [null, {}, [null], [record("bad")], [record(1, 0)], [record(1, Infinity)], [record(1, 1e20)],
    [record(1, "1000")], [record(1, 1, { segments: [{ start: 2, end: 1 }] })],
    [record(1, 1, { segments: [{ start: "1", end: 2 }] })], [record(1, 1, { segments: [null] })],
    [record(1, 1, { usage: { cost: -1 } })], [record(1, 1, { usage: { totalTokens: 1.5 } })]]) {
    assert.throws(() => validateHistoryBackup(value));
  }
});

test("每日统计覆盖全部日期及无广告记录，金额始终以美元输出", () => {
  const records = validateHistoryBackup([
    record(1, new Date(2020, 0, 1, 12).getTime(), { segments: [{ start: 1, end: 5 }], usage: { totalTokens: 20, cost: 0.01 } }),
    record(2, new Date(2020, 0, 1, 13).getTime(), { usage: { totalTokens: 10, cost: 0.02 } }),
    record(3, new Date(2026, 0, 1, 12).getTime())
  ]);
  const summary = buildBackupStatistics(records);
  assert.equal(summary.currency, "USD");
  assert.ok(summary.timeZone);
  assert.deepEqual(summary.daily[0], { date: "2020-01-01", recordCount: 2, adSeconds: 4, tokens: 30, costUSD: 0.03 });
  assert.equal(summary.daily[1].recordCount, 1);
});
