import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { getRuntimeDir } from "./defaults.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");
const SOURCE_CS = path.join(PKG_ROOT, "native", "DshCaptions.cs");
const BUILD_VERSION = "v6-dsh-captions-uia-wake";

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runPowerShell(script, timeoutMs = 90000) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || stdout || err.message || "").trim();
          reject(new Error(detail || `PowerShell exited with code ${err.code}`));
          return;
        }
        resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
      }
    );
  });
}

export function getOverlayExePath() {
  return path.join(getRuntimeDir(), "DshCaptions.exe");
}

export function hasLiveCaptionsSupport() {
  if (process.platform !== "win32") return false;
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  return fs.existsSync(path.join(sysRoot, "System32", "LiveCaptions.exe"));
}

export function getSourceFingerprint() {
  if (!fs.existsSync(SOURCE_CS)) return "";
  const hash = crypto.createHash("sha256");
  hash.update(BUILD_VERSION);
  hash.update(fs.readFileSync(SOURCE_CS));
  return hash.digest("hex").slice(0, 16);
}

export function getRuntimeStatus() {
  const runtimeDir = getRuntimeDir();
  const exePath = getOverlayExePath();
  const metaPath = path.join(runtimeDir, "build-meta.json");

  let builtHash = "";
  try {
    if (fs.existsSync(metaPath)) {
      builtHash = JSON.parse(fs.readFileSync(metaPath, "utf8")).sourceHash || "";
    }
  } catch {
    builtHash = "";
  }

  const currentHash = getSourceFingerprint();
  const exeExists = fs.existsSync(exePath);

  return {
    platform: process.platform,
    supported: process.platform === "win32",
    liveCaptionsInstalled: hasLiveCaptionsSupport(),
    runtimeDir,
    exePath,
    exeReady: exeExists,
    needsRebuild: !exeExists || Boolean(currentHash && builtHash !== currentHash)
  };
}

