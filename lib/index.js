/**
 * dsh-captions Host Cordis Plugin
 *
 * - Bridges Windows 11 Live Captions (`LiveCaptions.exe`) to a sleek layered desktop bilingual overlay
 * - Discovers and streams translations across ALL models registered inside DSH (`ctx.llm`)
 * - Keeps all settings & real-time transcript stream/export inside DSH's native Settings UI
 */

import crypto from "node:crypto";
import {
  API_PREFIX,
  PLUGIN_NAME,
  SUPPORTED_LANGUAGES,
  exportHistoryText,
  loadSettings,
  sanitizeSettings,
  saveSettings
} from "./defaults.js";
import { CaptionSegmenter } from "./segmenter.js";
import {
  DshSubtitleTranslator,
  discoverDshModels,
  resolveTranslationRoute
} from "./translator.js";
import {
  NativeOverlayController,
  ensureOverlayExecutable,
  getRuntimeStatus
} from "./runtime-builder.js";

export const name = PLUGIN_NAME;

function writeJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff"
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let tooLarge = false;
    let size = 0;
    const chunks = [];
    const maxDrainBytes = maxBytes * 16;

    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const finishReject = (err, status = 400) => {
      if (settled) return;
      settled = true;
      if (err && typeof err === "object" && !err.status) {
        err.status = status;
      }
      reject(err);
    };

    req.on("data", (chunk) => {
      size += chunk.length;
      if (tooLarge) {
        if (size > maxDrainBytes) {
          req.destroy?.();
        }
        return;
      }
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        const err = new Error("Payload Too Large");
        err.status = 413;
        finishReject(err, 413);
        return;
      }
      if (settled) return;
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled || tooLarge) return;
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (!raw) {
          finishResolve({});
          return;
        }
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          finishReject(new Error("Request body must be a JSON object"), 400);
          return;
        }
        finishResolve(parsed);
      } catch {
        finishReject(new Error("Invalid JSON body"), 400);
      }
    });
    req.on("error", (err) => finishReject(err, 400));
  });
}

function normalizeHostname(hostname) {
  return String(hostname || "")
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
}

