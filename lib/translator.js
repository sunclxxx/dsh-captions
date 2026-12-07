import crypto from "node:crypto";
import { SUPPORTED_LANGUAGES } from "./defaults.js";

let dshLlmHelpers = null;
let dshLlmLoaded = false;

async function getDshLlmHelpers() {
  if (dshLlmLoaded) return dshLlmHelpers;
  dshLlmLoaded = true;
  try {
    const mod = await import("@deepseek-ai/dsh-llm");
    dshLlmHelpers = {
      createUserMessage: typeof mod.createUserMessage === "function" ? mod.createUserMessage : null,
      ReasoningEffortId: typeof mod.ReasoningEffortId === "function" ? mod.ReasoningEffortId : null
    };
  } catch {
    dshLlmHelpers = null;
  }
  return dshLlmHelpers;
}

function deepFreeze(obj, seen = new WeakSet()) {
  if (!obj || typeof obj !== "object") return obj;
  if (obj instanceof AbortSignal) return obj;
  if (seen.has(obj) || Object.isFrozen(obj)) return obj;
  const proto = Object.getPrototypeOf(obj);
  if (!Array.isArray(obj) && proto !== Object.prototype && proto !== null) {
    return obj;
  }
  seen.add(obj);
  Object.freeze(obj);
  for (const val of Object.values(obj)) {
    deepFreeze(val, seen);
  }
  return obj;
}

function buildUserMessage(text, helpers) {
  if (helpers?.createUserMessage) {
    return helpers.createUserMessage({
      content: [{ type: "text", text }],
      source: { kind: "dsh-captions" }
    });
  }
  return deepFreeze({
    id: crypto.randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "dsh-captions" }
  });
}

function brandEffort(id, helpers) {
  return helpers?.ReasoningEffortId ? helpers.ReasoningEffortId(id) : id;
}

function withTimeout(promise, ms, fallbackValue) {
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackValue), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function getLanguageDisplayName(code) {
  if (!code || code === "auto") return "Auto-detected language";
  const hit = SUPPORTED_LANGUAGES.find((l) => l.code.toLowerCase() === String(code).toLowerCase());
  return hit ? `${hit.enLabel} (${hit.label})` : String(code);
}

/**
 * Strip inline `<think>...</think>` blocks (including unfinished streaming `<think>...`)
 * and accidental wrapper tags from raw model text deltas.
 */
export function cleanTranslationOutput(raw) {
  if (!raw) return "";
  let s = String(raw);
  // Remove completed <think>...</think> blocks
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, "");
  // Remove trailing unclosed <think>... while streaming
  s = s.replace(/<think>[\s\S]*$/gi, "");
  // Remove accidental echoed <translate> / <translation> wrappers
  s = s.replace(/<\/?(?:translate|translation)>/gi, "");
  return s.replace(/\s+/g, " ").trim();
}

/**
 * Enumerate ALL registered providers and models inside DSH (`ctx.llm`).
 */
