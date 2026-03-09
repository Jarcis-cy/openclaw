import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  buildEvolutionPromptContext,
  recordEvolutionRun,
} from "./evolution.js";
import {
  readEvolutionV2Heuristics,
  readEvolutionV2RecallRows,
} from "./evolution-v2.js";

const tempDirs: string[] = [];

async function makeStateDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-evolution-v2-"));
  tempDirs.push(dir);
  process.env.OPENCLAW_STATE_DIR = dir;
  return dir;
}

afterEach(async () => {
  delete process.env.OPENCLAW_STATE_DIR;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function makeConfig(): OpenClawConfig {
  return {
    agents: {
      defaults: {
        evolution: {
          enabled: true,
          mode: "occasion",
          mutationSurface: {
            memory: true,
            prompt: true,
            skills: true,
            config: true,
          },
          learning: {
            maxOccasions: 20,
            minOccasionsBeforeMutation: 2,
            failureStreakThreshold: 2,
            toolErrorThreshold: 2,
            successStreakThreshold: 2,
            cooldownRuns: 0,
            promptContextLimit: 600,
          },
          promotion: {
            mode: "auto",
            minScoreDelta: 0,
            rollbackOnRegression: true,
          },
          compat: {
            edict: "soft",
          },
          v2: {
            enabled: true,
            shadowMode: "non-taizi",
            promotionThresholds: {
              shadowHits: 3,
              successfulReuse: 2,
              maxMisleadingHits: 0,
              verifyWindowDays: 30,
            },
            recall: {
              maxCards: 3,
              maxChars: 700,
            },
          },
        },
      },
      list: [{ id: "taizi" }, { id: "main" }],
    },
  } as OpenClawConfig;
}

describe("evolution v2", () => {
  it("ignores heartbeat occasions for v2 heuristic learning", async () => {
    await makeStateDir();
    const cfg = makeConfig();

    await recordEvolutionRun({
      cfg,
      agentId: "taizi",
      sessionId: "sess-heartbeat",
      runId: "run-heartbeat",
      trigger: "heartbeat",
      prompt:
        "Read HEARTBEAT.md if it exists (workspace context). If nothing needs attention, reply HEARTBEAT_OK.",
      success: true,
      assistantTexts: ["HEARTBEAT_OK"],
      toolMetas: [{ toolName: "read", meta: "HEARTBEAT.md" }],
    });

    const heuristics = await readEvolutionV2Heuristics({ cfg, agentId: "taizi" });
    expect(heuristics).toHaveLength(0);
  });

  it("promotes repeated browser anti-bot signals into an active taizi heuristic and recalls it", async () => {
    await makeStateDir();
    const cfg = makeConfig();

    for (let index = 1; index <= 3; index += 1) {
      await recordEvolutionRun({
        cfg,
        agentId: "taizi",
        sessionId: `sess-browser-${index}`,
        runId: `run-browser-${index}`,
        prompt:
          "Use browser automation to open the site. It returns 403 in headless mode and looks like anti-bot fingerprint blocking.",
        success: true,
        toolMetas: [{ toolName: "web_fetch", meta: "https://example.test/login" }],
        assistantTexts: ["Treating this as anti-bot fingerprint blocking and checking headed mode first."],
      });
    }

    const heuristics = await readEvolutionV2Heuristics({ cfg, agentId: "taizi" });
    const antiBot = heuristics.find((entry) => entry.title === "Browser anti-bot / 403 guard");
    expect(antiBot?.status).toBe("active");

    const promptContext = await buildEvolutionPromptContext({
      cfg,
      agentId: "taizi",
      sessionId: "sess-recall",
      runId: "run-recall",
      prompt: "The website login returns 403 again in a headless browser. What should I check first?",
    });
    expect(promptContext).toContain("EVOLUTION V2 RECALL");
    expect(promptContext).toContain("Browser anti-bot / 403 guard");
    expect(promptContext).toContain("headed vs headless");

    const recalls = await readEvolutionV2RecallRows({
      cfg,
      agentId: "taizi",
      runId: "run-recall",
    });
    expect(recalls.some((entry) => entry.status === "suggested")).toBe(true);
  });

  it("keeps non-taizi agents in shadow mode by default", async () => {
    await makeStateDir();
    const cfg = makeConfig();

    for (let index = 1; index <= 3; index += 1) {
      await recordEvolutionRun({
        cfg,
        agentId: "main",
        sessionId: `sess-main-${index}`,
        runId: `run-main-${index}`,
        prompt:
          "Use browser automation to open the site. It returns 403 in headless mode and looks like anti-bot fingerprint blocking.",
        success: true,
        toolMetas: [{ toolName: "web_fetch", meta: "https://example.test/login" }],
      });
    }

    const heuristics = await readEvolutionV2Heuristics({ cfg, agentId: "main" });
    const antiBot = heuristics.find((entry) => entry.title === "Browser anti-bot / 403 guard");
    expect(antiBot?.status).toBe("shadow");

    const promptContext = await buildEvolutionPromptContext({
      cfg,
      agentId: "main",
      sessionId: "sess-main-recall",
      runId: "run-main-recall",
      prompt: "The website login returns 403 again in a headless browser.",
    });
    expect(promptContext).not.toContain("EVOLUTION V2 RECALL");
  });

  it("can recover a deprecated heuristic after sufficient successful evidence", async () => {
    await makeStateDir();
    const cfg = makeConfig();

    for (let index = 1; index <= 3; index += 1) {
      await recordEvolutionRun({
        cfg,
        agentId: "taizi",
        sessionId: `sess-activate-${index}`,
        runId: `run-activate-${index}`,
        prompt:
          "Use browser automation to open the site. It returns 403 in headless mode and looks like anti-bot fingerprint blocking.",
        success: true,
        assistantTexts: ["Treating this as anti-bot fingerprint blocking and checking headed mode first."],
        toolMetas: [{ toolName: "web_fetch", meta: "https://example.test/login" }],
      });
    }

    for (let index = 1; index <= 3; index += 1) {
      await recordEvolutionRun({
        cfg,
        agentId: "taizi",
        sessionId: `sess-deprecate-${index}`,
        runId: `run-deprecate-${index}`,
        prompt:
          "Use browser automation to open the site. It returns 403 in headless mode and looks like anti-bot fingerprint blocking.",
        success: false,
        error: "403 anti-bot block",
        toolMetas: [{ toolName: "web_fetch", meta: "https://example.test/login" }],
        lastToolError: { toolName: "web_fetch", error: "403 anti-bot fingerprint block" },
      });
    }

    let heuristics = await readEvolutionV2Heuristics({ cfg, agentId: "taizi" });
    expect(
      heuristics.find((entry) => entry.title === "Browser anti-bot / 403 guard")?.status,
    ).toBe("deprecated");

    for (let index = 1; index <= 3; index += 1) {
      await recordEvolutionRun({
        cfg,
        agentId: "taizi",
        sessionId: `sess-recover-${index}`,
        runId: `run-recover-${index}`,
        prompt:
          "Use browser automation to open the site. It returns 403 in headless mode and looks like anti-bot fingerprint blocking.",
        success: true,
        assistantTexts: ["Treating this as anti-bot fingerprint blocking and checking headed mode first."],
        toolMetas: [{ toolName: "web_fetch", meta: "https://example.test/login" }],
      });
    }

    heuristics = await readEvolutionV2Heuristics({ cfg, agentId: "taizi" });
    expect(
      heuristics.find((entry) => entry.title === "Browser anti-bot / 403 guard")?.status,
    ).toBe("active");
  });
});
