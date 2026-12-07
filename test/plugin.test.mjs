import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import vm from "node:vm";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-captions-test-"));
process.env.DSH_HOME = tmpHome;

const {
  DEFAULT_SETTINGS,
  exportHistoryText,
  getRuntimeDir,
  getSettingsFilePath,
  loadSettings,
  sanitizeSettings,
  saveSettings
} = await import("../lib/defaults.js");
const { CaptionSegmenter, isSystemIdlePlaceholder, splitTailSentences } = await import("../lib/segmenter.js");
const {
  DshSubtitleTranslator,
  cleanTranslationOutput,
  discoverDshModels,
  resolveTranslationRoute
} = await import("../lib/translator.js");
const {
  NativeOverlayController,
  ensureOverlayExecutable,
  getOverlayExePath,
  getRuntimeStatus,
  getSourceFingerprint
} = await import("../lib/runtime-builder.js");
const { apply } = await import("../lib/index.js");

const CSC_PATH = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
const HAS_WINDOWS_CSC = process.platform === "win32" && fs.existsSync(CSC_PATH);

after(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function createMockLlm(overrides = {}) {
  const recordedCalls = [];
  const resolveSignals = [];
  const llm = {
    listProviders() {
      return [
        { id: "deepseek-account", name: "DeepSeek Account" },
        { id: "codearts", name: "CodeArts" },
        { id: "workbuddy", name: "WorkBuddy" }
      ];
    },
    listConfigurableProviders() {
      return [
        { provider: "deepseek-account", displayName: "DeepSeek 官方账号" },
        { provider: "codearts", displayName: "华为云 CodeArts" },
        { provider: "workbuddy", displayName: "腾讯 WorkBuddy" }
      ];
    },
    async listModels(provider) {
      if (provider === "deepseek-account") {
        return [
          { provider, id: "deepseek-reasoner", name: "DeepSeek Reasoner" },
          { provider, id: "deepseek-chat", name: "DeepSeek V3 Chat" }
        ];
      }
      if (provider === "codearts") {
        return [{ provider, id: "glm-5", name: "GLM-5" }];
      }
      if (provider === "workbuddy") {
        return [{ provider, id: "claude-sonnet-4", name: "Claude Sonnet 4" }];
      }
      return [];
    },
    async resolveModelInfo(provider, model, signal) {
      if (signal) resolveSignals.push({ provider, model, signal });
      return {
        provider,
        id: model,
        name: model,
        reasoning: {
          efforts: [
            { id: "off", name: "Off" },
            { id: "low", name: "Low" },
            { id: "high", name: "High" }
          ],
          defaultEffort: "high"
        }
      };
    },
    async prepareCall(config, _signal, configure) {
      const fakeModelInfo = await this.resolveModelInfo(config.provider, config.model);
      const { provider, model, ...controls } = config;
      const adjusted = configure ? configure(controls, fakeModelInfo) : controls;
      const resolvedConfig = { provider, model, ...adjusted };
      return {
        config: resolvedConfig,
        async *stream(options) {
          recordedCalls.push(options);
          yield { type: "reasoning-delta", index: 0, text: "should be ignored" };
          yield { type: "text-delta", index: 1, text: "你好，" };
          yield { type: "text-delta", index: 1, text: "实时字幕已就绪！" };
          yield { type: "finish", reason: { kind: "stop" } };
        }
      };
    },
    ...overrides
  };
  return { llm, recordedCalls, resolveSignals };
}

function createHostHarness(llmOverrides = {}, extraOptions = {}) {
  const { llm, recordedCalls, resolveSignals } = createMockLlm(llmOverrides);
  const mockAgentDefaultModel = {
    currentSelection() {
      return { provider: "deepseek-account", model: "deepseek-reasoner" };
    }
  };
  const mockServices = {
    llm,
    agentDefaultModel: mockAgentDefaultModel
  };
  const eventListeners = new Map();
  let registeredRoute = null;
  let allowAuth = true;
  const disposers = [];

  const mockHostCtx = {
    fiber: {},
    get: (k) => mockServices[k],
    on(event, fn) {
      if (!eventListeners.has(event)) eventListeners.set(event, []);
      eventListeners.get(event).push(fn);
      return () => {
        const arr = eventListeners.get(event) || [];
        const i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
      };
    },
    effect(fn) {
      const clean = fn();
      if (typeof clean === "function") disposers.push(clean);
      return () => {};
    },
    inject(deps, cb) {
      if (deps.includes("llm")) {
        cb({ llm });
      }
      if (deps.includes("settings") && extraOptions.settingsService) {
        cb({
          settings: extraOptions.settingsService,
          on: mockHostCtx.on
        });
      }
      if (deps.includes("webServer")) {
        cb({
          connection: {
            admit: () => (allowAuth ? {} : { rejection: "forbidden" })
          },
          webServer: {
            register(route) {
              registeredRoute = route;
              return () => {};
            }
          },
          effect(fn) {
            const clean = fn();
            if (typeof clean === "function") disposers.push(clean);
            return () => {};
          },
          inject() {}
        });
      }
    }
  };

  apply(mockHostCtx);

  async function invokeApi(method, subPath, bodyObj, rawBody, headers = {}) {
    const req = new EventEmitter();
    req.method = method;
    req.url = subPath.startsWith("http") ? subPath : `/dsh-captions/api${subPath}`;
    req.headers = { ...headers };
    req.destroy = () => {};
    let statusCode = 0;
    let rawOut = "";
    const res = {
      writeHead(code) {
        statusCode = code;
      },
      write(chunk) {
        rawOut += chunk || "";
      },
      end(chunk) {
        rawOut += chunk || "";
      }
    };
    const promise = registeredRoute.handler(req, res);
    if (rawBody !== undefined) {
      req.emit("data", Buffer.from(rawBody, "utf8"));
    } else if (bodyObj !== undefined) {
      req.emit("data", Buffer.from(JSON.stringify(bodyObj), "utf8"));
    }
    req.emit("end");
    await promise;
    return { status: statusCode, data: JSON.parse(rawOut) };
  }

  function openSseClient() {
    const req = new EventEmitter();
    req.method = "GET";
    req.url = "/dsh-captions/api/events";
    req.headers = {};
    const events = [];
    let buffer = "";
    let statusCode = 0;
    let closed = false;
    const res = new EventEmitter();
    res.writeHead = (code) => {
      statusCode = code;
    };
    res.write = (chunk) => {
      if (closed) throw new Error("closed");
      buffer += chunk || "";
      let sep;
      while ((sep = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        if (!block.trim() || block.startsWith(":")) continue;
        let event = "message";
        let dataStr = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
        }
        events.push({
          event,
          data: dataStr ? JSON.parse(dataStr) : null
        });
      }
    };
    res.end = () => {
      closed = true;
    };
    void registeredRoute.handler(req, res);
    return {
      statusCode,
      events,
      res,
      req,
      close() {
        closed = true;
        req.emit("close");
      }
    };
  }

  async function emitHostEvent(event, ...args) {
    for (const fn of eventListeners.get(event) || []) {
      await fn(...args);
    }
  }

  async function cleanup() {
    for (const d of disposers.splice(0)) {
      await d();
    }
  }

  return {
    llm,
    recordedCalls,
    resolveSignals,
    mockServices,
    mockHostCtx,
    registeredRoute,
    setAuth: (v) => {
      allowAuth = v;
    },
    invokeApi,
    openSseClient,
    emitHostEvent,
    cleanup
  };
}

describe("1. lib/defaults.js — sanitization, export, persistence", () => {
  it("sanitizes unified bounds, multi-monitor negative coords, -1 sentinel, scale & reasoningEffort", () => {
    const cleaned = sanitizeSettings({
      fontSize: 999,
      opacity: 5,
      overlayWidth: 3000,
      secondaryFontScale: 0.745,
      reasoningEffort: "xhigh",
      displayMode: "bilingual-source-first",
      targetLanguage: "ja",
      customPrompt: "Keep API terms\r\nuntranslated",
      overlayX: -2560,
      overlayY: -120
    });
    assert.equal(cleaned.fontSize, 42);
    assert.equal(cleaned.opacity, 20);
    assert.equal(cleaned.overlayWidth, 1600);
    assert.equal(cleaned.secondaryFontScale, 0.75);
    assert.equal(cleaned.reasoningEffort, "xhigh");
    assert.equal(cleaned.displayMode, "bilingual-source-first");
    assert.equal(cleaned.targetLanguage, "ja");
    assert.equal(cleaned.customPrompt, "Keep API terms\nuntranslated");
    assert.equal(cleaned.overlayX, -2560);
    assert.equal(cleaned.overlayY, -120);

    const minBounds = sanitizeSettings({
      fontSize: 1,
      opacity: 999,
      overlayWidth: 100,
      secondaryFontScale: 0.55,
      overlayX: -20000,
      overlayY: 20000
    });
    assert.equal(minBounds.fontSize, 13);
    assert.equal(minBounds.opacity, 98);
    assert.equal(minBounds.overlayWidth, 420);
    assert.equal(minBounds.secondaryFontScale, 0.55);
    assert.equal(minBounds.overlayX, -20000);
    assert.equal(minBounds.overlayY, 20000);

    const rejected = sanitizeSettings({
      overlayX: -20001,
      overlayY: 20001,
      secondaryFontScale: 1.5,
      reasoningEffort: "bad effort!"
    });
    assert.equal(rejected.overlayX, -1);
    assert.equal(rejected.overlayY, -1);
    assert.equal(rejected.secondaryFontScale, DEFAULT_SETTINGS.secondaryFontScale);
    assert.equal(rejected.reasoningEffort, "auto");

    const sentinel = sanitizeSettings({ overlayX: -1, overlayY: -1 }, minBounds);
    assert.equal(sentinel.overlayX, -1);
    assert.equal(sentinel.overlayY, -1);
  });

  it("exports empty history, monotonic non-overlapping SRT cues, MD, and TXT", () => {
    assert.equal(exportHistoryText([], "srt"), "");
    assert.equal(exportHistoryText([], "md"), "");
    assert.equal(exportHistoryText([], "txt"), "");

    const srtOut = exportHistoryText(
      [
        {
          sourceText: "Hello everyone.",
          translatedText: "大家好。",
          startedAt: 1000,
          createdAt: 1500
        },
        {
          sourceText: "Let's test DeepSeek Harness.",
          translatedText: "让我们测试一下 DeepSeek Harness。",
          startedAt: 3200,
          createdAt: 3800
        }
      ],
      "srt"
    );
    assert.match(srtOut, /00:00:00,000 --> 00:00:02,120/);
    assert.match(srtOut, /大家好。/);
    assert.match(srtOut, /Hello everyone\./);

    // Same startedAt across multiple entries must produce strictly monotonic non-overlapping cues
    const sameTsSrt = exportHistoryText(
      [
        { sourceText: "Cue one", translatedText: "第一句", startedAt: 5000, createdAt: 5000 },
        { sourceText: "Cue two", translatedText: "第二句", startedAt: 5000, createdAt: 5000 },
        { sourceText: "Cue three", translatedText: "第三句", startedAt: 5000, createdAt: 5000 }
      ],
      "srt"
    );
    const ranges = [...sameTsSrt.matchAll(/(\d{2}:\d{2}:\d{2},\d{3}) --> (\d{2}:\d{2}:\d{2},\d{3})/g)];
    assert.equal(ranges.length, 3);
    const toMs = (s) => {
      const [hms, ms] = s.split(",");
      const [h, m, sec] = hms.split(":").map(Number);
      return ((h * 60 + m) * 60 + sec) * 1000 + Number(ms);
    };
    for (let i = 0; i < ranges.length; i++) {
      const start = toMs(ranges[i][1]);
      const end = toMs(ranges[i][2]);
      assert.ok(end > start, `cue ${i + 1} end must exceed start`);
      if (i > 0) {
        const prevEnd = toMs(ranges[i - 1][2]);
        assert.ok(start > prevEnd, `cue ${i + 1} start (${start}) must be strictly after cue ${i} end (${prevEnd})`);
      }
    }

    const sample = [
      { sourceText: "Hello world.", translatedText: "你好世界。", startedAt: 1000, createdAt: 1700000000000 },
      { sourceText: "Only source line.", translatedText: "", startedAt: 2000, createdAt: 1700000001000 }
    ];
    const mdOut = exportHistoryText(sample, "md");
    assert.match(mdOut, /^# DSH 实时字幕记录/);
    assert.match(mdOut, /- \*\*\[\d{2}:\d{2}:\d{2}\]\*\* 你好世界。\n  > Hello world\./);
    assert.match(mdOut, /- \*\*\[\d{2}:\d{2}:\d{2}\]\*\* Only source line\./);

    const txtOut = exportHistoryText(sample, "txt");
    assert.match(txtOut, /\[\d{2}:\d{2}:\d{2}\] 你好世界。\n       Hello world\./);
    assert.match(txtOut, /\[\d{2}:\d{2}:\d{2}\] Only source line\./);
  });

  it("recovers from corrupt settings.json and cleans up temp files on saveSettings", () => {
    const settingsPath = getSettingsFilePath();
    fs.mkdirSync(getRuntimeDir(), { recursive: true });
    fs.writeFileSync(settingsPath, "{not-valid-json", "utf8");
    const recovered = loadSettings();
    assert.deepEqual(recovered, { ...DEFAULT_SETTINGS });

    const saved = saveSettings({ fontSize: 24, overlayX: -800 });
    assert.equal(saved.fontSize, 24);
    assert.equal(loadSettings().overlayX, -800);
    const leftovers = fs.readdirSync(getRuntimeDir()).filter((f) => f.endsWith(".tmp"));
    assert.equal(leftovers.length, 0);

    // Force renameSync failure by replacing settings.json with a directory and verify .tmp cleanup
    fs.rmSync(settingsPath, { force: true });
    fs.mkdirSync(settingsPath);
    assert.throws(() => saveSettings({ fontSize: 22 }));
    const afterErrLeftovers = fs.readdirSync(getRuntimeDir()).filter((f) => f.endsWith(".tmp"));
    assert.equal(afterErrLeftovers.length, 0);
    fs.rmSync(settingsPath, { recursive: true, force: true });
    saveSettings(DEFAULT_SETTINGS);
  });
});

describe("2. lib/segmenter.js — abbreviations, CJK, soft/force splits, reset & scroll-off", () => {
  it("handles idle placeholders, abbreviations, decimals, closing quotes, CJK punctuation", () => {
    assert.equal(isSystemIdlePlaceholder("Ready to show live captions in English"), true);
    assert.equal(isSystemIdlePlaceholder("准备就绪，可显示实时字幕"), true);
    assert.equal(isSystemIdlePlaceholder("已准备好在 简体中文(中国大陆) 中显示实时字幕"), true);
    assert.equal(isSystemIdlePlaceholder("Welcome to the keynote presentation today"), false);

    const abbrTail =
      "Prof. Lee and Dr. Smith at Acme Inc. and Widget Ltd. in the U.S. etc. see Fig. 2 Vol. 3 No. 4 at 3.14 ratio. Now next sentence starts";
    const abbrRes = splitTailSentences(abbrTail, { minSentenceChars: 12 });
    assert.equal(abbrRes.committed.length, 1);
    assert.equal(
      abbrRes.committed[0],
      "Prof. Lee and Dr. Smith at Acme Inc. and Widget Ltd. in the U.S. etc. see Fig. 2 Vol. 3 No. 4 at 3.14 ratio."
    );
    assert.equal(abbrRes.active, "Now next sentence starts");

    const quoteRes = splitTailSentences('He said "Hello world today." And she smiled back.', {
      minSentenceChars: 10
    });
    assert.deepEqual(quoteRes.committed, ['He said "Hello world today."']);
    assert.equal(quoteRes.active, "And she smiled back.");

    const cjkRes = splitTailSentences("大家好欢迎来到今天的直播现场。接下来我们看第一个演示！大家现在都准备好了吗？现在开始", {
      minSentenceChars: 10
    });
    assert.deepEqual(cjkRes.committed, [
      "大家好欢迎来到今天的直播现场。",
      "接下来我们看第一个演示！",
      "大家现在都准备好了吗？"
    ]);
    assert.equal(cjkRes.active, "现在开始");
  });

  it("handles maxLiveChars soft/force splitting, silence flush, reset, and tail-anchor continuity", () => {
    const softComma = splitTailSentences(
      "This is a continuous unpunctuated clause that keeps going on, and then continues further into the tail",
      { maxLiveChars: 70 }
    );
    assert.equal(softComma.committed.length, 1);
    assert.ok(softComma.committed[0].endsWith(","));
    assert.equal(softComma.active, "and then continues further into the tail");

    const hardToken = splitTailSentences("A".repeat(85), { maxLiveChars: 50 });
    assert.deepEqual(hardToken.committed, ["A".repeat(50)]);
    assert.equal(hardToken.active, "A".repeat(35));

    const seg = new CaptionSegmenter({ minSentenceChars: 12, maxLiveChars: 90 });
    assert.equal(seg.ingest("Ready to caption", 100).idlePlaceholder, "Ready to caption");
    const r1 = seg.ingest("Dr. Smith welcomed everyone to the summit", 200);
    assert.equal(r1.committed.length, 0);
    assert.equal(r1.active.sourceText, "Dr. Smith welcomed everyone to the summit");

    const r2 = seg.ingest("Dr. Smith welcomed everyone to the summit. Now we begin part one", 500);
    assert.equal(r2.committed.length, 1);
    assert.equal(r2.committed[0].sourceText, "Dr. Smith welcomed everyone to the summit.");
    assert.equal(r2.active.sourceText, "Now we begin part one");

    assert.equal(seg.flushOnSilence(1000, 1200), null);
    const flushed = seg.flushOnSilence(1800, 1200);
    assert.equal(flushed.sourceText, "Now we begin part one");
    assert.equal(seg.activeText, "");

    // Top scroll-off keeps continuity via tail anchor
    const r3 = seg.ingest("welcomed everyone to the summit. Now we begin part one\nHere comes a brand new line", 2200);
    assert.equal(r3.committed.length, 0);
    assert.equal(r3.active.sourceText, "Here comes a brand new line");

    // Completely unrelated replacement resets anchor cleanly
    const r4 = seg.ingest("Completely different audio stream started", 2600);
    assert.equal(r4.active.sourceText, "Completely different audio stream started");

    seg.reset();
    assert.equal(seg.committedPrefix, "");
    assert.equal(seg.anchorTail, "");
    assert.equal(seg.activeText, "");
    assert.equal(seg.seq, 0);
  });

  it("handles R2-A10 silence-flush orphan punctuation, UTF-16 surrogate pairs, repeated-line scroll-off, and <16-char punctuation revision", () => {
    // 1) Silence flush followed by ASR appending "." -> no orphan "." in next active tail
    const seg1 = new CaptionSegmenter();
    seg1.ingest("Wait a moment", 1000);
    const flushed1 = seg1.flushOnSilence(2500, 1200);
    assert.equal(flushed1.sourceText, "Wait a moment");
    const afterFlush = seg1.ingest("Wait a moment. And then we go on", 3000);
    assert.equal(afterFlush.committed.length, 0);
    assert.equal(afterFlush.active.sourceText, "And then we go on");

    // 2) UTF-16 surrogate pair safety on maxLiveChars softCut
    const emojiTail = `${"一".repeat(39)}${"😀".repeat(5)}`;
    const emojiRes = splitTailSentences(emojiTail, { maxLiveChars: 40 });
    assert.equal(emojiRes.committed.length, 1);
    assert.equal(emojiRes.committed[0], "一".repeat(39));
    assert.equal(emojiRes.active, "😀".repeat(5));
    // Verify zero unpaired UTF-16 surrogates
    assert.equal(Buffer.from(emojiRes.committed[0], "utf16le").toString("utf16le"), emojiRes.committed[0]);
    assert.equal(Buffer.from(emojiRes.active, "utf16le").toString("utf16le"), emojiRes.active);
    assert.equal(emojiRes.committed[0].isWellFormed?.() ?? true, true);
    assert.equal(emojiRes.active.isWellFormed?.() ?? true, true);

    // 3) Scroll-off repeated-line anchor does not skip intermediate lines
    const seg2 = new CaptionSegmenter({ minSentenceChars: 8 });
    const s1 = seg2.ingest("Okay. Alpha line one.\nOkay. Beta line two.\nGamma active", 100);
    assert.deepEqual(
      s1.committed.map((c) => c.sourceText),
      ["Okay. Alpha line one.", "Okay. Beta line two."]
    );
    assert.equal(s1.active.sourceText, "Gamma active");

    const s2 = seg2.ingest("Alpha line one.\nOkay. Beta line two.\nGamma active.\nDelta next", 400);
    assert.deepEqual(
      s2.committed.map((c) => c.sourceText),
      ["Gamma active."]
    );
    assert.equal(s2.active.sourceText, "Delta next");

    // 4) <16-char committed punctuation revision ("Hello world." -> "Hello world, next line")
    const seg3 = new CaptionSegmenter({ minSentenceChars: 8 });
    seg3.ingest("Hello world.", 100);
    const f3 = seg3.flushOnSilence(2000, 1200);
    assert.equal(f3.sourceText, "Hello world.");
    const rev = seg3.ingest("Hello world, next line", 2300);
    assert.equal(rev.committed.length, 0);
    assert.equal(rev.active.sourceText, "next line");
  });
});

describe("3. lib/translator.js — discovery, routing, caching, cancellation & thinking edge cases", () => {
  it("strips <think> tags, discovers multi-provider models, routes auto/manual, and caches hits", async () => {
    assert.equal(cleanTranslationOutput("<think>analyzing grammar...</think>实时双语字幕"), "实时双语字幕");
    assert.equal(cleanTranslationOutput("<think>still thinking"), "");

    const { llm, recordedCalls } = createMockLlm();
    const mockServices = {
      llm,
      agentDefaultModel: {
        currentSelection: () => ({ provider: "deepseek-account", model: "deepseek-reasoner" })
      }
    };

    const catalog = await discoverDshModels({ get: (k) => mockServices[k] });
    assert.equal(catalog.providers.length, 3);
    assert.equal(catalog.flatModels.length, 4);

    const autoRoute = resolveTranslationRoute(DEFAULT_SETTINGS, catalog);
    assert.equal(autoRoute.provider, "deepseek-account");
    assert.equal(autoRoute.model, "deepseek-chat");
    assert.equal(autoRoute.effectiveReasoningEffort, "off");

    const manualRoute = resolveTranslationRoute(
      { ...DEFAULT_SETTINGS, modelMode: "manual", provider: "workbuddy", model: "claude-sonnet-4", reasoningEffort: "high" },
      catalog
    );
    assert.equal(manualRoute.provider, "workbuddy");
    assert.equal(manualRoute.model, "claude-sonnet-4");
    assert.equal(manualRoute.effectiveReasoningEffort, "high");

    // Missing manual provider falls back to auto route
    const fallbackRoute = resolveTranslationRoute(
      { ...DEFAULT_SETTINGS, modelMode: "manual", provider: "removed-provider", model: "gone" },
      catalog
    );
    assert.equal(fallbackRoute.source, "auto");
    assert.equal(fallbackRoute.model, "deepseek-chat");

    const streamedPartials = [];
    const translator = new DshSubtitleTranslator({ get: (k) => mockServices[k] });
    const transRes = await translator.translateStream({
      sourceText: "Hello, live captions are ready!",
      settings: { ...DEFAULT_SETTINGS, modelMode: "manual", provider: "codearts", model: "glm-5", reasoningEffort: "auto" },
      catalog,
      contextItems: [{ sourceText: "Previous line", translatedText: "上一句" }],
      onDelta: (p) => streamedPartials.push(p)
    });
    assert.equal(transRes.text, "你好，实时字幕已就绪！");
    assert.equal(transRes.reasoningEffort, "off");
    assert.deepEqual(streamedPartials, ["你好，", "你好，实时字幕已就绪！"]);
    assert.equal(recordedCalls[0].maxTokens, 384);
    assert.equal(Object.isFrozen(recordedCalls[0].signal), false);

    // Second identical request hits cache without calling prepareCall again
    const cachedPartials = [];
    const cachedRes = await translator.translateStream({
      sourceText: "Hello, live captions are ready!",
      settings: { ...DEFAULT_SETTINGS, modelMode: "manual", provider: "codearts", model: "glm-5", reasoningEffort: "auto" },
      catalog,
      onDelta: (p) => cachedPartials.push(p)
    });
    assert.equal(cachedRes.cached, true);
    assert.equal(cachedRes.latencyMs, 0);
    assert.equal(recordedCalls.length, 1);
    assert.deepEqual(cachedPartials, ["你好，实时字幕已就绪！"]);

    // Changing reasoningEffort to "high" bypasses "off" cache and bumps maxTokens to >= 2048
    const highRes = await translator.translateStream({
      sourceText: "Hello, live captions are ready!",
      settings: { ...DEFAULT_SETTINGS, modelMode: "manual", provider: "codearts", model: "glm-5", reasoningEffort: "high" },
      catalog
    });
    assert.equal(highRes.cached, false);
    assert.equal(highRes.reasoningEffort, "high");
    assert.equal(recordedCalls.length, 2);
    assert.equal(recordedCalls[1].maxTokens, 2048);
  });

  it("aborts resolveModelInfo via AbortSignal on timeout and preserves listModels reasoning fallback", async () => {
    let observedSignal = null;
    const llm = {
      listProviders: () => [{ id: "p1", name: "Provider 1" }],
      async listModels() {
        return [
          {
            provider: "p1",
            id: "m1",
            name: "Model 1",
            reasoning: {
              efforts: [
                { id: "off", name: "Off" },
                { id: "medium", name: "Medium" }
              ],
              defaultEffort: "medium"
            }
          }
        ];
      },
      resolveModelInfo(_pid, _id, signal) {
        observedSignal = signal;
        return new Promise(() => {
          // Intentionally hang until timeout aborts signal
        });
      }
    };

    const catalog = await discoverDshModels({ get: (k) => (k === "llm" ? llm : null) });
    assert.ok(observedSignal instanceof AbortSignal);
    assert.equal(observedSignal.aborted, true);
    assert.equal(catalog.flatModels.length, 1);
    assert.deepEqual(catalog.flatModels[0].reasoning, {
      efforts: [
        { id: "off", name: "Off" },
        { id: "medium", name: "Medium" }
      ],
      defaultEffort: "medium"
    });
  });

  it("handles AbortError cancellation, thinkingActive maxTokens scaling, and empty/max-tokens errors", async () => {
    const calls = [];
    let streamMode = "slow-abort";
    const llm = {
      listProviders: () => [{ id: "p1", name: "P1" }],
      async listModels() {
        return [{ provider: "p1", id: "m1", name: "M1" }];
      },
      async resolveModelInfo() {
        return {
          provider: "p1",
          id: "m1",
          defaultMaxTokens: 8192,
          reasoning: {
            efforts: [
              { id: "off", name: "Off" },
              { id: "high", name: "High" }
            ],
            defaultEffort: "high"
          }
        };
      },
      async prepareCall(config, _signal, configure) {
        const info = await this.resolveModelInfo();
        const { provider, model, ...controls } = config;
        const adjusted = configure(controls, info);
        return {
          config: { provider, model, ...adjusted },
          async *stream(options) {
            calls.push(options);
            if (streamMode === "slow-abort") {
              yield { type: "text-delta", index: 0, text: "部分" };
              if (options.signal.aborted) {
                const err = new Error("aborted");
                err.name = "AbortError";
                throw err;
              }
              await new Promise((_, reject) => {
                options.signal.addEventListener("abort", () => {
                  const err = new Error("aborted");
                  err.name = "AbortError";
                  reject(err);
                });
              });
            } else if (streamMode === "terminal-aborted") {
              yield { type: "finish", reason: { kind: "aborted", failure: { message: "cancelled" } } };
            } else if (streamMode === "max-tokens-empty") {
              yield { type: "text-delta", index: 0, text: "<think>long reasoning..." };
              yield { type: "finish", reason: { kind: "max-tokens" } };
            } else if (streamMode === "think-only") {
              yield { type: "text-delta", index: 0, text: "<think>only thoughts</think>" };
              yield { type: "finish", reason: { kind: "stop" } };
            } else if (streamMode === "empty") {
              yield { type: "finish", reason: { kind: "stop" } };
            }
          }
        };
      }
    };

    const ctx = { get: (k) => (k === "llm" ? llm : null) };
    const catalog = await discoverDshModels(ctx);
    const translator = new DshSubtitleTranslator(ctx);
    const highSettings = {
      ...DEFAULT_SETTINGS,
      modelMode: "manual",
      provider: "p1",
      model: "m1",
      reasoningEffort: "high"
    };

    // External AbortController cancellation preserves lastError
    const ac = new AbortController();
    const p = translator.translateStream({
      sourceText: "Cancel me mid-stream",
      settings: highSettings,
      catalog,
      signal: ac.signal,
      onDelta: () => ac.abort()
    });
    await assert.rejects(p, (err) => err.name === "AbortError");
    assert.equal(translator.lastError, "");
    // defaultMaxTokens=8192 should be capped at 4096 when thinkingActive=true
    assert.equal(calls[0].maxTokens, 4096);

    streamMode = "terminal-aborted";
    await assert.rejects(
      translator.translateStream({ sourceText: "Term abort", settings: highSettings, catalog }),
      (err) => err.name === "AbortError"
    );

    streamMode = "max-tokens-empty";
    await assert.rejects(
      translator.translateStream({ sourceText: "Max tokens hit", settings: highSettings, catalog }),
      /token 上限/
    );

    streamMode = "think-only";
    await assert.rejects(
      translator.translateStream({ sourceText: "Think only", settings: highSettings, catalog }),
      /仅输出了思考过程/
    );

    streamMode = "empty";
    await assert.rejects(
      translator.translateStream({ sourceText: "Empty", settings: highSettings, catalog }),
      /空译文/
    );
  });

  it("supports route.reasoning fallback, deep-thinking timeout selection, sourceLanguage/customPrompt cache isolation, and final-chunk abort guard", async () => {
    const calls = [];
    const seenTimeouts = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let finalChunkAc = null;
    let mode = "normal";

    const llm = {
      listProviders: () => [{ id: "p1", name: "P1" }],
      async listModels() {
        return [
          {
            provider: "p1",
            id: "m1",
            name: "M1",
            reasoning: {
              efforts: [
                { id: "off", name: "Off" },
                { id: "high", name: "High" }
              ],
              defaultEffort: "high"
            }
          }
        ];
      },
      async resolveModelInfo() {
        return null; // Simulate missing resolveModelInfo so route.reasoning fallback is exercised
      },
      async prepareCall(config, _signal, configure) {
        const { provider, model, ...controls } = config;
        // Pass undefined modelInfo so prepareCall must fall back to route.reasoning
        const adjusted = configure(controls, undefined);
        return {
          config: { provider, model, ...adjusted },
          async *stream(options) {
            calls.push(options);
            yield { type: "text-delta", index: 0, text: `译文-${calls.length}` };
            if (mode === "abort-on-finish" && finalChunkAc) {
              finalChunkAc.abort();
            }
            yield { type: "finish", reason: { kind: "stop" } };
          }
        };
      }
    };

    const ctx = { get: (k) => (k === "llm" ? llm : null) };
    const catalog = await discoverDshModels(ctx);
    const translator = new DshSubtitleTranslator(ctx);

    const baseSettings = {
      ...DEFAULT_SETTINGS,
      modelMode: "manual",
      provider: "p1",
      model: "m1",
      reasoningEffort: "default", // Resolves to route's defaultEffort ("high") -> 45000ms timeout
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
      customPrompt: "Term A"
    };

    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms === 22000 || ms === 45000) seenTimeouts.push(ms);
      return origSetTimeout(fn, ms, ...args);
    };
    try {
      const r1 = await translator.translateStream({ sourceText: "Same text", settings: baseSettings, catalog });
      assert.equal(r1.reasoningEffort, "high");
      assert.equal(seenTimeouts[0], 45000, "wantsDeepThinking must use route.effectiveReasoningEffort");

      // sourceLanguage isolation (R2-A09)
      const r2 = await translator.translateStream({
        sourceText: "Same text",
        settings: { ...baseSettings, sourceLanguage: "ja" },
        catalog
      });
      assert.equal(r2.cached, false);
      assert.equal(calls.length, 2);

      // customPrompt isolation (R2-A09)
      const r3 = await translator.translateStream({
        sourceText: "Same text",
        settings: { ...baseSettings, customPrompt: "Term B" },
        catalog
      });
      assert.equal(r3.cached, false);
      assert.equal(calls.length, 3);

      // "off" effectiveReasoningEffort uses 22000ms timeout
      await translator.translateStream({
        sourceText: "Fast text",
        settings: { ...baseSettings, reasoningEffort: "off" },
        catalog
      });
      assert.equal(seenTimeouts[seenTimeouts.length - 1], 22000);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }

    // Challenger Bug 3: aborting on the final finish chunk must reject AbortError and NOT cache partial output
    mode = "abort-on-finish";
    finalChunkAc = new AbortController();
    await assert.rejects(
      translator.translateStream({
        sourceText: "Final chunk abort test",
        settings: baseSettings,
        catalog,
        signal: finalChunkAc.signal
      }),
      (err) => err.name === "AbortError"
    );

    mode = "normal";
    finalChunkAc = null;
    const retryAfterAbort = await translator.translateStream({
      sourceText: "Final chunk abort test",
      settings: baseSettings,
      catalog
    });
    assert.equal(retryAfterAbort.cached, false);
  });
});

