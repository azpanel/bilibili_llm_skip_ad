import { normalizeSubtitleBodies, toTimelineText } from "./lib/subtitles.js";
import { extractJson, normalizeSegments } from "./lib/segments.js";
import { normalizeRecognitionRules, planRecognitionRanges, recognitionRuleFingerprint, subtitleItemsForRanges } from "./lib/recognition-rules.js";

import { normalizeOpenRouterCatalog } from "./lib/model-catalog.js";
import { detectRegion, resolveModelRouting, summarizeModelRouting } from "./lib/region-routing.js";
import { ANALYSIS_HISTORY_KEY, normalizeHistoryRecord, upsertHistory, mergeHistoryBackup, validateHistoryBackup } from "./lib/history.js";

const DEFAULT_PROMPT = `你是视频跳过片段识别助手。你的唯一任务是：根据视频标题、简介和带时间戳字幕，找出“与视频主线无关、观众跳过后不影响理解视频主要内容”的商业植入/赞助推广片段。

【视频主线】
先根据标题、简介、字幕上下文判断本视频主要讨论的主题、对象和内容目标。
判断广告时，必须考虑某个品牌、产品、平台是否本来就是该视频主题的一部分。

【只识别以下片段】
识别与视频主线无关或关联很弱的商业推广，例如：
1. 视频中途突然介绍某个品牌、App、平台、商品、服务；
2. 明确的赞助商口播、植入广告、带货推广；
3. 引导用户下载、注册、购买、领取优惠、使用邀请码、点击链接、进入店铺；
4. 推广课程、社群、咨询服务、会员、工具、插件、产品或其他商业服务；
5. 明显可独立删除，删除后不影响视频主线理解的品牌宣传内容。

常见广告信号包括但不限于：
- “本期视频由……赞助/感谢……支持”
- “有需要可以去……购买/下载/注册”
- “输入邀请码/使用优惠券/点击链接”
- “官方补贴/限时优惠/新人福利”
- 连续介绍某产品功能、价格、卖点，并带有推荐或行动号召
- 与前后内容话题明显断裂，随后又回到原本主题

【绝对不要识别为广告】
以下情况即使出现品牌、商品或平台，也不要输出：
1. 品牌/产品/平台本身就是视频主题、评测对象、新闻事件对象或案例对象。
   - 例如：数码评测视频讨论手机、电脑、拼多多、京东等购物渠道；
   - 社会事件评论视频讨论涉事公司、品牌或平台；
   - 教程视频正常讲解所需的软件、工具或产品；
   - 购物分享、开箱、测评、探店、品牌历史等以商品/品牌为主题的视频。
2. 正常内容中的顺带提及、个人使用体验、创作者自我介绍。
3. 视频开头的普通问候、关注点赞提醒、频道介绍。
4. 与主线相关的推荐、评价、信息说明，但没有明显商业推广或行动号召。
5. 无法确定是否为广告的片段。宁可漏掉，不要误报。

【关键判定标准】
只有同时满足以下条件时，才输出：
A. 该片段存在明显商业推广、赞助、带货或引流意图；
B. 该推广对象不是视频主线的核心讨论对象；
C. 删除该片段后，观众仍能理解后续主要内容；
D. 从上下文看，该片段与前后主线存在明显切换或可独立跳过。

特别注意：
- “提到拼多多”不等于广告。只有在数码内容中突然开始推荐拼多多、介绍优惠活动、引导下单，而拼多多并非该视频核心讨论对象时，才可能是广告。
- “提到某款产品”不等于广告。只有社会事件、生活分享等视频中突然插入其功效、品牌、购买渠道或优惠信息时，才可能是广告。
- 视频中突然出现“转转/爱回收”的回收服务介绍、估价流程、优惠或下载引导，且删掉后不影响视频主线表达，通常应识别为广告。

【时间范围要求】
- start：广告真正开始的第一句推广话术的开始时间。
- end：广告结束、恢复原视频主线的时间。
- 不要把广告前后的正常内容包含进去。
- 相邻且属于同一个广告的字幕应合并为一个片段。
- 如果没有符合条件的片段，返回空数组。

【输出协议：必须严格遵守】
你的回复必须是可被 JSON.parse() 直接解析的合法 JSON 对象。
除了 JSON 本身，不得输出任何字符。
唯一允许的结构：
{"segments":[]}
或：
{"segments":[{"start":"00:12","end":"00:46","reason":"与主线无关的商业推广"}]}
规则：
- 顶层只能包含 "segments"
- "segments" 必须是数组
- 每个片段只能包含 "start"、"end"、"reason"
- start、end 必须是与字幕相同格式的时间戳字符串（"MM:SS"；超过一小时用 "HH:MM:SS"）
- 禁止把时间戳写成小数：例如字幕中的 14:11 必须输出 "14:11"，绝不能输出 14.11
- end 必须大于 start
- reason 为简短中文原因
- 没有明确结果时必须输出 {"segments":[]}
- 禁止 Markdown 代码块、解释文字、注释、单引号、额外字段
- 回复第一个字符必须是 {，最后一个字符必须是 }
现在输出 JSON：`;

