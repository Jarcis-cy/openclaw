import fs from "node:fs/promises";
import { resolveDefaultAgentId, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import {
  readEvolutionV2HeuristicById,
  readEvolutionV2Heuristics,
  readEvolutionV2Recalls,
  readEvolutionV2Summary,
} from "../agents/evolution-v2.js";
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

type V2RecallsShowOptions = AgentScopedOptions & {
  runId: string;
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

export async function agentsEvolutionV2SummaryCommand(
  opts: AgentScopedOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const cfg = await requireValidConfig(runtime);
  if (!cfg) {
    return;
  }
  const agentId = resolveTargetAgentId(cfg, opts.agent);
  const summary = await readEvolutionV2Summary({ cfg, agentId });
  if (opts.json) {
    printJson(runtime, { agentId, summary: summary ?? null });
    return;
  }
  if (!summary) {
    runtime.log(`Evolution v2 is disabled for agent ${agentId}.`);
    return;
  }
  runtime.log(
    [
      `Evolution v2 summary for ${agentId}:`,
      `- heuristics=${summary.heuristicCount}`,
      `- byStatus=${JSON.stringify(summary.byStatus)}`,
      `- byType=${JSON.stringify(summary.byType)}`,
      `- recalls=${summary.recallCount}`,
      `- recallByStatus=${JSON.stringify(summary.recallByStatus)}`,
    ].join("\n"),
  );
}

export async function agentsEvolutionV2HeuristicsListCommand(
  opts: RegistryListOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const cfg = await requireValidConfig(runtime);
  if (!cfg) {
    return;
  }
  const agentId = resolveTargetAgentId(cfg, opts.agent);
  const status = typeof opts.status === "string" ? opts.status : undefined;
  const items = await readEvolutionV2Heuristics({
    cfg,
    agentId,
    status: status as Parameters<typeof readEvolutionV2Heuristics>[0]["status"],
  });
  if (opts.json) {
    printJson(runtime, { agentId, items });
    return;
  }
  if (items.length === 0) {
    runtime.log(`No evolution v2 heuristics found for agent ${agentId}.`);
    return;
  }
  runtime.log(
    [
      `Evolution v2 heuristics for ${agentId}:`,
      ...items.map(
        (item) =>
          `- ${item.id} [${item.type}/${item.status}] ${item.title} shadow=${item.shadowHits} ok=${item.successfulReuse} miss=${item.misleadingHits}`,
      ),
    ].join("\n"),
  );
}

export async function agentsEvolutionV2HeuristicShowCommand(
  opts: RegistryItemOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const cfg = await requireValidConfig(runtime);
  if (!cfg) {
    return;
  }
  const agentId = resolveTargetAgentId(cfg, opts.agent);
  const item = await readEvolutionV2HeuristicById({ cfg, agentId, id: opts.id });
  if (!item) {
    runtime.error(`Evolution v2 heuristic ${opts.id} not found for agent ${agentId}.`);
    runtime.exit(1);
    return;
  }
  if (opts.json) {
    printJson(runtime, { agentId, item });
    return;
  }
  runtime.log(
    [
      `Evolution v2 heuristic ${item.id}`,
      `Type: ${item.type}`,
      `Status: ${item.status}`,
      `Title: ${item.title}`,
      `Summary: ${item.summary}`,
      `Guidance: ${item.guidance.join(" ")}`,
      `Fingerprint: ${item.fingerprintKey}`,
      `Confidence: ${item.confidence}`,
      `Counts: shadow=${item.shadowHits} ok=${item.successfulReuse} miss=${item.misleadingHits}`,
    ].join("\n"),
  );
}

export async function agentsEvolutionV2RecallsShowCommand(
  opts: V2RecallsShowOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const cfg = await requireValidConfig(runtime);
  if (!cfg) {
    return;
  }
  const agentId = resolveTargetAgentId(cfg, opts.agent);
  const items = await readEvolutionV2Recalls({ cfg, agentId, runId: opts.runId });
  if (opts.json) {
    printJson(runtime, { agentId, runId: opts.runId, items });
    return;
  }
  if (items.length === 0) {
    runtime.log(`No evolution v2 recalls found for run ${opts.runId} on agent ${agentId}.`);
    return;
  }
  runtime.log(
    [
      `Evolution v2 recalls for ${agentId} run=${opts.runId}:`,
      ...items.map(
        (item) =>
          `- ${item.status} heuristic=${item.heuristicTitle ?? item.heuristicId} reason=${item.reason}`,
      ),
    ].join("\n"),
  );
}