describe("4. lib/index.js — HTTP/SSE routes, theme, serialized queue, models-updated & overlay IPC sync", () => {
  it("enforces auth fence, /state, /models, /settings, /theme, /action, /export & invalid JSON", async () => {
    saveSettings(DEFAULT_SETTINGS);
    const host = createHostHarness();
    try {
      host.setAuth(false);
      const denied = await host.invokeApi("GET", "/state");
      assert.equal(denied.status, 403);
      host.setAuth(true);

      const sse = host.openSseClient();
      assert.equal(sse.statusCode, 200);
      assert.equal(sse.events[0].event, "init");
      assert.ok(sse.events[0].data.catalog, "init SSE must include catalog payload");

      const stateRes = await host.invokeApi("GET", "/state");
      assert.equal(stateRes.status, 200);
      assert.equal(stateRes.data.catalog.flatModels.length, 4);

      const modelsRes = await host.invokeApi("GET", "/models");
      assert.equal(modelsRes.status, 200);
      assert.equal(modelsRes.data.activeRoute.model, "deepseek-chat");

      // Invalid JSON body -> 400 Invalid JSON body (R2-A03)
      const badJson = await host.invokeApi("POST", "/settings", undefined, "{bad json");
      assert.equal(badJson.status, 400);
      assert.match(badJson.data.error, /Invalid JSON body/);

      // Non-object JSON payloads (null, [], "str") -> 400
      for (const nonObj of ["null", "[1,2]", '"hello"']) {
        const res = await host.invokeApi("POST", "/settings", undefined, nonObj);
        assert.equal(res.status, 400);
      }

      // Malformed URL -> 400
      const badUrlRes = await host.invokeApi("GET", "http://[::1");
      assert.equal(badUrlRes.status, 400);

      // Cross-origin POST -> 403; loopback same-origin -> 200
      const csrfDenied = await host.invokeApi("POST", "/theme", { resolvedDark: true }, undefined, {
        origin: "https://evil.example",
        host: "127.0.0.1:3000"
      });
      assert.equal(csrfDenied.status, 403);
      const loopbackAllowed = await host.invokeApi("POST", "/theme", { resolvedDark: true }, undefined, {
        origin: "http://localhost:3000",
        host: "127.0.0.1:3000"
      });
      assert.equal(loopbackAllowed.status, 200);

      // POST /theme preserves "system" on bare resolvedDark
      assert.equal(loadSettings().dshThemeMode, "system");
      const keepSys = await host.invokeApi("POST", "/theme", { resolvedDark: true });
      assert.equal(keepSys.status, 200);
      assert.equal(keepSys.data.dshThemeMode, "system");
      assert.equal(loadSettings().dshThemeMode, "system");

      // Explicit mode changes dshThemeMode and broadcasts SSE settings
      const sseBeforeTheme = sse.events.length;
      const setDark = await host.invokeApi("POST", "/theme", { mode: "dark" });
      assert.equal(setDark.data.dshThemeMode, "dark");
      assert.equal(loadSettings().dshThemeMode, "dark");
      assert.ok(sse.events.slice(sseBeforeTheme).some((e) => e.event === "settings" && e.data.settings.dshThemeMode === "dark"));

      // Now bare resolvedDark updates non-system theme
      const setLight = await host.invokeApi("POST", "/theme", { resolvedDark: false });
      assert.equal(setLight.data.dshThemeMode, "light");

      // Switch back to system
      await host.invokeApi("POST", "/theme", { mode: "system" });
      assert.equal(loadSettings().dshThemeMode, "system");

      // POST /settings updates and persists
      const updateRes = await host.invokeApi("POST", "/settings", {
        modelMode: "manual",
        provider: "workbuddy",
        model: "claude-sonnet-4",
        targetLanguage: "zh-CN",
        clickThrough: true,
        overlayX: -1200,
        overlayY: 400
      });
      assert.equal(updateRes.status, 200);
      assert.equal(loadSettings().provider, "workbuddy");
      assert.equal(loadSettings().overlayX, -1200);

      // POST /action center-overlay & reveal-system-captions broadcast settings SSE
      const sseBeforeCenter = sse.events.length;
      const centerRes = await host.invokeApi("POST", "/action", { action: "center-overlay" });
      assert.equal(centerRes.status, 200);
      assert.equal(centerRes.data.settings.overlayX, -1);
      assert.equal(centerRes.data.settings.overlayY, -1);
      assert.ok(sse.events.slice(sseBeforeCenter).some((e) => e.event === "settings"));

      const revealRes = await host.invokeApi("POST", "/action", { action: "reveal-system-captions" });
      assert.equal(revealRes.status, 200);
      assert.equal(revealRes.data.settings.hideSystemCaptions, false);

      // Unknown action -> 400
      const unknownAct = await host.invokeApi("POST", "/action", { action: "nope" });
      assert.equal(unknownAct.status, 400);

      // /test-translate + /export (srt, md, txt)
      const testTrans = await host.invokeApi("POST", "/test-translate", {
        text: "Real-time AI subtitles inside DeepSeek Harness."
      });
      assert.equal(testTrans.status, 200);
      assert.equal(testTrans.data.entry.translatedText, "你好，实时字幕已就绪！");

      for (const fmt of ["srt", "md", "txt"]) {
        const exp = await host.invokeApi("GET", `/export?format=${fmt}`);
        assert.equal(exp.status, 200);
        assert.equal(exp.data.format, fmt);
        assert.equal(exp.data.count, 1);
        assert.match(exp.data.content, /你好，实时字幕已就绪！/);
      }

      // llm/models-updated listener refreshes catalog & broadcasts SSE catalog event
      const sseBeforeModels = sse.events.length;
      await host.emitHostEvent("llm/models-updated");
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(sse.events.slice(sseBeforeModels).some((e) => e.event === "catalog"));

      // clear-history empties transcript
      await host.invokeApi("POST", "/action", { action: "clear-history" });
      const emptyExp = await host.invokeApi("GET", "/export?format=txt");
      assert.equal(emptyExp.data.count, 0);
      assert.equal(emptyExp.data.content, "");

      sse.close();
    } finally {
      await host.cleanup();
    }
  });

  it("serializes committed translation queue (concurrency=1), propagates priorContext, and aborts on clear-history / stop / eviction", async () => {
    saveSettings({ ...DEFAULT_SETTINGS, translationEnabled: true, translateLiveDraft: false, contextLines: 3 });

    const origStart = NativeOverlayController.prototype.start;
    const origStop = NativeOverlayController.prototype.stop;
    const origWrite = NativeOverlayController.prototype._writeLine;

    const overlayOutbound = [];
    let activeOverlay = null;
    let stopAwaitCount = 0;

    NativeOverlayController.prototype.start = async function (initialSettings) {
      activeOverlay = this;
      this.child = { killed: false, exitCode: null, stdin: { writable: true } };
      this.bridgeState = "capturing";
      this.bridgeDetail = "mock capturing";
      this.sendConfig(initialSettings);
    };
    NativeOverlayController.prototype.stop = async function () {
      stopAwaitCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      this.child = null;
      this.bridgeState = "stopped";
    };
    NativeOverlayController.prototype._writeLine = function (payload) {
      overlayOutbound.push(payload);
      return true;
    };

    const callLog = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    let deferredFirst = null;
    let callCounter = 0;

    const host = createHostHarness({
      async prepareCall(config, _signal, configure) {
        const info = await this.resolveModelInfo(config.provider, config.model);
        const { provider, model, ...controls } = config;
        const adjusted = configure(controls, info);
        return {
          config: { provider, model, ...adjusted },
          async *stream(options) {
            const myNum = ++callCounter;
            concurrent += 1;
            maxConcurrent = Math.max(maxConcurrent, concurrent);
            callLog.push({ num: myNum, options });
            try {
              if (myNum === 1) {
                await new Promise((resolve, reject) => {
                  deferredFirst = resolve;
                  if (options.signal?.aborted) {
                    const e = new Error("aborted");
                    e.name = "AbortError";
                    reject(e);
                    return;
                  }
                  options.signal.addEventListener("abort", () => {
                    const e = new Error("aborted");
                    e.name = "AbortError";
                    reject(e);
                  });
                });
                yield { type: "text-delta", index: 0, text: "第一句译文。" };
              } else if (myNum === 2) {
                yield { type: "text-delta", index: 0, text: "第二句译文。" };
              } else {
                await new Promise((_, reject) => {
                  if (options.signal?.aborted) {
                    const e = new Error("aborted");
                    e.name = "AbortError";
                    reject(e);
                    return;
                  }
                  options.signal.addEventListener("abort", () => {
                    const e = new Error("aborted");
                    e.name = "AbortError";
                    reject(e);
                  });
                });
              }
              yield { type: "finish", reason: { kind: "stop" } };
            } finally {
              concurrent -= 1;
            }
          }
        };
      }
    });

    try {
      const sse = host.openSseClient();

      // Start via POST /toggle
      const toggleOn = await host.invokeApi("POST", "/toggle", { enabled: true });
      assert.equal(toggleOn.status, 200);
      assert.equal(toggleOn.data.status.running, true);
      assert.ok(activeOverlay);

      // Emit overlay "ready" -> re-sends config, catalog, render
      const outBeforeReady = overlayOutbound.length;
      activeOverlay.emit("ready", { type: "ready", pid: 1234 });
      const readySent = overlayOutbound.slice(outBeforeReady).map((p) => p.type);
      assert.deepEqual(readySent, ["config", "catalog", "render"]);

      // Bidirectional sync: overlay_moved & patch_settings
      const sseBeforeOverlaySync = sse.events.length;
      activeOverlay.emit("overlay_moved", { x: -1920, y: 900 });
      assert.equal(loadSettings().overlayX, -1920);
      assert.equal(loadSettings().overlayY, 900);
      assert.ok(sse.events.slice(sseBeforeOverlaySync).some((e) => e.event === "settings" && e.data.settings.overlayX === -1920));

      const outBeforePatch = overlayOutbound.length;
      activeOverlay.emit("patch_settings", { fontSize: 30, clickThrough: true });
      assert.equal(loadSettings().fontSize, 30);
      assert.equal(loadSettings().clickThrough, true);
      assert.ok(overlayOutbound.slice(outBeforePatch).some((p) => p.type === "config" && p.settings.fontSize === 30));

      // Inject 2 committed sentences at once -> must execute sequentially (maxConcurrent === 1)
      activeOverlay.emit("raw_caption", {
        text: "First sentence here today. Second sentence follows now. Trailing live words",
        ts: 1000
      });

      await new Promise((r) => setTimeout(r, 25));
      assert.equal(callLog.length, 1, "2nd sentence must wait in translationQueue until 1st finishes");
      assert.equal(maxConcurrent, 1);

      deferredFirst();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(callLog.length, 2);
      assert.equal(maxConcurrent, 1);
      // 2nd sentence must receive 1st sentence's completed translation in <context>
      assert.match(callLog[1].options.messages[0].content[0].text, /First sentence here today\. -> 第一句译文。/);

      // Queue a 3rd sentence that hangs until aborted by clear-history
      activeOverlay.emit("raw_caption", {
        text: "First sentence here today. Second sentence follows now. Third sentence hangs now. Next start",
        ts: 2000
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(callLog.length, 3);
      const thirdSignal = callLog[2].options.signal;
      assert.equal(thirdSignal.aborted, false);

      await host.invokeApi("POST", "/action", { action: "clear-history" });
      assert.equal(thirdSignal.aborted, true, "clear-history must abort in-flight committed translation");

      // Queue another hanging sentence and abort via POST /toggle { enabled: false }
      activeOverlay.emit("raw_caption", {
        text: "Fourth sentence hangs now. Next start",
        ts: 3000
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(callLog.length, 4);
      const fourthSignal = callLog[3].options.signal;
      await host.invokeApi("POST", "/toggle", { enabled: false });
      assert.equal(fourthSignal.aborted, true, "stop must abort in-flight committed translation");

      // Test disposer awaits overlay.stop()
      await host.invokeApi("POST", "/toggle", { enabled: true });
      const stopsBefore = stopAwaitCount;
      await host.cleanup();
      assert.equal(stopAwaitCount, stopsBefore + 1);
      sse.close();
    } finally {
      NativeOverlayController.prototype.start = origStart;
      NativeOverlayController.prototype.stop = origStop;
      NativeOverlayController.prototype._writeLine = origWrite;
    }
  });

  it("skips evicted history entries in translationQueue and propagates pendingRestart on locked rebuild-overlay", async () => {
    saveSettings({
      ...DEFAULT_SETTINGS,
      translationEnabled: true,
      translateLiveDraft: false,
      maxHistoryEntries: 50
    });

    const origStart = NativeOverlayController.prototype.start;
    const origStop = NativeOverlayController.prototype.stop;
    const origWrite = NativeOverlayController.prototype._writeLine;
    let activeOverlay = null;

    NativeOverlayController.prototype.start = async function () {
      activeOverlay = this;
      this.child = { killed: false, exitCode: null, stdin: { writable: true } };
      this.bridgeState = "capturing";
    };
    NativeOverlayController.prototype.stop = async function () {
      this.child = null;
      this.bridgeState = "stopped";
    };
    NativeOverlayController.prototype._writeLine = () => true;

    let releaseFirst = null;
    const translatedSources = [];
    const host = createHostHarness({
      async prepareCall(config, _signal, configure) {
        const info = await this.resolveModelInfo(config.provider, config.model);
        const { provider, model, ...controls } = config;
        const adjusted = configure(controls, info);
        return {
          config: { provider, model, ...adjusted },
          async *stream(options) {
            const prompt = options.messages[0].content[0].text;
            translatedSources.push(prompt);
            if (translatedSources.length === 1) {
              await new Promise((r) => {
                releaseFirst = r;
              });
            }
            yield { type: "text-delta", index: 0, text: "已译" };
            yield { type: "finish", reason: { kind: "stop" } };
          }
        };
      }
    });

    try {
      await host.invokeApi("POST", "/toggle", { enabled: true });
      // Emit 52 sentences at once: entry #1 starts translating and blocks; entry #2 gets evicted when #52 arrives
      const lines = Array.from({ length: 52 }, (_, i) => `Sentence number ${String(i + 1).padStart(2, "0")} is ready.`).join(" ");
      activeOverlay.emit("raw_caption", { text: `${lines} Trailing`, ts: 5000 });

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(translatedSources.length, 1);
      releaseFirst();
      await new Promise((r) => setTimeout(r, 120));

      // Entry #2 was evicted from history[50], so only 50 remaining entries (excluding evicted #2) were translated
      assert.ok(!translatedSources.some((t) => t.includes("Sentence number 02 is ready.")));
      assert.ok(translatedSources.some((t) => t.includes("Sentence number 52 is ready.")));

      // Also verify POST /action rebuild-overlay propagates pendingRestart when DshCaptions.exe is locked
      if (HAS_WINDOWS_CSC) {
        await ensureOverlayExecutable({ force: true });
        const lockProc = spawn(getOverlayExePath(), ["--no-bridge", "--parent-pid", String(process.pid)], {
          cwd: getRuntimeDir(),
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true
        });
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("timeout waiting ready")), 8000);
          let buf = "";
          lockProc.stdout.setEncoding("utf8");
          lockProc.stdout.on("data", (d) => {
            buf += d;
            if (buf.includes("\n")) {
              clearTimeout(timer);
              resolve();
            }
          });
        });
        try {
          const rebuildRes = await host.invokeApi("POST", "/action", { action: "rebuild-overlay" });
          assert.equal(rebuildRes.status, 200);
          assert.equal(rebuildRes.data.pendingRestart, true);
          assert.equal(rebuildRes.data.built.pendingRestart, true);
        } finally {
          await new Promise((resolve) => {
            lockProc.once("exit", resolve);
            lockProc.stdin.write(JSON.stringify({ type: "action", action: "quit" }) + "\n");
            lockProc.stdin.end();
          });
        }
      }
    } finally {
      await host.cleanup();
      NativeOverlayController.prototype.start = origStart;
      NativeOverlayController.prototype.stop = origStop;
      NativeOverlayController.prototype._writeLine = origWrite;
    }
  });

  it("handles R2 HTTP 413 oversized payload without socket drop, R2-A06 reasoningEffort normalization, R2-A05-B lastError clear, R2-A07-B settings/document-updated, R2-A08 SSE cleanup & Challenger Bug 2 dispose race", async () => {
    saveSettings(DEFAULT_SETTINGS);
    let currentDshTheme = "dark";
    const mockSettingsService = {
      configure: () => () => {},
      describe: () => [{ ns: "ui-theme", value: { preference: currentDshTheme } }]
    };

    const origStart = NativeOverlayController.prototype.start;
    const origStop = NativeOverlayController.prototype.stop;
    const origWrite = NativeOverlayController.prototype._writeLine;
    let releaseStart = null;
    let startCalled = 0;
    let stopCalled = 0;

    NativeOverlayController.prototype.start = async function () {
      startCalled += 1;
      await new Promise((r) => {
        releaseStart = r;
      });
      this.child = { killed: false, exitCode: null, stdin: { writable: true } };
      this.bridgeState = "capturing";
    };
    NativeOverlayController.prototype.stop = async function () {
      stopCalled += 1;
      this.child = null;
      this.bridgeState = "stopped";
    };
    NativeOverlayController.prototype._writeLine = () => true;

    let failLlm = false;
    const host = createHostHarness(
      {
        async listModels(provider) {
          if (provider === "deepseek-account") {
            return [
              { provider, id: "deepseek-reasoner", name: "DeepSeek Reasoner" },
              { provider, id: "deepseek-chat", name: "DeepSeek V3 Chat" }
            ];
          }
          if (provider === "codearts") {
            return [{ provider, id: "glm-5", name: "GLM-5" }];
          }
          if (provider === "workbuddy") {
            return [{ provider, id: "claude-sonnet-4", name: "Claude Sonnet 4" }];
          }
          return [];
        },
        async resolveModelInfo(provider, model) {
          if (model === "glm-5") {
            return {
              provider,
              id: model,
              reasoning: {
                efforts: [
                  { id: "off", name: "Off" },
                  { id: "low", name: "Low" }
                ],
                defaultEffort: "off"
              }
            };
          }
          return {
            provider,
            id: model,
            reasoning: {
              efforts: [
                { id: "off", name: "Off" },
                { id: "low", name: "Low" },
                { id: "high", name: "High" }
              ],
              defaultEffort: "high"
            }
          };
        },
        async prepareCall(config, _signal, configure) {
          const info = await this.resolveModelInfo(config.provider, config.model);
          const { provider, model, ...controls } = config;
          const adjusted = configure(controls, info);
          return {
            config: { provider, model, ...adjusted },
            async *stream() {
              if (failLlm) {
                throw new Error("Simulated model failure");
              }
              yield { type: "text-delta", index: 0, text: "成功" };
              yield { type: "finish", reason: { kind: "stop" } };
            }
          };
        }
      },
      { settingsService: mockSettingsService }
    );

    try {
      assert.equal(loadSettings().dshThemeMode, "dark");

      const sse = host.openSseClient();
      await host.invokeApi("GET", "/state");

      // R2-A07-B: settings/document-updated updates theme & broadcasts SSE settings
      const beforeThemeEv = sse.events.length;
      currentDshTheme = "light";
      await host.emitHostEvent("settings/document-updated", "ui-theme");
      assert.equal(loadSettings().dshThemeMode, "light");
      assert.ok(sse.events.slice(beforeThemeEv).some((e) => e.event === "settings" && e.data.settings.dshThemeMode === "light"));

      // R2-A06: Switching to model that doesn't support "high" normalizes reasoningEffort -> "auto"
      await host.invokeApi("POST", "/settings", {
        modelMode: "manual",
        provider: "workbuddy",
        model: "claude-sonnet-4",
        reasoningEffort: "high"
      });
      assert.equal(loadSettings().reasoningEffort, "high");

      const switchedRes = await host.invokeApi("POST", "/settings", {
        modelMode: "manual",
        provider: "codearts",
        model: "glm-5"
      });
      assert.equal(switchedRes.data.settings.reasoningEffort, "auto");
      assert.equal(loadSettings().reasoningEffort, "auto");

      // R2-A05-B: lastError is cleared on clear-history
      failLlm = true;
      await host.invokeApi("POST", "/test-translate", { text: "Trigger error" });
      const errState = await host.invokeApi("GET", "/state");
      assert.match(errState.data.status.lastError, /Simulated model failure/);
      failLlm = false;

      const beforeClear = sse.events.length;
      await host.invokeApi("POST", "/action", { action: "clear-history" });
      const afterClearState = await host.invokeApi("GET", "/state");
      assert.equal(afterClearState.data.status.lastError, "");
      assert.ok(sse.events.slice(beforeClear).some((e) => e.event === "status" && e.data.lastError === ""));

      // R2-A03 / Challenger Bug 4: Real HTTP server 413 oversized payload without TCP socket destruction
      const server = http.createServer((req, res) => {
        void host.registeredRoute.handler(req, res);
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const { port } = server.address();
        const oversizedBody = JSON.stringify({ customPrompt: "X".repeat(70000) });
        const http413 = await new Promise((resolve, reject) => {
          const req = http.request(
            {
              host: "127.0.0.1",
              port,
              path: "/dsh-captions/api/settings",
              method: "POST",
              headers: {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(oversizedBody)
              }
            },
            (res) => {
              let raw = "";
              res.setEncoding("utf8");
              res.on("data", (c) => {
                raw += c;
              });
              res.on("end", () => {
                resolve({ status: res.statusCode, data: JSON.parse(raw) });
              });
            }
          );
          req.on("error", reject);
          req.write(oversizedBody);
          req.end();
        });
        assert.equal(http413.status, 413);
        assert.match(http413.data.error, /Payload Too Large/);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }

      // R2-A08: SSE client cleanup on res error event
      const sseErr = host.openSseClient();
      const countBeforeErr = sseErr.events.length;
      sseErr.res.emit("error", new Error("broken pipe"));
      await host.invokeApi("POST", "/theme", { mode: "system" });
      assert.equal(sseErr.events.length, countBeforeErr);

      // Challenger Bug 2: disposing during in-flight setRunningState(true) stops the overlay cleanly
      const togglePromise = host.invokeApi("POST", "/toggle", { enabled: true });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(startCalled, 1);
      const cleanupPromise = host.cleanup();
      releaseStart();
      await Promise.all([togglePromise, cleanupPromise]);
      assert.ok(stopCalled >= 1, "overlay.stop() must run when disposed during in-flight start");

      sse.close();
    } finally {
      await host.cleanup();
      NativeOverlayController.prototype.start = origStart;
      NativeOverlayController.prototype.stop = origStop;
      NativeOverlayController.prototype._writeLine = origWrite;
    }
  });

  it("R2-A11: broadcasts live delta on draft failure", async () => {
    saveSettings({
      ...DEFAULT_SETTINGS,
      translationEnabled: true,
      translateLiveDraft: true,
      draftIntervalMs: 300
    });

    const origStart = NativeOverlayController.prototype.start;
    const origStop = NativeOverlayController.prototype.stop;
    const origWrite = NativeOverlayController.prototype._writeLine;
    let activeOverlay = null;
    NativeOverlayController.prototype.start = async function () {
      activeOverlay = this;
      this.child = { killed: false, exitCode: null, stdin: { writable: true } };
      this.bridgeState = "capturing";
    };
    NativeOverlayController.prototype.stop = async function () {
      this.child = null;
      this.bridgeState = "stopped";
    };
    NativeOverlayController.prototype._writeLine = () => true;

    const host = createHostHarness({
      async prepareCall() {
        return {
          config: {},
          async *stream() {
            throw new Error("Draft fail");
          }
        };
      }
    });

    try {
      const sse = host.openSseClient();
      await host.invokeApi("POST", "/toggle", { enabled: true });
      const beforeDraft = sse.events.length;
      activeOverlay.emit("raw_caption", { text: "Hello live draft words", ts: Date.now() });
      await new Promise((r) => setTimeout(r, 150));
      const liveEvents = sse.events.slice(beforeDraft).filter((e) => e.event === "live");
      assert.ok(liveEvents.length > 0);
      assert.equal(liveEvents[liveEvents.length - 1].data.live.pending, false);
      sse.close();
    } finally {
      await host.cleanup();
      NativeOverlayController.prototype.start = origStart;
      NativeOverlayController.prototype.stop = origStop;
      NativeOverlayController.prototype._writeLine = origWrite;
    }
  });
});

describe("5. lib/runtime-builder.js & native/DshCaptions.cs — fingerprint, lock-safe pendingRestart, and IPC smoke", () => {
  it("computes source fingerprint & runtime status accurately", () => {
    const fp = getSourceFingerprint();
    assert.match(fp, /^[a-f0-9]{16}$/);
    const st = getRuntimeStatus();
    assert.equal(st.exePath, getOverlayExePath());
    assert.equal(typeof st.supported, "boolean");
  });

  it("stops NativeOverlayController immediately on already-exited child and aborts in-flight start on _stopEpoch", async () => {
    const ctrl = new NativeOverlayController();
    const fakeChild = new EventEmitter();
    fakeChild.killed = false;
    fakeChild.exitCode = null;
    fakeChild.stdin = {
      writable: true,
      written: [],
      write(chunk) {
        this.written.push(chunk);
      },
      end() {
        setImmediate(() => {
          fakeChild.exitCode = 0;
          fakeChild.emit("exit", 0);
        });
      }
    };
    ctrl.child = fakeChild;
    await ctrl.stop();
    assert.equal(ctrl.isRunning, false);
    assert.equal(ctrl.bridgeState, "stopped");
    assert.match(fakeChild.stdin.written[0], /"action":"quit"/);

    // R2-N08: stop() on already-exited child returns immediately without 1500ms stall
    const deadChild = new EventEmitter();
    deadChild.killed = false;
    deadChild.exitCode = 0;
    ctrl.child = deadChild;
    const t0 = Date.now();
    await ctrl.stop();
    assert.ok(Date.now() - t0 < 200, "stop() on exited child must finish immediately");

    // R2-N08 / Challenger Bug 2: stop() during in-flight start() aborts before spawning child
    if (HAS_WINDOWS_CSC) {
      const metaPath = path.join(getRuntimeDir(), "build-meta.json");
      try { fs.unlinkSync(metaPath); } catch {}
      const raceCtrl = new NativeOverlayController();
      const startP = raceCtrl.start(DEFAULT_SETTINGS);
      await new Promise((r) => setTimeout(r, 30));
      await raceCtrl.stop();
      await startP;
      assert.equal(raceCtrl.isRunning, false);
      assert.equal(raceCtrl.bridgeState, "stopped");
    }
  });

  it(
    "builds DshCaptions.exe via csc.exe, runs --no-bridge IPC smoke, and preserves build-meta.json on locked pendingRestart",
    { skip: !HAS_WINDOWS_CSC && "Requires Windows with 64-bit .NET csc.exe" },
    async () => {
      const built = await ensureOverlayExecutable({ force: true });
      assert.equal(built.rebuilt, true);
      assert.equal(built.pendingRestart, false);
      assert.ok(fs.existsSync(built.exePath));

      const stAfter = getRuntimeStatus();
      assert.equal(stAfter.exeReady, true);
      assert.equal(stAfter.needsRebuild, false);

      // No-op build returns rebuilt: false
      const noop = await ensureOverlayExecutable({ force: false });
      assert.equal(noop.rebuilt, false);

      // Launch DshCaptions.exe --no-bridge to exercise real IPC AND lock the exe on Windows
      const child = spawn(built.exePath, ["--no-bridge", "--parent-pid", String(process.pid)], {
        cwd: getRuntimeDir(),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      });

      const readyLine = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for DshCaptions.exe ready")), 10000);
        let buf = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          buf += chunk;
          const idx = buf.indexOf("\n");
          if (idx >= 0) {
            clearTimeout(timer);
            resolve(buf.slice(0, idx).trim());
          }
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`DshCaptions.exe exited prematurely (${code})`));
        });
      });

      const readyMsg = JSON.parse(readyLine);
      assert.equal(readyMsg.type, "ready");
      assert.equal(typeof readyMsg.pid, "number");

      // Write sentinel build-meta.json, then attempt force rebuild while DshCaptions.exe holds OS lock
      const metaPath = path.join(getRuntimeDir(), "build-meta.json");
      const sentinel = { sourceHash: "sentinel-lock-test", builtAt: "2026-01-01T00:00:00.000Z" };
      fs.writeFileSync(metaPath, JSON.stringify(sentinel, null, 2) + "\n", "utf8");

      const lockedBuild = await ensureOverlayExecutable({ force: true });
      assert.equal(lockedBuild.rebuilt, false);
      assert.equal(lockedBuild.pendingRestart, true);
      assert.deepEqual(JSON.parse(fs.readFileSync(metaPath, "utf8")), sentinel);
      const leftoverNewExe = fs.readdirSync(getRuntimeDir()).filter((f) => f.endsWith(".new.exe"));
      assert.equal(leftoverNewExe.length, 0);

      // Cleanly send initial config + render before JSONL quit command
      child.stdin.write(
        JSON.stringify({
          type: "config",
          settings: { ...DEFAULT_SETTINGS, overlayX: 120, overlayY: 140, overlayWidth: 720 }
        }) + "\n",
        "utf8"
      );
      child.stdin.write(
        JSON.stringify({
          type: "render",
          items: [
            {
              sourceText: "Hello desktop overlay",
              translatedText: "你好桌面悬浮窗",
              pending: false,
              isLive: false
            }
          ],
          statusHint: "smoke"
        }) + "\n",
        "utf8"
      );
      await new Promise((r) => setTimeout(r, 80));

      const exitCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          try { child.kill(); } catch {}
          reject(new Error("Timed out waiting for DshCaptions.exe clean quit"));
        }, 5000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
        child.stdin.write(JSON.stringify({ type: "action", action: "quit" }) + "\n", "utf8");
        child.stdin.end();
      });
      assert.equal(exitCode, 0);

      // Clean rebuild restores matching build-meta.json
      const restored = await ensureOverlayExecutable({ force: true });
      assert.equal(restored.rebuilt, true);
      assert.equal(getRuntimeStatus().needsRebuild, false);
    }
  );
});