const LOCAL_TRANSCRIBER_URL = "http://127.0.0.1:8765";
const LOCAL_REQUEST_TIMEOUT = 10000;
const LOCAL_STATUS_TIMEOUT = 10000;
const LOCAL_TOTAL_TIMEOUT = 15 * 60 * 1000;
const LOCAL_POLL_INTERVAL = 1200;
const UPLOADER_PROFILE_CACHE_KEY = "uploaderProfileCache";
const UPLOADER_PROFILE_CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
const UPLOADER_PROFILE_FAILURE_RETRY_DELAY = 15 * 60 * 1000;
const UPLOADER_PROFILE_REQUEST_TIMEOUT = 10000;
const OPENROUTER_CATALOG_URL = "https://openrouter.ai/api/frontend/v1/catalog/models";
const EXCHANGE_RATE_CACHE_KEY = "exchangeRateCache";
const EXCHANGE_RATE_TTL = 7 * 24 * 60 * 60 * 1000;
const OPENROUTER_CATALOG_CACHE_KEY = "openRouterModelCatalogCache";
const OPENROUTER_CATALOG_CACHE_VERSION = 2;
const OPENROUTER_CATALOG_CACHE_TTL = 6 * 60 * 60 * 1000;
const OPENROUTER_CATALOG_REQUEST_TIMEOUT = 20000;
const uploaderProfileRequests = new Map();
let openRouterCatalogRequest = null;
let historyWrite = Promise.resolve();

function queueHistoryOperation(operation) {
  const result = historyWrite.then(operation);
  // Keep the queue usable after a failed write, while rejecting this caller.
  historyWrite = result.catch(() => {});
  return result;
}

function normalizeUsage(usage) {
  return {
    promptTokens: Number.isFinite(Number(usage?.prompt_tokens)) ? Number(usage.prompt_tokens) : null,
    completionTokens: Number.isFinite(Number(usage?.completion_tokens)) ? Number(usage.completion_tokens) : null,
    totalTokens: Number.isFinite(Number(usage?.total_tokens)) ? Number(usage.total_tokens) : null,
    cost: Number.isFinite(Number(usage?.cost)) ? Number(usage.cost) : null
  };
}

function saveAnalysisHistory(metadata, segments, usage) {
  const record = normalizeHistoryRecord({ ...metadata, segments, usage, recognizedAt: Date.now() });
  if (!record) return Promise.resolve();
  return queueHistoryOperation(async () => {
    const stored = await chrome.storage.local.get(ANALYSIS_HISTORY_KEY);
    await chrome.storage.local.set({ [ANALYSIS_HISTORY_KEY]: upsertHistory(stored[ANALYSIS_HISTORY_KEY], record) });
  });
}

async function getAnalysisHistory() {
  return queueHistoryOperation(async () => {
    const stored = await chrome.storage.local.get(ANALYSIS_HISTORY_KEY);
    return { status: "completed", records: Array.isArray(stored[ANALYSIS_HISTORY_KEY]) ? stored[ANALYSIS_HISTORY_KEY] : [] };
  });
}

async function deleteAnalysisHistory(id) {
  await queueHistoryOperation(async () => {
    const stored = await chrome.storage.local.get(ANALYSIS_HISTORY_KEY);
    const records = Array.isArray(stored[ANALYSIS_HISTORY_KEY]) ? stored[ANALYSIS_HISTORY_KEY] : [];
    await chrome.storage.local.set({ [ANALYSIS_HISTORY_KEY]: records.filter((record) => record?.id !== id) });
  });
  return { status: "completed" };
}

async function restoreAnalysisHistory(records) {
  const incoming = validateHistoryBackup(records);
  return queueHistoryOperation(async () => {
    const stored = await chrome.storage.local.get(ANALYSIS_HISTORY_KEY);
    const current = stored[ANALYSIS_HISTORY_KEY] ?? [];
    if (!incoming.length) return { status: "completed", added: 0, updated: 0, duplicates: 0, removed: 0 };
    const { records: merged, ...counts } = mergeHistoryBackup(current, incoming);
    await chrome.storage.local.set({ [ANALYSIS_HISTORY_KEY]: merged });
    return { status: "completed", ...counts };
  });
}

