import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  buildEvolutionPromptContext,
  readEvolutionLiveState,
  recordEvolutionRun,
  resolveEvolutionConfig,
} from "./evolution.js";

const tempDirs: string[] = [];

async function makeStateDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-evolution-"));
  tempDirs.push(dir);
  process.env.OPENCLAW_STATE_DIR = dir;
  return dir;
}

afterEach(async () => {
  delete process.env.OPENCLAW_STATE_DIR;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function makeConfig(overrides?: Partial<OpenClawConfig>): OpenClawConfig {
  return {
    agents: {
      defaults: {
        evolution: {
          enabled: true,
          mutationSurface: {
            memory: true,
            prompt: true,
            skills: true,
            config: true,
          },
          learning: {
            maxOccasions: 10,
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
        },
      },
      list: [{ id: "main" }],
    },
    ...overrides,
  } as OpenClawConfig;
}

describe("evolution", () => {
  it("merges defaults and agent overrides", () => {
    const cfg = makeConfig({
      agents: {
        defaults: {
          evolution: {
            enabled: true,
            mutationSurface: { prompt: true, config: false },
          },
        },
        list: [
          {
            id: "main",
            evolution: {
              mutationSurface: { config: true },
              compat: { edict: "strong" },
            },
          },
        ],
      },
    } as OpenClawConfig);

    const resolved = resolveEvolutionConfig(cfg, "main");
    expect(resolved.enabled).toBe(true);
    expect(resolved.mutationSurface.prompt).toBe(true);
    expect(resolved.mutationSurface.config).toBe(true);
    expect(resolved.compat.edict).toBe("strong");
  });

  it("promotes repeated tool errors into prompt watchouts", async () => {
    await makeStateDir();
    const cfg = makeConfig();

    await recordEvolutionRun({
      cfg,
      agentId: "main",
      sessionId: "sess-1",
      runId: "run-1",
      prompt: "please fix this",
      success: false,
      error: "exec failed",
      toolMetas: [{ toolName: "exec", meta: "build" }],
      lastToolError: { toolName: "exec", error: "permission denied" },
    });
    await recordEvolutionRun({
      cfg,
      agentId: "main",
      sessionId: "sess-2",
      runId: "run-2",
      prompt: "please fix this again",
      success: false,
      error: "exec failed again",
      toolMetas: [{ toolName: "exec", meta: "build" }],
      lastToolError: { toolName: "exec", error: "still denied" },
    });

    const context = await buildEvolutionPromptContext({ cfg, agentId: "main" });
    expect(context).toContain("Watchout:");
    expect(context).toContain("exec");

    const state = await readEvolutionLiveState({ cfg, agentId: "main" });
    expect(state.live?.promptPolicy.watchouts.some((value) => value.includes("exec"))).toBe(true);
  });

  it("derives preferred tools and lean thinking after repeated timeouts", async () => {
    await makeStateDir();
    const cfg = makeConfig();

    await recordEvolutionRun({
      cfg,
      agentId: "main",
      sessionId: "sess-1",
      runId: "run-1",
      prompt: "remember this deployment plan",
      success: false,
      timedOut: true,
      error: "timeout",
      toolMetas: [{ toolName: "read" }, { toolName: "read" }],
    });
    await recordEvolutionRun({
      cfg,
      agentId: "main",
      sessionId: "sess-2",
      runId: "run-2",
      prompt: "remember this deployment plan",
      success: false,
      timedOut: true,
      error: "timeout",
      toolMetas: [{ toolName: "read" }, { toolName: "read" }],
    });

    const state = await readEvolutionLiveState({ cfg, agentId: "main" });
    expect(state.live?.promptPolicy.preferredTools).toContain("read");
    expect(state.live?.configPolicy?.thinkingDefault).toBe("low");

    const context = await buildEvolutionPromptContext({ cfg, agentId: "main" });
    expect(context).toContain("leaner execution");
    expect(context).toContain("Preferred tools: read");
    expect(context).toContain("Memory rule:");
  });
});
