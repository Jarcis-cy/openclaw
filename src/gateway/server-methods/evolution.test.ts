import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildEvolutionPromptContext,
  prepareEvolutionTurn,
  recordEvolutionRun,
} from "../../agents/evolution.js";
import type { OpenClawConfig } from "../../config/config.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { withTempConfig } from "../test-temp-config.js";
import { evolutionHandlers } from "./evolution.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(workspaceDir: string): OpenClawConfig {
  return {
    session: { mainKey: "main-test" },
    agents: {
      defaults: {
        workspace: workspaceDir,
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
          v2: {
            enabled: true,
            shadowMode: "off",
            migration: { importLegacy: false },
            promotionThresholds: {
              shadowHits: 2,
              successfulReuse: 2,
              maxMisleadingHits: 0,
              verifyWindowDays: 30,
            },
            recall: {
              maxCards: 3,
              maxChars: 900,
            },
          },
        },
      },
      list: [{ id: "main", workspace: workspaceDir, default: true }],
    },
  } as OpenClawConfig;
}

async function seedOccasion(cfg: OpenClawConfig) {
  await prepareEvolutionTurn({
    cfg,
    agentId: "main",
    sessionId: "sess-1",
    runId: "run-1",
    prompt: "review the deploy workflow",
  });
  await recordEvolutionRun({
    cfg,
    agentId: "main",
    sessionId: "sess-1",
    runId: "run-1",
    prompt: "review the deploy workflow",
    success: true,
    assistantTexts: ["Reviewed the deploy workflow."],
    toolMetas: [{ toolName: "read", meta: "deploy.md" }],
  });
  await prepareEvolutionTurn({
    cfg,
    agentId: "main",
    sessionId: "sess-2",
    runId: "run-2",
    prompt: "review the deploy workflow again",
  });
  await recordEvolutionRun({
    cfg,
    agentId: "main",
    sessionId: "sess-2",
    runId: "run-2",
    prompt: "review the deploy workflow again",
    success: true,
    assistantTexts: ["Reviewed the deploy workflow again."],
    toolMetas: [{ toolName: "read", meta: "deploy.md" }],
  });
}

async function seedEvolutionV2Browser(cfg: OpenClawConfig) {
  for (let index = 1; index <= 2; index += 1) {
    await recordEvolutionRun({
      cfg,
      agentId: "main",
      sessionId: `browser-${index}`,
      runId: `browser-${index}`,
      prompt:
        "Use browser automation to open the site. It returns 403 in headless mode and looks like anti-bot fingerprint blocking.",
      success: true,
      assistantTexts: ["Treat this as anti-bot fingerprint blocking and check headed mode first."],
      toolMetas: [{ toolName: "web_fetch", meta: "https://example.test/login" }],
    });
  }
}