export async function discoverDshModels(ctx) {
  const llm = ctx?.get?.("llm") ?? ctx?.llm;
  const defaultSvc = ctx?.get?.("agentDefaultModel") ?? ctx?.agentDefaultModel;

  let defaultSelection = null;
  try {
    const sel = defaultSvc?.currentSelection?.();
    if (sel && sel.provider && sel.model) {
      defaultSelection = {
        provider: String(sel.provider),
        model: String(sel.model),
        reasoningEffort: sel.reasoningEffort ? String(sel.reasoningEffort) : undefined
      };
    }
  } catch {
    defaultSelection = null;
  }

  if (!llm || typeof llm.listProviders !== "function") {
    return {
      available: false,
      providers: [],
      flatModels: [],
      defaultSelection
    };
  }

  const displayNameMap = new Map();
  try {
    if (typeof llm.listConfigurableProviders === "function") {
      for (const entry of llm.listConfigurableProviders()) {
        if (entry?.provider && entry?.displayName) {
          displayNameMap.set(entry.provider, entry.displayName);
        }
      }
    }
  } catch {
    // optional
  }

  let rawProviders = [];
  try {
    rawProviders = llm.listProviders() || [];
  } catch {
    rawProviders = [];
  }

  const providerResults = await Promise.all(
    rawProviders.map(async (prov) => {
      const pid = String(prov.id || "");
      if (!pid) return null;
      const pname = displayNameMap.get(pid) || prov.name || pid;
      let models = [];
      try {
        if (typeof llm.listModels === "function") {
          const res = await withTimeout(Promise.resolve(llm.listModels(pid)), 3500, []);
          if (Array.isArray(res)) {
            models = res.map((m) => {
              const entry = {
                provider: pid,
                providerName: pname,
                id: String(m.id),
                name: String(m.name || m.id),
                description: m.description ? String(m.description) : ""
              };
              if (m.reasoning && Array.isArray(m.reasoning.efforts) && m.reasoning.efforts.length > 0) {
                entry.reasoning = {
                  efforts: m.reasoning.efforts.map((e) => ({
                    id: String(e.id),
                    name: String(e.name || e.id)
                  })),
                  defaultEffort: m.reasoning.defaultEffort ? String(m.reasoning.defaultEffort) : undefined
                };
              }
              return entry;
            });
          }
        }
      } catch {
        models = [];
      }

      // Ensure DSH's currently selected default model on this provider is always present
      if (
        defaultSelection &&
        defaultSelection.provider === pid &&
        !models.some((m) => m.id === defaultSelection.model)
      ) {
        models.unshift({
          provider: pid,
          providerName: pname,
          id: defaultSelection.model,
          name: defaultSelection.model,
          description: "Current DSH default model"
        });
      }

      // Resolve per-model reasoning effort metadata via llm.resolveModelInfo (if supported)
      if (typeof llm.resolveModelInfo === "function" && models.length > 0) {
        await Promise.all(
          models.map(async (m) => {
            const ac = new AbortController();
            let timer = null;
            try {
              const timeoutPromise = new Promise((resolve) => {
                timer = setTimeout(() => {
                  try { ac.abort(); } catch {}
                  resolve(null);
                }, 1500);
                timer.unref?.();
              });
              const infoPromise = Promise.resolve(llm.resolveModelInfo(pid, m.id, ac.signal)).catch(() => null);
              const info = await Promise.race([infoPromise, timeoutPromise]);
              const r = info?.reasoning;
              if (r && Array.isArray(r.efforts) && r.efforts.length > 0) {
                m.reasoning = {
                  efforts: r.efforts.map((e) => ({
                    id: String(e.id),
                    name: String(e.name || e.id)
                  })),
                  defaultEffort: r.defaultEffort ? String(r.defaultEffort) : undefined
                };
              }
            } catch {
              // model metadata optional (preserve m.reasoning from listModels if present)
            } finally {
              if (timer) clearTimeout(timer);
            }
          })
        );
      }

      return {
        id: pid,
        name: pname,
        models
      };
    })
  );

  const providers = providerResults.filter((p) => p && p.models.length > 0);
  const flatModels = providers.flatMap((p) => p.models);

  return {
    available: true,
    providers,
    flatModels,
    defaultSelection
  };
}

/**
 * Resolve effective reasoning effort for one model given user preference.
 * Supports `"auto"` (lowest latency), `"default"` (model/DSH default), or any explicit effort ID.
 */
export function resolveEffectiveReasoning(settings, modelReasoning, defaultSelection = null) {
  const efforts = Array.isArray(modelReasoning?.efforts) ? modelReasoning.efforts : [];
  if (efforts.length === 0) {
    return { supported: false, effort: undefined, defaultEffort: undefined, efforts: [] };
  }

  const defaultEffort = modelReasoning.defaultEffort ? String(modelReasoning.defaultEffort) : undefined;
  const pref = String(settings?.reasoningEffort || "auto").trim();

  if (pref === "default") {
    if (settings?.modelMode === "auto" && defaultSelection?.reasoningEffort) {
      const defMatch = efforts.find(
        (e) => e.id.toLowerCase() === String(defaultSelection.reasoningEffort).toLowerCase()
      );
      if (defMatch) {
        return { supported: true, effort: defMatch.id, defaultEffort, efforts };
      }
    }
    return { supported: true, effort: defaultEffort, defaultEffort, efforts };
  }

  if (pref && pref !== "auto") {
    const exact = efforts.find((e) => e.id.toLowerCase() === pref.toLowerCase());
    if (exact) {
      return { supported: true, effort: exact.id, defaultEffort, efforts };
    }
  }

  // "auto" (or requested effort unsupported by this model): prefer lowest-latency effort
  for (const fastId of ["off", "none", "minimal", "low"]) {
    const hit = efforts.find((e) => e.id.toLowerCase() === fastId);
    if (hit) {
      return { supported: true, effort: hit.id, defaultEffort, efforts };
    }
  }

  return { supported: true, effort: defaultEffort ?? efforts[0].id, defaultEffort, efforts };
}