async function fetchOpenRouterCatalog() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OPENROUTER_CATALOG_REQUEST_TIMEOUT);
  try {
    const response = await fetch(OPENROUTER_CATALOG_URL, { credentials: "omit", signal: controller.signal });
    if (!response.ok) throw new Error(`模型目录请求失败（HTTP ${response.status}）。`);
    const models = normalizeOpenRouterCatalog(await response.json());
    const fetchedAt = Date.now();
    await chrome.storage.local.set({
      [OPENROUTER_CATALOG_CACHE_KEY]: {
        version: OPENROUTER_CATALOG_CACHE_VERSION,
        models,
        fetchedAt,
        expiresAt: fetchedAt + OPENROUTER_CATALOG_CACHE_TTL
      }
    });
    return { status: "completed", models, fetchedAt, stale: false };
  } catch (error) {
    if (error.name === "AbortError") throw new Error("获取模型目录超时，请稍后重试。");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function getOpenRouterModels(forceRefresh = false) {
  const stored = await chrome.storage.local.get(OPENROUTER_CATALOG_CACHE_KEY);
  const cache = stored[OPENROUTER_CATALOG_CACHE_KEY];
  const hasCache = cache?.version === OPENROUTER_CATALOG_CACHE_VERSION
    && Array.isArray(cache.models)
    && Number.isFinite(cache.fetchedAt);
  if (!forceRefresh && hasCache && cache.expiresAt > Date.now()) {
    return { status: "completed", models: cache.models, fetchedAt: cache.fetchedAt, stale: false };
  }

  if (!openRouterCatalogRequest) {
    openRouterCatalogRequest = fetchOpenRouterCatalog();
    openRouterCatalogRequest.finally(() => { openRouterCatalogRequest = null; }).catch(() => {});
  }
  try {
    return await openRouterCatalogRequest;
  } catch (error) {
    if (hasCache) {
      return { status: "completed", models: cache.models, fetchedAt: cache.fetchedAt, stale: true, error: error.message };
    }
    return { status: "failed", models: [], fetchedAt: null, stale: false, error: error.message || "无法获取模型目录。" };
  }
}

async function getExchangeRate(currency, forceRefresh = false) {
  const quote = /^[A-Z]{3}$/.test(String(currency || "").toUpperCase()) ? String(currency).toUpperCase() : "USD";
  if (quote === "USD") return { status: "completed", base: "USD", quote, rate: 1, date: new Date().toISOString().slice(0, 10), fetchedAt: Date.now(), cached: true };
  const stored = await chrome.storage.local.get(EXCHANGE_RATE_CACHE_KEY);
  const cache = stored[EXCHANGE_RATE_CACHE_KEY] && typeof stored[EXCHANGE_RATE_CACHE_KEY] === "object" ? stored[EXCHANGE_RATE_CACHE_KEY] : {};
  const cached = cache[quote];
  if (!forceRefresh && Number.isFinite(cached?.rate) && Date.now() - cached.fetchedAt < EXCHANGE_RATE_TTL) return { status: "completed", base: "USD", quote, ...cached, cached: true };
  try {
    const response = await fetch(`https://api.frankfurter.dev/v2/rate/USD/${encodeURIComponent(quote)}`);
    if (!response.ok) throw new Error(`汇率接口返回 ${response.status}`);
    const payload = await response.json();
    const rate = Number(payload?.rate);
    if (!Number.isFinite(rate) || rate <= 0) throw new Error("汇率接口未返回有效汇率");
    const entry = { rate, date: payload.date || "", fetchedAt: Date.now() };
    await chrome.storage.local.set({ [EXCHANGE_RATE_CACHE_KEY]: { ...cache, [quote]: entry } });
    return { status: "completed", base: "USD", quote, ...entry, cached: false };
  } catch (error) {
    if (Number.isFinite(cached?.rate)) return { status: "completed", base: "USD", quote, ...cached, cached: true, stale: true, warning: error.message || "汇率刷新失败" };
    return { status: "failed", error: error.message || "无法获取汇率。" };
  }
}

async function getCurrencies() {
  try {
    const response = await fetch("https://api.frankfurter.dev/v1/currencies");
    if (!response.ok) throw new Error(`货币列表接口返回 ${response.status}`);
    const payload = await response.json();
    const currencies = Object.entries(payload || {}).map(([code, name]) => ({ code, name })).filter((item) => /^[A-Z]{3}$/.test(item.code));
    return { status: "completed", currencies };
  } catch (error) {
    return { status: "failed", currencies: [], error: error.message || "无法获取货币列表。" };
  }
}

function normalizeUploaderMid(value) {
  const trimmed = String(value ?? "").trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const normalized = trimmed.replace(/^0+/, "");
  return normalized || null;
}

async function readUploaderProfileCache() {
  const stored = await chrome.storage.local.get(UPLOADER_PROFILE_CACHE_KEY);
  const cache = stored[UPLOADER_PROFILE_CACHE_KEY];
  return cache && typeof cache === "object" && !Array.isArray(cache) ? cache : {};
}

async function fetchUploaderProfile(mid) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPLOADER_PROFILE_REQUEST_TIMEOUT);
  try {
    const response = await fetch(`https://api.bilibili.com/x/web-interface/card?mid=${encodeURIComponent(mid)}`, { credentials: "omit", signal: controller.signal });
    if (response.status === 429) throw new Error("B 站请求过于频繁，请稍后刷新。");
    if (!response.ok) throw new Error("暂时无法获取用户资料。");
    const payload = await response.json();
    const card = payload?.data?.card;
    const name = typeof card?.name === "string" ? card.name.trim() : "";
    const faceValue = typeof card?.face === "string" ? card.face.trim() : "";
    const face = apiUrl(faceValue).replace(/^http:\/\//i, "https://");
    if (payload?.code !== 0 || normalizeUploaderMid(card?.mid) !== mid || !name) throw new Error("未找到该 MID 对应的用户。");
    return { mid, name, face: /^https:\/\//i.test(face) ? face : "" };
  } catch (error) {
    if (error.name === "AbortError") throw new Error("查询用户资料超时，请稍后刷新。");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function getUploaderProfiles(values, forceRefresh = false) {
  const mids = [...new Set((Array.isArray(values) ? values : []).map(normalizeUploaderMid).filter(Boolean))].slice(0, 100);
  const cache = await readUploaderProfileCache();
  const now = Date.now();
  const profiles = {};
  const pending = [];

  for (const mid of mids) {
    const entry = cache[mid];
    if (!forceRefresh && entry?.name && typeof entry.face === "string" && entry.expiresAt > now) {
      profiles[mid] = { status: "cached", name: entry.name, face: entry.face };
    } else if (!forceRefresh && entry?.error && entry.retryAfter > now) {
      profiles[mid] = entry?.name ? { status: "stale", name: entry.name, face: entry.face || "", error: entry.error } : { status: "error", error: entry.error };
    } else {
      if (entry?.name) profiles[mid] = { status: "stale", name: entry.name, face: entry.face || "", error: "用户资料待刷新。" };
      pending.push(mid);
    }
  }

  const fetchOne = async (mid) => {
    let request = uploaderProfileRequests.get(mid);
    if (!request) {
      request = fetchUploaderProfile(mid);
      uploaderProfileRequests.set(mid, request);
      request.finally(() => uploaderProfileRequests.delete(mid)).catch(() => {});
    }
    try {
      const { name, face } = await request;
      cache[mid] = { name, face, fetchedAt: now, expiresAt: now + UPLOADER_PROFILE_CACHE_TTL };
      profiles[mid] = { status: "ready", name, face };
    } catch (error) {
      const message = error.message || "暂时无法获取用户资料。";
      cache[mid] = cache[mid]?.name ? { ...cache[mid], error: message, retryAfter: now + UPLOADER_PROFILE_FAILURE_RETRY_DELAY } : { error: message, retryAfter: now + UPLOADER_PROFILE_FAILURE_RETRY_DELAY };
      profiles[mid] = cache[mid]?.name ? { status: "stale", name: cache[mid].name, face: cache[mid].face || "", error: message } : { status: "error", error: message };
    }
  };

  const workers = Array.from({ length: Math.min(3, pending.length) }, async () => {
    while (pending.length) await fetchOne(pending.shift());
  });
  await Promise.all(workers);
  await chrome.storage.local.set({ [UPLOADER_PROFILE_CACHE_KEY]: cache });
  return { status: "completed", profiles };
}

function apiUrl(path) {
  return path.startsWith("//") ? `https:${path}` : path;
}

async function fetchLocal(path, options = {}, timeout = LOCAL_REQUEST_TIMEOUT) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(`${LOCAL_TRANSCRIBER_URL}${path}`, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function localError(error, fallback) {
  return error.name === "AbortError" ? "本机识别服务请求超时，请检查服务状态或重试。" : error.message || fallback;
}

async function transcribeLocally({ requestId, identity, audioUrls, duration }, tabId) {
  let lastReportedProgress = null;
  const reportProgress = (job) => {
    if (tabId == null) return;
    const transcription = job.transcription || null;
    const progress = [job.status, job.progress, job.message, transcription?.progress, transcription?.seconds, transcription?.duration, transcription?.eta];
    const progressKey = JSON.stringify(progress);
    if (progressKey === lastReportedProgress) return;
    lastReportedProgress = progressKey;
    chrome.tabs.sendMessage(tabId, {
      type: "LOCAL_TRANSCRIPTION_PROGRESS",
      requestId,
      jobId: job.jobId,
      status: job.status,
      progress: job.progress,
      message: job.message,
      transcription
    }).catch(() => {});
  };
  const health = await fetchLocal("/v1/health");
  if (!health.ok) throw new Error(`本机识别服务不可用（${health.status}）。`);
  const created = await fetchLocal("/v1/transcriptions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId, video: { ...identity, duration }, audio: { urls: audioUrls }, options: { language: "zh" } })
  });
  if (!created.ok) throw new Error(`提交本机识别任务失败（${created.status}）。`);
  const { jobId } = await created.json();
  const deadline = Date.now() + LOCAL_TOTAL_TIMEOUT;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, LOCAL_POLL_INTERVAL));
    const response = await fetchLocal(`/v1/transcriptions/${encodeURIComponent(jobId)}`, {}, LOCAL_STATUS_TIMEOUT);
    if (!response.ok) throw new Error(`查询本机识别任务失败（${response.status}）。`);
    const job = await response.json();
    reportProgress(job);
    if (job.status === "completed") {
      const subtitleItems = normalizeSubtitleBodies((job.segments || []).map((segment) => ({ from: segment.start, to: segment.end, content: segment.text })));
      return { status: "ready", subtitleName: "本机语音识别", subtitleItems, timeline: toTimelineText(subtitleItems) };
    }
    if (job.status === "failed" || job.status === "cancelled") throw new Error(job.error || job.message || "本机语音识别失败。");
  }
  throw new Error("本机语音识别任务超过 15 分钟仍未完成，请查看服务日志。");
}

