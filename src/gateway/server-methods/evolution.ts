import fs from "node:fs/promises";
import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import {
  readEvolutionV2HeuristicById,
  readEvolutionV2Heuristics,
  readEvolutionV2Recalls,
  readEvolutionV2Summary,
} from "../../agents/evolution-v2.js";
import {
  materializeEvolutionRegistrySkill,
  promoteEvolutionRegistryItem,
  readEvolutionActualOccasions,
  readEvolutionOccasionEvents,
  readEvolutionRegistryItems,
  rollbackEvolutionRegistryItem,
} from "../../agents/evolution.js";
import { loadConfig } from "../../config/config.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateEvolutionOccasionShowParams,
  validateEvolutionOccasionsListParams,
  validateEvolutionRegistryItemParams,
  validateEvolutionRegistryListParams,
  validateEvolutionV2HeuristicItemParams,
  validateEvolutionV2HeuristicsListParams,
  validateEvolutionV2RecallsShowParams,
  validateEvolutionV2SummaryParams,
} from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

function resolveAgentId(cfg: ReturnType<typeof loadConfig>, rawAgentId?: string): string {
  const raw = rawAgentId?.trim();
  if (raw) {
    return normalizeAgentId(raw);
  }
  const defaultId = resolveDefaultAgentId(cfg);
  if (defaultId) {
    return normalizeAgentId(defaultId);
  }
  const first = cfg.agents?.list?.[0]?.id?.trim();
  return normalizeAgentId(first || "main");
}

