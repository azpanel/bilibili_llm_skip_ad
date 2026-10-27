(() => {
  const ROOT_ID = "bili-ai-ad-skip-root";
  const PANEL_ID = "bili-ai-ad-skip-panel";
  const ORB_ID = "bili-ai-ad-skip-orb";
  const TOAST_ID = "bili-ai-ad-skip-toast";
  const PLAYER_READY_SELECTOR = ".bpx-player-ctrl-playbackrate-result";
  const SUBTITLE_CONTROL_SELECTOR = ".bpx-player-ctrl-subtitle-result";
  const PLAYER_READY_WAIT_TIMEOUT = 10_000;
  const SUBTITLE_CONTROL_WAIT_TIMEOUT = 5_000;
  let toastTimer = null;
  let toastRemovalTimer = null;
  let currentBvid = null;
  let analysisRunId = 0;
  let cancelElementWait = null;
  const PANEL_LAYOUT_KEY = "panelLayout";
  const ORB_LAYOUT_KEY = "orbLayout";
  const UI_MODE_KEY = "uiMode";
  const HIDE_OVERLAY_IN_FULLSCREEN_KEY = "hideOverlayInFullscreen";
  const SKIPPED_UPLOADER_MIDS_KEY = "skippedUploaderMids";
  const AUTO_APPROVE_LOCAL_TRANSCRIPTION_KEY = "autoApproveLocalTranscription";
  let state = { subtitle: "等待视频", analysis: "未开始", model: "读取中", progress: 0, progressLabel: "", progressState: "idle", transcription: null, segments: [], debug: null, autoSkip: true, autoApproveLocalTranscription: false, hideOverlayInFullscreen: false, localPrompt: false, debugOpen: false, uiMode: "orb" };
  let localRequestId = null;
  let localTranscriptionRunId = 0;
  let activeLocalTranscription = null;
  let preferenceRevision = 0;
  let preferencesReady = Promise.resolve();
  let renderedSegmentsKey = null;
  let skipped = new Set();
  let pageCheckTimer = null;
  let extensionContextInvalidated = false;
  let preferredPanelLayout = null;
  let panelLayoutReady = false;
  const notifiedRoutingMessages = new Set();

  function routingNotice(routing) {
    const region = routing.loc === "CN" ? "中国大陆（CN）" : routing.loc === "HK" ? "香港（HK）" : routing.loc;
    let message = "";
    if (routing.reason === "region-restricted") message = `检测到${region}，所选模型 ${routing.requestedModel} 受地区限制，本次使用 ${routing.effectiveModel}。`;
    else if (routing.reason === "fallback-restricted") message = `检测到${region}，所选模型和回退模型均受地区限制，请在设置中修改回退模型。`;
    else if (routing.reason === "detection-failed-continue") message = `地区检测失败，继续使用所选模型 ${routing.effectiveModel}。`;
    else if (routing.reason === "detection-failed-fallback") message = `地区检测失败，本次使用回退模型 ${routing.effectiveModel}。`;
    else if (routing.reason === "detection-failed-stop") message = "地区检测失败，已按设置停止本次分析。";
    else if (routing.loc) message = `检测到网络出口地区 ${region}，使用所选模型 ${routing.effectiveModel}。`;
    if (routing.detectionError) message += ` ${routing.detectionError}`;
    return routing.cached && message ? `缓存结果（以下为当时的检测与模型选择）：${message}` : message;
  }

  function applyModelRouting(result, append = false) {
    const entries = Array.isArray(result.modelRouting) ? result.modelRouting : [];
    state = {
      ...state,
      model: result.model === null ? "未发送请求" : result.model || state.model,
      modelRouting: append ? [...(state.modelRouting || []), ...entries] : entries
    };
    for (const routing of entries) {
      const message = routingNotice(routing);
      if (!message || routing.reason === "selected" || notifiedRoutingMessages.has(message)) continue;
      notifiedRoutingMessages.add(message);
      showToast(message, true);
    }
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === "MODEL_ROUTING_UPDATE") {
      if (!isCurrentAnalysisRun(message.analysisRunId, message.videoKey)
        || (message.localRequestId && message.localRequestId !== localRequestId)) return;
      applyModelRouting({ model: message.routing.effectiveModel, modelRouting: [message.routing] }, true);
      render();
      return;
    }
    if (message.type === "ANALYSIS_RANGE_PROGRESS") {
      if (message.analysisRunId != null && (!isCurrentAnalysisRun(message.analysisRunId, message.videoKey)
        || (message.localRequestId && message.localRequestId !== localRequestId))) return;
      const modeLabel = message.mode === "headTail" ? "首尾范围" : `第 ${message.index}/${message.total} 片`;
      state = { ...state, analysis: `正在检查${modeLabel}`, progress: Math.max(70, Math.min(89, 69 + Math.round(message.index / message.total * 20))), progressLabel: `正在检查${modeLabel}`, progressState: "active" };
      render();
      return;
    }
    const activeRun = activeLocalTranscription;
    if (message.type !== "LOCAL_TRANSCRIPTION_PROGRESS" || message.requestId !== localRequestId || !activeRun || !isCurrentAnalysisRun(activeRun.runId, activeRun.key)) return;
    if (message.status === "completed") {
      state = { ...state, transcription: null, subtitle: "字幕生成完成", analysis: "分析中", progress: 70, progressLabel: "正在等待模型分析", progressState: "active" };
    } else {
      if (message.jobId) activeRun.jobId = message.jobId;
      state = {
        ...state,
        subtitle: message.status === "downloading" ? "获取音频中" : "本机识别中",
        analysis: message.message || "本机识别中",
        progress: Math.max(20, Math.min(69, message.progress || 0)),
        progressLabel: message.message || "正在本机识别",
        progressState: "active",
        transcription: message.transcription
      };
    }
    render();
  });
  let lastJumpAt = 0;

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "sync" || !changes[HIDE_OVERLAY_IN_FULLSCREEN_KEY]) return;
    state = { ...state, hideOverlayInFullscreen: changes[HIDE_OVERLAY_IN_FULLSCREEN_KEY].newValue === true };
    render();
  });

  function normalizeUploaderMid(value) {
    const trimmed = String(value ?? "").trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const normalized = trimmed.replace(/^0+/, "");
    return normalized || null;
  }

  function getUploaderIdFromPage() {
    const uploaderLink = document.querySelector('.upinfo-detail .up-name[href*="space.bilibili.com/"], .up-name[href*="space.bilibili.com/"]');
    const href = uploaderLink?.getAttribute("href") || "";
    return normalizeUploaderMid(href.match(/space\.bilibili\.com\/(\d+)/i)?.[1]);
  }

  function getVideoIdentity() {
    const pageState = window.__INITIAL_STATE__ || {};
    const videoData = pageState.videoData || {};
    const episode = pageState.epInfo || pageState.epList?.find((item) => item.id === pageState.epInfo?.id) || {};
    const pageNumber = Math.max(1, Number(new URL(location.href).searchParams.get("p")) || 1);
    const page = videoData.pages?.[pageNumber - 1] || videoData.pages?.[0] || {};
    const pathBvid = location.pathname.match(/\/video\/(BV[\w]+)/i)?.[1];
    const pathAid = location.pathname.match(/\/video\/av(\d+)/i)?.[1];
    const bvid = pathBvid || videoData.bvid || episode.bvid || pageState.bvid || null;
    const aid = Number(pathAid || videoData.aid || episode.aid || pageState.aid) || null;
    const cid = page.cid || pageState.cid || episode.cid || null;
    const uploaderId = normalizeUploaderMid(videoData.owner?.mid || episode.up_info?.mid || pageState.upData?.mid) || getUploaderIdFromPage();
    const pageTitle = document.querySelector('meta[property="og:title"]')?.content || document.title.replace(/_哔哩哔哩_bilibili\s*$/i, "");
    const title = videoData.title || episode.long_title || episode.title || pageTitle || "";
    const uploaderName = videoData.owner?.name || episode.up_info?.uname || pageState.upData?.name || document.querySelector(".up-name")?.textContent?.trim() || "";
    const uploaderFace = videoData.owner?.face || episode.up_info?.avatar || pageState.upData?.face || document.querySelector(".up-avatar img")?.src || "";
    return { bvid, aid, cid, pageNumber, key: bvid || aid || cid || null, uploaderId, title, uploaderName, uploaderFace };
  }

  function analysisMetadata(identity, subtitleSource = "") {
    return {
      bvid: identity.bvid || "",
      aid: identity.aid ? String(identity.aid) : "",
      title: identity.title || "",
      uploaderName: identity.uploaderName || "",
      uploaderFace: identity.uploaderFace || "",
      subtitleSource
    };
  }

  async function isUploaderSkipped(identity) {
    if (!identity.uploaderId) return false;
    try {
      const stored = await chrome.storage.sync.get(SKIPPED_UPLOADER_MIDS_KEY);
      const mids = Array.isArray(stored[SKIPPED_UPLOADER_MIDS_KEY]) ? stored[SKIPPED_UPLOADER_MIDS_KEY] : [];
      return mids.some((mid) => normalizeUploaderMid(mid) === identity.uploaderId);
    } catch {
      return false;
    }
  }

  function send(message) {
    if (extensionContextInvalidated || !chrome.runtime?.id) {
      const error = new Error("Extension context invalidated.");
      error.name = "ExtensionContextInvalidatedError";
      return Promise.reject(error);
    }
    return chrome.runtime.sendMessage(message);
  }

  function isExtensionContextError(error) {
    return error?.name === "ExtensionContextInvalidatedError"
      || /extension context invalidated/i.test(String(error?.message || error));
  }

  function handleAsyncError(error) {
    if (isExtensionContextError(error)) {
      extensionContextInvalidated = true;
      invalidateAnalysisRun();
      if (pageCheckTimer !== null) {
        clearInterval(pageCheckTimer);
        pageCheckTimer = null;
      }
      state = {
        ...state,
        analysis: "扩展已更新，请刷新当前页面",
        progressLabel: "旧的扩展页面上下文已失效",
        progressState: "failed",
        transcription: null,
        localPrompt: false
      };
      render();
      return;
    }
    console.error("B 站 AI 广告跳过：异步操作失败", error);
    state = { ...state, analysis: error?.message || "操作失败，请稍后重试", progressLabel: "流程未完成", progressState: "failed" };
    render();
  }

  function runAsync(task) {
    Promise.resolve(task).catch(handleAsyncError);
  }

  function isCurrentAnalysisRun(runId, key) {
    return runId === analysisRunId && currentBvid === key && getVideoIdentity().key === key;
  }

  function localTranscriptCacheKey(identity) {
    const videoId = identity.bvid || identity.aid;
    const partId = identity.cid || identity.pageNumber;
    return videoId && partId ? `${videoId}:${partId}` : null;
  }

  function invalidateAnalysisRun() {
    const jobId = activeLocalTranscription?.jobId;
    if (jobId && chrome.runtime?.id) chrome.runtime.sendMessage({ type: "CANCEL_LOCAL_TRANSCRIPTION", jobId }).catch(() => {});
    analysisRunId += 1;
    localTranscriptionRunId += 1;
    localRequestId = null;
    activeLocalTranscription = null;
    cancelElementWait?.();
    cancelElementWait = null;
    state = { ...state, modelRouting: [] };
    notifiedRoutingMessages.clear();
    clearTimeout(toastTimer);
    clearTimeout(toastRemovalTimer);
    document.getElementById(TOAST_ID)?.remove();
  }

  function waitForElement(selector, timeoutMs, runId, key) {
    return new Promise((resolve) => {
      let settled = false;
      let observer = null;
      let timeoutId = null;
      const finish = (status) => {
        if (settled) return;
        settled = true;
        observer?.disconnect();
        clearTimeout(timeoutId);
        if (cancelElementWait === cancel) cancelElementWait = null;
        resolve({ status });
      };
      const cancel = () => finish("cancelled");
      const check = () => {
        if (!isCurrentAnalysisRun(runId, key)) return finish("cancelled");
        if (document.querySelector(selector)) finish("ready");
      };
      cancelElementWait = cancel;
      check();
      if (settled) return;
      observer = new MutationObserver(check);
      observer.observe(document.documentElement, { childList: true, subtree: true });
      timeoutId = setTimeout(() => {
        if (!isCurrentAnalysisRun(runId, key)) return finish("cancelled");
        finish(document.querySelector(selector) ? "ready" : "timeout");
      }, timeoutMs);
    });
  }

  function format(seconds) {
    const total = Math.max(0, Math.floor(seconds || 0));
    return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
  }

  function formatEta(seconds) {
    if (seconds == null || !Number.isFinite(seconds)) return "计算中";
    return seconds < 1 ? "即将完成" : `约 ${format(seconds)}`;
  }

  function formatDebug(value, emptyText) {
    if (!value) return emptyText;
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }

  function renderSubtitleDebug(container, subtitleItems, fallbackText) {
    container.replaceChildren();
    if (!subtitleItems?.length) {
      const empty = document.createElement("p");
      empty.className = "bili-ai-debug-subtitle-empty";
      empty.textContent = fallbackText || "暂无字幕调试信息。";
      container.append(empty);
      return;
    }
    subtitleItems.forEach((item) => {
      const row = document.createElement("div");
      row.className = "bili-ai-debug-subtitle-row";
      const time = document.createElement("time");
      time.textContent = `${format(item.start)}–${format(item.end)}`;
      const text = document.createElement("span");
      text.textContent = item.text;
      row.append(time, text);
      container.append(row);
    });
  }

  function orbLabel(progress) {
    const segmentText = state.segments.length ? `，发现 ${state.segments.length} 段广告` : "";
    const autoSkipText = state.autoSkip ? "自动跳过已开启" : "自动跳过已关闭";
    if (state.localPrompt) return "AI 广告跳过，需要确认是否进行本机语音识别，点击查看";
    if (state.progressState === "failed") return `AI 广告跳过，${state.analysis}，点击查看详情`;
    if (state.progressState === "active") return `AI 广告跳过，${state.progressLabel}，${progress}%`;
    if (state.progressState === "completed") return `AI 广告跳过，分析完成${segmentText}，${autoSkipText}`;
    return `AI 广告跳过，${state.analysis}，点击查看详情`;
  }

  function setUiMode(mode, persist = true, focus = true) {
    state = { ...state, uiMode: mode };
    render();
    if (persist) chrome.storage.local.set({ [UI_MODE_KEY]: mode }).catch(() => {});
    if (!focus) return;
    requestAnimationFrame(() => {
      if (mode === "panel") document.querySelector("#bili-ai-collapse")?.focus();
      else document.getElementById(ORB_ID)?.focus();
    });
  }

  function renderProgressMarkers() {
    const video = document.querySelector("video");
    const duration = Number(video?.duration);
    const schedules = [...document.querySelectorAll(".bpx-player-progress-schedule-wrap")];

    document.querySelectorAll(".bili-ai-progress-markers").forEach((markers) => {
      if (!schedules.includes(markers.parentElement)) markers.remove();
    });

    schedules.forEach((schedule) => {
      let markers = schedule.querySelector(":scope > .bili-ai-progress-markers");
      if (!markers) {
        markers = document.createElement("div");
        markers.className = "bili-ai-progress-markers";
        markers.setAttribute("aria-hidden", "true");
        schedule.append(markers);
      }

      const markerKey = Number.isFinite(duration) && duration > 0
        ? JSON.stringify([duration, state.segments])
        : "";
      if (markers.dataset.markerKey === markerKey) return;
      markers.dataset.markerKey = markerKey;
      markers.replaceChildren();
      if (!markerKey) return;

      state.segments.forEach((segment, index) => {
        const start = Math.max(0, Math.min(duration, Number(segment.start) || 0));
        const end = Math.max(start, Math.min(duration, Number(segment.end) || 0));
        if (end <= start) return;
        const marker = document.createElement("span");
        marker.className = "bili-ai-progress-ad-marker";
        marker.dataset.color = String(index % 6);
        marker.style.left = `${start / duration * 100}%`;
        marker.style.width = `${(end - start) / duration * 100}%`;
        markers.append(marker);
      });
    });
  }

  function render() {
    renderProgressMarkers();
    const panel = document.getElementById(PANEL_ID);
    const orb = document.getElementById(ORB_ID);
    if (!panel || !orb) return;
    const progress = Math.max(0, Math.min(100, state.progress));
    const transcription = state.transcription;
    const transcriptionProgress = Math.max(0, Math.min(100, transcription?.progress || 0));

    const overlayHidden = state.hideOverlayInFullscreen && Boolean(document.fullscreenElement);
    panel.hidden = overlayHidden || state.uiMode !== "panel";
    orb.hidden = overlayHidden || state.uiMode !== "orb";
    if (!panel.hidden && panelLayoutReady && !preferredPanelLayout) {
      requestAnimationFrame(() => {
        if (!panel.hidden && !preferredPanelLayout) savePanelLayout(panel);
      });
    }
    orb.className = `bili-ai-orb bili-ai-orb-${state.localPrompt ? "attention" : state.progressState}`;
    orb.style.setProperty("--bili-ai-orb-progress", `${progress * 3.6}deg`);
    orb.setAttribute("aria-label", orbLabel(progress));
    orb.setAttribute("aria-expanded", String(state.uiMode === "panel"));
    const badge = orb.querySelector(".bili-ai-orb-badge");
    badge.hidden = !state.segments.length;
    badge.textContent = state.segments.length > 9 ? "9+" : String(state.segments.length);
    orb.querySelector(".bili-ai-orb-auto").hidden = !state.autoSkip;

    panel.querySelector("#bili-ai-subtitle").textContent = state.subtitle;
    panel.querySelector("#bili-ai-analysis").textContent = state.analysis;
    panel.querySelector("#bili-ai-model").textContent = state.model;
    panel.querySelector("#bili-ai-model").title = state.model;
    const regionNotice = panel.querySelector("#bili-ai-region-notice");
    const routingMessages = [...new Set((state.modelRouting || []).map(routingNotice).filter(Boolean))];
    regionNotice.hidden = !routingMessages.length;
    regionNotice.textContent = routingMessages.join("\n");
    regionNotice.classList.toggle("bili-ai-region-warning", (state.modelRouting || []).some((routing) => routing.reason !== "selected"));
    orb.title = [orbLabel(progress), ...routingMessages].join("\n");

    const progressView = panel.querySelector("#bili-ai-progress");
    progressView.hidden = state.progressState === "idle";
    progressView.setAttribute("aria-valuenow", String(progress));
    panel.querySelector("#bili-ai-progress-fill").className = `bili-ai-progress-fill bili-ai-progress-${state.progressState}`;
    panel.querySelector("#bili-ai-progress-fill").style.width = `${progress}%`;
    panel.querySelector("#bili-ai-progress-label").textContent = `总流程：${state.progressLabel} · ${progress}%`;

    const transcriptionView = panel.querySelector("#bili-ai-transcription");
    transcriptionView.hidden = !transcription;
    if (transcription) {
      panel.querySelector("#bili-ai-transcription-percent").textContent = transcription.progress == null ? "处理中" : `${transcription.progress.toFixed(1)}%`;
      panel.querySelector("#bili-ai-transcription-fill").style.width = `${transcriptionProgress}%`;
      panel.querySelector("#bili-ai-transcription-meta").textContent = `已处理 ${format(transcription.seconds)}${transcription.duration ? ` / ${format(transcription.duration)}` : ""} · 剩余时间：${formatEta(transcription.eta)}`;
    }

    panel.querySelector("#bili-ai-local-prompt").hidden = !state.localPrompt;
    const autoSkip = panel.querySelector("#bili-ai-auto");
    if (autoSkip.checked !== state.autoSkip) autoSkip.checked = state.autoSkip;
    const autoApproveLocal = panel.querySelector("#bili-ai-auto-approve-local");
    if (autoApproveLocal.checked !== state.autoApproveLocalTranscription) autoApproveLocal.checked = state.autoApproveLocalTranscription;
    panel.querySelector("#bili-ai-debug-view").hidden = !state.debugOpen;
    panel.querySelector("#bili-ai-debug").setAttribute("aria-expanded", String(state.debugOpen));
    renderSubtitleDebug(panel.querySelector("#bili-ai-debug-subtitle"), state.debug?.subtitleItems, state.debug?.subtitle);
    panel.querySelector("#bili-ai-debug-audio").textContent = state.debug?.audioUrls?.length ? state.debug.audioUrls.join("\n\n") : "尚未解析到音频文件。";
    panel.querySelector("#bili-ai-debug-uploader").textContent = state.debug?.uploaderId || "当前页面未提取到投稿用户 MID。";
    panel.querySelector("#bili-ai-debug-request").textContent = formatDebug(state.debug?.request, "尚未发起 AI 请求。");
    panel.querySelector("#bili-ai-debug-response").textContent = formatDebug(state.debug?.response, "尚未收到 AI 响应。");
    panel.querySelector("#bili-ai-debug-reasoning").textContent = formatDebug(state.debug?.reasoning, "本次响应未提供 reasoning 字段。");

    const segmentsKey = JSON.stringify(state.segments);
    if (segmentsKey === renderedSegmentsKey) return;
    renderedSegmentsKey = segmentsKey;
    const segments = panel.querySelector("#bili-ai-segments");
    segments.replaceChildren();
    if (!state.segments.length) {
      const empty = document.createElement("p");
      empty.textContent = "尚未识别到广告时间段。";
      segments.append(empty);
      return;
    }
    state.segments.forEach((segment, index) => {
      const button = document.createElement("button");
      button.className = "bili-ai-segment";
      button.dataset.index = String(index);
      const time = document.createElement("b");
      time.textContent = `${format(segment.start)}–${format(segment.end)}`;
      const reason = document.createElement("span");
      reason.textContent = segment.reason || "广告或推广内容";
      button.append(time, reason);
      segments.append(button);
    });
  }

  function bindPanelEvents(panel) {
    panel.querySelector("#bili-ai-collapse").addEventListener("click", () => setUiMode("orb"));
    panel.querySelector("#bili-ai-auto").addEventListener("change", (event) => { state.autoSkip = event.target.checked; render(); });
    panel.querySelector("#bili-ai-auto-approve-local").addEventListener("change", (event) => {
      preferenceRevision += 1;
      state = { ...state, autoApproveLocalTranscription: event.target.checked };
      render();
      chrome.storage.local.set({ [AUTO_APPROVE_LOCAL_TRANSCRIPTION_KEY]: event.target.checked }).catch(() => {});
    });
    panel.querySelector("#bili-ai-retry").addEventListener("click", () => runAsync(startAnalysis(true)));
    panel.querySelector("#bili-ai-local-confirm").addEventListener("click", () => runAsync(runLocalTranscription(analysisRunId, currentBvid)));
    panel.querySelector("#bili-ai-local-cancel").addEventListener("click", () => {
      state = { ...state, localPrompt: false, analysis: "已取消本次本机识别", progressState: "failed", progressLabel: "流程已取消" };
      render();
    });
    panel.querySelector("#bili-ai-debug").addEventListener("click", () => {
      state = { ...state, debugOpen: !state.debugOpen };
      render();
    });
    panel.querySelector("#bili-ai-skip-uploader").addEventListener("click", async () => {
      const identity = getVideoIdentity();
      if (!identity.uploaderId) {
        state = { ...state, analysis: "暂未获取到投稿用户 MID" };
        render();
        return;
      }
      try {
        const stored = await chrome.storage.sync.get(SKIPPED_UPLOADER_MIDS_KEY);
        const mids = Array.isArray(stored[SKIPPED_UPLOADER_MIDS_KEY]) ? stored[SKIPPED_UPLOADER_MIDS_KEY].map(normalizeUploaderMid).filter(Boolean) : [];
        if (!mids.includes(identity.uploaderId)) {
          await chrome.storage.sync.set({ [SKIPPED_UPLOADER_MIDS_KEY]: [...new Set([...mids, identity.uploaderId])] });
        }
        invalidateAnalysisRun();
        state = { ...state, subtitle: "已跳过", analysis: "已跳过识别此 UP", progress: 100, progressLabel: "已按跳过名单停止分析", progressState: "completed", transcription: null, segments: [], localPrompt: false };
        render();
      } catch {
        state = { ...state, analysis: "保存跳过名单失败" };
        render();
      }
    });
    panel.querySelector("#bili-ai-open-settings").addEventListener("click", () => {
      runAsync((async () => {
        const result = await send({ type: "OPEN_OPTIONS" });
        if (result?.status === "failed") {
          state = { ...state, analysis: result.error || "无法打开扩展设置页。" };
          render();
        }
      })());
    });
    panel.querySelector("#bili-ai-segments").addEventListener("click", (event) => {
      const button = event.target.closest(".bili-ai-segment");
      const segment = state.segments[Number(button?.dataset.index)];
      const video = document.querySelector("video");
      if (video && segment) video.currentTime = segment.end;
    });
  }

  function escapeHtml(value) {
    const node = document.createElement("span");
    node.textContent = value || "广告或推广内容";
    return node.innerHTML;
  }

  function showSavedTime(seconds) {
    const savedSeconds = Math.max(1, Math.round(seconds));
    showToast(`已跳过广告，为你节省 ${savedSeconds} 秒`);
  }

  function showToast(message, warning = false) {
    const toastHost = document.getElementById(ROOT_ID) || document.fullscreenElement || document.documentElement;
    let toast = document.getElementById(TOAST_ID);
    if (!toast) {
      toast = document.createElement("aside");
      toast.id = TOAST_ID;
    }
    // The extension root follows the active fullscreen element. Keeping the
    // toast inside it makes the notification visible in both normal and
    // fullscreen playback.
    if (toast.parentElement !== toastHost) toastHost.append(toast);
    clearTimeout(toastTimer);
    clearTimeout(toastRemovalTimer);
    toast.textContent = message;
    toast.classList.toggle("bili-ai-toast-warning", warning);
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");
    toast.classList.remove("bili-ai-toast-hide");
    toastTimer = setTimeout(() => {
      toast.classList.add("bili-ai-toast-hide");
      toastRemovalTimer = setTimeout(() => toast.remove(), 250);
    }, warning ? 6000 : 3000);
  }

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), Math.max(min, max));
  }

  function viewportBounds() {
    const viewport = window.visualViewport;
    return {
      left: viewport?.offsetLeft || 0,
      top: viewport?.offsetTop || 0,
      width: viewport?.width || window.innerWidth,
      height: viewport?.height || window.innerHeight
    };
  }

  function savePanelLayout(panel) {
    const rect = panel.getBoundingClientRect();
    preferredPanelLayout = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    chrome.storage.local.set({ [PANEL_LAYOUT_KEY]: preferredPanelLayout }).catch(handleAsyncError);
  }

  function applyPanelLayout(panel, layout) {
    const bounds = viewportBounds();
    const width = clamp(layout.width, 240, bounds.width);
    const height = clamp(layout.height, 160, bounds.height);
    panel.style.width = `${width}px`;
    panel.style.height = `${height}px`;
    panel.style.left = `${clamp(layout.left, bounds.left, bounds.left + bounds.width - width)}px`;
    panel.style.top = `${clamp(layout.top, bounds.top, bounds.top + bounds.height - height)}px`;
    panel.style.right = "auto";
    panel.style.bottom = "auto";
  }

  function constrainPanel(panel) {
    const rect = panel.getBoundingClientRect();
    applyPanelLayout(panel, preferredPanelLayout || { left: rect.left, top: rect.top, width: rect.width, height: rect.height });
  }

  function bindPanelLayout(panel) {
    const dragHandle = panel.querySelector("#bili-ai-drag-handle");
    const resizeHandle = panel.querySelector("#bili-ai-resize-handle");
    const startInteraction = (event, mode) => {
      if (event.target.closest("button")) return;
      event.preventDefault();
      const rect = panel.getBoundingClientRect();
      const bounds = viewportBounds();
      const startX = event.clientX;
      const startY = event.clientY;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      const move = (moveEvent) => {
        if (mode === "move") {
          panel.style.left = `${clamp(rect.left + moveEvent.clientX - startX, bounds.left, bounds.left + bounds.width - rect.width)}px`;
          panel.style.top = `${clamp(rect.top + moveEvent.clientY - startY, bounds.top, bounds.top + bounds.height - rect.height)}px`;
          panel.style.right = "auto";
          panel.style.bottom = "auto";
        } else {
          panel.style.width = `${clamp(rect.width + moveEvent.clientX - startX, 240, bounds.left + bounds.width - rect.left)}px`;
          panel.style.height = `${clamp(rect.height + moveEvent.clientY - startY, 160, bounds.top + bounds.height - rect.top)}px`;
        }
      };
      const end = () => {
        document.removeEventListener("pointermove", move);
        document.removeEventListener("pointerup", end);
        document.removeEventListener("pointercancel", end);
        savePanelLayout(panel);
      };
      document.addEventListener("pointermove", move);
      document.addEventListener("pointerup", end, { once: true });
      document.addEventListener("pointercancel", end, { once: true });
    };
    dragHandle.addEventListener("pointerdown", (event) => startInteraction(event, "move"));
    resizeHandle.addEventListener("pointerdown", (event) => startInteraction(event, "resize"));
  }

  async function restorePanelLayout(panel) {
    let layout = preferredPanelLayout;
    if (!layout) {
      ({ [PANEL_LAYOUT_KEY]: layout } = await chrome.storage.local.get(PANEL_LAYOUT_KEY));
      if (layout) preferredPanelLayout = { ...layout };
    }
    panelLayoutReady = true;
    if (layout) applyPanelLayout(panel, layout);
    else if (!panel.hidden) requestAnimationFrame(() => {
      if (!preferredPanelLayout) savePanelLayout(panel);
    });
  }

  function placeOrb(orb, layout = {}) {
    const bounds = viewportBounds();
    const size = orb.offsetWidth || 56;
    const side = layout.side === "left" ? "left" : "right";
    const storedRatio = Number(layout.offsetYRatio);
    const offsetYRatio = clamp(Number.isFinite(storedRatio) ? storedRatio : 0.38, 0, 1);
    orb.style.left = `${side === "left" ? bounds.left + 12 : bounds.left + bounds.width - size - 12}px`;
    orb.style.top = `${clamp(bounds.top + offsetYRatio * (bounds.height - size), bounds.top + 12, bounds.top + bounds.height - size - 12)}px`;
    orb.dataset.side = side;
    orb.dataset.offsetYRatio = String(offsetYRatio);
  }

  function saveOrbLayout(orb) {
    const storedRatio = Number(orb.dataset.offsetYRatio);
    const layout = { side: orb.dataset.side || "right", offsetYRatio: Number.isFinite(storedRatio) ? storedRatio : 0.38 };
    chrome.storage.local.set({ [ORB_LAYOUT_KEY]: layout }).catch(() => {});
  }

  function bindOrbLayout(orb) {
    orb.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      const rect = orb.getBoundingClientRect();
      const bounds = viewportBounds();
      const startX = event.clientX;
      const startY = event.clientY;
      let dragged = false;
      orb.setPointerCapture?.(event.pointerId);
      const move = (moveEvent) => {
        const deltaX = moveEvent.clientX - startX;
        const deltaY = moveEvent.clientY - startY;
        if (Math.hypot(deltaX, deltaY) >= 7) dragged = true;
        if (!dragged) return;
        event.preventDefault();
        orb.style.left = `${clamp(rect.left + deltaX, bounds.left + 4, bounds.left + bounds.width - rect.width - 4)}px`;
        orb.style.top = `${clamp(rect.top + deltaY, bounds.top + 4, bounds.top + bounds.height - rect.height - 4)}px`;
      };
      const end = (endEvent) => {
        document.removeEventListener("pointermove", move);
        document.removeEventListener("pointerup", end);
        document.removeEventListener("pointercancel", end);
        if (endEvent.type === "pointercancel") {
          placeOrb(orb, { side: orb.dataset.side, offsetYRatio: orb.dataset.offsetYRatio });
          return;
        }
        if (!dragged) {
          setUiMode("panel");
          return;
        }
        const finalRect = orb.getBoundingClientRect();
        const side = finalRect.left + finalRect.width / 2 < bounds.left + bounds.width / 2 ? "left" : "right";
        const offsetYRatio = (finalRect.top - bounds.top) / Math.max(1, bounds.height - finalRect.height);
        placeOrb(orb, { side, offsetYRatio });
        saveOrbLayout(orb);
      };
      document.addEventListener("pointermove", move);
      document.addEventListener("pointerup", end, { once: true });
      document.addEventListener("pointercancel", end, { once: true });
    });
    orb.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      setUiMode("panel");
    });
  }

  async function restorePreferences(orb) {
    const revision = preferenceRevision;
    preferencesReady = Promise.all([
      chrome.storage.local.get([AUTO_APPROVE_LOCAL_TRANSCRIPTION_KEY, UI_MODE_KEY, ORB_LAYOUT_KEY]),
      chrome.storage.sync.get(HIDE_OVERLAY_IN_FULLSCREEN_KEY)
    ]).then(([stored, synced]) => {
      if (preferenceRevision !== revision) return;
      state = {
        ...state,
        autoApproveLocalTranscription: stored[AUTO_APPROVE_LOCAL_TRANSCRIPTION_KEY] === true,
        uiMode: stored[UI_MODE_KEY] === "panel" ? "panel" : "orb",
        hideOverlayInFullscreen: synced[HIDE_OVERLAY_IN_FULLSCREEN_KEY] === true,
      };
      placeOrb(orb, stored[ORB_LAYOUT_KEY]);
      render();
    }).catch(() => {});
  }

  function ensurePanel() {
    if (document.getElementById(ROOT_ID)) return;
    const root = document.createElement("div");
    root.id = ROOT_ID;
    root.innerHTML = `
      <button type="button" id="${ORB_ID}" class="bili-ai-orb" aria-controls="${PANEL_ID}" aria-expanded="false">
        <span class="bili-ai-orb-face" aria-hidden="true">AI</span>
        <span class="bili-ai-orb-badge" aria-hidden="true" hidden></span>
        <span class="bili-ai-orb-auto" aria-hidden="true">✓</span>
      </button>
      <section id="${PANEL_ID}" aria-labelledby="bili-ai-panel-title" hidden>
        <div class="bili-ai-panel-content">
        <div class="bili-ai-title" id="bili-ai-drag-handle"><span class="bili-ai-title-icon">AI</span><span class="bili-ai-title-copy"><b id="bili-ai-panel-title">AI 广告跳过</b><small>智能识别 · 自动略过</small></span><span class="bili-ai-title-controls"><span class="bili-ai-drag-hint">拖动</span><button id="bili-ai-collapse" type="button" aria-label="切换为简约模式">收起</button></span></div>
        <div class="bili-ai-status"><span>字幕</span><strong id="bili-ai-subtitle"></strong></div>
        <div class="bili-ai-status"><span>AI</span><strong id="bili-ai-analysis"></strong></div>
        <div id="bili-ai-progress" class="bili-ai-progress" role="progressbar" aria-label="总流程进度" aria-valuemin="0" aria-valuemax="100"><div class="bili-ai-progress-track"><i id="bili-ai-progress-fill" class="bili-ai-progress-fill"></i></div><small id="bili-ai-progress-label"></small></div>
        <section id="bili-ai-transcription" class="bili-ai-transcription" aria-live="polite"><div class="bili-ai-transcription-heading"><b>语音转文本</b><span id="bili-ai-transcription-percent"></span></div><div class="bili-ai-progress-track"><i id="bili-ai-transcription-fill" class="bili-ai-progress-fill bili-ai-progress-active"></i></div><small id="bili-ai-transcription-meta"></small></section>
        <section id="bili-ai-local-prompt" class="bili-ai-local-prompt" aria-live="polite"><b>当前视频没有可用字幕</b><p>是否允许在本机使用语音识别？音频仅发送到本机服务；识别后的字幕仍会发送给你配置的 OpenRouter。</p><div><button id="bili-ai-local-confirm">仅本次识别</button><button id="bili-ai-local-cancel">取消</button></div></section>
        <div class="bili-ai-status"><span>模型</span><strong id="bili-ai-model" class="bili-ai-model"></strong></div>
        <div id="bili-ai-region-notice" class="bili-ai-region-notice" role="status" aria-live="polite" hidden></div>
        <div class="bili-ai-toggles"><label class="bili-ai-toggle"><input id="bili-ai-auto" type="checkbox"> 自动跳过</label><label class="bili-ai-toggle"><input id="bili-ai-auto-approve-local" type="checkbox"> 自动批准识别</label></div>
        <div class="bili-ai-actions"><button id="bili-ai-retry">重新分析</button><button id="bili-ai-debug" aria-expanded="false" aria-controls="bili-ai-debug-view">调试信息</button></div>
        <div id="bili-ai-segments" class="bili-ai-segments"></div>
        <section id="bili-ai-debug-view" class="bili-ai-debug"><details open><summary>投稿用户 MID</summary><pre id="bili-ai-debug-uploader"></pre></details><details><summary>字幕获取</summary><div id="bili-ai-debug-subtitle"></div></details><details><summary>音频文件</summary><pre id="bili-ai-debug-audio"></pre></details><details><summary>AI 请求</summary><pre id="bili-ai-debug-request"></pre></details><details><summary>AI 响应</summary><pre id="bili-ai-debug-response"></pre></details><details><summary>模型推理（reasoning）</summary><pre id="bili-ai-debug-reasoning"></pre></details></section>
        <div class="bili-ai-settings-action"><button id="bili-ai-skip-uploader" type="button">跳过识别此 UP</button><button id="bili-ai-open-settings" type="button">打开扩展设置</button></div>
        </div>
        <div id="bili-ai-resize-handle" aria-label="调整面板大小"></div>
      </section>`;
    document.documentElement.append(root);
    const panel = root.querySelector(`#${PANEL_ID}`);
    const orb = root.querySelector(`#${ORB_ID}`);
    bindPanelEvents(panel);
    bindPanelLayout(panel);
    bindOrbLayout(orb);
    render();
    runAsync(restorePanelLayout(panel));
    restorePreferences(orb);
    const reposition = () => {
      if (state.uiMode === "panel") constrainPanel(panel);
      else placeOrb(orb, { side: orb.dataset.side, offsetYRatio: orb.dataset.offsetYRatio });
    };
    window.addEventListener("resize", reposition);
    window.visualViewport?.addEventListener("resize", reposition);
    window.visualViewport?.addEventListener("scroll", reposition);
    document.addEventListener("fullscreenchange", () => {
      const exiting = !document.fullscreenElement;
      const host = document.fullscreenElement || document.documentElement;
      if (root.parentElement !== host) {
        host.append(root);
        if (exiting) {
          // 退出全屏：fixed 面板的定位上下文（含 transform 的播放器容器）已改变，
          // 切换过渡期坐标不可靠。直接恢复进入全屏前保存的布局，避免面板跑位。
          restorePanelLayout(panel).then(() => requestAnimationFrame(reposition)).catch(handleAsyncError);
          render();
          return;
        }
      }
      requestAnimationFrame(reposition);
      render();
    });
  }

  async function handleNoSubtitles(runId, key, subtitleDebug = "") {
    await preferencesReady;
    if (!isCurrentAnalysisRun(runId, key)) return;
    if (state.autoApproveLocalTranscription) {
      state = { ...state, subtitle: "没有可用字幕", analysis: "已自动批准本机识别", progress: 20, progressLabel: "正在启动本机语音识别", progressState: "active", localPrompt: false, debug: { ...state.debug, subtitle: subtitleDebug || state.debug?.subtitle || "" } };
      render();
      runAsync(runLocalTranscription(runId, key));
      return;
    }
    state = { ...state, subtitle: "没有可用字幕", analysis: "等待选择本机识别", progress: 20, progressLabel: "请确认是否使用本机语音识别", progressState: "active", localPrompt: true, debug: { ...state.debug, subtitle: subtitleDebug || state.debug?.subtitle || "" }, uiMode: "panel" };
    render();
    requestAnimationFrame(() => document.querySelector("#bili-ai-local-confirm")?.focus());
  }

  async function runLocalTranscription(runId = analysisRunId, key = currentBvid) {
    if (!isCurrentAnalysisRun(runId, key)) return;
    const localRunId = ++localTranscriptionRunId;
    const isCurrentLocalRun = () => localRunId === localTranscriptionRunId && isCurrentAnalysisRun(runId, key);
    const identity = getVideoIdentity();
    if (!identity.key || !isCurrentLocalRun()) return;
    if (await isUploaderSkipped(identity)) {
      if (!isCurrentLocalRun()) return;
      state = { ...state, subtitle: "已跳过", analysis: "投稿用户 MID 已在跳过名单中", progress: 100, progressLabel: "已按跳过名单停止分析", progressState: "completed", segments: [], localPrompt: false };
      render();
      return;
    }
    if (!isCurrentLocalRun()) return;
    const requestId = crypto.randomUUID();
    localRequestId = requestId;
    activeLocalTranscription = { runId, key, localRunId, requestId };
    const video = document.querySelector("video");
    state = { ...state, localPrompt: false, subtitle: "获取音频中", analysis: "本机识别中", progress: 20, progressLabel: "正在提交本机识别任务", progressState: "active", debug: { ...state.debug, audioUrls: [] } };
    render();
    const isSupportedAudioUrl = (value) => {
      try {
        const url = new URL(value);
        const host = url.hostname.toLowerCase().replace(/\.$/, "");
        return url.protocol === "https:" && /-(?:30216|30232|30250|30251|30280)\.m4s$/i.test(url.pathname) && (host.endsWith(".hdslb.com") || host.endsWith(".bilivideo.cn") || host.endsWith(".bilivideo.com") || host === "bilivideo.com" || host.endsWith(".edge.mountaintoys.cn"));
      } catch {
        return false;
      }
    };
    const source = video?.currentSrc || video?.src || "";
    const audioUrls = [...new Set([
      ...(isSupportedAudioUrl(source) ? [source] : []),
      ...performance.getEntriesByType("resource").map((entry) => entry.name).filter(isSupportedAudioUrl)
    ])].sort((left, right) => {
      const score = (value) => /-(?:30216|30232|30280)\.m4s(?:\?|$)/i.test(value) ? 2 : /-\d+\.m4s(?:\?|$)/i.test(value) ? 1 : 0;
      return score(right) - score(left);
    });
    state = { ...state, debug: { ...state.debug, audioUrls } };
    render();
    if (!audioUrls.length) {
      state = { ...state, subtitle: "音频获取失败", analysis: "未找到独立音频流", progress: 20, progressLabel: "请播放片刻后重试", progressState: "failed" };
      render();
      if (localRunId === localTranscriptionRunId) {
        localRequestId = null;
        activeLocalTranscription = null;
      }
      return;
    }
    const transcriptCacheKey = localTranscriptCacheKey(identity);
    const result = await send({ type: "TRANSCRIBE_AND_ANALYZE_LOCAL", requestId, identity, audioUrls, duration: video?.duration, bvid: identity.bvid || `aid-${identity.aid}`, cacheKey: transcriptCacheKey || identity.key, force: true, metadata: analysisMetadata(identity, "local"), routingContext: { analysisRunId: runId, videoKey: key, localRequestId: requestId } });
    if (!isCurrentLocalRun()) return;
    applyModelRouting(result);
    if (result.status !== "completed") {
      state = { ...state, subtitle: result.modelRouting?.length ? "已获取（本机语音识别）" : "本机识别失败", analysis: result.error || "无法生成字幕", progress: result.modelRouting?.length ? 70 : 20, progressLabel: "流程未完成", progressState: "failed", debug: { ...state.debug, subtitleItems: result.subtitleItems || [], request: result.requestDebug || "", response: result.responseDebug || "", reasoning: result.reasoningDebug || "" } };
      render();
      if (localRunId === localTranscriptionRunId) {
        localRequestId = null;
        activeLocalTranscription = null;
      }
      return;
    }
    if (transcriptCacheKey) {
      await send({
        type: "SAVE_LOCAL_TRANSCRIPT",
        cacheKey: transcriptCacheKey,
        transcript: {
          subtitleItems: result.subtitleItems || [],
          timeline: result.timeline,
          duration: video?.duration,
          createdAt: Date.now()
        }
      });
    }
    state = { ...state, transcription: null, subtitle: "已获取（本机语音识别）", analysis: result.status === "completed" ? `已完成（${result.segments.length} 段）` : result.error || "分析失败", progress: result.status === "completed" ? 100 : 90, progressLabel: result.status === "completed" ? "分析完成" : "流程未完成", progressState: result.status === "completed" ? "completed" : "failed", segments: result.segments || [], debug: { ...state.debug, subtitleItems: result.subtitleItems || [], request: result.requestDebug || "", response: result.responseDebug || "", reasoning: result.reasoningDebug || "" } };
    render();
    if (localRunId === localTranscriptionRunId) {
      localRequestId = null;
      activeLocalTranscription = null;
    }
  }

  async function startAnalysis(force = false) {
    const identity = getVideoIdentity();
    if (!identity.key) return;
    const { bvid, key } = identity;
    invalidateAnalysisRun();
    const runId = analysisRunId;
    currentBvid = key;
    skipped = new Set();
    state = { ...state, subtitle: "检查跳过名单", analysis: "正在检查投稿用户", progress: 10, progressLabel: "正在检查跳过名单", progressState: "active", segments: [], debug: { uploaderId: identity.uploaderId || "" }, localPrompt: false };
    render();
    if (await isUploaderSkipped(identity)) {
      if (!isCurrentAnalysisRun(runId, key)) return;
      state = { ...state, subtitle: "已跳过", analysis: "投稿用户 MID 已在跳过名单中", progress: 100, progressLabel: "已按跳过名单停止分析", progressState: "completed", segments: [], localPrompt: false };
      render();
      return;
    }
    if (!isCurrentAnalysisRun(runId, key)) return;
    const transcriptCacheKey = localTranscriptCacheKey(identity);
    const cachedTranscript = transcriptCacheKey ? (await send({ type: "GET_LOCAL_TRANSCRIPT", cacheKey: transcriptCacheKey })).transcript : null;
    const video = document.querySelector("video");
    if (force && cachedTranscript?.timeline) {
      const model = await send({ type: "GET_MODEL" });
      if (!isCurrentAnalysisRun(runId, key)) return;
      state = { ...state, model: model.model, subtitle: "已获取（本机语音识别缓存）", analysis: "分析中", progress: 70, progressLabel: "正在等待模型分析", progressState: "active", debug: { ...state.debug, subtitleItems: cachedTranscript.subtitleItems || [] } };
      render();
      const result = await send({ type: "ANALYZE_SUBTITLE_RANGES", bvid: bvid || `aid-${identity.aid}`, cacheKey: `${transcriptCacheKey}:local`, subtitleItems: cachedTranscript.subtitleItems || [], duration: video?.duration || cachedTranscript.duration, force, metadata: analysisMetadata(identity, "local"), routingContext: { analysisRunId: runId, videoKey: key } });
      if (!isCurrentAnalysisRun(runId, key)) return;
      applyModelRouting(result);
      state = { ...state, analysis: result.status === "completed" ? `已完成（${result.segments.length} 段）` : result.status === "needs-settings" ? "请先在扩展设置中填写 API Key 和模型" : result.error || "分析失败", progress: result.status === "completed" ? 100 : 90, progressLabel: result.status === "completed" ? "分析完成" : "流程未完成", progressState: result.status === "completed" ? "completed" : "failed", segments: result.segments || [], debug: { ...state.debug, request: result.requestDebug || "", response: result.responseDebug || "", reasoning: result.reasoningDebug || "" }, uiMode: result.status === "needs-settings" ? "panel" : state.uiMode };
      render();
      return;
    }
    state = { ...state, subtitle: "等待播放器准备", analysis: "等待播放器加载", progress: 15, progressLabel: "正在等待播放器加载", progressState: "active" };
    render();
    const model = await send({ type: "GET_MODEL" });
    if (!isCurrentAnalysisRun(runId, key)) return;
    state = { ...state, model: model.model };
    render();

    const playerReady = await waitForElement(PLAYER_READY_SELECTOR, PLAYER_READY_WAIT_TIMEOUT, runId, key);
    if (playerReady.status === "cancelled") return;
    if (playerReady.status === "timeout") {
      if (!isCurrentAnalysisRun(runId, key)) return;
      state = { ...state, subtitle: "播放器加载超时", analysis: "请等待播放器加载后重新分析", progressLabel: "播放器加载信号等待超时", progressState: "failed" };
      render();
      return;
    }
    if (!isCurrentAnalysisRun(runId, key) || !document.querySelector(PLAYER_READY_SELECTOR)) return;

    const refreshedIdentity = getVideoIdentity();
    if (await isUploaderSkipped(refreshedIdentity)) {
      if (!isCurrentAnalysisRun(runId, key)) return;
      state = { ...state, subtitle: "已跳过", analysis: "投稿用户 MID 已在跳过名单中", progress: 100, progressLabel: "已按跳过名单停止分析", progressState: "completed", segments: [], debug: { uploaderId: refreshedIdentity.uploaderId || "" }, localPrompt: false };
      render();
      return;
    }
    if (!isCurrentAnalysisRun(runId, key)) return;

    state = { ...state, subtitle: "检测字幕中", analysis: "等待字幕控件加载", progressLabel: "正在检测播放器字幕", progressState: "active", debug: { ...state.debug, uploaderId: refreshedIdentity.uploaderId || "" } };
    render();
    const subtitleControl = await waitForElement(SUBTITLE_CONTROL_SELECTOR, SUBTITLE_CONTROL_WAIT_TIMEOUT, runId, key);
    if (subtitleControl.status === "cancelled") return;
    if (subtitleControl.status === "timeout") {
      await handleNoSubtitles(runId, key);
      return;
    }
    if (!isCurrentAnalysisRun(runId, key) || !document.querySelector(SUBTITLE_CONTROL_SELECTOR)) return;

    state = { ...state, subtitle: "获取中", analysis: "正在获取后台字幕", progressLabel: "正在请求后台字幕", progressState: "active" };
    render();
    const subtitles = await send({ type: "FETCH_SUBTITLES", ...identity });
    if (!isCurrentAnalysisRun(runId, key)) return;
    if (subtitles.status !== "ready") {
      if (subtitles.status === "no-subtitles") {
        await handleNoSubtitles(runId, key, subtitles.debug || "");
      } else {
        state = { ...state, subtitle: "获取失败", analysis: subtitles.error || "无法分析", progressLabel: "流程未完成", progressState: "failed", debug: { ...state.debug, subtitle: subtitles.debug || subtitles.error || "" } };
        render();
      }
      return;
    }
    state = { ...state, subtitle: `已获取（${subtitles.subtitleName}）`, analysis: "分析中", progress: 70, progressLabel: "正在等待模型分析", progressState: "active", debug: { ...state.debug, subtitleItems: subtitles.subtitleItems || [] } };
    render();
    const result = await send({ type: "ANALYZE_SUBTITLE_RANGES", bvid: bvid || `aid-${identity.aid}`, cacheKey: key, subtitleItems: subtitles.subtitleItems || [], duration: video?.duration, force, metadata: analysisMetadata(refreshedIdentity, "bilibili"), routingContext: { analysisRunId: runId, videoKey: key } });
    if (!isCurrentAnalysisRun(runId, key)) return;
    applyModelRouting(result);
    state = { ...state, progress: 90, progressLabel: "正在解析识别结果", progressState: "active" };
    render();
    state = {
      ...state,
      analysis: result.status === "completed" ? `已完成（${result.segments.length} 段）` : result.status === "needs-settings" ? "请先在扩展设置中填写 API Key 和模型" : result.error || "分析失败",
      progress: result.status === "completed" ? 100 : 90,
      progressLabel: result.status === "completed" ? "分析完成" : "流程未完成",
      progressState: result.status === "completed" ? "completed" : "failed",
      segments: result.segments || [],
      debug: { ...state.debug, request: result.requestDebug || "", response: result.responseDebug || "", reasoning: result.reasoningDebug || "" },
      uiMode: result.status === "needs-settings" ? "panel" : state.uiMode
    };
    render();
  }

  document.addEventListener("timeupdate", (event) => {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement) || !state.autoSkip || Date.now() - lastJumpAt < 500) return;
    const index = state.segments.findIndex((segment) => video.currentTime >= segment.start && video.currentTime < segment.end);
    if (index < 0 || skipped.has(index)) return;
    const segment = state.segments[index];
    const savedSeconds = segment.end - video.currentTime;
    skipped.add(index);
    lastJumpAt = Date.now();
    video.currentTime = segment.end;
    showSavedTime(savedSeconds);
  }, true);

  function checkPage() {
    renderProgressMarkers();
    const identity = getVideoIdentity();
    if (!identity.key) {
      if (currentBvid) {
        invalidateAnalysisRun();
        currentBvid = null;
      }
      return;
    }
    if (identity.key === currentBvid) return;
    ensurePanel();
    runAsync(startAnalysis());
  }

  ensurePanel();
  checkPage();
  pageCheckTimer = setInterval(checkPage, 1000);
})();
