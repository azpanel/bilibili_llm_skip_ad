import { validateHistoryBackup } from "./history.js";
import { buildBackupStatistics } from "./statistics.js";

export const CONFIG_FORMAT = "bilibili-ai-ad-skip-config";
export const CONFIG_VERSION = 2;
export const SYNC_CONFIG_KEYS = ["model", "prompt", "regionFallbackModel", "regionDetectionFailureAction", "skippedUploaderMids", "hideOverlayInFullscreen", "durationThresholdMinutes", "longVideoMode", "headTailMinutes", "chunkMinutes", "displayCurrency"];
export const LOCAL_CONFIG_KEYS = ["modelCandidates"];

const labels = {
  model: "模型", prompt: "提示词", regionFallbackModel: "地区回退模型",
  regionDetectionFailureAction: "地区检测失败策略", skippedUploaderMids: "跳过用户名单",
  hideOverlayInFullscreen: "全屏隐藏悬浮窗", durationThresholdMinutes: "完整检查阈值",
  longVideoMode: "长视频模式", headTailMinutes: "首尾检查时长", chunkMinutes: "切片时长",
  displayCurrency: "显示货币", modelCandidates: "候选模型"
};

export function configFieldLabel(key) { return labels[key] || key; }

function isObject(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }

export function validateConfigSettings(settings) {
  if (!isObject(settings)) throw new Error("配置 settings 必须是对象。");
  const result = {};
  for (const key of [...SYNC_CONFIG_KEYS, ...LOCAL_CONFIG_KEYS]) {
    if (!Object.hasOwn(settings, key)) continue;
    const value = settings[key];
    let normalized = value;
    let valid = false;
    if (["model", "prompt", "regionFallbackModel"].includes(key)) {
      valid = typeof value === "string" && value.trim().length > 0;
      if (valid) normalized = value.trim();
    } else if (["durationThresholdMinutes", "headTailMinutes", "chunkMinutes"].includes(key)) {
      valid = Number.isInteger(value) && value >= 1 && value <= 1440;
    } else if (key === "regionDetectionFailureAction") valid = ["continue", "fallback", "stop"].includes(value);
    else if (key === "longVideoMode") valid = ["full", "headTail", "chunks"].includes(value);
    else if (key === "hideOverlayInFullscreen") valid = typeof value === "boolean";
    else if (key === "displayCurrency") valid = typeof value === "string" && /^[A-Z]{3}$/.test(value);
    else if (key === "modelCandidates" || key === "skippedUploaderMids") {
      valid = Array.isArray(value) && value.every((item) => typeof item === "string" && (key === "modelCandidates" ? item.trim().length > 0 : /^\d+$/.test(item.trim()) && /[1-9]/.test(item)));
      if (valid) normalized = [...new Set(value.map((item) => key === "skippedUploaderMids" ? item.trim().replace(/^0+/, "") : item.trim()))];
    }
    if (!valid) throw new Error(`配置项“${configFieldLabel(key)}”无效。`);
    result[key] = normalized;
  }
  return result;
}

export function parseConfig(text) {
  let file;
  try { file = JSON.parse(text.replace(/^\uFEFF/, "")); }
  catch { throw new Error("无法解析 JSON 配置文件。"); }
  if (!isObject(file) || file.format !== CONFIG_FORMAT) throw new Error("不是本扩展的配置文件。");
  if (![1, CONFIG_VERSION].includes(file.version)) throw new Error("不支持此配置文件版本。");
  const settings = validateConfigSettings(file.settings);
  if (Object.hasOwn(file, "apiKey") && typeof file.apiKey !== "string") throw new Error("API Key 必须是字符串。");
  const apiKey = file.apiKey?.trim() || "";
  const history = file.version === 2 && Object.hasOwn(file, "analysisHistory") ? { analysisHistory: validateHistoryBackup(file.analysisHistory) } : {};
  if (!Object.keys(settings).length && !apiKey && !Object.hasOwn(history, "analysisHistory")) throw new Error("文件中没有可导入的配置。");
  return { settings, apiKey, ...history };
}

export function createConfig(sync, local, defaults, includeApiKey = false, records = []) {
  const settings = validateConfigSettings({ ...defaults,
    ...Object.fromEntries(SYNC_CONFIG_KEYS.filter((key) => Object.hasOwn(sync, key)).map((key) => [key, sync[key]])),
    modelCandidates: local.modelCandidates ?? [sync.model || defaults.model]
  });
  const analysisHistory = validateHistoryBackup(records);
  const file = { format: CONFIG_FORMAT, version: CONFIG_VERSION, exportedAt: new Date().toISOString(), settings, analysisHistory, statistics: buildBackupStatistics(analysisHistory) };
  if (includeApiKey && typeof local.openRouterApiKey === "string" && local.openRouterApiKey.trim()) file.apiKey = local.openRouterApiKey.trim();
  return file;
}

export function configStorageUpdates(config) {
  return {
    sync: Object.fromEntries(SYNC_CONFIG_KEYS.filter((key) => Object.hasOwn(config.settings, key)).map((key) => [key, config.settings[key]])),
    local: { ...Object.fromEntries(LOCAL_CONFIG_KEYS.filter((key) => Object.hasOwn(config.settings, key)).map((key) => [key, config.settings[key]])), ...(config.apiKey ? { openRouterApiKey: config.apiKey } : {}) }
  };
}
