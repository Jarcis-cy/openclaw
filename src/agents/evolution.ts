import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { ThinkLevel } from "../auto-reply/thinking.js";
import type { OpenClawConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import type {
  AgentEvolutionConfig,
  EvolutionEvaluation,
  EvolutionLiveState,
  EvolutionMutationEvent,
  EvolutionToolTrace,
  LearningSignalSummary,
  MutationProposal,
  OccasionRecord,
} from "../config/types.evolution.js";
import { log } from "./pi-embedded-runner/logger.js";
import { extractToolCallsFromAssistant } from "./tool-call-id.js";

const EVOLUTION_VERSION = 1 as const;

export type ResolvedEvolutionConfig = {
  enabled: boolean;
  mutationSurface: Required<NonNullable<AgentEvolutionConfig["mutationSurface"]>>;
  learning: Required<NonNullable<AgentEvolutionConfig["learning"]>>;
  promotion: Required<NonNullable<AgentEvolutionConfig["promotion"]>>;
  compat: Required<NonNullable<AgentEvolutionConfig["compat"]>>;
};

const DEFAULT_EVOLUTION_CONFIG: ResolvedEvolutionConfig = {
  enabled: false,
  mutationSurface: {
    memory: true,
    prompt: true,
    skills: true,
    config: false,
  },
  learning: {
    maxOccasions: 200,
    minOccasionsBeforeMutation: 3,
    failureStreakThreshold: 2,
    toolErrorThreshold: 2,
    successStreakThreshold: 4,
    cooldownRuns: 1,
    promptContextLimit: 1200,
  },
  promotion: {
    mode: "auto",
    minScoreDelta: 5,
    rollbackOnRegression: true,
  },
  compat: {
    edict: "soft",
  },
};

export type RecordEvolutionRunParams = {
  cfg?: OpenClawConfig;
  agentId?: string;
  sessionId: string;
  sessionKey?: string;
  runId: string;
  trigger?: string;
  provider?: string;
  model?: string;
  prompt: string;
  durationMs?: number;
  success: boolean;
  timedOut?: boolean;
  promptError?: boolean;
  error?: string;
  assistantTexts?: string[];
  toolMetas?: Array<{ toolName: string; meta?: string }>;
  lastToolError?: { toolName: string; meta?: string; error?: string };
  messagesSnapshot?: AgentMessage[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

type DeepPartial<T> = {
  [Key in keyof T]?: T[Key] extends Array<infer Value>
    ? Array<DeepPartial<Value>>
    : T[Key] extends Record<string, unknown>
      ? DeepPartial<T[Key]>
      : T[Key];
};

function mergeDefined<T extends Record<string, unknown>>(base: T, override?: DeepPartial<T>): T {
  if (!override) {
    return { ...base };
  }
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) {
      continue;
    }
    const current = out[key];
    out[key] = isRecord(current) && isRecord(value) ? mergeDefined(current, value) : value;
  }
  return out as T;
}

function resolveAgentEvolutionOverride(cfg: OpenClawConfig | undefined, agentId?: string) {
  if (!cfg || !agentId) {
    return undefined;
  }
  const entry = cfg.agents?.list?.find((candidate) => candidate?.id === agentId);
  return entry?.evolution;
}

export function resolveEvolutionConfig(
  cfg: OpenClawConfig | undefined,
  agentId?: string,
): ResolvedEvolutionConfig {
  const merged = mergeDefined(
    DEFAULT_EVOLUTION_CONFIG,
    mergeDefined(
      cfg?.agents?.defaults?.evolution ?? {},
      resolveAgentEvolutionOverride(cfg, agentId),
    ),
  );
  return merged;
}

function resolveEvolutionDir(agentId: string): string {
  return path.join(resolveStateDir(), "agents", agentId, "evolution");
}

function resolveEvolutionPaths(agentId: string) {
  const dir = resolveEvolutionDir(agentId);
  return {
    dir,
    occasions: path.join(dir, "occasions.jsonl"),
    candidate: path.join(dir, "candidate.json"),
    live: path.join(dir, "live.json"),
    stable: path.join(dir, "stable.json"),
    mutations: path.join(dir, "mutations.jsonl"),
  };
}

async function readJsonFile<T>(filePath: string): Promise<T | undefined> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function appendJsonl(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.appendFile(filePath, `${JSON.stringify(value)}\n`, "utf8");
}

async function readOccasions(filePath: string): Promise<OccasionRecord[]> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as OccasionRecord)
      .filter((entry) => entry?.version === EVOLUTION_VERSION);
  } catch {
    return [];
  }
}