function attachReasoningMeta(route, modelObj, settings, defaultSelection) {
  if (!route) return null;
  const reasoning = modelObj?.reasoning || null;
  const resolved = resolveEffectiveReasoning(settings, reasoning, defaultSelection);
  return {
    ...route,
    reasoning,
    effectiveReasoningEffort: resolved.supported ? (resolved.effort ?? null) : null
  };
}

/**
 * Pick the effective `{ provider, model, providerName, modelName, reasoning, effectiveReasoningEffort }` route.
 */
export function resolveTranslationRoute(settings, catalog) {
  const flat = catalog?.flatModels || [];
  const def = catalog?.defaultSelection;

  if (settings.modelMode === "manual" && settings.provider && settings.model) {
    const exact = flat.find((m) => m.provider === settings.provider && m.id === settings.model);
    if (exact) {
      return attachReasoningMeta(
        {
          provider: exact.provider,
          model: exact.id,
          providerName: exact.providerName,
          modelName: exact.name,
          source: "manual"
        },
        exact,
        settings,
        def
      );
    }
    // Allow custom uncataloged model ID if its provider adapter is registered
    const provExists = (catalog?.providers || []).some((p) => p.id === settings.provider);
    if (provExists || !catalog?.available) {
      return attachReasoningMeta(
        {
          provider: settings.provider,
          model: settings.model,
          providerName: settings.provider,
          modelName: settings.model,
          source: "manual"
        },
        null,
        settings,
        def
      );
    }
  }

  // Auto mode:
  // 1. Follow DSH's default model (or a fast non-reasoner sibling when default is a pure reasoner and user chose "auto" effort).
  if (def && def.provider && def.model) {
    const sameProvModels = flat.filter((m) => m.provider === def.provider);
    const isPureReasoner = /reasoner|\br1\b/i.test(def.model);
    const wantsFastAuto = !settings.reasoningEffort || settings.reasoningEffort === "auto" || settings.reasoningEffort === "off";
    if (isPureReasoner && wantsFastAuto && sameProvModels.length > 0) {
      const fastSibling = sameProvModels.find((m) => /flash|chat|v3|mini|turbo/i.test(m.id) && !/reasoner|\br1\b/i.test(m.id));
      if (fastSibling) {
        return attachReasoningMeta(
          {
            provider: fastSibling.provider,
            model: fastSibling.id,
            providerName: fastSibling.providerName,
            modelName: fastSibling.name,
            source: "auto"
          },
          fastSibling,
          settings,
          null
        );
      }
    }
    const defHit = flat.find((m) => m.provider === def.provider && m.id === def.model);
    if (defHit) {
      return attachReasoningMeta(
        {
          provider: defHit.provider,
          model: defHit.id,
          providerName: defHit.providerName,
          modelName: defHit.name,
          source: "auto"
        },
        defHit,
        settings,
        def
      );
    }
  }

  // 2. Prefer fast low-latency models across any registered DSH provider
  const fastAny = flat.find((m) => /flash|chat|v3|mini|haiku|turbo/i.test(m.id) && !/reasoner|\br1\b/i.test(m.id));
  if (fastAny) {
    return attachReasoningMeta(
      {
        provider: fastAny.provider,
        model: fastAny.id,
        providerName: fastAny.providerName,
        modelName: fastAny.name,
        source: "auto"
      },
      fastAny,
      settings,
      null
    );
  }

  if (flat.length > 0) {
    const first = flat[0];
    return attachReasoningMeta(
      {
        provider: first.provider,
        model: first.id,
        providerName: first.providerName,
        modelName: first.name,
        source: "auto"
      },
      first,
      settings,
      null
    );
  }

  return null;
}