async function transcribeAndAnalyzeLocally({ requestId, identity, audioUrls, duration, bvid, cacheKey, force, metadata = {}, routingContext }, tabId) {
  const sync = await chrome.storage.sync.get(["durationThresholdMinutes", "longVideoMode", "headTailMinutes", "chunkMinutes"]);
  const rules = normalizeRecognitionRules(sync);
  const plan = planRecognitionRanges(duration, rules);
  const videoDuration = Number(duration);
  const ranges = plan.ranges.map((range) => ({
    start: plan.mode === "chunks" ? Math.max(0, range.start - 15) : range.start,
    end: plan.mode === "chunks" ? Math.min(videoDuration, range.end + 15) : (Number.isFinite(range.end) ? range.end : videoDuration)
  })).filter((range) => Number.isFinite(range.end) && range.end > range.start);
  const fingerprint = recognitionRuleFingerprint(rules);
  let lastReportedProgress = null;
  const reportProgress = (job) => {
    if (tabId == null) return;
    const key = JSON.stringify([job.status, job.progress, job.message, job.currentRange, job.transcription]);
    if (key === lastReportedProgress) return;
    lastReportedProgress = key;
    chrome.tabs.sendMessage(tabId, { type: "LOCAL_TRANSCRIPTION_PROGRESS", requestId, jobId, status: job.status, progress: job.progress, message: job.message, transcription: job.transcription }).catch(() => {});
  };
  const health = await fetchLocal("/v1/health");
  if (!health.ok) throw new Error(`本机识别服务不可用（${health.status}）。`);
  const created = await fetchLocal("/v1/transcriptions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId, video: { ...identity, duration }, audio: { urls: audioUrls }, options: { language: "zh", ranges } })
  });
  if (!created.ok) throw new Error(`提交本机识别任务失败（${created.status}）。`);
  const { jobId } = await created.json();
  const deadline = Date.now() + LOCAL_TOTAL_TIMEOUT;
  const analysisResults = [];
  let processedRanges = 0;
  const collectedItems = [];
  const collectedItemKeys = new Set();
  try {
    while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, LOCAL_POLL_INTERVAL));
    const response = await fetchLocal(`/v1/transcriptions/${encodeURIComponent(jobId)}`, {}, LOCAL_STATUS_TIMEOUT);
    if (!response.ok) throw new Error(`查询本机识别任务失败（${response.status}）。`);
    const job = await response.json();
    reportProgress(job);
    const completedRanges = job.completedRanges || [];
    while (processedRanges < completedRanges.length) {
      const completed = completedRanges[processedRanges];
      const items = normalizeSubtitleBodies((completed.segments || []).map((segment) => ({ from: segment.start, to: segment.end, content: segment.text })));
      items.forEach((item) => {
        const key = `${item.start}:${item.end}:${item.text}`;
        if (!collectedItemKeys.has(key)) {
          collectedItemKeys.add(key);
          collectedItems.push(item);
        }
      });
      processedRanges += 1;
      if (plan.mode === "chunks") {
        if (tabId != null) chrome.tabs.sendMessage(tabId, { type: "ANALYSIS_RANGE_PROGRESS", ...routingContext, index: processedRanges, total: ranges.length, mode: plan.mode }).catch(() => {});
        const timeline = toTimelineText(items);
        if (!timeline) continue;
        const result = await analyze({ bvid, cacheKey: `${cacheKey}:local:rules:${fingerprint}:chunks:${processedRanges - 1}`, timeline, duration, force, metadata, routingContext }, tabId);
        analysisResults.push(result);
        if (result.status !== "completed" || result.segments.length) {
          return { ...result, ...summarizeModelRouting(analysisResults), subtitleItems: collectedItems, timeline: toTimelineText(collectedItems), checkedRanges: processedRanges, rangeTotal: ranges.length, mode: plan.mode };
        }
      }
    }
    if (job.status === "awaiting_continue") {
      const continued = await fetchLocal(`/v1/transcriptions/${encodeURIComponent(jobId)}/continue`, { method: "POST" });
      if (!continued.ok) throw new Error(`继续本机分段识别失败（${continued.status}）。`);
      continue;
    }
    if (job.status === "completed") {
      if (plan.mode === "chunks") return { status: "completed", ...summarizeModelRouting(analysisResults), segments: [], subtitleItems: collectedItems, timeline: toTimelineText(collectedItems), checkedRanges: processedRanges, rangeTotal: ranges.length, mode: plan.mode };
      const timeline = toTimelineText(collectedItems);
      if (!timeline) return { status: "completed", segments: [], subtitleItems: [], timeline: "", checkedRanges: processedRanges, rangeTotal: ranges.length, mode: plan.mode };
      const result = await analyze({ bvid, cacheKey: `${cacheKey}:local:rules:${fingerprint}:${plan.mode}:0`, timeline, duration, force, metadata, routingContext }, tabId);
      return { ...result, subtitleItems: collectedItems, timeline: toTimelineText(collectedItems), checkedRanges: processedRanges, rangeTotal: ranges.length, mode: plan.mode };
    }
      if (job.status === "failed" || job.status === "cancelled") throw new Error(job.error || job.message || "本机语音识别失败。");
    }
    throw new Error("本机语音识别任务超过 15 分钟仍未完成，请查看服务日志。");
  } finally {
    await cancelLocalTranscription(jobId);
  }
}

