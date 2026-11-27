export const ANALYSIS_HISTORY_KEY = "analysisHistory";
export const ANALYSIS_HISTORY_LIMIT = 500;

// Reject broken backups instead of discarding segments or inventing dates.
export function validateHistoryBackup(records) {
  if (!Array.isArray(records)) throw new Error("识别历史必须是数组。");
  return records.map((record, index) => {
    const fail = () => { throw new Error(`第 ${index + 1} 条识别历史无效。`); };
    if (!record || typeof record !== "object" || Array.isArray(record)) fail();
    if (typeof record.recognizedAt !== "number" || !Number.isFinite(record.recognizedAt) || record.recognizedAt <= 0 || Number.isNaN(new Date(record.recognizedAt).getTime())) fail();
    if (!Array.isArray(record.segments) || record.segments.some((s) => !s || typeof s.start !== "number" || typeof s.end !== "number" || !Number.isFinite(s.start) || !Number.isFinite(s.end) || s.start < 0 || s.end <= s.start)) fail();
    if (record.usage !== undefined && (!record.usage || typeof record.usage !== "object" || Array.isArray(record.usage))) fail();
    for (const key of ["promptTokens", "completionTokens", "totalTokens", "cost"]) {
      const value = record.usage?.[key];
      if (value !== undefined && value !== null && (typeof value !== "number" || !Number.isFinite(value) || value < 0 || (key !== "cost" && !Number.isInteger(value)))) fail();
    }
    const normalized = normalizeHistoryRecord(record);
    if (!normalized) fail();
    return normalized;
  });
}

export function mergeHistoryBackup(current, incoming, limit = ANALYSIS_HISTORY_LIMIT) {
  const imported = validateHistoryBackup(incoming);
  const byId = new Map();
  const counts = { added: 0, updated: 0, duplicates: 0, removed: 0 };
  for (const record of validateHistoryBackup(current)) {
    if (!byId.has(record.id) || record.recognizedAt > byId.get(record.id).recognizedAt) byId.set(record.id, record);
  }
  for (const record of imported) {
    const previous = byId.get(record.id);
    if (!previous) { byId.set(record.id, record); counts.added++; }
    else if (record.recognizedAt > previous.recognizedAt) { byId.set(record.id, record); counts.updated++; }
    else counts.duplicates++;
  }
  const sorted = [...byId.values()].sort((a, b) => b.recognizedAt - a.recognizedAt || a.id.localeCompare(b.id));
  counts.removed = Math.max(0, sorted.length - limit);
  return { records: sorted.slice(0, limit), ...counts };
}

function cleanText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

export function normalizeHistoryRecord(value) {
  if (!value || !Array.isArray(value.segments)) return null;
  const bvid = /^BV[\w]+$/i.test(String(value.bvid || "")) ? String(value.bvid) : "";
  const aid = /^\d+$/.test(String(value.aid || "")) ? String(value.aid) : "";
  const videoId = bvid || (aid ? `av${aid}` : "");
  if (!videoId) return null;
  const segments = value.segments
    .map((segment) => ({
      start: finiteNumber(segment?.start),
      end: finiteNumber(segment?.end),
      reason: cleanText(segment?.reason, 240)
    }))
    .filter((segment) => segment.start !== null && segment.end !== null && segment.end > segment.start);
  return {
    id: videoId.toLocaleLowerCase(),
    bvid,
    aid,
    title: cleanText(value.title, 500) || videoId,
    uploaderName: cleanText(value.uploaderName, 100) || "未知 UP 主",
    uploaderFace: /^https:\/\//i.test(String(value.uploaderFace || "")) ? String(value.uploaderFace).slice(0, 1000) : "",
    model: cleanText(value.model, 200),
    subtitleSource: value.subtitleSource === "bilibili" || value.subtitleSource === "local" ? value.subtitleSource : "",
    segments,
    usage: {
      promptTokens: finiteNumber(value.usage?.promptTokens),
      completionTokens: finiteNumber(value.usage?.completionTokens),
      totalTokens: finiteNumber(value.usage?.totalTokens),
      cost: finiteNumber(value.usage?.cost)
    },
    recognizedAt: finiteNumber(value.recognizedAt) || Date.now()
  };
}

export function upsertHistory(records, record, limit = ANALYSIS_HISTORY_LIMIT) {
  const normalized = normalizeHistoryRecord(record);
  if (!normalized) return Array.isArray(records) ? records : [];
  return [normalized, ...(Array.isArray(records) ? records : []).filter((item) => item?.id !== normalized.id)]
    .slice(0, limit);
}
