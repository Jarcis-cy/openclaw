import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  appendOccasionDecision,
  buildEvolutionPromptContext,
  materializeEvolutionRegistrySkill,
  prepareEvolutionTurn,
  readEvolutionActualOccasions,
  readEvolutionOccasionEvents,
  readEvolutionRegistryItems,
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
          mode: "occasion",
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

function makeMessages(...messages: Array<{ role: string; content: string }>): AgentMessage[] {
  return messages as AgentMessage[];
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
    expect(resolved.mode).toBe("occasion");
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
    expect(
      state.live?.definingCharacteristics?.some((value) => value.includes("lean execution")),
    ).toBe(true);

    const context = await buildEvolutionPromptContext({ cfg, agentId: "main" });
    expect(context).toContain("leaner execution");
    expect(context).toContain("Preferred tools: read");
    expect(context).toContain("Memory rule:");
  });

  it("stores a rich actual occasion artifact", async () => {
    await makeStateDir();
    const cfg = makeConfig();
    const messages = makeMessages(
      { role: "user", content: "remember the launch checklist" },
      { role: "assistant", content: "I can keep the launch checklist around." },
    );

    await prepareEvolutionTurn({
      cfg,
      agentId: "main",
      sessionId: "sess-rich",
      sessionKey: "agent:main:sess-rich",
      runId: "run-rich",
      prompt: "remember the launch checklist",
      messagesSnapshot: messages,
    });
    await recordEvolutionRun({
      cfg,
      agentId: "main",
      sessionId: "sess-rich",
      sessionKey: "agent:main:sess-rich",
      runId: "run-rich",
      prompt: "remember the launch checklist",
      success: true,
      assistantTexts: ["Stored the checklist and will reuse it next time."],
      toolMetas: [{ toolName: "memory_write", meta: "launch checklist" }],
      messagesSnapshot: messages,
    });

    const occasions = await readEvolutionActualOccasions({ cfg, agentId: "main" });
    expect(occasions).toHaveLength(1);
    expect(occasions[0]?.subjectiveAim).toContain("remember the launch checklist");
    expect(occasions[0]?.prehensions.some((entry) => entry.kind === "physical")).toBe(true);
    expect(occasions[0]?.satisfaction?.finalResponse).toContain("Stored the checklist");
    expect(occasions[0]?.evaluation?.success).toBe(true);
  });

  it("persists resumable context and injects it into the next turn", async () => {
    const stateDir = await makeStateDir();
    const cfg = makeConfig();

    await prepareEvolutionTurn({
      cfg,
      agentId: "main",
      sessionId: "sess-resume",
      runId: "run-timeout",
      prompt: "finish the deployment checklist",
      messagesSnapshot: makeMessages({ role: "assistant", content: "Step one is already done." }),
    });
    await recordEvolutionRun({
      cfg,
      agentId: "main",
      sessionId: "sess-resume",
      runId: "run-timeout",
      prompt: "finish the deployment checklist",
      success: false,
      timedOut: true,
      error: "timeout",
      assistantTexts: ["I started the checklist but timed out before finishing."],
      toolMetas: [{ toolName: "read", meta: "deploy.md" }],
    });

    await prepareEvolutionTurn({
      cfg,
      agentId: "main",
      sessionId: "sess-resume",
      runId: "run-resume",
      prompt: "continue from where you left off",
      messagesSnapshot: makeMessages({ role: "user", content: "continue from where you left off" }),
    });

    const context = await buildEvolutionPromptContext({
      cfg,
      agentId: "main",
      sessionId: "sess-resume",
    });
    expect(context).toContain("Resume unfinished work if still relevant");
    expect(context).toContain("finish the deployment checklist");

    const resumePath = path.join(
      stateDir,
      "agents",
      "main",
      "evolution",
      "resume",
      `${encodeURIComponent("sess-resume").replace(/%/g, "_")}.json`,
    );
    const resumeRaw = await fs.readFile(resumePath, "utf8");
    expect(resumeRaw).toContain("finish the deployment checklist");
  });

  it("emits occasion events and records decision ledger updates", async () => {
    await makeStateDir();
    const cfg = makeConfig();

    await prepareEvolutionTurn({
      cfg,
      agentId: "main",
      sessionId: "sess-events",
      runId: "run-events",
      prompt: "inspect the deploy workflow",
    });
    await appendOccasionDecision({
      agentId: "main",
      sessionId: "sess-events",
      runId: "run-events",
      phase: "tool_selected",
      summary: "Selected read for the deploy workflow.",
      toolName: "read",
      toolCallId: "tool-1",
    });
    await recordEvolutionRun({
      cfg,
      agentId: "main",
      sessionId: "sess-events",
      runId: "run-events",
      prompt: "inspect the deploy workflow",
      success: true,
      assistantTexts: ["Inspected the deploy workflow."],
      toolMetas: [{ toolName: "read", meta: "deploy.md" }],
    });

    const occasions = await readEvolutionActualOccasions({ cfg, agentId: "main" });
    expect(occasions[0]?.decisions.some((entry) => entry.phase === "tool_selected")).toBe(true);

    const events = await readEvolutionOccasionEvents({ cfg, agentId: "main" });
    expect(events.some((entry) => entry.phase === "created")).toBe(true);
    expect(events.some((entry) => entry.phase === "tool_selected")).toBe(true);
    expect(events.some((entry) => entry.phase === "immortalized")).toBe(true);
  });

  it("builds registry items and materializes a generated skill", async () => {
    await makeStateDir();
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-evolution-workspace-"));
    tempDirs.push(workspaceDir);
    const cfg = makeConfig({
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
              maxOccasions: 10,
              minOccasionsBeforeMutation: 1,
              failureStreakThreshold: 2,
              toolErrorThreshold: 2,
              successStreakThreshold: 1,
              cooldownRuns: 0,
              promptContextLimit: 600,
            },
            promotion: {
              mode: "auto",
              minScoreDelta: 0,
              rollbackOnRegression: true,
            },
            compat: { edict: "soft" },
          },
          workspace: workspaceDir,
        },
        list: [{ id: "main", workspace: workspaceDir }],
      },
    } as OpenClawConfig);

    await prepareEvolutionTurn({
      cfg,
      agentId: "main",
      sessionId: "sess-reg",
      runId: "run-reg-1",
      prompt: "review the deploy workflow",
    });
    await recordEvolutionRun({
      cfg,
      agentId: "main",
      sessionId: "sess-reg",
      runId: "run-reg-1",
      prompt: "review the deploy workflow",
      success: true,
      assistantTexts: ["Reviewed the deploy workflow."],
      toolMetas: [{ toolName: "read", meta: "deploy.md" }],
    });

    await prepareEvolutionTurn({
      cfg,
      agentId: "main",
      sessionId: "sess-reg-2",
      runId: "run-reg-2",
      prompt: "review the deploy workflow again",
    });
    await recordEvolutionRun({
      cfg,
      agentId: "main",
      sessionId: "sess-reg-2",
      runId: "run-reg-2",
      prompt: "review the deploy workflow again",
      success: true,
      assistantTexts: ["Reviewed the deploy workflow again."],
      toolMetas: [{ toolName: "read", meta: "deploy.md" }],
    });

    const items = await readEvolutionRegistryItems({ cfg, agentId: "main" });
    expect(items.some((entry) => entry.kind === "workflow-template")).toBe(true);
    expect(items.some((entry) => entry.kind === "skill-artifact")).toBe(true);

    const workflow = items.find((entry) => entry.kind === "workflow-template");
    const result = await materializeEvolutionRegistrySkill({
      cfg,
      agentId: "main",
      id: workflow?.id ?? "",
    });
    expect(result.skillPath).toContain(path.join("skills", "generated"));
    const skillText = await fs.readFile(result.skillPath ?? "", "utf8");
    expect(skillText).toContain("Generated Skill");
  });
});