async function cancelLocalTranscription(jobId) {
  if (!jobId) return;
  await fetch(`${LOCAL_TRANSCRIBER_URL}/v1/transcriptions/${encodeURIComponent(jobId)}`, { method: "DELETE" }).catch(() => {});
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === "TRANSCRIBE_LOCAL") {
    transcribeLocally(message, _sender.tab?.id).then(sendResponse).catch((error) => sendResponse({ status: "failed", error: localError(error, "本机语音识别失败。") }));
    return true;
  }
  if (message.type === "TRANSCRIBE_AND_ANALYZE_LOCAL") {
    transcribeAndAnalyzeLocally(message, _sender.tab?.id).then(sendResponse).catch((error) => sendResponse({ status: "failed", error: localError(error, "本机分段识别失败。") }));
    return true;
  }
  if (message.type === "CANCEL_LOCAL_TRANSCRIPTION") {
    cancelLocalTranscription(message.jobId).then(() => sendResponse({ status: "cancelled" }));
    return true;
  }
});

async function getVideoIdentity({ bvid, aid, cid, pageNumber = 1 }) {
  if (aid && cid) return { aid, cid };
  if (!bvid && !aid) throw new Error("未获取到视频标识。");
  const query = bvid ? `bvid=${encodeURIComponent(bvid)}` : `aid=${encodeURIComponent(aid)}`;
  const response = await fetch(`https://api.bilibili.com/x/web-interface/view?${query}`, { credentials: "include" });
  if (!response.ok) throw new Error(`视频信息请求失败（${response.status}）。`);
  const payload = await response.json();
  if (payload.code !== 0 || !payload.data) throw new Error(`视频信息接口返回异常：${payload.message || payload.code}。`);
  const page = payload.data.pages?.[Math.max(0, pageNumber - 1)] ?? payload.data.pages?.[0];
  if (!page?.cid) throw new Error("未获取到当前分 P 的 CID。");
  return { aid: payload.data.aid, cid: page.cid };
}