export const evolutionHandlers: GatewayRequestHandlers = {
  "evolution.occasions.list": async ({ params, respond }) => {
    if (!validateEvolutionOccasionsListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid evolution.occasions.list params: ${formatValidationErrors(validateEvolutionOccasionsListParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const agentId = resolveAgentId(
      cfg,
      typeof params.agentId === "string" ? params.agentId : undefined,
    );
    const occasions = await readEvolutionActualOccasions({ cfg, agentId });
    respond(true, { agentId, occasions: occasions.toReversed() }, undefined);
  },
  "evolution.occasions.show": async ({ params, respond }) => {
    if (!validateEvolutionOccasionShowParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid evolution.occasions.show params: ${formatValidationErrors(validateEvolutionOccasionShowParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const agentId = resolveAgentId(
      cfg,
      typeof params.agentId === "string" ? params.agentId : undefined,
    );
    const occasionId = String(params.occasionId);
    const occasions = await readEvolutionActualOccasions({ cfg, agentId });
    const occasion = occasions.find((entry) => entry.id === occasionId);
    if (!occasion) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `unknown occasion id "${occasionId}"`),
      );
      return;
    }
    const events = (await readEvolutionOccasionEvents({ cfg, agentId })).filter(
      (entry) => entry.occasionId === occasion.id,
    );
    respond(
      true,
      {
        agentId,
        occasion,
        events,
        replay: {
          execute: params.execute === true,
          summary:
            params.execute === true
              ? "Execution replay is not implemented yet; inspect-only replay shown."
              : "Inspect-only replay reconstructed from artifact and event history.",
        },
      },
      undefined,
    );
  },
  "evolution.registry.list": async ({ params, respond }) => {
    if (!validateEvolutionRegistryListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid evolution.registry.list params: ${formatValidationErrors(validateEvolutionRegistryListParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const agentId = resolveAgentId(
      cfg,
      typeof params.agentId === "string" ? params.agentId : undefined,
    );
    const kind = typeof params.kind === "string" ? params.kind : undefined;
    const status = typeof params.status === "string" ? params.status : undefined;
    const items = (await readEvolutionRegistryItems({ cfg, agentId }))
      .filter((item) => (kind ? item.kind === kind : true))
      .filter((item) => (status ? item.status === status : true))
      .toReversed();
    respond(true, { agentId, items }, undefined);
  },
  "evolution.registry.show": async ({ params, respond }) => {
    if (!validateEvolutionRegistryItemParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid evolution.registry.show params: ${formatValidationErrors(validateEvolutionRegistryItemParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const agentId = resolveAgentId(
      cfg,
      typeof params.agentId === "string" ? params.agentId : undefined,
    );
    const id = String(params.id);
    const items = await readEvolutionRegistryItems({ cfg, agentId });
    const item = items.find((entry) => entry.id === id);
    if (!item) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `unknown registry id "${id}"`),
      );
      return;
    }
    const artifact = await fs.readFile(item.artifactPath, "utf8").catch(() => "");
    respond(true, { agentId, item, artifact }, undefined);
  },
  "evolution.registry.promote": async ({ params, respond }) => {
    if (!validateEvolutionRegistryItemParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid evolution.registry.promote params: ${formatValidationErrors(validateEvolutionRegistryItemParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const agentId = resolveAgentId(
      cfg,
      typeof params.agentId === "string" ? params.agentId : undefined,
    );
    const item = await promoteEvolutionRegistryItem({ cfg, agentId, id: String(params.id) });
    if (!item) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `unknown registry id "${String(params.id)}"`),
      );
      return;
    }
    respond(true, { agentId, item }, undefined);
  },
  "evolution.registry.rollback": async ({ params, respond }) => {
    if (!validateEvolutionRegistryItemParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid evolution.registry.rollback params: ${formatValidationErrors(validateEvolutionRegistryItemParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const agentId = resolveAgentId(
      cfg,
      typeof params.agentId === "string" ? params.agentId : undefined,
    );
    const item = await rollbackEvolutionRegistryItem({ cfg, agentId, id: String(params.id) });
    if (!item) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `unknown registry id "${String(params.id)}"`),
      );
      return;
    }
    respond(true, { agentId, item }, undefined);
  },
  "evolution.registry.materializeSkill": async ({ params, respond }) => {
    if (!validateEvolutionRegistryItemParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid evolution.registry.materializeSkill params: ${formatValidationErrors(validateEvolutionRegistryItemParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const agentId = resolveAgentId(
      cfg,
      typeof params.agentId === "string" ? params.agentId : undefined,
    );
    const result = await materializeEvolutionRegistrySkill({
      cfg,
      agentId,
      id: String(params.id),
    });
    if (!result.item || !result.skillPath) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `unknown registry id "${String(params.id)}"`),
      );
      return;
    }
    respond(true, { agentId, item: result.item, skillPath: result.skillPath }, undefined);
  },
  "evolution.v2.summary": async ({ params, respond }) => {
    if (!validateEvolutionV2SummaryParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid evolution.v2.summary params: ${formatValidationErrors(validateEvolutionV2SummaryParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const agentId = resolveAgentId(
      cfg,
      typeof params.agentId === "string" ? params.agentId : undefined,
    );
    const summary = await readEvolutionV2Summary({ cfg, agentId });
    respond(true, { agentId, summary: summary ?? null }, undefined);
  },
  "evolution.v2.heuristics.list": async ({ params, respond }) => {
    if (!validateEvolutionV2HeuristicsListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid evolution.v2.heuristics.list params: ${formatValidationErrors(validateEvolutionV2HeuristicsListParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const agentId = resolveAgentId(
      cfg,
      typeof params.agentId === "string" ? params.agentId : undefined,
    );
    const status = typeof params.status === "string" ? params.status : undefined;
    const items = await readEvolutionV2Heuristics({
      cfg,
      agentId,
      status: status as Parameters<typeof readEvolutionV2Heuristics>[0]["status"],
    });
    respond(true, { agentId, items }, undefined);
  },
  "evolution.v2.heuristics.show": async ({ params, respond }) => {
    if (!validateEvolutionV2HeuristicItemParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid evolution.v2.heuristics.show params: ${formatValidationErrors(validateEvolutionV2HeuristicItemParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const agentId = resolveAgentId(
      cfg,
      typeof params.agentId === "string" ? params.agentId : undefined,
    );
    const item = await readEvolutionV2HeuristicById({
      cfg,
      agentId,
      id: String(params.id),
    });
    if (!item) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `unknown evolution v2 heuristic id "${String(params.id)}"`),
      );
      return;
    }
    respond(true, { agentId, item }, undefined);
  },
  "evolution.v2.recalls.show": async ({ params, respond }) => {
    if (!validateEvolutionV2RecallsShowParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid evolution.v2.recalls.show params: ${formatValidationErrors(validateEvolutionV2RecallsShowParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const agentId = resolveAgentId(
      cfg,
      typeof params.agentId === "string" ? params.agentId : undefined,
    );
    const runId = String(params.runId);
    const items = await readEvolutionV2Recalls({ cfg, agentId, runId });
    respond(true, { agentId, runId, items }, undefined);
  },
};
