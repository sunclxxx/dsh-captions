// Replay identical UI Automation snapshots through the real host and queue.
// All translation responses are local. This benchmark does not open a window.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startCaptionHarness } from "./host-harness.mjs";

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-captions-benchmark-"));
const previousHome = process.env.DSH_HOME;
process.env.DSH_HOME = tempHome;
after(() => {
  if (previousHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousHome;
  fs.rmSync(tempHome, { recursive: true, force: true });
});

const lines = ["Ready?", "Let's go.", "太好了。", "Start now!", "看到结果了吗？", "Yes."];
const results = [];
for (const [mode, settings, input, expected] of [
  ["ordered", { translateLiveDraft: false }, lines.join(" ") + " Next", lines],
  ["live-priority", { translateLiveDraft: false, prioritizeLive: true }, lines.join(" ") + " Next", lines],
  ["final-only", { translateLiveDraft: false }, "Hi", ["Hi"]],
  ["preview", { translateLiveDraft: true }, "Hi", ["Hi"]]
]) {
  test(mode, { timeout: 12000 }, async (t) => {
    let calls = 0;
    const host = await startCaptionHarness(t, {
      pauseCommitMs: expected.length === 1 ? 1300 : 5000,
      ...settings
    }, {
      async prepareCall(config) {
        return { config, async *stream({ signal }) {
          calls++;
          await delay(120, undefined, { signal });
          yield { type: "text-delta", text: "模" };
          await delay(80, undefined, { signal });
          yield { type: "text-delta", text: "拟" };
          yield { type: "finish", reason: { kind: "stop" } };
        } };
      }
    });
    await host.state(); // Exclude model discovery and plugin startup.
    const start = Date.now();
    host.caption(input, start);
    while (Date.now() - start < 9000) {
      await delay(10);
      const { history } = await host.state();
      if (history.length < expected.length || history.some((e) => e.pending)) continue;
      assert.deepEqual(history.map((e) => e.sourceText), expected);
      assert.ok(history.every((e) => e.translatedText === "模拟" && Number.isFinite(e.firstVisibleMs)));
      assert.equal(calls, expected.length);
      const latest = history.at(-1);
      results.push({
        mode, calls, latestFirstTextMs: latest.firstVisibleMs,
        latestQueueMs: latest.queueWaitMs, allFinalMs: Date.now() - start
      });
      return;
    }
    assert.fail("Replay did not finish within 9 seconds");
  });
}

after(() => console.table(results));