describe("gateway evolution handlers", () => {
  it("lists and shows stored occasions", async () => {
    const stateDir = await makeTempDir("openclaw-evolution-state-");
    const workspaceDir = await makeTempDir("openclaw-evolution-workspace-");
    const cfg = makeConfig(workspaceDir);

    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      await withTempConfig({
        cfg,
        run: async () => {
          await seedOccasion(cfg);

          const respondList = vi.fn();
          await evolutionHandlers["evolution.occasions.list"]({
            params: { agentId: "main" },
            respond: respondList,
          } as never);
          expect(respondList).toHaveBeenCalledWith(
            true,
            expect.objectContaining({
              agentId: "main",
              occasions: expect.any(Array),
            }),
            undefined,
          );
          const listPayload = respondList.mock.calls[0]?.[1] as {
            occasions?: Array<{ id?: string }>;
          };
          const occasionId = listPayload.occasions?.[0]?.id;
          expect(occasionId).toBeTruthy();

          const respondShow = vi.fn();
          await evolutionHandlers["evolution.occasions.show"]({
            params: { agentId: "main", occasionId },
            respond: respondShow,
          } as never);
          expect(respondShow).toHaveBeenCalledWith(
            true,
            expect.objectContaining({
              agentId: "main",
              occasion: expect.objectContaining({ id: occasionId }),
              events: expect.any(Array),
            }),
            undefined,
          );
        },
      });
    });
  });

  it("lists registry items and materializes a generated skill", async () => {
    const stateDir = await makeTempDir("openclaw-evolution-state-");
    const workspaceDir = await makeTempDir("openclaw-evolution-workspace-");
    const cfg = makeConfig(workspaceDir);

    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      await withTempConfig({
        cfg,
        run: async () => {
          await seedOccasion(cfg);

          const respondList = vi.fn();
          await evolutionHandlers["evolution.registry.list"]({
            params: { agentId: "main" },
            respond: respondList,
          } as never);
          const listPayload = respondList.mock.calls[0]?.[1] as {
            items?: Array<{ id?: string; kind?: string }>;
          };
          expect(listPayload.items?.length).toBeGreaterThan(0);
          const workflow = listPayload.items?.find((item) => item.kind === "workflow-template");
          expect(workflow?.id).toBeTruthy();

          const respondPromote = vi.fn();
          await evolutionHandlers["evolution.registry.promote"]({
            params: { agentId: "main", id: workflow?.id },
            respond: respondPromote,
          } as never);
          expect(respondPromote).toHaveBeenCalledWith(
            true,
            expect.objectContaining({
              item: expect.objectContaining({ status: "live" }),
            }),
            undefined,
          );

          const respondMaterialize = vi.fn();
          await evolutionHandlers["evolution.registry.materializeSkill"]({
            params: { agentId: "main", id: workflow?.id },
            respond: respondMaterialize,
          } as never);
          const materialized = respondMaterialize.mock.calls[0]?.[1] as { skillPath?: string };
          expect(materialized.skillPath).toContain(path.join("skills", "generated"));
          const skillText = await fs.readFile(materialized.skillPath ?? "", "utf8");
          expect(skillText).toContain("Generated Skill");
        },
      });
    });
  });

  it("serves evolution v2 summary, heuristic list/show, and recalls", async () => {
    const stateDir = await makeTempDir("openclaw-evolution-v2-state-");
    const workspaceDir = await makeTempDir("openclaw-evolution-v2-workspace-");
    const cfg = makeConfig(workspaceDir);

    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      await withTempConfig({
        cfg,
        run: async () => {
          await seedEvolutionV2Browser(cfg);

          const respondSummary = vi.fn();
          await evolutionHandlers["evolution.v2.summary"]({
            params: { agentId: "main" },
            respond: respondSummary,
          } as never);
          expect(respondSummary).toHaveBeenCalledWith(
            true,
            expect.objectContaining({
              agentId: "main",
              summary: expect.objectContaining({
                heuristicCount: expect.any(Number),
              }),
            }),
            undefined,
          );

          const respondList = vi.fn();
          await evolutionHandlers["evolution.v2.heuristics.list"]({
            params: { agentId: "main" },
            respond: respondList,
          } as never);
          const listPayload = respondList.mock.calls[0]?.[1] as {
            items?: Array<{ id?: string; title?: string; status?: string }>;
          };
          const antiBot = listPayload.items?.find(
            (item) => item.title === "Browser anti-bot / 403 guard",
          );
          expect(antiBot?.status).toBe("active");

          const respondShow = vi.fn();
          await evolutionHandlers["evolution.v2.heuristics.show"]({
            params: { agentId: "main", id: antiBot?.id },
            respond: respondShow,
          } as never);
          expect(respondShow).toHaveBeenCalledWith(
            true,
            expect.objectContaining({
              item: expect.objectContaining({ title: "Browser anti-bot / 403 guard" }),
            }),
            undefined,
          );

          const runId = "v2-recall-run";
          const context = await buildEvolutionPromptContext({
            cfg,
            agentId: "main",
            sessionId: "v2-recall-session",
            runId,
            prompt: "The website login returns 403 again in a headless browser. What should I check first?",
          });
          expect(context).toContain("EVOLUTION V2 RECALL");

          const respondRecalls = vi.fn();
          await evolutionHandlers["evolution.v2.recalls.show"]({
            params: { agentId: "main", runId },
            respond: respondRecalls,
          } as never);
          expect(respondRecalls).toHaveBeenCalledWith(
            true,
            expect.objectContaining({
              runId,
              items: expect.arrayContaining([
                expect.objectContaining({
                  heuristicTitle: "Browser anti-bot / 403 guard",
                  status: "suggested",
                }),
              ]),
            }),
            undefined,
          );
        },
      });
    });
  });
});