async function rewriteOccasions(filePath: string, occasions: OccasionRecord[]): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const text = occasions.map((entry) => JSON.stringify(entry)).join("\n");
  await fs.writeFile(filePath, text ? `${text}\n` : "", "utf8");
}

function snippet(text: string | undefined, maxChars = 280): string | undefined {
  if (!text) {
    return undefined;
  }
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) {
    return undefined;
  }
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 1)}…`;
}

function extractAssistantPreview(
  messages: AgentMessage[] | undefined,
  assistantTexts?: string[],
): string | undefined {
  const fromTexts = snippet(assistantTexts?.join("\n\n"), 320);
  if (fromTexts) {
    return fromTexts;
  }
  if (!messages?.length) {
    return undefined;
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: unknown; content?: unknown };
    if (message?.role !== "assistant") {
      continue;
    }
    if (typeof message.content === "string") {
      return snippet(message.content, 320);
    }
    if (Array.isArray(message.content)) {
      const text = message.content
        .map((block) => {
          if (!block || typeof block !== "object") {
            return "";
          }
          const record = block as { type?: unknown; text?: unknown; content?: unknown };
          if (record.type === "text" && typeof record.text === "string") {
            return record.text;
          }
          if (record.type === "output_text" && typeof record.text === "string") {
            return record.text;
          }
          if (typeof record.content === "string") {
            return record.content;
          }
          return "";
        })
        .filter(Boolean)
        .join("\n");
      const summarized = snippet(text, 320);
      if (summarized) {
        return summarized;
      }
    }
  }
  return undefined;
}

function collectToolTrace(params: {
  messagesSnapshot?: AgentMessage[];
  toolMetas?: Array<{ toolName: string; meta?: string }>;
  lastToolError?: { toolName: string; meta?: string; error?: string };
}): EvolutionToolTrace[] {
  const trace: EvolutionToolTrace[] = [];
  const seen = new Set<string>();

  for (const message of params.messagesSnapshot ?? []) {
    const role = (message as { role?: unknown }).role;
    if (role === "assistant") {
      for (const toolCall of extractToolCallsFromAssistant(
        message as Extract<AgentMessage, { role: "assistant" }>,
      )) {
        const key = `call:${toolCall.id}`;
        if (!toolCall.name || seen.has(key)) {
          continue;
        }
        seen.add(key);
        trace.push({ toolName: toolCall.name, ok: true });
      }
      continue;
    }
    if (role !== "toolResult") {
      continue;
    }
    const toolResult = message as Extract<AgentMessage, { role: "toolResult" }>;
    const key = `result:${toolResult.toolCallId ?? toolResult.toolName ?? trace.length}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    trace.push({
      toolName: toolResult.toolName || "unknown",
      ok: !toolResult.isError,
      error: toolResult.isError
        ? snippet(typeof toolResult.content === "string" ? toolResult.content : undefined, 180)
        : undefined,
    });
  }

  for (const toolMeta of params.toolMetas ?? []) {
    const key = `meta:${toolMeta.toolName}:${toolMeta.meta ?? ""}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    trace.push({ toolName: toolMeta.toolName, meta: toolMeta.meta, ok: true });
  }

  if (params.lastToolError?.toolName) {
    trace.push({
      toolName: params.lastToolError.toolName,
      meta: params.lastToolError.meta,
      ok: false,
      error: snippet(params.lastToolError.error, 180),
    });
  }

  return trace;
}

function buildLearningSignals(params: {
  prompt: string;
  timedOut?: boolean;
  promptError?: boolean;
  toolTrace: EvolutionToolTrace[];
}): LearningSignalSummary {
  const normalizedPrompt = params.prompt.toLowerCase();
  const memoryRequested = /\bremember\b|记住|记下来|memorize/.test(normalizedPrompt);
  const successfulTools = params.toolTrace
    .filter((entry) => entry.ok)
    .map((entry) => entry.toolName);
  const toolErrors = params.toolTrace.filter((entry) => !entry.ok).map((entry) => entry.toolName);
  return {
    successfulTools,
    toolErrors,
    timeout: params.timedOut === true,
    memoryRequested,
    promptError: params.promptError === true,
  };
}

function buildMutationCandidates(params: {
  occasions: OccasionRecord[];
  cfg: ResolvedEvolutionConfig;
}): MutationProposal[] {
  const proposals: MutationProposal[] = [];
  const recent = params.occasions.slice(
    -Math.max(params.cfg.learning.minOccasionsBeforeMutation, 1),
  );
  if (recent.length === 0) {
    return proposals;
  }

  if (params.cfg.mutationSurface.prompt) {
    const toolErrorCounts = new Map<string, number>();
    for (const occasion of params.occasions) {
      for (const toolName of occasion.learningSignals.toolErrors) {
        toolErrorCounts.set(toolName, (toolErrorCounts.get(toolName) ?? 0) + 1);
      }
    }
    for (const [toolName, count] of toolErrorCounts.entries()) {
      if (count < params.cfg.learning.toolErrorThreshold) {
        continue;
      }
      proposals.push({
        id: `watchout:${toolName}`,
        type: "prompt_watchout",
        summary: `Tool ${toolName} has failed ${count} times recently; verify parameters and preconditions before using it.`,
        value: `Double-check ${toolName} inputs and preconditions before calling it.`,
      });
    }
  }

  if (params.cfg.mutationSurface.skills) {
    const toolSuccessCounts = new Map<string, number>();
    for (const occasion of recent) {
      for (const toolName of occasion.learningSignals.successfulTools) {
        toolSuccessCounts.set(toolName, (toolSuccessCounts.get(toolName) ?? 0) + 1);
      }
    }
    const preferredTools = [...toolSuccessCounts.entries()]
      .filter(([, count]) => count >= 2)
      .toSorted((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .slice(0, 5)
      .map(([toolName]) => toolName);
    if (preferredTools.length > 0) {
      proposals.push({
        id: "preferred-tools",
        type: "preferred_tools",
        summary: `Prefer proven tools first: ${preferredTools.join(", ")}.`,
        value: preferredTools,
      });
    }
  }

  if (params.cfg.mutationSurface.memory) {
    const memoryRequestCount = params.occasions.filter(
      (entry) => entry.learningSignals.memoryRequested,
    ).length;
    if (memoryRequestCount >= params.cfg.learning.failureStreakThreshold) {
      proposals.push({
        id: "memory-rule:remember",
        type: "memory_rule",
        summary:
          "When the user explicitly asks to remember something durable, write it to memory instead of relying on session context.",
        value: "Persist durable facts and explicit 'remember this' requests to memory.",
      });
    }
  }

  if (params.cfg.mutationSurface.config) {
    const timeoutCount = recent.filter((entry) => entry.learningSignals.timeout).length;
    if (timeoutCount >= params.cfg.learning.failureStreakThreshold) {
      proposals.push({
        id: "config:thinking-default-low",
        type: "config_hint",
        summary:
          "Recent runs timed out repeatedly; lower the default thinking level for this agent.",
        value: { thinkingDefault: "low" as ThinkLevel },
      });
    }
  }

  return proposals;
}

function evaluateOccasions(occasions: OccasionRecord[]): EvolutionEvaluation {
  if (occasions.length === 0) {
    return { score: 0, occasionCount: 0, successRate: 0, toolErrorRate: 0, timeoutRate: 0 };
  }
  const successCount = occasions.filter((entry) => entry.success).length;
  const timeoutCount = occasions.filter((entry) => entry.learningSignals.timeout).length;
  const toolErrors = occasions.reduce(
    (total, entry) => total + entry.learningSignals.toolErrors.length,
    0,
  );
  const toolTraceCount = occasions.reduce(
    (total, entry) => total + Math.max(entry.toolTrace.length, 1),
    0,
  );
  const successRate = successCount / occasions.length;
  const timeoutRate = timeoutCount / occasions.length;
  const toolErrorRate = toolErrors / toolTraceCount;
  const score = Math.round(successRate * 100 - timeoutRate * 25 - toolErrorRate * 30);
  return {
    score,
    occasionCount: occasions.length,
    successRate,
    toolErrorRate,
    timeoutRate,
  };
}

function candidateEquals(left: EvolutionLiveState | undefined, right: EvolutionLiveState): boolean {
  if (!left) {
    return false;
  }
  return (
    JSON.stringify({
      promptPolicy: left.promptPolicy,
      configPolicy: left.configPolicy,
      proposals: left.proposals,
    }) ===
    JSON.stringify({
      promptPolicy: right.promptPolicy,
      configPolicy: right.configPolicy,
      proposals: right.proposals,
    })
  );
}

function deriveLiveState(params: {
  occasions: OccasionRecord[];
  cfg: ResolvedEvolutionConfig;
}): EvolutionLiveState {
  const recent = params.occasions.slice(
    -Math.max(params.cfg.learning.minOccasionsBeforeMutation, 1),
  );
  const evaluation = evaluateOccasions(recent);
  const proposals = buildMutationCandidates(params);
  const watchouts = proposals
    .filter((proposal) => proposal.type === "prompt_watchout")
    .flatMap((proposal) => (typeof proposal.value === "string" ? [proposal.value] : []));
  const preferredTools = proposals.find((proposal) => proposal.type === "preferred_tools")?.value;
  const memoryRules = proposals
    .filter((proposal) => proposal.type === "memory_rule")
    .flatMap((proposal) => (typeof proposal.value === "string" ? [proposal.value] : []));
  const configHint = proposals.find((proposal) => proposal.type === "config_hint")?.value;
  const timeoutStreak = recent.every((entry) => entry.learningSignals.timeout);

  return {
    version: EVOLUTION_VERSION,
    id: randomUUID(),
    updatedAt: Date.now(),
    promotedAt: Date.now(),
    basedOnOccasionIds: recent.map((entry) => entry.id),
    evaluation,
    promptPolicy: {
      watchouts,
      preferredTools: Array.isArray(preferredTools)
        ? preferredTools.filter((value): value is string => typeof value === "string")
        : [],
      memoryRules,
      executionMode: timeoutStreak ? "lean" : "balanced",
    },
    configPolicy:
      isRecord(configHint) && typeof configHint.thinkingDefault === "string"
        ? { thinkingDefault: configHint.thinkingDefault }
        : undefined,
    proposals,
    compat: params.cfg.compat,
  };
}

async function maybePromoteCandidate(params: {
  paths: ReturnType<typeof resolveEvolutionPaths>;
  candidate: EvolutionLiveState;
  live?: EvolutionLiveState;
  stable?: EvolutionLiveState;
  cfg: ResolvedEvolutionConfig;
}): Promise<{ live: EvolutionLiveState; stable?: EvolutionLiveState }> {
  const { candidate, live, stable, cfg, paths } = params;
  await writeJsonFile(paths.candidate, candidate);
  await appendJsonl(paths.mutations, {
    timestamp: Date.now(),
    agentId: path.basename(path.dirname(paths.dir)),
    action: "candidate_written",
    candidateId: candidate.id,
    score: candidate.evaluation.score,
    reason: "candidate derived from recent occasions",
  } satisfies EvolutionMutationEvent);

  if (cfg.promotion.mode !== "auto") {
    return { live: live ?? candidate, stable };
  }

  const shouldPromote =
    !live || candidate.evaluation.score >= live.evaluation.score - cfg.promotion.minScoreDelta;
  if (shouldPromote && !candidateEquals(live, candidate)) {
    if (live) {
      await writeJsonFile(paths.stable, live);
    }
    await writeJsonFile(paths.live, candidate);
    await appendJsonl(paths.mutations, {
      timestamp: Date.now(),
      agentId: path.basename(path.dirname(paths.dir)),
      action: "promoted",
      candidateId: candidate.id,
      previousId: live?.id,
      score: candidate.evaluation.score,
      reason: "auto promotion accepted",
    } satisfies EvolutionMutationEvent);
    return { live: candidate, stable: live ?? stable };
  }

  if (live) {
    await writeJsonFile(paths.live, live);
  }
  return { live: live ?? candidate, stable };
}

async function maybeRollbackRegression(params: {
  paths: ReturnType<typeof resolveEvolutionPaths>;
  live: EvolutionLiveState | undefined;
  stable: EvolutionLiveState | undefined;
  cfg: ResolvedEvolutionConfig;
}): Promise<EvolutionLiveState | undefined> {
  if (!params.cfg.promotion.rollbackOnRegression || !params.live || !params.stable) {
    return params.live;
  }
  if (
    params.live.evaluation.score >=
    params.stable.evaluation.score - params.cfg.promotion.minScoreDelta
  ) {
    return params.live;
  }
  await writeJsonFile(params.paths.live, params.stable);
  await appendJsonl(params.paths.mutations, {
    timestamp: Date.now(),
    agentId: path.basename(path.dirname(params.paths.dir)),
    action: "rolled_back",
    candidateId: params.stable.id,
    previousId: params.live.id,
    score: params.stable.evaluation.score,
    reason: "rolling score regressed below stable snapshot",
  } satisfies EvolutionMutationEvent);
  return params.stable;
}

export async function readEvolutionLiveState(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
}): Promise<{ config: ResolvedEvolutionConfig; live?: EvolutionLiveState }> {
  const config = resolveEvolutionConfig(params.cfg, params.agentId);
  if (!config.enabled || !params.agentId) {
    return { config };
  }
  const live = await readJsonFile<EvolutionLiveState>(resolveEvolutionPaths(params.agentId).live);
  return { config, live };
}

export async function buildEvolutionPromptContext(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
}): Promise<string> {
  const { config, live } = await readEvolutionLiveState(params);
  if (!config.enabled || !live) {
    return "";
  }
  const lines: string[] = [
    "EVOLUTION POLICY:",
    "Use these learned guardrails only when they do not conflict with system or user instructions.",
  ];
  if (live.promptPolicy.executionMode === "lean") {
    lines.push(
      "- Recent runs have timed out; prefer leaner execution and fewer speculative tool loops.",
    );
  }
  for (const watchout of live.promptPolicy.watchouts) {
    lines.push(`- Watchout: ${watchout}`);
  }
  if (live.promptPolicy.preferredTools.length > 0) {
    lines.push(`- Preferred tools: ${live.promptPolicy.preferredTools.join(", ")}.`);
  }
  for (const rule of live.promptPolicy.memoryRules) {
    lines.push(`- Memory rule: ${rule}`);
  }
  const joined = lines.join("\n").trim();
  if (joined.length <= config.learning.promptContextLimit) {
    return joined;
  }
  return `${joined.slice(0, config.learning.promptContextLimit - 1)}…`;
}

export async function recordEvolutionRun(params: RecordEvolutionRunParams): Promise<void> {
  if (!params.agentId) {
    return;
  }
  const cfg = resolveEvolutionConfig(params.cfg, params.agentId);
  if (!cfg.enabled) {
    return;
  }

  const paths = resolveEvolutionPaths(params.agentId);
  const existing = await readOccasions(paths.occasions);
  const toolTrace = collectToolTrace({
    messagesSnapshot: params.messagesSnapshot,
    toolMetas: params.toolMetas,
    lastToolError: params.lastToolError,
  });
  const learningSignals = buildLearningSignals({
    prompt: params.prompt,
    timedOut: params.timedOut,
    promptError: params.promptError,
    toolTrace,
  });

  const newOccasionBase: OccasionRecord = {
    version: EVOLUTION_VERSION,
    id: randomUUID(),
    timestamp: Date.now(),
    runId: params.runId,
    agentId: params.agentId,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    trigger: params.trigger,
    provider: params.provider,
    model: params.model,
    success: params.success,
    durationMs: params.durationMs,
    promptPreview: snippet(params.prompt, 240),
    assistantPreview: extractAssistantPreview(params.messagesSnapshot, params.assistantTexts),
    error: snippet(params.error, 220),
    toolTrace,
    learningSignals,
    mutationCandidates: [],
  };

  const occasions = [...existing, newOccasionBase].slice(-cfg.learning.maxOccasions);
  const candidate = deriveLiveState({ occasions, cfg });
  const occasion: OccasionRecord = {
    ...newOccasionBase,
    mutationCandidates: candidate.proposals,
  };
  const rewrittenOccasions = [...existing, occasion].slice(-cfg.learning.maxOccasions);

  await rewriteOccasions(paths.occasions, rewrittenOccasions);
  const live = await readJsonFile<EvolutionLiveState>(paths.live);
  const stable = await readJsonFile<EvolutionLiveState>(paths.stable);
  const promoted = await maybePromoteCandidate({ paths, candidate, live, stable, cfg });
  await maybeRollbackRegression({ paths, live: promoted.live, stable: promoted.stable, cfg });
}

export function describeEvolutionThinkingDefault(
  state: EvolutionLiveState | undefined,
): ThinkLevel | undefined {
  return state?.configPolicy?.thinkingDefault;
}

export async function recordEvolutionRunBestEffort(
  params: RecordEvolutionRunParams,
): Promise<void> {
  try {
    await recordEvolutionRun(params);
  } catch (error) {
    log.warn(`evolution run persistence failed: ${String(error)}`);
  }
}
