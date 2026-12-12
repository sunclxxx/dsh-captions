import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { getRuntimeDir } from "./defaults.js";
import { ensureOverlayExecutable } from "./runtime-builder.js";

const worker = fileURLToPath(new URL("../native/speakers.py", import.meta.url));
const runtime = () => path.join(getRuntimeDir(), "speaker-v1");

export function speakerInstalled() {
  return process.platform === "win32" && ["ready", "Scripts/python.exe", "speaker.onnx"]
    .every(file => fs.existsSync(path.join(runtime(), file)));
}

// Neither process has access to the transcript or the model configuration.
function launch(exe, args, onLine, onClose) {
  const child = spawn(exe, args, { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  child.stdin.on("error", () => {});
  child.once("error", () => {}); // also followed by close
  child.once("close", () => onClose(child));
  createInterface({ input: child.stdout }).on("line", line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event?.type) onLine(event, child);
  });
  return child;
}

// Audio arrives before Windows publishes its first words. Weight each local
// observation by overlap, leaving ambiguous hand-offs unattributed.
export class SpeakerTimeline {
  windows = [];

  add({ start, end, number }) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start || end - start > 5000 ||
        !Number.isInteger(number) || number < 1 || number > 32) return false;
    this.windows.push({ start, end, number });
    this.windows = this.windows.filter(w => w.end > end - 45000).slice(-80);
    return true;
  }

  identify(startedAt, createdAt) {
    if (!Number.isFinite(startedAt) || !Number.isFinite(createdAt)) return;
    const start = startedAt - 900, end = Math.max(start + 600, createdAt - 500);
    const scores = new Map();
    for (const w of this.windows) {
      const overlap = Math.min(w.end, end) - Math.max(w.start, start);
      if (overlap > 0) scores.set(w.number, (scores.get(w.number) || 0) + overlap);
    }
    const total = [...scores.values()].reduce((s, n) => s + n, 0);
    for (const [number, score] of scores) {
      if (score >= 350 && score >= total * 0.68) return number;
    }
  }
}

export class SpeakerSession {
  timeline = new SpeakerTimeline();
  status = "off";
  child = null;

  constructor(onObservation, onChange) {
    this.onObservation = onObservation;
    this.onChange = onChange;
  }

  start(enabled) {
    this.stop();
    if (!enabled) return;
    if (!speakerInstalled()) {
      this.status = "missing";
      return;
    }
    this.status = "loading";
    const exe = path.join(runtime(), "Scripts", "python.exe");
    this.child = launch(exe, ["-I", "-B", worker], (event, child) => {
      if (child !== this.child) return;
      if (event.type === "ready") {
        this.status = "ready";
        this.onChange();
      } else if (event.type === "speaker" && this.timeline.add(event)) {
        this.onObservation(event);
      }
    }, child => {
      if (child !== this.child) return;
      this.child = null;
      this.status = "unavailable";
      this.onChange();
    });
  }

  stop() {
    const child = this.child;
    this.child = null;
    this.timeline = new SpeakerTimeline();
    this.status = "off";
    // A Windows venv may have a redirector parent. EOF also terminates its real worker.
    child?.stdin.end();
    if (child) setTimeout(() => { if (child.exitCode === null) child.kill(); }, 1200).unref();
  }
}

export class MeetingWatcher {
  child = null;
  status = "off";
  notice = "";
  generation = 0;

  constructor(accept, onChange) {
    this.accept = accept;
    this.onChange = onChange;
  }

  async start() {
    if (this.child || this.status === "starting" || process.platform !== "win32" ||
        process.env.DSH_CAPTIONS_DISABLE_WATCH === "1") return;
    const gen = ++this.generation;
    this.status = "starting";
    try {
      const { exePath, pendingRestart } = await ensureOverlayExecutable();
      if (this.generation !== gen) return;
      if (pendingRestart) throw new Error("restart required");
      this.child = launch(exePath, ["--watch-meetings"], (event, child) => {
        if (this.child !== child) return;
        if (event.type === "watch_ready") {
          this.status = "ready";
          this.onChange();
        }
        if (event.type === "meeting_accept" && this.notice !== "active") this.accept();
      }, child => {
        if (this.child !== child) return;
        this.child = null;
        this.status = "unavailable";
        this.onChange();
      });
      this.child.stdin.write(this.notice + "\n");
    } catch {
      if (this.generation !== gen) return;
      this.status = "unavailable";
      this.onChange();
    }
  }

  update(active, settings) {
    const notice = active ? "active" : "仅保存文字。" +
      (settings.speakerRecognition && speakerInstalled() ? "在本机分析系统声音，区分说话人。" : "") +
      (settings.translationEnabled ? "字幕将发给当前翻译模型。" : "") + "请确认参会者同意。";
    if (this.notice === notice) return;
    this.notice = notice;
    this.child?.stdin.write(notice + "\n");
  }

  async stop() {
    this.generation++;
    this.status = "off";
    const child = this.child;
    this.child = null;
    if (!child) return;
    await new Promise(resolve => {
      const timer = setTimeout(() => child.kill(), 1200);
      child.once("close", () => { clearTimeout(timer); resolve(); });
      child.stdin.end();
    });
  }
}