export function buildSubtitlePrompts({ sourceText, sourceLanguage, targetLanguage, contextItems = [], customPrompt = "" }) {
  const targetName = getLanguageDisplayName(targetLanguage);
  const srcClause =
    !sourceLanguage || sourceLanguage === "auto"
      ? ""
      : ` from ${getLanguageDisplayName(sourceLanguage)}`;

  const sysLines = [
    `You are a low-latency real-time subtitle translator. Translate the spoken caption inside <translate>${srcClause} into ${targetName}.`,
    "Rules:",
    "1. Output ONLY the translated subtitle text. Never include explanations, notes, quotes, tags, or prefixes.",
    "2. Keep it concise, natural, and faithful to spoken context; lightly smooth obvious speech-recognition stutters without adding new meaning.",
    `3. If the text inside <translate> is already in ${targetName}, output it directly as-is.`
  ];

  if (customPrompt && customPrompt.trim()) {
    sysLines.push(`Additional terminology/style guidance: ${customPrompt.trim()}`);
  }

  let userText = "";
  const validCtx = contextItems.filter((c) => c && c.sourceText).slice(-6);
  if (validCtx.length > 0) {
    const ctxLines = validCtx.map((c) => {
      const tr = c.translatedText ? ` -> ${c.translatedText}` : "";
      return `- ${c.sourceText}${tr}`;
    });
    userText = `<context>\n${ctxLines.join("\n")}\n</context>\n<translate>${sourceText}</translate>`;
  } else {
    userText = `<translate>${sourceText}</translate>`;
  }

  return {
    system: sysLines.join("\n"),
    userText
  };
}

export class DshSubtitleTranslator {
  constructor(ctx) {
    this.ctx = ctx;
    this.cache = new Map(); // cacheKey -> translatedText
    this.lastLatencyMs = 0;
    this.lastError = "";
  }

  _getCacheKey(route, sourceLanguage, targetLanguage, reasoningEffort, customPrompt, sourceText) {
    const normPrompt = String(customPrompt || "").trim();
    const promptHash = normPrompt
      ? crypto.createHash("sha1").update(normPrompt).digest("hex").slice(0, 12)
      : "";
    return `${route.provider}::${route.model}::${reasoningEffort || "auto"}::${sourceLanguage || "auto"}::${targetLanguage}::${promptHash}::${sourceText.trim()}`;
  }

  _rememberCache(key, value) {
    if (!value) return;
    this.cache.set(key, value);
    if (this.cache.size > 120) {
      const oldest = this.cache.keys().next().value;
      this.cache.delete(oldest);
    }
  }