export async function ensureOverlayExecutable({ force = false } = {}) {
  if (process.platform !== "win32") {
    throw new Error("DSH 实时字幕原生桥接仅支持 Windows 11 系统。");
  }
  if (!fs.existsSync(SOURCE_CS)) {
    throw new Error(`找不到原生源码文件: ${SOURCE_CS}`);
  }

  const runtimeDir = getRuntimeDir();
  fs.mkdirSync(runtimeDir, { recursive: true });

  const status = getRuntimeStatus();
  if (!force && status.exeReady && !status.needsRebuild) {
    return { rebuilt: false, exePath: status.exePath };
  }

  const exePath = getOverlayExePath();
  const tmpExePath = path.join(runtimeDir, `DshCaptions.${process.pid}.new.exe`);

  const compileScript = `
$ErrorActionPreference = 'Stop'
$sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\\Windows' }
$fw64 = Join-Path $sysRoot 'Microsoft.NET\\Framework64\\v4.0.30319'
$wpf  = Join-Path $fw64 'WPF'
$csc  = Join-Path $fw64 'csc.exe'
if (-not (Test-Path $csc)) { throw 'Missing 64-bit .NET Framework csc.exe' }
$argsList = @(
  '/nologo',
  '/target:winexe',
  '/platform:x64',
  '/optimize+',
  '/utf8output',
  ('/out:' + ${psQuote(tmpExePath)}),
  '/r:System.dll',
  '/r:System.Core.dll',
  '/r:System.Drawing.dll',
  '/r:System.Windows.Forms.dll',
  '/r:System.Web.Extensions.dll',
  ('/r:' + (Join-Path $wpf 'UIAutomationClient.dll')),
  ('/r:' + (Join-Path $wpf 'UIAutomationTypes.dll')),
  ('/r:' + (Join-Path $wpf 'WindowsBase.dll')),
  ${psQuote(SOURCE_CS)}
)
& $csc @argsList
if ($LASTEXITCODE -ne 0) { throw "csc failed with exit code $LASTEXITCODE" }
`;

  await runPowerShell(compileScript, 60000);

  let swapped = false;
  try {
    if (fs.existsSync(exePath)) {
      fs.unlinkSync(exePath);
    }
    fs.renameSync(tmpExePath, exePath);
    swapped = true;
  } catch (err) {
    try { fs.unlinkSync(tmpExePath); } catch {}
    if (!fs.existsSync(exePath)) {
      throw err;
    }
  }

  if (swapped) {
    fs.writeFileSync(
      path.join(runtimeDir, "build-meta.json"),
      JSON.stringify(
        {
          sourceHash: getSourceFingerprint(),
          builtAt: new Date().toISOString()
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
  }

  return { rebuilt: swapped, pendingRestart: !swapped, exePath };
}

/**
 * Manages the running `DshCaptions.exe` child process and bidirectional UTF-8 JSON-lines IPC.
 */
export class NativeOverlayController extends EventEmitter {
  constructor() {
    super();
    this.child = null;
    this.startingPromise = null;
    this.bridgeState = "stopped";
    this.bridgeDetail = "";
    this._stdoutBuf = "";
    this._stopEpoch = 0;
  }

  get isRunning() {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null);
  }

  async start(initialSettings) {
    if (this.isRunning) {
      this.sendConfig(initialSettings);
      return;
    }
    if (this.startingPromise) {
      await this.startingPromise;
      if (this.isRunning) {
        this.sendConfig(initialSettings);
      }
      return;
    }

    const myEpoch = this._stopEpoch;
    this.startingPromise = (async () => {
      this.bridgeState = "compiling";
      this.bridgeDetail = "正在准备桌面悬浮窗组件...";
      this.emit("status", { state: this.bridgeState, detail: this.bridgeDetail });

      const { exePath } = await ensureOverlayExecutable();
      if (myEpoch !== this._stopEpoch) {
        this.bridgeState = "stopped";
        this.bridgeDetail = "";
        return;
      }

      const child = spawn(exePath, ["--parent-pid", String(process.pid)], {
        cwd: getRuntimeDir(),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: false
      });

      this.child = child;
      this._stdoutBuf = "";
      this.bridgeState = "starting";
      this.bridgeDetail = "正在启动实时字幕悬浮窗...";
      this.emit("status", { state: this.bridgeState, detail: this.bridgeDetail });

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        this._stdoutBuf += chunk;
        let nlIdx;
        while ((nlIdx = this._stdoutBuf.indexOf("\n")) >= 0) {
          const line = this._stdoutBuf.slice(0, nlIdx).trim();
          this._stdoutBuf = this._stdoutBuf.slice(nlIdx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            this._handleMessage(msg);
          } catch {
            // ignore malformed line
          }
        }
      });

      let stderrTail = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk).slice(-600);
      });

      child.on("exit", (code) => {
        if (this.child === child) {
          this.child = null;
          this.bridgeState = code ? "error" : "stopped";
          this.bridgeDetail = code
            ? `悬浮窗进程异常退出 (code ${code})${stderrTail.trim() ? `: ${stderrTail.trim().slice(0, 160)}` : ""}`
            : "";
          this.emit("exit", { code });
          this.emit("status", { state: this.bridgeState, detail: this.bridgeDetail });
        }
      });

      child.on("error", (err) => {
        if (this.child === child) {
          this.child = null;
          this.bridgeState = "error";
          this.bridgeDetail = err.message;
          this.emit("status", { state: this.bridgeState, detail: this.bridgeDetail });
        }
      });

      this.sendConfig(initialSettings);
    })();

    try {
      await this.startingPromise;
    } finally {
      this.startingPromise = null;
    }
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "ready") {
      this.emit("ready", msg);
      return;
    }
    if (msg.type === "status") {
      this.bridgeState = String(msg.state || "capturing");
      this.bridgeDetail = String(msg.detail || "");
      this.emit("status", { state: this.bridgeState, detail: this.bridgeDetail });
      return;
    }
    if (msg.type === "raw_caption") {
      this.emit("raw_caption", {
        text: String(msg.text || ""),
        ts: Number(msg.ts) || Date.now()
      });
      return;
    }
    if (msg.type === "overlay_moved") {
      this.emit("overlay_moved", {
        x: Number(msg.x),
        y: Number(msg.y)
      });
      return;
    }
    if (msg.type === "patch_settings" && msg.patch && typeof msg.patch === "object") {
      this.emit("patch_settings", msg.patch);
      return;
    }
    if (msg.type === "request_stop") {
      this.emit("request_stop");
      return;
    }
    if (msg.type === "request_refresh_models") {
      this.emit("request_refresh_models");
    }
  }

  _writeLine(payload) {
    if (!this.isRunning || !this.child?.stdin?.writable) return false;
    try {
      this.child.stdin.write(JSON.stringify(payload) + "\n", "utf8");
      return true;
    } catch {
      return false;
    }
  }

  sendConfig(settings) {
    return this._writeLine({ type: "config", settings });
  }

  sendCatalog(catalog, languages, activeRoute) {
    return this._writeLine({
      type: "catalog",
      providers: catalog?.providers || [],
      languages: languages || [],
      activeRoute: activeRoute || null
    });
  }

  sendRender(items, statusHint = "") {
    return this._writeLine({ type: "render", items, statusHint });
  }

  sendAction(action) {
    return this._writeLine({ type: "action", action });
  }

  async stop() {
    this._stopEpoch++;
    const child = this.child;
    if (!child) {
      this.bridgeState = "stopped";
      this.bridgeDetail = "";
      return;
    }
    this.child = null;
    this.bridgeState = "stopped";
    this.bridgeDetail = "";

    await new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        resolve();
      };
      if (child.exitCode != null || child.signalCode != null) {
        finish();
        return;
      }
      child.once("exit", finish);
      try {
        if (child.stdin?.writable) {
          child.stdin.write(JSON.stringify({ type: "action", action: "quit" }) + "\n", "utf8");
          child.stdin.end();
        } else {
          child.kill();
        }
      } catch {
        try { child.kill(); } catch {}
        finish();
      }
      if (!done) {
        timer = setTimeout(() => {
          if (!done) {
            try { child.kill(); } catch {}
            finish();
          }
        }, 1500);
        timer.unref?.();
      }
    });
  }
}
