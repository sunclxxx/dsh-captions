#!/usr/bin/env node
import { loadSettings } from "../lib/defaults.js";
import { ensureOverlayExecutable, getRuntimeStatus } from "../lib/runtime-builder.js";

function printHelp() {
  console.log(`dsh-captions - Real-time bilingual live captions & AI translation plugin for DeepSeek Harness

Usage:
  dsh-captions build    Compile or rebuild ~/.dsh/dsh-captions/DshCaptions.exe
  dsh-captions status   Print runtime and settings status
  dsh-captions -h       Show this help
`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    printHelp();
    return;
  }

  const cmd = args[0] || "status";

  if (cmd === "build") {
    const res = await ensureOverlayExecutable({ force: true });
    if (res.pendingRestart) {
      console.warn(`Compiled update skipped swap (DshCaptions.exe is currently running). Stop captions first, then rebuild: ${res.exePath}`);
      process.exitCode = 2;
    } else {
      console.log(`Built desktop overlay executable: ${res.exePath}`);
    }
    return;
  }

  if (cmd === "status") {
    console.log(
      JSON.stringify(
        {
          runtime: getRuntimeStatus(),
          settings: loadSettings()
        },
        null,
        2
      )
    );
    return;
  }

  printHelp();
}

main().catch((err) => {
  console.error("[dsh-captions]", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