  /**
   * Stream a subtitle translation through `ctx.llm`.
   * Calls `onDelta(partialCleanText)` as tokens arrive and resolves with `{ text, route, latencyMs, cached }`.
   */
  async translateStream({
    sourceText,
    settings,
    catalog,
    contextItems = [],
    signal,
    onDelta
  }) {
    const trimmed = String(sourceText || "").trim();
    if (!trimmed) {
      return { text: "", route: null, latencyMs: 0, cached: true };
    }

    const llm = this.ctx?.get?.("llm") ?? this.ctx?.llm;
    if (!llm || typeof llm.prepareCall !== "function") {
      throw new Error("DSH LLM 服务尚未就绪，请检查 DSH 模型配置");
    }

    const route = resolveTranslationRoute(settings, catalog);
    if (!route) {
      throw new Error("未在 DSH 中检测到可用模型，请先在 DSH「设置 → 模型」中登录或添加模型");
    }

    const cacheKey = this._getCacheKey(
      route,
      settings.sourceLanguage,
      settings.targetLanguage,
      route.effectiveReasoningEffort || settings.reasoningEffort,
      settings.customPrompt,
      trimmed
    );
    if (this.cache.has(cacheKey)) {
      const cachedText = this.cache.get(cacheKey);
      if (onDelta) onDelta(cachedText);
      return {
        text: cachedText,
        route,
        reasoningEffort: route.effectiveReasoningEffort ?? null,
        latencyMs: 0,
        cached: true
      };
    }

    const startedAt = Date.now();
    const helpers = await getDshLlmHelpers();
    const { system, userText } = buildSubtitlePrompts({
      sourceText: trimmed,
      sourceLanguage: settings.sourceLanguage,
      targetLanguage: settings.targetLanguage,
      contextItems: settings.contextLines > 0 ? contextItems.slice(-settings.contextLines) : [],
      customPrompt: settings.customPrompt
    });

    const effectiveTimeoutEffort = route.effectiveReasoningEffort || settings.reasoningEffort;
    const wantsDeepThinking =
      effectiveTimeoutEffort &&
      !["auto", "off", "none", "minimal"].includes(String(effectiveTimeoutEffort).toLowerCase());
    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      timeoutController.abort(new Error("字幕翻译请求超时"));
    }, wantsDeepThinking ? 45000 : 22000);
    timer.unref?.();

    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal;

    try {
      const prepared = await llm.prepareCall(
        {
          provider: route.provider,
          model: route.model,
          maxTokens: 384
        },
        combinedSignal,
        (controls, modelInfo) => {
          const defSel =
            catalog?.defaultSelection &&
            catalog.defaultSelection.provider === route.provider &&
            catalog.defaultSelection.model === route.model
              ? catalog.defaultSelection
              : null;
          const resolved = resolveEffectiveReasoning(
            settings,
            modelInfo?.reasoning || route.reasoning,
            defSel
          );
          if (!resolved.supported) {
            return controls;
          }
          const eff = resolved.effort;
          const thinkingActive =
            eff !== undefined &&
            !["off", "none"].includes(String(eff).toLowerCase());
          const nextMax = thinkingActive
            ? Math.max(controls.maxTokens || 0, Math.min(modelInfo?.defaultMaxTokens || 2048, 4096), 2048)
            : 384;
          if (eff === undefined) {
            return { ...controls, maxTokens: nextMax };
          }
          return {
            ...controls,
            maxTokens: nextMax,
            reasoningEffort: brandEffort(eff, helpers)
          };
        }
      );

      const messages = [buildUserMessage(userText, helpers)];
      const streamOptions = deepFreeze({
        ...prepared.config,
        system,
        messages,
        signal: combinedSignal
      });

      let rawAccum = "";
      const streamedIndices = new Set();
      let terminalReason = null;

      for await (const chunk of prepared.stream(streamOptions)) {
        combinedSignal.throwIfAborted();
        if (!chunk || typeof chunk !== "object") continue;

        if (chunk.type === "text-delta" && typeof chunk.text === "string") {
          streamedIndices.add(chunk.index ?? 0);
          rawAccum += chunk.text;
          const cleaned = cleanTranslationOutput(rawAccum);
          if (cleaned && onDelta) {
            onDelta(cleaned);
          }
        } else if (
          chunk.type === "block-end" &&
          chunk.block?.type === "text" &&
          typeof chunk.block.text === "string" &&
          !streamedIndices.has(chunk.index ?? 0)
        ) {
          rawAccum += chunk.block.text;
          const cleaned = cleanTranslationOutput(rawAccum);
          if (cleaned && onDelta) {
            onDelta(cleaned);
          }
        } else if (chunk.type === "finish") {
          terminalReason = chunk.reason;
        }
      }

      combinedSignal.throwIfAborted();

      if (terminalReason?.kind === "error") {
        const msg = terminalReason.failure?.message || "模型返回错误";
        throw new Error(msg);
      }
      if (terminalReason?.kind === "aborted") {
        const abortErr = new Error(terminalReason.failure?.message || "请求已取消");
        abortErr.name = "AbortError";
        throw abortErr;
      }

      const finalClean = cleanTranslationOutput(rawAccum);
      if (!finalClean) {
        if (terminalReason?.kind === "max-tokens") {
          throw new Error("模型思考或输出达到 token 上限，未能生成有效译文（可尝试降低思考强度）");
        }
        if (/<think>/i.test(rawAccum)) {
          throw new Error("模型仅输出了思考过程而未返回译文，请重试或调整思考强度");
        }
        throw new Error("模型返回了空译文");
      }

      const latencyMs = Date.now() - startedAt;
      this.lastLatencyMs = latencyMs;
      this.lastError = "";

      this._rememberCache(cacheKey, finalClean);

      return {
        text: finalClean,
        route,
        reasoningEffort: prepared.config?.reasoningEffort ? String(prepared.config.reasoningEffort) : null,
        latencyMs,
        cached: false
      };
    } catch (err) {
      if (!signal?.aborted) {
        this.lastError = err instanceof Error ? err.message : String(err);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}