function orderSubtitles(subtitles) {
  return [...subtitles].sort((left, right) => {
    const score = (subtitle) => subtitle.lan_doc?.includes("中文") || subtitle.lan?.startsWith("zh") ? 1 : 0;
    return score(right) - score(left);
  });
}

async function fetchSubtitles(request) {
  const { aid, cid } = await getVideoIdentity(request);
  const endpoints = [
    `https://api.bilibili.com/x/player/wbi/v2?aid=${encodeURIComponent(aid)}&cid=${encodeURIComponent(cid)}`,
    `https://api.bilibili.com/x/player/v2?aid=${encodeURIComponent(aid)}&cid=${encodeURIComponent(cid)}`
  ];
  let subtitles = [];
  let lastError = "";
  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, { credentials: "include" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      subtitles = payload?.data?.subtitle?.subtitles || [];
      if (subtitles.length) break;
      lastError = payload?.message || "接口未返回字幕";
    } catch (error) {
      lastError = error.message;
    }
  }
  if (!subtitles.length) return { status: "no-subtitles", debug: `aid=${aid}，cid=${cid}；${lastError}` };

  let downloadError = "";
  for (const subtitleInfo of orderSubtitles(subtitles)) {
    try {
      const response = await fetch(apiUrl(subtitleInfo.subtitle_url), { credentials: "include" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const subtitle = await response.json();
      const subtitleItems = normalizeSubtitleBodies(subtitle.body);
      const timeline = toTimelineText(subtitleItems);
      if (timeline) return { status: "ready", timeline, subtitleItems, subtitleName: subtitleInfo.lan_doc || subtitleInfo.lan || "字幕" };
      downloadError = "字幕内容为空";
    } catch (error) {
      downloadError = error.message;
    }
  }
  return { status: "no-subtitles", debug: `发现 ${subtitles.length} 个字幕候选，但均不可用：${downloadError}` };
}

function reportModelRouting(tabId, routingContext, routing) {
  if (tabId == null || !routingContext) return;
  chrome.tabs.sendMessage(tabId, { type: "MODEL_ROUTING_UPDATE", ...routingContext, routing }).catch(() => {});
}

async function analyze({ bvid, cacheKey = bvid, timeline, duration, force, metadata = {}, routingContext }, tabId) {
  const cached = await chrome.storage.session.get(`analysis:${cacheKey}`);
  if (!force && cached[`analysis:${cacheKey}`]) {
    const result = cached[`analysis:${cacheKey}`];
    if (result.status === "completed" && Array.isArray(result.segments)) await saveAnalysisHistory({ ...metadata, model: result.model || metadata.model }, result.segments, result.usage);
    const modelRouting = (result.modelRouting || []).map((routing) => ({ ...routing, cached: true }));
    modelRouting.forEach((routing) => reportModelRouting(tabId, routingContext, routing));
    return { ...result, modelRouting, cached: true };
  }

  const [local, sync] = await Promise.all([chrome.storage.local.get("openRouterApiKey"), chrome.storage.sync.get(["model", "prompt", "regionFallbackModel", "regionDetectionFailureAction"])]);
  if (!local.openRouterApiKey || !sync.model) return { status: "needs-settings" };

  const routing = resolveModelRouting(sync.model, sync, await detectRegion());
  const modelRouting = [routing];
  reportModelRouting(tabId, routingContext, routing);
  if (!routing.effectiveModel) {
    return {
      status: "failed", model: null, modelRouting,
      error: routing.reason === "fallback-restricted"
        ? `检测到 ${routing.loc}，所选模型和回退模型均受地区限制，请在设置中修改回退模型。`
        : `${routing.detectionError}已按设置停止本次分析。`
    };
  }
  const requestBody = {
    model: routing.effectiveModel,
    temperature: 0,
    messages: [
      { role: "system", content: `${sync.prompt || DEFAULT_PROMPT}\n\n【时间戳强制约束】start、end 必须复制为字幕所用的冒号时间戳字符串（如 "14:11"），严禁把 14:11 写成数字 14.11。` },
      { role: "user", content: `视频 BV 号：${bvid}\n\n字幕时间线：\n${timeline}` }
    ]
  };
  const requestDebug = JSON.stringify({ url: "https://openrouter.ai/api/v1/chat/completions", body: requestBody }, null, 2);
  let responseText = "";
  try {
    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${local.openRouterApiKey}`,
        "HTTP-Referer": "https://github.com/azpanel/bilibili_llm_skip_ad",
        "X-OpenRouter-Title": "Bili Ad Skip"
      },
      body: JSON.stringify(requestBody)
    });
    responseText = await response.text();
    if (!response.ok) throw new Error(`OpenRouter 请求失败（${response.status}）：${responseText.slice(0, 500)}`);
    const payload = JSON.parse(responseText);
    const message = payload?.choices?.[0]?.message;
    const content = message?.content;
    const reasoningDebug = typeof message?.reasoning === "string" ? message.reasoning : "";
    const responseDebug = typeof content === "string" ? content.trim() : responseText.trim();
    const segments = normalizeSegments(extractJson(content), duration);
    const usage = normalizeUsage(payload?.usage);
    const result = { status: "completed", segments, usage, model: routing.effectiveModel, modelRouting, requestDebug, responseDebug, reasoningDebug };
    await chrome.storage.session.set({ [`analysis:${cacheKey}`]: result });
    await saveAnalysisHistory({ ...metadata, model: routing.effectiveModel }, segments, usage);
    return result;
  } catch (error) {
    return { status: "failed", model: routing.effectiveModel, modelRouting, error: error.message || "AI 分析失败。", requestDebug, responseDebug: responseText };
  }
}

function combineDebug(results, field) {
  return results.map((result, index) => result?.[field] ? `--- 第 ${index + 1} 次请求 ---\n${result[field]}` : "").filter(Boolean).join("\n\n");
}

async function analyzeSubtitleRanges({ bvid, cacheKey = bvid, subtitleItems, duration, force, metadata = {}, routingContext }, tabId) {
  const sync = await chrome.storage.sync.get(["durationThresholdMinutes", "longVideoMode", "headTailMinutes", "chunkMinutes"]);
  const rules = normalizeRecognitionRules(sync);
  const plan = planRecognitionRanges(duration, rules);
  const groups = plan.mode === "chunks" ? plan.ranges.map((range) => [range]) : [plan.ranges];
  const fingerprint = recognitionRuleFingerprint(rules);
  const results = [];
  for (let index = 0; index < groups.length; index += 1) {
    const items = subtitleItemsForRanges(subtitleItems, groups[index]);
    const timeline = toTimelineText(items);
    if (!timeline) continue;
    if (tabId != null) chrome.tabs.sendMessage(tabId, { type: "ANALYSIS_RANGE_PROGRESS", ...routingContext, index: index + 1, total: groups.length, mode: plan.mode }).catch(() => {});
    const result = await analyze({ bvid, cacheKey: `${cacheKey}:rules:${fingerprint}:${plan.mode}:${index}`, timeline, duration, force, metadata, routingContext }, tabId);
    results.push(result);
    if (result.status !== "completed") return { ...result, ...summarizeModelRouting(results), mode: plan.mode, rangeIndex: index + 1, rangeTotal: groups.length };
    if (result.segments.length) break;
  }
  const segments = results.flatMap((result) => result.segments || []);
  return {
    status: "completed",
    segments: normalizeSegments({ segments }, duration),
    ...summarizeModelRouting(results),
    mode: plan.mode,
    checkedRanges: results.length,
    rangeTotal: groups.length,
    requestDebug: combineDebug(results, "requestDebug"),
    responseDebug: combineDebug(results, "responseDebug"),
    reasoningDebug: combineDebug(results, "reasoningDebug")
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === "FETCH_SUBTITLES") {
    fetchSubtitles(message).then(sendResponse).catch((error) => sendResponse({ status: "failed", error: error.message || "字幕获取失败。" }));
    return true;
  }
  if (message.type === "ANALYZE_SUBTITLE_RANGES") {
    analyzeSubtitleRanges(message, _sender.tab?.id).then(sendResponse).catch((error) => sendResponse({ status: "failed", error: error.message || "分段分析失败。" }));
    return true;
  }
  if (message.type === "GET_MODEL") {
    chrome.storage.sync.get("model").then(({ model }) => sendResponse({ model: model || "未配置模型" }));
    return true;
  }
  if (message.type === "SAVE_LOCAL_TRANSCRIPT") {
    chrome.storage.session.set({ [`localTranscript:${message.cacheKey}`]: message.transcript }).then(() => sendResponse({ status: "saved" })).catch((error) => sendResponse({ status: "failed", error: error.message || "暂存字幕失败。" }));
    return true;
  }
  if (message.type === "GET_LOCAL_TRANSCRIPT") {
    chrome.storage.session.get(`localTranscript:${message.cacheKey}`).then((stored) => sendResponse({ transcript: stored[`localTranscript:${message.cacheKey}`] || null })).catch((error) => sendResponse({ transcript: null, error: error.message || "读取暂存字幕失败。" }));
    return true;
  }
  if (message.type === "OPEN_OPTIONS") {
    chrome.runtime.openOptionsPage().then(() => sendResponse({ status: "opened" })).catch((error) => sendResponse({ status: "failed", error: error.message || "无法打开扩展设置页。" }));
    return true;
  }
  if (message.type === "GET_UPLOADER_PROFILES") {
    getUploaderProfiles(message.mids, Boolean(message.forceRefresh)).then(sendResponse).catch(() => sendResponse({ status: "failed", error: "查询用户资料服务暂时不可用。" }));
    return true;
  }
  if (message.type === "GET_ANALYSIS_HISTORY") {
    getAnalysisHistory().then(sendResponse).catch((error) => sendResponse({ status: "failed", records: [], error: error.message || "无法读取识别历史。" }));
    return true;
  }
  if (message.type === "DELETE_ANALYSIS_HISTORY") {
    deleteAnalysisHistory(message.id).then(sendResponse).catch((error) => sendResponse({ status: "failed", error: error.message || "无法删除识别历史。" }));
    return true;
  }
  if (message.type === "RESTORE_ANALYSIS_HISTORY") {
    restoreAnalysisHistory(message.records).then(sendResponse).catch((error) => sendResponse({ status: "failed", error: error.message || "无法恢复识别历史。" }));
    return true;
  }
  if (message.type === "GET_OPENROUTER_MODELS") {
    getOpenRouterModels(Boolean(message.forceRefresh)).then(sendResponse).catch((error) => sendResponse({
      status: "failed", models: [], error: error.message || "无法获取模型目录。"
    }));
    return true;
  }
  if (message.type === "GET_EXCHANGE_RATE") {
    getExchangeRate(message.currency, Boolean(message.forceRefresh)).then(sendResponse).catch((error) => sendResponse({ status: "failed", error: error.message || "无法获取汇率。" }));
    return true;
  }
  if (message.type === "GET_CURRENCIES") {
    getCurrencies().then(sendResponse).catch((error) => sendResponse({ status: "failed", currencies: [], error: error.message || "无法获取货币列表。" }));
    return true;
  }
  if (message.type === "ANALYZE") {
    analyze(message, _sender.tab?.id).then(sendResponse);
    return true;
  }
});