function isLoopbackHost(hostname) {
  const h = normalizeHostname(hostname);
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function normalizePort(urlObj) {
  if (urlObj.port) return urlObj.port;
  return urlObj.protocol === "https:" ? "443" : "80";
}

function isValidSameOrigin(req) {
  if (req.method !== "POST") return true;
  const rawOrigin = req.headers?.origin;
  if (rawOrigin === undefined) return true;
  const originStr = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
  if (typeof originStr !== "string") return false;
  const trimmedOrigin = originStr.trim();
  if (!trimmedOrigin || trimmedOrigin.toLowerCase() === "null") return false;

  const rawHost = req.headers?.host;
  const hostStr = Array.isArray(rawHost) ? rawHost[0] : rawHost;
  if (typeof hostStr !== "string" || !hostStr.trim() || /[\/?#@\s]/.test(hostStr.trim())) {
    return false;
  }

  try {
    const originUrl = new URL(trimmedOrigin);
    if (
      (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") ||
      originUrl.username ||
      originUrl.password ||
      originUrl.pathname !== "/" ||
      originUrl.search ||
      originUrl.hash
    ) {
      return false;
    }
    const hostUrl = new URL(`${originUrl.protocol}//${hostStr.trim()}`);
    if (
      hostUrl.username ||
      hostUrl.password ||
      hostUrl.pathname !== "/" ||
      hostUrl.search ||
      hostUrl.hash
    ) {
      return false;
    }
    if (normalizePort(originUrl) !== normalizePort(hostUrl)) {
      return false;
    }
    const originHost = normalizeHostname(originUrl.hostname);
    const reqHost = normalizeHostname(hostUrl.hostname);
    if (originHost === reqHost) return true;
    return isLoopbackHost(originHost) && isLoopbackHost(reqHost);
  } catch {
    return false;
  }
}

export function apply(ctx) {
  let settings = loadSettings();
  const segmenter = new CaptionSegmenter();
  const translator = new DshSubtitleTranslator(ctx);
  const overlay = new NativeOverlayController();

  /** @type {Array<{ id: string, seq: number, sourceText: string, translatedText: string, pending: boolean, error?: string, modelLabel?: string, latencyMs?: number, startedAt: number, createdAt: number }>} */
  const history = [];

  /** @type {{ sourceText: string, translatedText: string, pending: boolean, startedAt: number, updatedAt: number } | null} */
  let liveItem = null;

  let cachedCatalog = {
    available: false,
    providers: [],
    flatModels: [],
    defaultSelection: null
  };

  let draftAbort = null;
  let draftInFlightSource = "";
  let lastDraftTranslatedSource = "";
  let lastDraftAt = 0;
  let silenceTimer = null;
  let disposed = false;

  let historyEpoch = 0;
  let committedAbort = null;
  /** @type {Array<{ entry: any, epoch: number, resolve: () => void }>} */
  const translationQueue = [];
  let translationWorkerActive = false;
  let stateTransitionPromise = Promise.resolve();

  function withStateTransitionLock(fn) {
    const next = stateTransitionPromise.then(fn, fn);
    stateTransitionPromise = next.catch(() => {});
    return next;
  }

  function sharedPrefixLength(a, b) {
    const len = Math.min(a.length, b.length);
    let i = 0;
    while (i < len && a.charCodeAt(i) === b.charCodeAt(i)) {
      i += 1;
    }
    return i;
  }

  function hasSimilarPrefix(prevText, nextText) {
    if (!prevText || !nextText) return false;
    const minLen = Math.min(prevText.length, nextText.length);
    if (minLen < 6) return false;
    const prefixLen = sharedPrefixLength(prevText, nextText);
    return prefixLen >= 6 && prefixLen >= minLen * 0.65;
  }

  /** @type {Map<import("node:http").ServerResponse, () => void>} */
  const sseClients = new Map();

  function broadcastSse(eventType, payload) {
    if (sseClients.size === 0) return;
    const frame = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const [res, cleanup] of [...sseClients.entries()]) {
      try {
        res.write(frame);
      } catch {
        cleanup();
      }
    }
  }

  function buildOverlayRenderItems() {
    const maxRecent = Math.max(1, settings.maxLines);
    const items = [];
    const recentCount = liveItem ? Math.max(0, maxRecent - 1) : maxRecent;
    const recentSlice = recentCount > 0 ? history.slice(-recentCount) : [];
    for (const entry of recentSlice) {
      items.push({
        sourceText: entry.sourceText,
        translatedText: settings.translationEnabled ? entry.translatedText || "" : "",
        pending: Boolean(settings.translationEnabled && entry.pending),
        isLive: false,
        error: entry.error ? String(entry.error) : ""
      });
    }
    if (liveItem && liveItem.sourceText) {
      items.push({
        sourceText: liveItem.sourceText,
        translatedText: settings.translationEnabled ? liveItem.translatedText || "" : "",
        pending: Boolean(settings.translationEnabled && liveItem.pending),
        isLive: true
      });
    }
    return items;
  }

  let renderThrottleTimer = null;
  function pushOverlayRender(immediate = false) {
    if (!overlay.isRunning) return;
    const flush = () => {
      renderThrottleTimer = null;
      const hint = overlay.bridgeDetail || "DSH 实时字幕已开启 · 正在聆听系统音频...";
      overlay.sendRender(buildOverlayRenderItems(), hint);
    };
    if (immediate) {
      if (renderThrottleTimer) {
        clearTimeout(renderThrottleTimer);
        renderThrottleTimer = null;
      }
      flush();
      return;
    }
    if (!renderThrottleTimer) {
      renderThrottleTimer = setTimeout(flush, 80);
      renderThrottleTimer.unref?.();
    }
  }

  let sseThrottleTimer = null;
  function broadcastLiveDelta() {
    if (sseClients.size === 0) return;
    if (sseThrottleTimer) return;
    sseThrottleTimer = setTimeout(() => {
      sseThrottleTimer = null;
      broadcastSse("live", { live: liveItem });
    }, 90);
    sseThrottleTimer.unref?.();
  }

  function broadcastEntryUpdate(entry) {
    if (sseClients.size === 0) return;
    broadcastSse("entry", { entry, status: getLiveStatusSummary() });
  }

  function broadcastTranscriptSnapshot() {
    broadcastSse("transcript", {
      history: history.slice(-120),
      live: liveItem,
      status: getLiveStatusSummary()
    });
  }

  function getLiveStatusSummary() {
    const activeRoute = resolveTranslationRoute(settings, cachedCatalog);
    return {
      running: overlay.isRunning,
      bridgeState: overlay.bridgeState,
      bridgeDetail: overlay.bridgeDetail,
      activeRoute,
      lastLatencyMs: translator.lastLatencyMs,
      lastError: translator.lastError
    };
  }

  async function refreshCatalog() {
    try {
      cachedCatalog = await discoverDshModels(ctx);
      const activeRoute = resolveTranslationRoute(settings, cachedCatalog);
      if (overlay.isRunning) {
        overlay.sendCatalog(cachedCatalog, SUPPORTED_LANGUAGES, activeRoute);
      }
      broadcastSse("catalog", {
        catalog: cachedCatalog,
        activeRoute
      });
    } catch {
      // ignore discovery transient error
    }
    return cachedCatalog;
  }

  function applySettingsPatch(patch, { pushConfigBack = true } = {}) {
    const prevSettings = settings;
    const prevHide = settings.hideSystemCaptions;
    const candidate = sanitizeSettings(patch, prevSettings);

    const routeChanged =
      candidate.modelMode !== prevSettings.modelMode ||
      candidate.provider !== prevSettings.provider ||
      candidate.model !== prevSettings.model;
    if (routeChanged) {
      const targetRoute = resolveTranslationRoute(candidate, cachedCatalog);
      const efforts = targetRoute?.reasoning?.efforts;
      if (Array.isArray(efforts) && efforts.length > 0) {
        const effPref = String(candidate.reasoningEffort || "auto").trim();
        if (
          effPref &&
          effPref !== "auto" &&
          effPref !== "default" &&
          !efforts.some((e) => e.id.toLowerCase() === effPref.toLowerCase())
        ) {
          candidate.reasoningEffort = "auto";
        }
      }
    }

    settings = saveSettings(candidate, prevSettings);

    const translationKeys = [
      "translationEnabled",
      "modelMode",
      "provider",
      "model",
      "reasoningEffort",
      "sourceLanguage",
      "targetLanguage",
      "translateLiveDraft",
      "customPrompt"
    ];
    const cacheKeys = [
      "modelMode",
      "provider",
      "model",
      "reasoningEffort",
      "sourceLanguage",
      "targetLanguage",
      "customPrompt"
    ];
    if (translationKeys.some((k) => settings[k] !== prevSettings[k])) {
      cancelDraftTranslation();
      lastDraftTranslatedSource = "";
      if (liveItem) {
        liveItem.pending = false;
        if (!settings.translationEnabled) {
          liveItem.translatedText = "";
        }
      }
    }
    if (cacheKeys.some((k) => settings[k] !== prevSettings[k])) {
      translator.cache.clear();
    }

    if (overlay.isRunning) {
      if (pushConfigBack) {
        overlay.sendConfig(settings);
      }
      overlay.sendCatalog(cachedCatalog, SUPPORTED_LANGUAGES, resolveTranslationRoute(settings, cachedCatalog));
      if (prevHide && !settings.hideSystemCaptions) {
        overlay.sendAction("reveal-system-captions");
      } else if (!prevHide && settings.hideSystemCaptions) {
        overlay.sendAction("hide-system-captions");
      }
      pushOverlayRender(true);
    }

    broadcastSse("settings", { settings });
    broadcastSse("status", getLiveStatusSummary());
    return settings;
  }

  function cancelDraftTranslation() {
    draftInFlightSource = "";
    if (draftAbort) {
      try { draftAbort.abort(); } catch {}
      draftAbort = null;
    }
  }

  function cancelCommittedTranslations() {
    historyEpoch += 1;
    while (translationQueue.length > 0) {
      const task = translationQueue.shift();
      try {
        task.entry.pending = false;
        task.resolve();
      } catch {}
    }
    if (committedAbort) {
      try { committedAbort.abort(); } catch {}
      committedAbort = null;
    }
  }

  function enqueueCommittedTranslation(entry) {
    const epoch = historyEpoch;
    return new Promise((resolve) => {
      translationQueue.push({ entry, epoch, resolve });
      if (translationQueue.length > settings.maxHistoryEntries) {
        for (let i = translationQueue.length - 1; i >= 0; i--) {
          const task = translationQueue[i];
          if (task.epoch !== historyEpoch || history.indexOf(task.entry) < 0) {
            translationQueue.splice(i, 1);
            try {
              task.entry.pending = false;
              task.resolve();
            } catch {}
          }
        }
      }
      void drainTranslationQueue();
    });
  }

  async function drainTranslationQueue() {
    if (translationWorkerActive) return;
    translationWorkerActive = true;
    try {
      while (translationQueue.length > 0) {
        const task = translationQueue.shift();
        const { entry, epoch, resolve } = task;
        try {
          if (
            disposed ||
            epoch !== historyEpoch ||
            !settings.translationEnabled ||
            history.indexOf(entry) < 0
          ) {
            entry.pending = false;
            if (!disposed && epoch === historyEpoch && history.indexOf(entry) >= 0) {
              pushOverlayRender(true);
              broadcastTranscriptSnapshot();
            }
            resolve();
            continue;
          }
          await translateCommittedEntry(entry, epoch);
        } catch {
          // translateCommittedEntry handles translation failures on entry
        } finally {
          resolve();
        }
      }
    } finally {
      translationWorkerActive = false;
    }
  }

  async function translateCommittedEntry(entry, epoch = historyEpoch) {
    if (
      disposed ||
      epoch !== historyEpoch ||
      !settings.translationEnabled ||
      history.indexOf(entry) < 0
    ) {
      entry.pending = false;
      if (!disposed && epoch === historyEpoch && history.indexOf(entry) >= 0) {
        pushOverlayRender(true);
        broadcastTranscriptSnapshot();
      }
      return;
    }

    if (!cachedCatalog.available || cachedCatalog.flatModels.length === 0) {
      await refreshCatalog();
    }

    if (
      disposed ||
      epoch !== historyEpoch ||
      !settings.translationEnabled ||
      history.indexOf(entry) < 0
    ) {
      entry.pending = false;
      return;
    }

    const idx = history.indexOf(entry);
    const priorContext = idx > 0 ? history.slice(Math.max(0, idx - settings.contextLines), idx) : [];

    entry.pending = true;
    entry.error = "";
    pushOverlayRender();
    broadcastTranscriptSnapshot();

    const abort = new AbortController();
    committedAbort = abort;

    try {
      const res = await translator.translateStream({
        sourceText: entry.sourceText,
        settings,
        catalog: cachedCatalog,
        contextItems: priorContext,
        signal: abort.signal,
        onDelta(partial) {
          if (disposed || epoch !== historyEpoch || abort.signal.aborted || history.indexOf(entry) < 0) {
            return;
          }
          entry.translatedText = partial;
          pushOverlayRender();
          broadcastEntryUpdate(entry);
        }
      });
      if (disposed || epoch !== historyEpoch || abort.signal.aborted || history.indexOf(entry) < 0) {
        entry.pending = false;
        return;
      }
      entry.translatedText = res.text || entry.translatedText;
      entry.pending = false;
      entry.error = "";
      entry.latencyMs = res.latencyMs;
      if (res.route) {
        const effTag = res.reasoningEffort ? ` [${res.reasoningEffort}]` : "";
        entry.modelLabel = `${res.route.providerName} · ${res.route.modelName}${effTag}`;
      }
      pushOverlayRender(true);
      broadcastEntryUpdate(entry);
    } catch (err) {
      entry.pending = false;
      const isCancelled =
        disposed ||
        epoch !== historyEpoch ||
        abort.signal.aborted ||
        err?.name === "AbortError" ||
        history.indexOf(entry) < 0;
      if (!isCancelled) {
        entry.error = err instanceof Error ? err.message : String(err);
        pushOverlayRender(true);
        broadcastEntryUpdate(entry);
      }
    } finally {
      if (committedAbort === abort) {
        committedAbort = null;
      }
    }
  }

  function maybeScheduleLiveDraft() {
    if (!liveItem || !liveItem.sourceText) return;
    if (!settings.translationEnabled || !settings.translateLiveDraft) return;

    const text = liveItem.sourceText.trim();
    if (text.length < 6 || text === lastDraftTranslatedSource) return;

    const now = Date.now();
    if (now - lastDraftAt < settings.draftIntervalMs) return;

    if (draftAbort) {
      const inFlight = draftInFlightSource;
      if (text === inFlight) return;
      const lenDelta = Math.abs(text.length - inFlight.length);
      const countWords = (s) => (s ? s.trim().split(/\s+/).length : 0);
      const hasNewWordBoundary =
        countWords(text) !== countWords(inFlight) ||
        (/\s$/.test(text) !== /\s$/.test(inFlight));
      if (lenDelta < 4 && !hasNewWordBoundary) {
        return;
      }
    }

    lastDraftAt = now;
    cancelDraftTranslation();

    const abort = new AbortController();
    draftAbort = abort;
    draftInFlightSource = text;
    liveItem.pending = true;

    (async () => {
      try {
        if (!cachedCatalog.available || cachedCatalog.flatModels.length === 0) {
          await refreshCatalog();
        }
        if (abort.signal.aborted || disposed) return;
        const priorContext = history.slice(-settings.contextLines);
        const res = await translator.translateStream({
          sourceText: text,
          settings,
          catalog: cachedCatalog,
          contextItems: priorContext,
          signal: abort.signal,
          onDelta(partial) {
            if (abort.signal.aborted || !liveItem) return;
            liveItem.translatedText = partial;
            pushOverlayRender();
            broadcastLiveDelta();
          }
        });
        if (!abort.signal.aborted && liveItem) {
          liveItem.translatedText = res.text || liveItem.translatedText;
          liveItem.pending = false;
          lastDraftTranslatedSource = text;
          pushOverlayRender(true);
          broadcastLiveDelta();
        }
      } catch {
        if (!abort.signal.aborted && liveItem) {
          liveItem.pending = false;
          pushOverlayRender();
          broadcastLiveDelta();
        }
      } finally {
        if (draftAbort === abort) {
          draftAbort = null;
          draftInFlightSource = "";
        }
      }
    })();
  }

  function pushCommittedRawEntry(rawEntry) {
    const canReuseCompletedDraft =
      settings.translationEnabled &&
      lastDraftTranslatedSource === rawEntry.sourceText &&
      liveItem &&
      liveItem.translatedText &&
      !liveItem.pending;

    const entry = {
      id: `cap-${rawEntry.seq}-${crypto.randomUUID().slice(0, 8)}`,
      seq: rawEntry.seq,
      sourceText: rawEntry.sourceText,
      translatedText: "",
      pending: Boolean(settings.translationEnabled && !canReuseCompletedDraft),
      startedAt: rawEntry.startedAt,
      createdAt: rawEntry.createdAt
    };

    if (canReuseCompletedDraft) {
      entry.translatedText = liveItem.translatedText;
    } else if (liveItem && liveItem.translatedText && liveItem.sourceText === rawEntry.sourceText) {
      // Carry over matching partial draft translation smoothly while final context translation refines it
      entry.translatedText = liveItem.translatedText;
    }

    history.push(entry);
    while (history.length > settings.maxHistoryEntries) {
      history.shift();
    }
    if (settings.translationEnabled && !canReuseCompletedDraft) {
      void enqueueCommittedTranslation(entry);
    }
  }

  function scheduleSilenceCheck() {
    if (silenceTimer) {
      clearTimeout(silenceTimer);
      silenceTimer = null;
    }
    if (!liveItem || disposed) return;
    const elapsed = Date.now() - (liveItem.updatedAt || Date.now());
    const delay = Math.max(120, Math.min(settings.pauseCommitMs - elapsed + 40, settings.draftIntervalMs));
    silenceTimer = setTimeout(() => {
      silenceTimer = null;
      if (!liveItem || disposed) return;
      const flushed = segmenter.flushOnSilence(Date.now(), settings.pauseCommitMs);
      if (flushed) {
        cancelDraftTranslation();
        pushCommittedRawEntry(flushed);
        liveItem = null;
        pushOverlayRender(true);
        broadcastTranscriptSnapshot();
      } else {
        maybeScheduleLiveDraft();
        scheduleSilenceCheck();
      }
    }, delay);
    silenceTimer.unref?.();
  }

  function ingestCaptionText(text, ts = Date.now()) {
    const result = segmenter.ingest(text, ts);
    if (result.idlePlaceholder) {
      pushOverlayRender();
      return;
    }
    if (!result.changed) return;

    if (result.committed.length > 0) {
      cancelDraftTranslation();
      for (const raw of result.committed) {
        pushCommittedRawEntry(raw);
      }
    }

    if (result.active) {
      const samePrefix =
        Boolean(liveItem) &&
        result.committed.length === 0 &&
        hasSimilarPrefix(liveItem.sourceText, result.active.sourceText);
      liveItem = {
        sourceText: result.active.sourceText,
        translatedText: samePrefix ? liveItem.translatedText : "",
        pending: samePrefix ? liveItem.pending : false,
        startedAt: result.active.startedAt,
        updatedAt: result.active.updatedAt
      };
      maybeScheduleLiveDraft();
      scheduleSilenceCheck();
    } else {
      liveItem = null;
      if (silenceTimer) {
        clearTimeout(silenceTimer);
        silenceTimer = null;
      }
    }

    pushOverlayRender();
    if (result.committed.length > 0) {
      broadcastTranscriptSnapshot();
    } else {
      broadcastLiveDelta();
    }
  }

  // Wire Native Overlay Events
  overlay.on("ready", () => {
    if (disposed || !overlay.isRunning) return;
    overlay.sendConfig(settings);
    overlay.sendCatalog(cachedCatalog, SUPPORTED_LANGUAGES, resolveTranslationRoute(settings, cachedCatalog));
    pushOverlayRender(true);
  });

  overlay.on("raw_caption", ({ text, ts }) => {
    ingestCaptionText(text, ts);
  });

  overlay.on("overlay_moved", ({ x, y }) => {
    if (Number.isFinite(x) && Number.isFinite(y)) {
      settings = saveSettings({ overlayX: x, overlayY: y }, settings);
      broadcastSse("settings", { settings });
      broadcastSse("status", getLiveStatusSummary());
    }
  });

  overlay.on("patch_settings", (patch) => {
    applySettingsPatch(patch, { pushConfigBack: true });
  });

  overlay.on("request_stop", () => {
    void setRunningState(false);
  });

  overlay.on("request_refresh_models", () => {
    void refreshCatalog();
  });

  overlay.on("status", () => {
    pushOverlayRender();
    broadcastSse("status", getLiveStatusSummary());
  });

  overlay.on("exit", () => {
    if (settings.enabled && !disposed) {
      settings = saveSettings({ enabled: false }, settings);
      broadcastSse("settings", { settings });
    }
    broadcastSse("status", getLiveStatusSummary());
  });

  async function setRunningState(enable) {
    return withStateTransitionLock(async () => {
      if (enable) {
        if (disposed) return;
        if (overlay.isRunning) {
          if (!settings.enabled) {
            settings = saveSettings({ enabled: true }, settings);
            broadcastSse("settings", { settings });
            broadcastSse("status", getLiveStatusSummary());
          }
          return;
        }
        translator.lastError = "";
        await refreshCatalog();
        if (disposed) return;
        segmenter.reset();
        liveItem = null;
        await overlay.start(settings);
        if (disposed) {
          await overlay.stop();
          return;
        }
        settings = saveSettings({ enabled: true }, settings);
        overlay.sendCatalog(cachedCatalog, SUPPORTED_LANGUAGES, resolveTranslationRoute(settings, cachedCatalog));
        pushOverlayRender(true);
      } else {
        cancelDraftTranslation();
        cancelCommittedTranslations();
        liveItem = null;
        await overlay.stop();
        settings = saveSettings({ enabled: false }, settings);
      }
      broadcastSse("settings", { settings });
      broadcastSse("status", getLiveStatusSummary());
    });
  }

  // Opt out of raw schema form & sync DSH General Appearance theme
  ctx.inject(["settings"], (sctx) => {
    try {
      if (typeof sctx.settings?.configure === "function") {
        ctx.effect(
          () => sctx.settings.configure({ auto: false }, ctx.fiber),
          "dsh-captions: opt out of auto settings form"
        );
      }

      const syncThemeFromDsh = () => {
        if (typeof sctx.settings?.describe !== "function") return;
        const list = sctx.settings.describe({ redactSecrets: true });
        if (!Array.isArray(list)) return;
        const themeDesc = list.find(
          (d) => d.ns === "ui-theme" || String(d.ns || "").includes("theme")
        );
        const pref = themeDesc?.value?.theme ?? themeDesc?.value?.preference;
        if (pref === "dark" || pref === "light" || pref === "system") {
          if (settings.dshThemeMode !== pref) {
            settings = saveSettings({ dshThemeMode: pref }, settings);
            if (overlay.isRunning) {
              overlay.sendConfig(settings);
            }
            broadcastSse("settings", { settings });
          }
        }
      };

      syncThemeFromDsh();

      if (typeof sctx.on === "function") {
        const subscribe = () =>
          sctx.on("settings/document-updated", (ns) => {
            try {
              if (!ns || ns === "ui-theme" || String(ns).includes("theme")) {
                syncThemeFromDsh();
              }
            } catch {
              // ignore observer errors
            }
          });
        if (typeof ctx.effect === "function") {
          ctx.effect(subscribe, "dsh-captions: watch theme settings");
        } else {
          subscribe();
        }
      }
    } catch {
      // optional across DSH versions
    }
  });

  // Watch DSH LLM provider changes so model dropdown stays live automatically
  ctx.inject(["llm"], () => {
    void refreshCatalog();
  });
  if (typeof ctx.on === "function") {
    ctx.on(
      "llm/adapters-updated",
      () => {
        void refreshCatalog();
      },
      { global: true }
    );
    ctx.on(
      "llm/models-updated",
      () => {
        void refreshCatalog();
      },
      { global: true }
    );
  }

  // Auto-start if user configured `autoStartOnBoot` (otherwise reset stale `enabled` flag on fresh boot)
  if (settings.autoStartOnBoot && process.platform === "win32") {
    setTimeout(() => {
      if (!disposed) {
        void setRunningState(true).catch((err) => {
          if (disposed) return;
          translator.lastError = err instanceof Error ? err.message : String(err);
          if (settings.enabled) {
            settings = saveSettings({ enabled: false }, settings);
            broadcastSse("settings", { settings });
          }
          broadcastSse("status", getLiveStatusSummary());
        });
      }
    }, 1200).unref?.();
  } else if (settings.enabled) {
    settings = saveSettings({ enabled: false }, settings);
  }

  // Clean shutdown when plugin fiber disposes
  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => {
      disposed = true;
      cancelDraftTranslation();
      cancelCommittedTranslations();
      if (silenceTimer) clearTimeout(silenceTimer);
      if (renderThrottleTimer) clearTimeout(renderThrottleTimer);
      if (sseThrottleTimer) clearTimeout(sseThrottleTimer);
      for (const [res, cleanup] of [...sseClients.entries()]) {
        cleanup();
        try { res.end(); } catch {}
      }
      sseClients.clear();
      return overlay.stop();
    });
  }

  // ---- Fenced HTTP API for DSH Web Settings & Real-time SSE Stream ----
  ctx.inject(["webServer", "connection"], (wctx) => {
    const admitted = (verdict) =>
      !(verdict !== null && typeof verdict === "object" && "rejection" in verdict);

    let admitThroughProvider;
    wctx.inject(["connection.authentication"], (providerCtx) => {
      const conn = providerCtx.connection;
      if (typeof conn?.admit === "function") {
        admitThroughProvider = (req) => admitted(conn.admit.call(conn, req));
      }
    });

    const fence = (req) => {
      const conn = wctx.connection;
      if (typeof conn?.requestRejection === "function") {
        return conn.requestRejection.call(conn, req) === undefined;
      }
      if (admitThroughProvider !== undefined) {
        return admitThroughProvider(req);
      }
      if (typeof conn?.admit === "function") {
        return admitted(conn.admit.call(conn, req));
      }
      return false;
    };

    const handleRoute = async (req, res) => {
      let url;
      try {
        url = new URL(req.url || "/", "http://dsh.internal");
      } catch {
        writeJson(res, 400, { ok: false, error: "Invalid request URL" });
        return;
      }

      if (!fence(req) || !isValidSameOrigin(req)) {
        writeJson(res, 403, { ok: false, error: "Forbidden" });
        return;
      }

      const subPath = url.pathname.slice(API_PREFIX.length) || "/";

      try {
        // Real-time Server-Sent Events stream for Settings UI live transcript
        if (req.method === "GET" && subPath === "/events") {
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "x-accel-buffering": "no"
          });
          res.write(
            `event: init\ndata: ${JSON.stringify({
              settings,
              catalog: cachedCatalog,
              status: getLiveStatusSummary(),
              history: history.slice(-120),
              live: liveItem
            })}\n\n`
          );
          let cleaned = false;
          let keepAlive = null;
          const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            if (keepAlive) {
              clearInterval(keepAlive);
              keepAlive = null;
            }
            sseClients.delete(res);
            if (typeof req.off === "function") req.off("close", cleanup);
            else if (typeof req.removeListener === "function") req.removeListener("close", cleanup);
            if (typeof res.off === "function") {
              res.off("close", cleanup);
              res.off("error", cleanup);
            } else if (typeof res.removeListener === "function") {
              res.removeListener("close", cleanup);
              res.removeListener("error", cleanup);
            }
          };
          sseClients.set(res, cleanup);
          keepAlive = setInterval(() => {
            try {
              res.write(": ping\n\n");
            } catch {
              cleanup();
            }
          }, 15000);
          keepAlive.unref?.();
          req.on?.("close", cleanup);
          res.on?.("close", cleanup);
          res.on?.("error", cleanup);
          return;
        }

        if (req.method === "GET" && (subPath === "/state" || subPath === "/")) {
          const catalog = await refreshCatalog();
          writeJson(res, 200, {
            ok: true,
            settings,
            languages: SUPPORTED_LANGUAGES,
            catalog,
            status: getLiveStatusSummary(),
            runtime: getRuntimeStatus(),
            history: history.slice(-120),
            live: liveItem
          });
          return;
        }

        if (req.method === "GET" && subPath === "/models") {
          const catalog = await refreshCatalog();
          writeJson(res, 200, {
            ok: true,
            catalog,
            activeRoute: resolveTranslationRoute(settings, catalog)
          });
          return;
        }

        if (req.method === "POST" && subPath === "/settings") {
          const patch = await readJsonBody(req);
          applySettingsPatch(patch, { pushConfigBack: true });
          writeJson(res, 200, {
            ok: true,
            settings,
            status: getLiveStatusSummary()
          });
          return;
        }

        if (req.method === "POST" && subPath === "/toggle") {
          const body = await readJsonBody(req);
          const enable = body.enabled !== undefined ? Boolean(body.enabled) : !overlay.isRunning;
          await setRunningState(enable);
          writeJson(res, 200, {
            ok: true,
            settings,
            status: getLiveStatusSummary()
          });
          return;
        }

        if (req.method === "POST" && subPath === "/action") {
          const body = await readJsonBody(req);
          const action = String(body.action || "");

          if (action === "center-overlay") {
            settings = saveSettings({ overlayX: -1, overlayY: -1 }, settings);
            if (overlay.isRunning) {
              overlay.sendConfig(settings);
              overlay.sendAction("center-overlay");
            }
            broadcastSse("settings", { settings });
            broadcastSse("status", getLiveStatusSummary());
            writeJson(res, 200, { ok: true, settings });
            return;
          }

          if (action === "reveal-system-captions") {
            settings = saveSettings({ hideSystemCaptions: false }, settings);
            if (overlay.isRunning) {
              overlay.sendConfig(settings);
              overlay.sendAction("reveal-system-captions");
            }
            broadcastSse("settings", { settings });
            broadcastSse("status", getLiveStatusSummary());
            writeJson(res, 200, { ok: true, settings });
            return;
          }

          if (action === "clear-history") {
            cancelDraftTranslation();
            cancelCommittedTranslations();
            history.length = 0;
            liveItem = null;
            translator.lastError = "";
            segmenter.reset();
            pushOverlayRender(true);
            broadcastTranscriptSnapshot();
            broadcastSse("status", getLiveStatusSummary());
            writeJson(res, 200, { ok: true });
            return;
          }

          if (action === "rebuild-overlay") {
            const result = await withStateTransitionLock(async () => {
              const wasRunning = overlay.isRunning;
              if (wasRunning) await overlay.stop();
              const built = await ensureOverlayExecutable({ force: true });
              if (wasRunning && !built.pendingRestart) {
                await overlay.start(settings);
                overlay.sendCatalog(cachedCatalog, SUPPORTED_LANGUAGES, resolveTranslationRoute(settings, cachedCatalog));
                pushOverlayRender(true);
              }
              return { built, status: getLiveStatusSummary() };
            });
            broadcastSse("status", result.status);
            writeJson(res, 200, {
              ok: true,
              built: result.built,
              pendingRestart: Boolean(result.built?.pendingRestart),
              status: result.status
            });
            return;
          }

          writeJson(res, 400, { ok: false, error: `Unknown action: ${action}` });
          return;
        }

        // Test translation / simulated caption injection right from DSH Settings
        if (req.method === "POST" && subPath === "/test-translate") {
          const body = await readJsonBody(req);
          const sampleText =
            typeof body.text === "string" && body.text.trim()
              ? body.text.trim().slice(0, 500)
              : "Welcome to DeepSeek Harness live captions, real-time bilingual subtitles are now ready.";

          await refreshCatalog();
          const now = Date.now();
          segmenter.seq += 1;
          const entry = {
            id: `test-${segmenter.seq}-${crypto.randomUUID().slice(0, 6)}`,
            seq: segmenter.seq,
            sourceText: sampleText,
            translatedText: "",
            pending: Boolean(settings.translationEnabled),
            startedAt: now,
            createdAt: now
          };
          history.push(entry);
          while (history.length > settings.maxHistoryEntries) history.shift();

          await enqueueCommittedTranslation(entry);

          writeJson(res, 200, {
            ok: true,
            entry,
            status: getLiveStatusSummary()
          });
          return;
        }

        if (req.method === "GET" && subPath === "/export") {
          const format = url.searchParams.get("format") || "srt";
          const safeFormat = format === "md" || format === "txt" ? format : "srt";
          const content = exportHistoryText(history, safeFormat);
          writeJson(res, 200, {
            ok: true,
            format: safeFormat,
            count: history.length,
            content
          });
          return;
        }

        if (req.method === "POST" && subPath === "/theme") {
          const body = await readJsonBody(req);
          let mode = null;
          if (body.mode === "dark" || body.mode === "light" || body.mode === "system") {
            mode = body.mode;
          } else if (settings.dshThemeMode !== "system") {
            if (body.resolvedDark === true) mode = "dark";
            else if (body.resolvedDark === false) mode = "light";
          }
          if (mode && settings.dshThemeMode !== mode) {
            settings = saveSettings({ dshThemeMode: mode }, settings);
            if (overlay.isRunning) overlay.sendConfig(settings);
            broadcastSse("settings", { settings });
            broadcastSse("status", getLiveStatusSummary());
          }
          writeJson(res, 200, { ok: true, dshThemeMode: settings.dshThemeMode });
          return;
        }

        writeJson(res, 404, { ok: false, error: "Not found" });
      } catch (err) {
        const status =
          err && typeof err === "object" && (err.status === 400 || err.status === 413)
            ? err.status
            : 500;
        writeJson(res, status, {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    };

    wctx.effect(
      () =>
        wctx.webServer.register({
          kind: "prefix",
          path: API_PREFIX,
          handler: handleRoute
        }),
      "dsh-captions: api routes"
    );
  });
}
