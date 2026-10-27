export const DEFAULT_REGION_FALLBACK_MODEL = "deepseek/deepseek-v4.1-flash-1017";
export const REGION_TRACE_URL = "https://openrouter.ai/cdn-cgi/trace";
export const REGION_TRACE_TIMEOUT = 5_000;

// Preset for CN/HK only. Sources checked 2026-10-28:
// https://developers.openai.com/api/docs/supported-countries
// https://platform.claude.com/docs/en/api/supported-regions
// https://ai.google.dev/gemini-api/docs/available-regions
export function isRegionRestricted(model, loc) {
  return ["CN", "HK"].includes(loc)
    && /^(?:openai\/|anthropic\/|google\/gemini-)/i.test(String(model).trim());
}

export function normalizeRegionSettings(settings = {}) {
  return {
    regionFallbackModel: typeof settings.regionFallbackModel === "string" && settings.regionFallbackModel.trim()
      ? settings.regionFallbackModel.trim() : DEFAULT_REGION_FALLBACK_MODEL,
    regionDetectionFailureAction: ["continue", "fallback", "stop"].includes(settings.regionDetectionFailureAction)
      ? settings.regionDetectionFailureAction : "continue"
  };
}

export function parseTraceLoc(trace) {
  const values = String(trace).split(/\r?\n/).map((line) => /^\s*loc\s*=\s*([a-z]{2})\s*$/i.exec(line)?.[1]?.toUpperCase()).filter(Boolean);
  if (values.length !== 1) throw new Error("地区检测响应缺少唯一有效的 loc 字段。");
  return values[0];
}

export async function detectRegion(fetchImpl = fetch, timeout = REGION_TRACE_TIMEOUT) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetchImpl(REGION_TRACE_URL, { method: "GET", credentials: "omit", cache: "no-store", signal: controller.signal });
    if (!response.ok) throw new Error(`地区检测请求失败（${response.status}）。`);
    return { loc: parseTraceLoc(await response.text()), detectionError: "" };
  } catch (error) {
    return { loc: null, detectionError: controller.signal.aborted ? "地区检测超时。" : error.message || "地区检测失败。" };
  } finally {
    clearTimeout(timer);
  }
}

export function resolveModelRouting(requestedModel, settings, detection) {
  const { regionFallbackModel, regionDetectionFailureAction } = normalizeRegionSettings(settings);
  const { loc = null, detectionError = "" } = detection;
  let effectiveModel = requestedModel;
  let reason = "selected";
  if (detectionError) {
    reason = `detection-failed-${regionDetectionFailureAction}`;
    if (regionDetectionFailureAction === "fallback") effectiveModel = regionFallbackModel;
    if (regionDetectionFailureAction === "stop") effectiveModel = null;
  } else if (isRegionRestricted(requestedModel, loc)) {
    effectiveModel = regionFallbackModel;
    reason = "region-restricted";
    if (isRegionRestricted(effectiveModel, loc)) {
      effectiveModel = null;
      reason = "fallback-restricted";
    }
  }
  return { loc, requestedModel, effectiveModel, reason, detectionError, cached: false };
}

export function summarizeModelRouting(results) {
  const modelRouting = results.flatMap((result) => result.modelRouting || []);
  return { model: modelRouting.at(-1)?.effectiveModel ?? results.at(-1)?.model ?? null, modelRouting };
}