describe("6. lib/client.js — DSH frontend React UI, SSE sync, rollback, export & pre-flush", () => {
  function mountClientHarness(fetchImpl) {
    let loadedClientModule = null;
    const clientCode = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
    const eventSources = [];
    const downloads = [];
    const execCommands = [];
    const injectedStyles = [];
    const blobContentByUrl = new Map();
    const clientEventListeners = new Map();
    let clipboardReject = false;
    let clipboardText = "";

    const FakeElement = (tag) => ({
      tag,
      style: {},
      attributes: {},
      setAttribute(k, v) {
        this.attributes[k] = v;
      },
      focus() {},
      select() {},
      click() {
        downloads.push({
          href: this.href,
          download: this.download,
          content: blobContentByUrl.get(this.href) || ""
        });
      }
    });

    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(def) {
            loadedClientModule = def;
          }
        },
        matchMedia: () => ({ matches: true })
      },
      document: {
        activeElement: null,
        documentElement: { lang: "zh-CN", dataset: {}, classList: { contains: () => true } },
        body: {
          hasAttribute: () => true,
          getAttribute: () => "true",
          appendChild() {},
          removeChild() {}
        },
        getElementById: () => null,
        createElement: FakeElement,
        head: {
          appendChild(node) {
            injectedStyles.push(node);
          }
        },
        execCommand(cmd) {
          execCommands.push(cmd);
          return true;
        }
      },
      navigator: {
        language: "zh-CN",
        clipboard: {
          async writeText(txt) {
            if (clipboardReject) throw new Error("clipboard denied");
            clipboardText = txt;
          }
        }
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      Blob: class {
        constructor(parts, opts) {
          this.parts = parts;
          this.opts = opts;
        }
      },
      URL: {
        createObjectURL(blob) {
          const text = blob.parts.join("");
          const url = `blob:${blobContentByUrl.size + 1}`;
          blobContentByUrl.set(url, text);
          return url;
        },
        revokeObjectURL() {}
      },
      EventSource: class {
        constructor(url) {
          this.url = url;
          this.listeners = new Map();
          this.onopen = null;
          this.onerror = null;
          this.closed = false;
          eventSources.push(this);
        }
        addEventListener(type, fn) {
          if (!this.listeners.has(type)) this.listeners.set(type, []);
          this.listeners.get(type).push(fn);
        }
        emit(type, data) {
          const ev = { data: JSON.stringify(data) };
          for (const fn of this.listeners.get(type) || []) fn(ev);
        }
        close() {
          this.closed = true;
        }
      },
      fetch: fetchImpl,
      setTimeout,
      clearTimeout
    };

    vm.runInNewContext(clientCode, sandbox);
    assert.ok(loadedClientModule && loadedClientModule.id === "dsh-captions");

    // Minimal deterministic React hook & VDOM runner
    const hooks = [];
    let hookIdx = 0;
    let pendingEffects = [];
    let currentTree = null;
    let renderQueued = false;

    const depsEqual = (a, b) => {
      if (!a || !b || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (!Object.is(a[i], b[i])) return false;
      }
      return true;
    };

    function createElement(type, props, ...children) {
      const flatChildren = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true);
      return { type, props: props || {}, children: flatChildren };
    }

    function expand(vnode) {
      if (vnode === null || vnode === undefined || typeof vnode !== "object") return vnode;
      if (Array.isArray(vnode)) return vnode.map(expand);
      if (typeof vnode.type === "function") {
        const res = vnode.type({ ...vnode.props, children: vnode.children });
        return expand(res);
      }
      if (vnode.props?.ref && typeof vnode.props.ref === "object") {
        vnode.props.ref.current = vnode;
      }
      return {
        ...vnode,
        children: (vnode.children || []).map(expand)
      };
    }

    const fakeReact = {
      createElement,
      useState(init) {
        const idx = hookIdx++;
        if (!(idx in hooks)) {
          hooks[idx] = typeof init === "function" ? init() : init;
        }
        const setState = (val) => {
          const prev = hooks[idx];
          const next = typeof val === "function" ? val(prev) : val;
          if (!Object.is(prev, next)) {
            hooks[idx] = next;
            scheduleRender();
          }
        };
        return [hooks[idx], setState];
      },
      useRef(init) {
        const idx = hookIdx++;
        if (!(idx in hooks)) {
          hooks[idx] = { current: init };
        }
        return hooks[idx];
      },
      useCallback(fn, deps) {
        const idx = hookIdx++;
        const prev = hooks[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          hooks[idx] = { fn, deps };
        }
        return hooks[idx].fn;
      },
      useEffect(fn, deps) {
        const idx = hookIdx++;
        const prev = hooks[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          pendingEffects.push({ idx, fn, deps, prevCleanup: prev?.cleanup });
        }
      }
    };

    const clientExports = loadedClientModule.factory((id) => {
      if (id === "react") return fakeReact;
      throw new Error(`Unexpected require: ${id}`);
    });

    const registeredSlots = [];
    clientExports.apply({
      on(event, fn) {
        if (!clientEventListeners.has(event)) clientEventListeners.set(event, []);
        clientEventListeners.get(event).push(fn);
        return () => {};
      },
      slots: {
        inject(_name, fn) {
          fn();
        },
        register(meta, comp) {
          registeredSlots.push({ meta, comp });
        }
      }
    });

    const settingsSlot = registeredSlots.find((s) => s.meta.name === "settings.section");
    assert.ok(settingsSlot);
    assert.equal(settingsSlot.meta.label(), "实时字幕");

    function renderNow() {
      renderQueued = false;
      hookIdx = 0;
      pendingEffects = [];
      currentTree = expand(createElement(settingsSlot.comp, null));
      for (const eff of pendingEffects.splice(0)) {
        if (typeof eff.prevCleanup === "function") eff.prevCleanup();
        const cleanup = eff.fn();
        hooks[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === "function" ? cleanup : null };
      }
    }

    function scheduleRender() {
      if (renderQueued) return;
      renderQueued = true;
      queueMicrotask(() => {
        if (renderQueued) renderNow();
      });
    }

    async function flush(ticks = 4) {
      for (let i = 0; i < ticks; i++) {
        await new Promise((r) => setTimeout(r, 0));
        if (renderQueued) renderNow();
      }
    }

    function findAll(pred, node = currentTree, out = []) {
      if (!node || typeof node !== "object") return out;
      if (Array.isArray(node)) {
        for (const item of node) findAll(pred, item, out);
        return out;
      }
      if (pred(node)) out.push(node);
      for (const ch of node.children || []) findAll(pred, ch, out);
      return out;
    }

    function getText(node) {
      if (node === null || node === undefined) return "";
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(getText).join("");
      return (node.children || []).map(getText).join("");
    }

    function unmount() {
      for (const h of hooks) {
        if (h && typeof h.cleanup === "function") h.cleanup();
      }
    }

    renderNow();
    return {
      getTree: () => currentTree,
      flush,
      findAll,
      getText,
      eventSources,
      downloads,
      execCommands,
      injectedStyles,
      emitClientEvent(event, payload) {
        for (const fn of clientEventListeners.get(event) || []) {
          fn(payload);
        }
      },
      setClipboardReject: (v) => {
        clipboardReject = v;
      },
      getClipboardText: () => clipboardText,
      unmount
    };
  }

  it("renders error/retry on initial /state failure, SSE reconnect banner, .TXT export, clipboard fallback, sliders, catalog sync, rollback & customPrompt pre-flush", async () => {
    let failInitialState = true;
    let failNextSettings = false;
    const apiCalls = [];

    const baseState = {
      ok: true,
      settings: { ...DEFAULT_SETTINGS },
      languages: [
        { code: "zh-CN", label: "简体中文", enLabel: "Simplified Chinese" },
        { code: "en", label: "English", enLabel: "English" }
      ],
      catalog: {
        available: true,
        providers: [
          {
            id: "deepseek-account",
            name: "DeepSeek 官方账号",
            models: [
              {
                provider: "deepseek-account",
                providerName: "DeepSeek 官方账号",
                id: "deepseek-chat",
                name: "DeepSeek V3 Chat",
                reasoning: { efforts: [{ id: "off", name: "Off" }, { id: "high", name: "High" }], defaultEffort: "off" }
              }
            ]
          }
        ],
        flatModels: [
          {
            provider: "deepseek-account",
            providerName: "DeepSeek 官方账号",
            id: "deepseek-chat",
            name: "DeepSeek V3 Chat",
            reasoning: { efforts: [{ id: "off", name: "Off" }, { id: "high", name: "High" }], defaultEffort: "off" }
          }
        ]
      },
      status: {
        running: false,
        bridgeState: "stopped",
        bridgeDetail: "",
        activeRoute: {
          provider: "deepseek-account",
          providerName: "DeepSeek 官方账号",
          model: "deepseek-chat",
          modelName: "DeepSeek V3 Chat",
          effectiveReasoningEffort: "off"
        },
        lastLatencyMs: 0,
        lastError: ""
      },
      runtime: { liveCaptionsInstalled: true },
      history: [],
      live: null
    };

    const ui = mountClientHarness(async (url, opts = {}) => {
      const method = opts.method || "GET";
      const body = opts.body ? JSON.parse(opts.body) : undefined;
      apiCalls.push({ url, method, body });

      if (url === "/dsh-captions/api/theme") {
        return { ok: true, json: async () => ({ ok: true, dshThemeMode: "system" }) };
      }
      if (url === "/dsh-captions/api/state") {
        if (failInitialState) {
          return { ok: false, status: 503, json: async () => ({ ok: false, error: "Backend down" }) };
        }
        return { ok: true, json: async () => structuredClone(baseState) };
      }
      if (url === "/dsh-captions/api/settings" && method === "POST") {
        if (failNextSettings) {
          return { ok: false, status: 500, json: async () => ({ ok: false, error: "Persist failed" }) };
        }
        baseState.settings = { ...baseState.settings, ...body };
        return { ok: true, json: async () => ({ ok: true, settings: baseState.settings, status: baseState.status }) };
      }
      if (url === "/dsh-captions/api/test-translate" && method === "POST") {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            entry: { id: "t1", seq: 1, sourceText: "Test", translatedText: "测试", latencyMs: 12 },
            status: baseState.status
          })
        };
      }
      if (url.startsWith("/dsh-captions/api/export")) {
        const fmt = url.includes("format=srt") ? "srt" : url.includes("format=md") ? "md" : "txt";
        return {
          ok: true,
          json: async () => ({ ok: true, format: fmt, count: 1, content: "[00:00:00] 你好\n       Hello" })
        };
      }
      if (url === "/dsh-captions/api/action" && method === "POST") {
        if (body?.action === "rebuild-overlay") {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              built: { rebuilt: true, pendingRestart: false },
              pendingRestart: false,
              status: baseState.status
            })
          };
        }
        return { ok: true, json: async () => ({ ok: true, settings: baseState.settings, status: baseState.status }) };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    });

    try {
      await ui.flush();

      // 1) Initial failure renders alert & Retry button
      const alertNode = ui.findAll((n) => n.props?.role === "alert")[0];
      assert.ok(alertNode);
      assert.match(ui.getText(alertNode), /Backend down/);
      const retryBtn = ui.findAll((n) => n.type === "button" && ui.getText(n) === "重试")[0];
      assert.ok(retryBtn);

      // Click Retry with backend healthy
      failInitialState = false;
      retryBtn.props.onClick();
      await ui.flush();
      assert.equal(ui.findAll((n) => n.props?.role === "alert").length, 0);

      // 2) SSE reconnect notice & resync
      const es = ui.eventSources[0];
      assert.ok(es);
      es.onerror();
      await ui.flush();
      const warnBanner = ui.findAll((n) => n.props?.role === "status")[0];
      assert.ok(warnBanner);
      assert.match(ui.getText(warnBanner), /自动重连/);

      const stateCallsBeforeOpen = apiCalls.filter((c) => c.url === "/dsh-captions/api/state").length;
      es.onopen();
      await ui.flush();
      assert.equal(ui.findAll((n) => n.props?.role === "status").length, 0);
      assert.equal(apiCalls.filter((c) => c.url === "/dsh-captions/api/state").length, stateCallsBeforeOpen + 1);

      // 3) Unified slider bounds + secondaryFontScale slider
      const sliders = ui.findAll((n) => n.type === "input" && n.props?.type === "range");
      const sliderByLabel = Object.fromEntries(sliders.map((s) => [s.props["aria-label"], s]));
      assert.equal(sliderByLabel["主字幕字号"].props.min, 13);
      assert.equal(sliderByLabel["主字幕字号"].props.max, 42);
      assert.equal(sliderByLabel["副字幕字号比例"].props.min, 55);
      assert.equal(sliderByLabel["副字幕字号比例"].props.max, 100);
      assert.equal(sliderByLabel["副字幕字号比例"].props.value, 74);
      assert.equal(sliderByLabel["背景不透明度"].props.min, 20);
      assert.equal(sliderByLabel["背景不透明度"].props.max, 98);
      assert.equal(sliderByLabel["悬浮窗宽度"].props.min, 420);
      assert.equal(sliderByLabel["悬浮窗宽度"].props.max, 1600);

      // 4) Export buttons disabled when empty, then enabled via SSE entry + .TXT export + per-item copy + clipboard fallback
      const findBtn = (txt) => ui.findAll((n) => n.type === "button" && ui.getText(n) === txt)[0];
      assert.equal(findBtn("导出 .SRT").props.disabled, true);
      assert.equal(findBtn("导出 .MD").props.disabled, true);
      assert.equal(findBtn("导出 .TXT").props.disabled, true);

      es.emit("entry", {
        entry: {
          id: "cap-1",
          seq: 1,
          sourceText: "Hello live captions.",
          translatedText: "你好实时字幕。",
          createdAt: 1700000000000
        }
      });
      await ui.flush();
      assert.equal(findBtn("导出 .TXT").props.disabled, false);

      await findBtn("导出 .TXT").props.onClick();
      await ui.flush();
      const txtDl = ui.downloads.find((d) => d.download.endsWith(".txt"));
      assert.ok(txtDl);
      assert.equal(txtDl.content.startsWith("\uFEFF"), true, ".txt export must include UTF-8 BOM");

      await findBtn("导出 .SRT").props.onClick();
      await ui.flush();
      const srtDl = ui.downloads.find((d) => d.download.endsWith(".srt"));
      assert.ok(srtDl);
      assert.equal(srtDl.content.startsWith("\uFEFF"), true, ".srt export must include UTF-8 BOM");

      await findBtn("导出 .MD").props.onClick();
      await ui.flush();
      const mdDl = ui.downloads.find((d) => d.download.endsWith(".md"));
      assert.ok(mdDl);
      assert.equal(mdDl.content.startsWith("\uFEFF"), false, ".md export must not include UTF-8 BOM");

      // Clipboard fallback to execCommand("copy") when navigator.clipboard.writeText fails
      ui.setClipboardReject(true);
      await findBtn("复制全部").props.onClick();
      await ui.flush();
      assert.deepEqual(ui.execCommands, ["copy"]);

      // Per-item copy button
      ui.setClipboardReject(false);
      const itemCopyBtn = ui.findAll((n) => n.type === "button" && n.props?.className === "dcap-item-copy")[0];
      assert.ok(itemCopyBtn);
      await itemCopyBtn.props.onClick();
      await ui.flush();
      assert.equal(ui.getClipboardText(), "你好实时字幕。\nHello live captions.");

      // 5) catalog SSE updates status.activeRoute
      es.emit("catalog", {
        catalog: baseState.catalog,
        activeRoute: {
          provider: "workbuddy",
          providerName: "腾讯 WorkBuddy",
          model: "claude-sonnet-4",
          modelName: "Claude Sonnet 4",
          effectiveReasoningEffort: "low"
        }
      });
      await ui.flush();
      const statusSub = ui.findAll((n) => n.props?.className === "dcap-status-sub")[0];
      assert.match(ui.getText(statusSub), /腾讯 WorkBuddy · Claude Sonnet 4 · low/);

      // 6) Optimistic rollback on POST /settings failure
      const clickThroughSwitch = ui.findAll(
        (n) => n.props?.role === "switch" && n.props?.["aria-label"] === "锁定悬浮窗（开启鼠标穿透）"
      )[0];
      assert.equal(clickThroughSwitch.props["aria-checked"], "false");
      failNextSettings = true;
      await clickThroughSwitch.props.onClick();
      await ui.flush();
      failNextSettings = false;
      const afterRollbackSwitch = ui.findAll(
        (n) => n.props?.role === "switch" && n.props?.["aria-label"] === "锁定悬浮窗（开启鼠标穿透）"
      )[0];
      assert.equal(afterRollbackSwitch.props["aria-checked"], "false");
      assert.ok(ui.findAll((n) => n.props?.className?.includes("dcap-notice-err")).some((n) => /Persist failed/.test(ui.getText(n))));

      // 7) customPrompt edit + immediate Test Translate click pre-flushes POST /settings before POST /test-translate
      const textarea = ui.findAll((n) => n.type === "textarea")[0];
      textarea.props.onChange({ target: { value: "Keep DSH untranslated" } });
      await ui.flush();
      const callIdxBeforeTest = apiCalls.length;
      await findBtn("测试翻译").props.onClick();
      await ui.flush();
      const testCalls = apiCalls.slice(callIdxBeforeTest);
      const saveIdx = testCalls.findIndex((c) => c.url === "/dsh-captions/api/settings" && c.body?.customPrompt === "Keep DSH untranslated");
      const transIdx = testCalls.findIndex((c) => c.url === "/dsh-captions/api/test-translate");
      assert.ok(saveIdx >= 0, "customPrompt must be flushed via POST /settings");
      assert.ok(transIdx > saveIdx, "POST /settings must complete before POST /test-translate");

      // 8) Light-mode CSS selector check (R2-A01)
      assert.ok(ui.injectedStyles.length > 0);
      assert.match(
        ui.injectedStyles[0].textContent,
        /body\[data-ds-dark-theme\]:not\(\[data-ds-dark-theme="false"\]\):not\(\[data-ds-dark-theme="0"\]\) \.dcap-wrap/
      );

      // 9) Multi-slider debounce merge (R2-A02): changing two different sliders within 90ms merges into one POST
      const callsBeforeSliders = apiCalls.length;
      const fontSlider = ui.findAll((n) => n.type === "input" && n.props?.["aria-label"] === "主字幕字号")[0];
      const opacitySlider = ui.findAll((n) => n.type === "input" && n.props?.["aria-label"] === "背景不透明度")[0];
      fontSlider.props.onChange({ target: { value: "26" } });
      opacitySlider.props.onChange({ target: { value: "72" } });
      await new Promise((r) => setTimeout(r, 140));
      await ui.flush();
      const sliderPosts = apiCalls.slice(callsBeforeSliders).filter((c) => c.url === "/dsh-captions/api/settings");
      assert.equal(sliderPosts.length, 1);
      assert.deepEqual(sliderPosts[0].body, { fontSize: 26, opacity: 72 });

      // 10) "重编悬浮窗" button invokes rebuild-overlay and dismissible .dcap-notice-close clears notice (R2-A05-C)
      const rebuildBtn = findBtn("重编悬浮窗");
      assert.ok(rebuildBtn);
      await rebuildBtn.props.onClick();
      await ui.flush();
      assert.ok(apiCalls.some((c) => c.url === "/dsh-captions/api/action" && c.body?.action === "rebuild-overlay"));
      const closeNoticeBtn = ui.findAll((n) => n.type === "button" && n.props?.className === "dcap-notice-close")[0];
      assert.ok(closeNoticeBtn);
      closeNoticeBtn.props.onClick();
      await ui.flush();
      assert.equal(ui.findAll((n) => n.props?.className === "dcap-notice-close").length, 0);

      // 11) autoFollow & Jump-to-Latest button (R2-A04)
      const streamBox = ui.findAll((n) => n.props?.className === "dcap-stream-box")[0];
      assert.ok(streamBox);
      const fakeStreamTarget = { scrollHeight: 500, scrollTop: 100, clientHeight: 200 };
      streamBox.props.onScroll({ currentTarget: fakeStreamTarget });
      await ui.flush();
      const jumpBtn = findBtn("↓ 回到底部");
      assert.ok(jumpBtn);
      jumpBtn.props.onClick();
      await ui.flush();
      assert.equal(findBtn("↓ 回到底部"), undefined);

      // 12) locale/change switches UI text to English (R2-A07-C)
      ui.emitClientEvent("locale/change", { active: "en-US" });
      await ui.flush();
      assert.ok(findBtn("Export .TXT"));
      assert.ok(findBtn("Rebuild Overlay"));
    } finally {
      ui.unmount();
    }
  });

  it("R2-A02: supports per-key settingSeqRef rollback without clobbering newer updates and flushes pending prompt/sliders on unmount", async () => {
    const apiCalls = [];
    const deferredPosts = [];
    const baseState = {
      ok: true,
      settings: { ...DEFAULT_SETTINGS, fontSize: 21, opacity: 84, clickThrough: false, customPrompt: "Initial" },
      languages: [{ code: "zh-CN", label: "简体中文", enLabel: "Simplified Chinese" }],
      catalog: { available: true, providers: [], flatModels: [] },
      status: { running: false, bridgeState: "stopped", bridgeDetail: "", activeRoute: null, lastLatencyMs: 0, lastError: "" },
      runtime: { liveCaptionsInstalled: true },
      history: [],
      live: null
    };

    const ui = mountClientHarness((url, opts = {}) => {
      const method = opts.method || "GET";
      const body = opts.body ? JSON.parse(opts.body) : undefined;
      apiCalls.push({ url, method, body });

      if (url === "/dsh-captions/api/state") {
        return Promise.resolve({ ok: true, json: async () => structuredClone(baseState) });
      }
      if (url === "/dsh-captions/api/settings" && method === "POST") {
        return new Promise((resolve) => {
          deferredPosts.push({ body, resolve });
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
    });

    await ui.flush();

    // Fire two overlapping updates on the SAME key (maxLines: 2 -> 3 fails AFTER 3 -> 4 succeeds):
    // settingSeqRef must keep 4 instead of rolling back to 2!
    const getMaxLinesSelect = () =>
      ui.findAll((n) => n.type === "select" && n.props?.["aria-label"] === "同屏最多显示句数")[0];
    assert.equal(getMaxLinesSelect().props.value, "2");
    const p1 = getMaxLinesSelect().props.onChange({ target: { value: "3" } }); // req1 (seq 1, prev 2)
    await ui.flush();
    const p2 = getMaxLinesSelect().props.onChange({ target: { value: "4" } }); // req2 (seq 2, prev 3)
    await ui.flush();

    deferredPosts[1].resolve({
      ok: true,
      json: async () => ({ ok: true, settings: { ...baseState.settings, maxLines: 4 }, status: baseState.status })
    });
    await p2;
    await ui.flush();

    deferredPosts[0].resolve({
      ok: false,
      status: 500,
      json: async () => ({ ok: false, error: "Stale req1 failed" })
    });
    await p1;
    await ui.flush();
    assert.equal(getMaxLinesSelect().props.value, "4", "Stale req1 rollback must not clobber newer req2 value");

    // Edit customPrompt + slider and unmount immediately BEFORE debounce timers fire -> both must flush on unmount
    const textarea = ui.findAll((n) => n.type === "textarea")[0];
    textarea.props.onChange({ target: { value: "Unmount Flushed Prompt" } });
    const fontSlider = ui.findAll((n) => n.type === "input" && n.props?.["aria-label"] === "主字幕字号")[0];
    fontSlider.props.onChange({ target: { value: "32" } });
    await ui.flush();

    const callsBeforeUnmount = apiCalls.length;
    ui.unmount();
    const unmountCalls = apiCalls.slice(callsBeforeUnmount).filter((c) => c.url === "/dsh-captions/api/settings");
    assert.ok(unmountCalls.some((c) => c.body?.fontSize === 32), "Pending slider patch must flush on unmount");
    assert.ok(
      unmountCalls.some((c) => c.body?.customPrompt === "Unmount Flushed Prompt"),
      "Pending customPrompt must flush on unmount"
    );
  });
});
