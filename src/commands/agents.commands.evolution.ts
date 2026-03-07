import fs from "node:fs/promises";
import { resolveDefaultAgentId, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import {
  materializeEvolutionRegistrySkill,
  promoteEvolutionRegistryItem,
  readEvolutionActualOccasions,
  readEvolutionOccasionEvents,
  readEvolutionRegistryItems,
  rollbackEvolutionRegistryItem,
} from "../agents/evolution.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { RuntimeEnv } from "../runtime.js";
import { defaultRuntime } from "../runtime.js";
import { shortenHomePath } from "../utils.js";
import { requireValidConfig } from "./agents.command-shared.js";

type AgentScopedOptions = {
  agent?: string;
  json?: boolean;
};

type OccasionShowOptions = AgentScopedOptions & {
  occasion: string;
  execute?: boolean;
};

type RegistryListOptions = AgentScopedOptions & {
  kind?: string;
  status?: string;
};

type RegistryItemOptions = AgentScopedOptions & {
  id: string;
};

function resolveTargetAgentId(cfg: Parameters<typeof resolveDefaultAgentId>[0], agent?: string) {
  return agent?.trim() ? normalizeAgentId(agent) : normalizeAgentId(resolveDefaultAgentId(cfg));
}

function printJson(runtime: RuntimeEnv, value: unknown) {
  runtime.log(JSON.stringify(value, null, 2));
}

export async function agentsOccasionsListCommand(
  opts: AgentScopedOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const cfg = await requireValidConfig(runtime);
  if (!cfg) {
    return;
  }
  const agentId = resolveTargetAgentId(cfg, opts.agent);
  const occasions = await readEvolutionActualOccasions({ cfg, agentId });
  const rows = occasions.toReversed().map((occasion) => ({
    id: occasion.id,
    runId: occasion.runId,
    lifecycle: occasion.lifecycle,
    updatedAt: occasion.updatedAt,
    subjectiveAim: occasion.subjectiveAim,
    score: occasion.evaluation?.score ?? null,
    success: occasion.evaluation?.success ?? null,
  }));
  if (opts.json) {
    printJson(runtime, { agentId, occasions: rows });
    return;
  }
  if (rows.length === 0) {
    runtime.log(`No occasion artifacts found for agent ${agentId}.`);
    return;
  }
  runtime.log(
    [
      `Occasions for ${agentId}:`,
      ...rows.map(
        (row) =>
          `- ${row.id} [${row.lifecycle}] run=${row.runId} score=${row.score ?? "-"} success=${row.success ?? "-"}${row.subjectiveAim ? ` aim=${row.subjectiveAim}` : ""}`,
      ),
    ].join("\n"),
  );
}

export async function agentsOccasionShowCommand(
  opts: OccasionShowOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const cfg = await requireValidConfig(runtime);
  if (!cfg) {
    return;
  }
  const agentId = resolveTargetAgentId(cfg, opts.agent);
  const occasions = await readEvolutionActualOccasions({ cfg, agentId });
  const occasion = occasions.find((entry) => entry.id === opts.occasion);
  if (!occasion) {
    runtime.error(`Occasion ${opts.occasion} not found for agent ${agentId}.`);
    runtime.exit(1);
    return;
  }
  const events = (await readEvolutionOccasionEvents({ cfg, agentId })).filter(
    (entry) => entry.occasionId === occasion.id,
  );
  const payload = {
    agentId,
    occasion,
    events,
    replay: {
      execute: Boolean(opts.execute),
      summary:
        opts.execute === true
          ? "Execution replay is not implemented yet; inspect-only replay shown."
          : "Inspect-only replay reconstructed from artifact and event history.",
    },
  };
  if (opts.json || opts.execute) {
    printJson(runtime, payload);
    return;
  }
  runtime.log(
    [
      `Occasion ${occasion.id}`,
      `Lifecycle: ${occasion.lifecycle}`,
      `Run: ${occasion.runId}`,
      occasion.subjectiveAim ? `Aim: ${occasion.subjectiveAim}` : "",
      occasion.satisfaction?.finalResponse ? `Final: ${occasion.satisfaction.finalResponse}` : "",
      events.length > 0 ? "Events:" : "",
      ...events.map((entry) => `- ${entry.phase}: ${entry.summary}`),
    ]
      .filter(Boolean)
      .join("\n"),
  );
}

export async function agentsRegistryListCommand(
  opts: RegistryListOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const cfg = await requireValidConfig(runtime);
  if (!cfg) {
    return;
  }
  const agentId = resolveTargetAgentId(cfg, opts.agent);
  const items = (await readEvolutionRegistryItems({ cfg, agentId }))
    .filter((item) => (opts.kind ? item.kind === opts.kind : true))
    .filter((item) => (opts.status ? item.status === opts.status : true))
    .toReversed();
  if (opts.json) {
    printJson(runtime, { agentId, items });
    return;
  }
  if (items.length === 0) {
    runtime.log(`No registry items found for agent ${agentId}.`);
    return;
  }
  runtime.log(
    [
      `Registry for ${agentId}:`,
      ...items.map(
        (item) =>
          `- ${item.id} [${item.kind}/${item.status}] ${item.name} shadow=${item.verification.shadowCount} ok=${item.verification.successfulReuseCount} fail=${item.verification.failureCount}`,
      ),
    ].join("\n"),
  );
}

export async function agentsRegistryShowCommand(
  opts: RegistryItemOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const cfg = await requireValidConfig(runtime);
  if (!cfg) {
    return;
  }
  const agentId = resolveTargetAgentId(cfg, opts.agent);
  const items = await readEvolutionRegistryItems({ cfg, agentId });
  const item = items.find((entry) => entry.id === opts.id);
  if (!item) {
    runtime.error(`Registry item ${opts.id} not found for agent ${agentId}.`);
    runtime.exit(1);
    return;
  }
  const artifact = await fs.readFile(item.artifactPath, "utf8").catch(() => "");
  const payload = { agentId, item, artifact };
  if (opts.json) {
    printJson(runtime, payload);
    return;
  }
  runtime.log(
    [
      `Registry item ${item.id}`,
      `Kind: ${item.kind}`,
      `Status: ${item.status}`,
      `Name: ${item.name}`,
      `Artifact: ${shortenHomePath(item.artifactPath)}`,
      `Summary: ${item.summary}`,
      artifact ? "Artifact preview:" : "",
      artifact,
    ]
      .filter(Boolean)
      .join("\n"),
  );
}

export async function agentsRegistryPromoteCommand(
  opts: RegistryItemOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const cfg = await requireValidConfig(runtime);
  if (!cfg) {
    return;
  }
  const agentId = resolveTargetAgentId(cfg, opts.agent);
  const item = await promoteEvolutionRegistryItem({ cfg, agentId, id: opts.id });
  if (!item) {
    runtime.error(`Registry item ${opts.id} not found for agent ${agentId}.`);
    runtime.exit(1);
    return;
  }
  if (opts.json) {
    printJson(runtime, { agentId, item });
    return;
  }
  runtime.log(`Promoted ${item.id} (${item.kind}) to live.`);
}

export async function agentsRegistryRollbackCommand(
  opts: RegistryItemOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const cfg = await requireValidConfig(runtime);
  if (!cfg) {
    return;
  }
  const agentId = resolveTargetAgentId(cfg, opts.agent);
  const item = await rollbackEvolutionRegistryItem({ cfg, agentId, id: opts.id });
  if (!item) {
    runtime.error(`Registry item ${opts.id} not found for agent ${agentId}.`);
    runtime.exit(1);
    return;
  }
  if (opts.json) {
    printJson(runtime, { agentId, item });
    return;
  }
  runtime.log(`Rolled back ${item.id} (${item.kind}).`);
}

export async function agentsRegistryMaterializeSkillCommand(
  opts: RegistryItemOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const cfg = await requireValidConfig(runtime);
  if (!cfg) {
    return;
  }
  const agentId = resolveTargetAgentId(cfg, opts.agent);
  const result = await materializeEvolutionRegistrySkill({ cfg, agentId, id: opts.id });
  if (!result.item || !result.skillPath) {
    runtime.error(`Could not materialize a skill from registry item ${opts.id}.`);
    runtime.exit(1);
    return;
  }
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  if (opts.json) {
    printJson(runtime, {
      agentId,
      item: result.item,
      skillPath: result.skillPath,
      workspaceDir,
    });
    return;
  }
  runtime.log(
    [
      `Materialized skill for ${agentId}.`,
      `Registry item: ${result.item.id}`,
      `Workspace: ${shortenHomePath(workspaceDir)}`,
      `Skill path: ${shortenHomePath(result.skillPath)}`,
    ].join("\n"),
  );
}
