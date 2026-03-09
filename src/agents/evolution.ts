import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { ThinkLevel } from "../auto-reply/thinking.js";
import type { OpenClawConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import type {
  ActualOccasion,
  AgentEvolutionConfig,
  EvolutionEvaluation,
  EvolutionLiveState,
  EvolutionRegistryItem,
  EvolutionMutationEvent,
  EvolutionToolTrace,
  LearningSignalSummary,
  MutationProposal,
  OccasionDecision,
  OccasionEventPhase,
  OccasionEventRecord,
  OccasionEvaluation,
  OccasionPrehension,
  OccasionProposition,
  OccasionRecord,
  OccasionResumeSnapshot,
  OccasionSubjectiveForm,
  OccasionWorkInProgress,
  SatisfactionArtifact,
} from "../config/types.evolution.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { resolveAgentWorkspaceDir } from "./agent-scope.js";
import {
  buildEvolutionV2PromptContext,
  recordEvolutionV2RunBestEffort,
} from "./evolution-v2.js";
import { log } from "./pi-embedded-runner/logger.js";
import { extractToolCallsFromAssistant } from "./tool-call-id.js";

const EVOLUTION_VERSION = 1 as const;
const OCCASION_RUNTIME_VERSION = 1 as const;

type EvolutionPaths = ReturnType<typeof resolveEvolutionPaths>;

export type ResolvedEvolutionConfig = {
  enabled: boolean;
  mode: NonNullable<AgentEvolutionConfig["mode"]>;
  mutationSurface: Required<NonNullable<AgentEvolutionConfig["mutationSurface"]>>;
  learning: Required<NonNullable<AgentEvolutionConfig["learning"]>>;
  promotion: Required<NonNullable<AgentEvolutionConfig["promotion"]>>;
  compat: Required<NonNullable<AgentEvolutionConfig["compat"]>>;
};

const DEFAULT_EVOLUTION_CONFIG: ResolvedEvolutionConfig = {
  enabled: false,
  mode: "occasion",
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

export type PrepareEvolutionTurnParams = {
  cfg?: OpenClawConfig;
  agentId?: string;
  sessionId: string;
  sessionKey?: string;
  runId: string;
  trigger?: string;
  provider?: string;
  model?: string;
  prompt: string;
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

function sanitizeFileToken(value: string): string {
  return encodeURIComponent(value).replace(/%/g, "_");
}

function resolveEvolutionPaths(agentId: string) {
  const dir = resolveEvolutionDir(agentId);
  const wipDir = path.join(dir, "wip");
  const resumeDir = path.join(dir, "resume");
  const registryDir = path.join(dir, "registry");
  return {
    dir,
    occasions: path.join(dir, "occasions.jsonl"),
    actualOccasions: path.join(dir, "actual-occasions.jsonl"),
    occasionEvents: path.join(dir, "occasion-events.jsonl"),
    candidate: path.join(dir, "candidate.json"),
    live: path.join(dir, "live.json"),
    stable: path.join(dir, "stable.json"),
    mutations: path.join(dir, "mutations.jsonl"),
    artifactsDir: path.join(dir, "artifacts"),
    registryDir,
    registryItems: path.join(registryDir, "items.jsonl"),
    wipDir,
    resumeDir,
    wip(sessionId: string) {
      return path.join(wipDir, `${sanitizeFileToken(sessionId)}.json`);
    },
    resume(sessionId: string) {
      return path.join(resumeDir, `${sanitizeFileToken(sessionId)}.json`);
    },
    registryArtifact(id: string, ext = "json") {
      return path.join(registryDir, "artifacts", `${sanitizeFileToken(id)}.${ext}`);
    },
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

async function removeFileIfExists(filePath: string): Promise<void> {
  try {
    await fs.rm(filePath, { force: true });
  } catch {
    // noop
  }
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

async function readActualOccasions(filePath: string): Promise<ActualOccasion[]> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ActualOccasion)
      .filter((entry) => entry?.version === OCCASION_RUNTIME_VERSION);
  } catch {
    return [];
  }
}

async function readMutationEvents(filePath: string): Promise<EvolutionMutationEvent[]> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as EvolutionMutationEvent);
  } catch {
    return [];
  }
}

async function readOccasionEvents(filePath: string): Promise<OccasionEventRecord[]> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as OccasionEventRecord);
  } catch {
    return [];
  }
}

async function readRegistryItems(filePath: string): Promise<EvolutionRegistryItem[]> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as EvolutionRegistryItem)
      .filter((entry) => entry?.version === OCCASION_RUNTIME_VERSION);
  } catch {
    return [];
  }
}

async function rewriteRegistryItems(
  filePath: string,
  items: EvolutionRegistryItem[],
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const text = items.map((entry) => JSON.stringify(entry)).join("\n");
  await fs.writeFile(filePath, text ? `${text}\n` : "", "utf8");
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

function extractTextBlocks(message: AgentMessage): string {
  const maybeMessage = message as { content?: unknown };
  if (typeof maybeMessage.content === "string") {
    return maybeMessage.content;
  }
  if (!Array.isArray(maybeMessage.content)) {
    return "";
  }
  return maybeMessage.content
    .map((block) => {
      if (!block || typeof block !== "object") {
        return "";
      }
      const record = block as { type?: unknown; text?: unknown; content?: unknown };
      if (
        (record.type === "text" || record.type === "output_text") &&
        typeof record.text === "string"
      ) {
        return record.text;
      }
      if (typeof record.content === "string") {
        return record.content;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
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
    const message = messages[index] as { role?: unknown };
    if (message?.role !== "assistant") {
      continue;
    }
    const summarized = snippet(extractTextBlocks(messages[index]), 320);
    if (summarized) {
      return summarized;
    }
  }
  return undefined;
}

function extractRecentUserPreview(messages: AgentMessage[] | undefined): string | undefined {
  if (!messages?.length) {
    return undefined;
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: unknown };
    if (message?.role !== "user") {
      continue;
    }
    const summarized = snippet(extractTextBlocks(messages[index]), 240);
    if (summarized) {
      return summarized;
    }
  }
  return undefined;
}

function makeSubjectiveForm(params: {
  source: string;
  certainty: OccasionSubjectiveForm["certainty"];
  relevance: number;
  recency: number;
  valence: OccasionSubjectiveForm["valence"];
  reasoningChainRef?: string;
}): OccasionSubjectiveForm {
  return {
    source: params.source,
    certainty: params.certainty,
    relevance: params.relevance,
    recency: params.recency,
    valence: params.valence,
    reasoningChainRef: params.reasoningChainRef,
  };
}

function createPrehension(params: {
  kind: OccasionPrehension["kind"];
  label: string;
  content: string;
  sourceRef?: string;
  subjectiveForm: OccasionSubjectiveForm;
}): OccasionPrehension {
  return {
    id: randomUUID(),
    kind: params.kind,
    label: params.label,
    content: params.content,
    sourceRef: params.sourceRef,
    subjectiveForm: params.subjectiveForm,
  };
}

function buildDefiningCharacteristics(state: {
  watchouts: string[];
  preferredTools: string[];
  memoryRules: string[];
  executionMode?: "balanced" | "lean";
  configHint?: { thinkingDefault?: ThinkLevel };
}): string[] {
  const characteristics: string[] = [];
  if (state.preferredTools.length > 0) {
    characteristics.push(`Prefers proven tools first: ${state.preferredTools.join(", ")}.`);
  }
  if (state.memoryRules.length > 0) {
    characteristics.push("Promotes explicit durable user requests into memory when appropriate.");
  }
  if (state.watchouts.length > 0) {
    characteristics.push("Checks risky tool preconditions before execution.");
  }
  if (state.executionMode === "lean") {
    characteristics.push("Switches into lean execution when recent turns show timeout pressure.");
  }
  if (state.configHint?.thinkingDefault === "low") {
    characteristics.push(
      "Lowers default thinking intensity after repeated slow or timing-out runs.",
    );
  }
  return characteristics.slice(0, 4);
}

function buildOccasionPrehensions(params: {
  prompt: string;
  messagesSnapshot?: AgentMessage[];
  live?: EvolutionLiveState;
  resume?: OccasionResumeSnapshot;
}): OccasionPrehension[] {
  const prehensions: OccasionPrehension[] = [];
  const promptPreview = snippet(params.prompt, 220);
  if (promptPreview) {
    prehensions.push(
      createPrehension({
        kind: "physical",
        label: "current_prompt",
        content: promptPreview,
        sourceRef: "prompt",
        subjectiveForm: makeSubjectiveForm({
          source: "prompt",
          certainty: "observed",
          relevance: 1,
          recency: 1,
          valence: "neutral",
        }),
      }),
    );
  }
  const userPreview = extractRecentUserPreview(params.messagesSnapshot);
  if (userPreview) {
    prehensions.push(
      createPrehension({
        kind: "physical",
        label: "recent_user_context",
        content: userPreview,
        sourceRef: "session:user",
        subjectiveForm: makeSubjectiveForm({
          source: "session_transcript",
          certainty: "retrieved",
          relevance: 0.8,
          recency: 0.9,
          valence: "neutral",
        }),
      }),
    );
  }
  const assistantPreview = extractAssistantPreview(params.messagesSnapshot);
  if (assistantPreview) {
    prehensions.push(
      createPrehension({
        kind: "physical",
        label: "recent_assistant_state",
        content: assistantPreview,
        sourceRef: "session:assistant",
        subjectiveForm: makeSubjectiveForm({
          source: "session_transcript",
          certainty: "retrieved",
          relevance: 0.7,
          recency: 0.8,
          valence: "neutral",
        }),
      }),
    );
  }
  if (params.resume?.subjectiveAim) {
    prehensions.push(
      createPrehension({
        kind: "physical",
        label: "unfinished_aim",
        content: params.resume.subjectiveAim,
        sourceRef: `resume:${params.resume.occasionId}`,
        subjectiveForm: makeSubjectiveForm({
          source: "resume_snapshot",
          certainty: "retrieved",
          relevance: 0.95,
          recency: 0.9,
          valence: "neutral",
        }),
      }),
    );
  }
  if (params.live?.promptPolicy.preferredTools.length) {
    prehensions.push(
      createPrehension({
        kind: "conceptual",
        label: "preferred_tools",
        content: params.live.promptPolicy.preferredTools.join(", "),
        sourceRef: `live:${params.live.id}`,
        subjectiveForm: makeSubjectiveForm({
          source: "live_policy",
          certainty: "inferred",
          relevance: 0.7,
          recency: 0.6,
          valence: "positive",
        }),
      }),
    );
  }
  for (const rule of params.live?.promptPolicy.memoryRules ?? []) {
    prehensions.push(
      createPrehension({
        kind: "conceptual",
        label: "memory_rule",
        content: rule,
        sourceRef: `live:${params.live?.id ?? "unknown"}`,
        subjectiveForm: makeSubjectiveForm({
          source: "live_policy",
          certainty: "inferred",
          relevance: 0.65,
          recency: 0.6,
          valence: "positive",
        }),
      }),
    );
  }
  for (const watchout of params.live?.promptPolicy.watchouts ?? []) {
    prehensions.push(
      createPrehension({
        kind: "negative",
        label: "watchout",
        content: watchout,
        sourceRef: `live:${params.live?.id ?? "unknown"}`,
        subjectiveForm: makeSubjectiveForm({
          source: "live_policy",
          certainty: "inferred",
          relevance: 0.8,
          recency: 0.6,
          valence: "negative",
        }),
      }),
    );
  }
  for (const characteristic of params.live?.definingCharacteristics ?? []) {
    prehensions.push(
      createPrehension({
        kind: "conceptual",
        label: "defining_characteristic",
        content: characteristic,
        sourceRef: `live:${params.live?.id ?? "unknown"}`,
        subjectiveForm: makeSubjectiveForm({
          source: "identity_profile",
          certainty: "inferred",
          relevance: 0.6,
          recency: 0.5,
          valence: "positive",
        }),
      }),
    );
  }
  return prehensions.slice(0, 12);
}

function resolveSubjectiveAim(params: {
  prompt: string;
  resume?: OccasionResumeSnapshot;
}): string | undefined {
  if (params.resume?.subjectiveAim) {
    const promptPreview = snippet(params.prompt, 140);
    if (promptPreview) {
      return snippet(
        `Resume unfinished goal if still relevant: ${params.resume.subjectiveAim}. Current request: ${promptPreview}`,
        220,
      );
    }
    return params.resume.subjectiveAim;
  }
  return snippet(params.prompt, 220);
}

function buildOccasionPropositions(params: {
  prompt: string;
  live?: EvolutionLiveState;
  resume?: OccasionResumeSnapshot;
}): OccasionProposition[] {
  const propositions: OccasionProposition[] = [
    {
      id: randomUUID(),
      kind: "response",
      summary:
        "Produce a direct response grounded in the current prompt and the most relevant retrieved state.",
      confidence: 0.85,
      selected: true,
    },
  ];
  for (const toolName of params.live?.promptPolicy.preferredTools.slice(0, 2) ?? []) {
    propositions.push({
      id: randomUUID(),
      kind: "tool",
      summary: `Prefer ${toolName} if tool use is necessary and the preconditions are satisfied.`,
      confidence: 0.65,
      selected: false,
      toolName,
    });
  }
  if (/\bremember\b|记住|记下来|memorize/.test(params.prompt.toLowerCase())) {
    propositions.push({
      id: randomUUID(),
      kind: "memory",
      summary:
        "Persist durable facts explicitly requested by the user instead of relying on session context.",
      confidence: 0.7,
      selected: false,
    });
  }
  if (params.resume?.subjectiveAim) {
    propositions.push({
      id: randomUUID(),
      kind: "workflow",
      summary: "Resume the unfinished prior occasion before branching into new speculative work.",
      confidence: 0.72,
      selected: false,
    });
  }
  return propositions;
}

function buildInitialDecisions(params: {
  subjectiveAim?: string;
  resume?: OccasionResumeSnapshot;
}): OccasionDecision[] {
  const decisions: OccasionDecision[] = [
    {
      id: randomUUID(),
      phase: "prehending",
      summary:
        "Prepared occasion prehensions from prompt, session transcript, and learned live policy.",
      rationale: params.subjectiveAim,
      timestamp: Date.now(),
    },
  ];
  if (params.resume?.subjectiveAim) {
    decisions.push({
      id: randomUUID(),
      phase: "concrescing",
      summary: "Loaded resumable context from the previous unfinished occasion.",
      rationale: params.resume.resumePrompt,
      timestamp: Date.now(),
    });
  }
  return decisions;
}

async function readSessionWip(paths: EvolutionPaths, sessionId: string) {
  return readJsonFile<OccasionWorkInProgress>(paths.wip(sessionId));
}

async function readSessionResume(paths: EvolutionPaths, sessionId: string) {
  return readJsonFile<OccasionResumeSnapshot>(paths.resume(sessionId));
}

async function writeSessionWip(paths: EvolutionPaths, wip: OccasionWorkInProgress): Promise<void> {
  wip.updatedAt = Date.now();
  await writeJsonFile(paths.wip(wip.sessionId), wip);
}

function mapOccasionPhaseToLifecycle(
  phase: OccasionEventPhase,
  current: ActualOccasion["lifecycle"] | undefined,
): ActualOccasion["lifecycle"] {
  switch (phase) {
    case "created":
      return "created";
    case "prehending":
      return "prehending";
    case "concrescing":
    case "tool_selected":
    case "tool_finished":
    case "retry_scheduled":
    case "compaction_started":
    case "compaction_finished":
    case "resumed":
      return "concrescing";
    case "satisfying":
      return "satisfying";
    case "immortalized":
      return "immortalized";
    case "archived":
      return "archived";
    case "cancelled":
      return "cancelled";
    case "timed_out":
      return "timed_out";
    case "failed":
      return "failed";
    case "mutation_proposed":
    case "mutation_promoted":
    case "mutation_rolled_back":
      return current ?? "concrescing";
  }
}

async function emitOccasionEventRecord(params: {
  paths: EvolutionPaths;
  record: OccasionEventRecord;
}): Promise<void> {
  await appendJsonl(params.paths.occasionEvents, params.record);
  emitAgentEvent({
    runId: params.record.runId,
    stream: "occasion",
    data: {
      occasionId: params.record.occasionId,
      phase: params.record.phase,
      decisionId: params.record.decisionId,
      toolCallId: params.record.toolCallId,
      toolName: params.record.toolName,
      compactionCount: params.record.compactionCount,
      retryReason: params.record.retryReason,
      resumeFromOccasionId: params.record.resumeFromOccasionId,
      summary: params.record.summary,
    },
  });
}

type AppendOccasionDecisionParams = {
  agentId?: string;
  sessionId?: string;
  runId: string;
  phase: OccasionDecision["phase"];
  summary: string;
  rationale?: string;
  selectedPropositionId?: string;
  toolName?: string;
  toolCallId?: string;
  retryKind?: string;
  compactionTriggered?: boolean;
  compactionCount?: number;
  resumeFromOccasionId?: string;
};

export async function appendOccasionDecision(
  params: AppendOccasionDecisionParams,
): Promise<OccasionDecision | undefined> {
  if (!params.agentId || !params.sessionId) {
    return undefined;
  }
  const paths = resolveEvolutionPaths(params.agentId);
  const wip = await readSessionWip(paths, params.sessionId);
  if (!wip || wip.runId !== params.runId) {
    return undefined;
  }
  const decision: OccasionDecision = {
    id: randomUUID(),
    phase: params.phase,
    summary: params.summary,
    rationale: params.rationale,
    selectedPropositionId: params.selectedPropositionId,
    toolName: params.toolName,
    toolCallId: params.toolCallId,
    retryKind: params.retryKind,
    compactionTriggered: params.compactionTriggered,
    timestamp: Date.now(),
  };
  wip.decisions.push(decision);
  wip.lifecycle = mapOccasionPhaseToLifecycle(params.phase, wip.lifecycle);
  if (params.resumeFromOccasionId) {
    wip.resumedFromOccasionId = params.resumeFromOccasionId;
  }
  await writeSessionWip(paths, wip);
  await emitOccasionEventRecord({
    paths,
    record: {
      timestamp: decision.timestamp,
      runId: params.runId,
      agentId: params.agentId,
      occasionId: wip.occasionId,
      phase: params.phase,
      decisionId: decision.id,
      toolCallId: params.toolCallId,
      toolName: params.toolName,
      compactionCount: params.compactionCount,
      retryReason: params.retryKind,
      resumeFromOccasionId: params.resumeFromOccasionId,
      summary: params.summary,
    },
  });
  return decision;
}

export async function appendOccasionDecisionBestEffort(
  params: AppendOccasionDecisionParams,
): Promise<void> {
  try {
    await appendOccasionDecision(params);
  } catch (error) {
    log.warn(`occasion decision update failed: ${String(error)}`);
  }
}

export async function prepareEvolutionTurn(params: PrepareEvolutionTurnParams): Promise<void> {
  if (!params.agentId) {
    return;
  }
  const config = resolveEvolutionConfig(params.cfg, params.agentId);
  if (!config.enabled || config.mode !== "occasion") {
    return;
  }
  const paths = resolveEvolutionPaths(params.agentId);
  const existingWip = await readSessionWip(paths, params.sessionId);
  if (existingWip?.runId === params.runId) {
    return;
  }
  const { live } = await readEvolutionLiveState({ cfg: params.cfg, agentId: params.agentId });
  const resume = await readSessionResume(paths, params.sessionId);
  const subjectiveAim = resolveSubjectiveAim({ prompt: params.prompt, resume });
  const prehensions = buildOccasionPrehensions({
    prompt: params.prompt,
    messagesSnapshot: params.messagesSnapshot,
    live,
    resume,
  });
  const propositions = buildOccasionPropositions({ prompt: params.prompt, live, resume });
  const decisions = buildInitialDecisions({ subjectiveAim, resume });
  const wip: OccasionWorkInProgress = {
    version: OCCASION_RUNTIME_VERSION,
    occasionId: randomUUID(),
    runId: params.runId,
    agentId: params.agentId,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    trigger: params.trigger,
    provider: params.provider,
    model: params.model,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    promptPreview: snippet(params.prompt, 220),
    subjectiveAim,
    prehensions,
    propositions,
    decisions,
    lifecycle: resume?.occasionId ? "concrescing" : "created",
    resumedFromOccasionId: resume?.occasionId,
  };
  await writeSessionWip(paths, wip);
  await emitOccasionEventRecord({
    paths,
    record: {
      timestamp: Date.now(),
      runId: params.runId,
      agentId: params.agentId,
      occasionId: wip.occasionId,
      phase: "created",
      summary: "Created a new occasion work-in-progress from the incoming turn.",
    },
  });
  await emitOccasionEventRecord({
    paths,
    record: {
      timestamp: Date.now(),
      runId: params.runId,
      agentId: params.agentId,
      occasionId: wip.occasionId,
      phase: "prehending",
      summary: "Prepared prehensions from prompt, transcript, and learned policy.",
      resumeFromOccasionId: resume?.occasionId,
    },
  });
  if (resume?.occasionId) {
    await emitOccasionEventRecord({
      paths,
      record: {
        timestamp: Date.now(),
        runId: params.runId,
        agentId: params.agentId,
        occasionId: wip.occasionId,
        phase: "resumed",
        summary: "Loaded resumable context from a previous unfinished occasion.",
        resumeFromOccasionId: resume.occasionId,
      },
    });
  }
  await emitOccasionEventRecord({
    paths,
    record: {
      timestamp: Date.now(),
      runId: params.runId,
      agentId: params.agentId,
      occasionId: wip.occasionId,
      phase: "concrescing",
      summary: "Entered active occasion concrescence for this turn.",
      resumeFromOccasionId: resume?.occasionId,
    },
  });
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
      .filter(([, count]) => count >= params.cfg.learning.successStreakThreshold)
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
      definingCharacteristics: left.definingCharacteristics,
      configPolicy: left.configPolicy,
      proposals: left.proposals,
    }) ===
    JSON.stringify({
      promptPolicy: right.promptPolicy,
      definingCharacteristics: right.definingCharacteristics,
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
  const timeoutStreak = recent.length > 0 && recent.every((entry) => entry.learningSignals.timeout);
  const promptPolicy = {
    watchouts,
    preferredTools: Array.isArray(preferredTools)
      ? preferredTools.filter((value): value is string => typeof value === "string")
      : [],
    memoryRules,
    executionMode: timeoutStreak ? ("lean" as const) : ("balanced" as const),
  };
  const configPolicy =
    isRecord(configHint) && typeof configHint.thinkingDefault === "string"
      ? { thinkingDefault: configHint.thinkingDefault }
      : undefined;

  return {
    version: EVOLUTION_VERSION,
    id: randomUUID(),
    updatedAt: Date.now(),
    promotedAt: Date.now(),
    basedOnOccasionIds: recent.map((entry) => entry.id),
    totalOccasionCount: params.occasions.length,
    evaluation,
    promptPolicy,
    definingCharacteristics: buildDefiningCharacteristics({
      watchouts: promptPolicy.watchouts,
      preferredTools: promptPolicy.preferredTools,
      memoryRules: promptPolicy.memoryRules,
      executionMode: promptPolicy.executionMode,
      configHint: configPolicy,
    }),
    configPolicy,
    proposals,
    compat: params.cfg.compat,
  };
}

async function maybePromoteCandidate(params: {
  paths: EvolutionPaths;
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

  const cooldownRuns = cfg.learning.cooldownRuns;
  const runsSinceLastPromotion =
    live?.totalOccasionCount != null && candidate.totalOccasionCount != null
      ? candidate.totalOccasionCount - live.totalOccasionCount
      : Number.POSITIVE_INFINITY;
  if (live && cooldownRuns > 0 && runsSinceLastPromotion < cooldownRuns) {
    await writeJsonFile(paths.live, live);
    return { live, stable };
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
  paths: EvolutionPaths;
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

function buildWorkflowCandidates(params: {
  toolTrace: EvolutionToolTrace[];
  preferredTools: string[];
}): string[] {
  const successfulTools = [
    ...new Set(params.toolTrace.filter((entry) => entry.ok).map((entry) => entry.toolName)),
  ];
  const candidates = [
    ...params.preferredTools.map(
      (toolName) => `Use ${toolName} first for similar tasks when prerequisites are met.`,
    ),
    ...successfulTools.map(
      (toolName) =>
        `Reusable workflow: stabilize the task through ${toolName} before branching to other tools.`,
    ),
  ];
  return [...new Set(candidates)].slice(0, 5);
}

function buildOccasionEvaluation(params: {
  evaluation: EvolutionEvaluation;
  success: boolean;
  timedOut?: boolean;
  promptError?: boolean;
  durationMs?: number;
  error?: string;
}): OccasionEvaluation {
  return {
    ...params.evaluation,
    success: params.success,
    timedOut: params.timedOut === true,
    promptError: params.promptError === true,
    durationMs: params.durationMs,
    error: snippet(params.error, 220),
  };
}

function buildSatisfactionArtifact(params: {
  assistantPreview?: string;
  toolTrace: EvolutionToolTrace[];
  learningSignals: LearningSignalSummary;
  live: EvolutionLiveState;
}): SatisfactionArtifact {
  const toolOutcomeSummary = params.toolTrace.map((entry) => {
    if (entry.ok) {
      return entry.meta ? `${entry.toolName}: ${entry.meta}` : `${entry.toolName}: ok`;
    }
    return `${entry.toolName}: ${entry.error || "error"}`;
  });
  const learnedPatterns = [
    ...params.live.proposals.map((proposal) => proposal.summary),
    ...(params.live.promptPolicy.executionMode === "lean"
      ? ["Recent timeouts justify leaner execution and fewer speculative loops."]
      : []),
  ].slice(0, 6);
  const memoryWrites = params.learningSignals.memoryRequested
    ? ["Durable memory should be updated if the requested fact is truly long-lived."]
    : [];
  return {
    finalResponse: params.assistantPreview,
    epistemicClaims: [
      params.learningSignals.promptError
        ? "The run encountered a prompt-level error and should be treated as incomplete."
        : params.learningSignals.timeout
          ? "The run timed out before stabilizing the final answer."
          : "The run completed with the current available evidence and tool outcomes.",
    ],
    toolOutcomeSummary,
    learnedPatterns,
    workflowCandidates: buildWorkflowCandidates({
      toolTrace: params.toolTrace,
      preferredTools: params.live.promptPolicy.preferredTools,
    }),
    memoryWrites,
    identityDeltas: params.live.definingCharacteristics ?? [],
    mutationRequests: params.live.proposals,
  };
}

function buildTerminalDecision(params: {
  success: boolean;
  timedOut?: boolean;
  promptError?: boolean;
  error?: string;
  satisfaction?: SatisfactionArtifact;
}): OccasionDecision {
  const phase = params.success
    ? "immortalized"
    : params.timedOut
      ? "timed_out"
      : params.promptError || params.error
        ? "failed"
        : "archived";
  return {
    id: randomUUID(),
    phase,
    summary: params.success
      ? "The occasion satisfied its current aim and emitted a durable artifact."
      : params.timedOut
        ? "The occasion timed out before satisfaction and remains resumable."
        : "The occasion ended without satisfaction and should be reviewed before reuse.",
    rationale: params.error ?? params.satisfaction?.finalResponse,
    timestamp: Date.now(),
  };
}

function buildResumeSnapshot(params: {
  occasion: ActualOccasion;
  live: EvolutionLiveState;
}): OccasionResumeSnapshot | undefined {
  if (params.occasion.evaluation?.success) {
    return undefined;
  }
  if (
    params.occasion.lifecycle !== "timed_out" &&
    params.occasion.lifecycle !== "failed" &&
    params.occasion.lifecycle !== "cancelled"
  ) {
    return undefined;
  }
  return {
    version: OCCASION_RUNTIME_VERSION,
    occasionId: params.occasion.id,
    agentId: params.occasion.agentId,
    sessionId: params.occasion.sessionId,
    updatedAt: Date.now(),
    subjectiveAim: params.occasion.subjectiveAim,
    resumePrompt:
      params.occasion.suspension?.resumePrompt ??
      params.occasion.satisfaction?.finalResponse ??
      params.occasion.promptPreview,
    watchouts: params.live.promptPolicy.watchouts,
  };
}

function toRegistryName(summary: string, fallback: string): string {
  const normalized = summary
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return normalized || fallback;
}

function uniqueStrings(values: Array<string | undefined>): string[] {
  return [
    ...new Set(
      values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)),
    ),
  ];
}

async function upsertRegistryItem(params: {
  paths: EvolutionPaths;
  occasion: ActualOccasion;
  kind: EvolutionRegistryItem["kind"];
  name: string;
  summary: string;
  artifactContent: string;
  artifactExt: "json" | "md";
  generatedFromRegistryId?: string;
  workflowRef?: string;
}): Promise<EvolutionRegistryItem> {
  const items = await readRegistryItems(params.paths.registryItems);
  const existingIndex = items.findIndex(
    (item) => item.kind === params.kind && item.name === params.name,
  );
  const existing = existingIndex >= 0 ? items[existingIndex] : undefined;
  const success = params.occasion.evaluation?.success === true;
  const failure = !success;
  const item: EvolutionRegistryItem = existing
    ? {
        ...existing,
        summary: params.summary,
        sourceOccasionIds: uniqueStrings([...existing.sourceOccasionIds, params.occasion.id]),
        verification: {
          shadowCount: existing.verification.shadowCount + 1,
          successfulReuseCount: existing.verification.successfulReuseCount + (success ? 1 : 0),
          failureCount: existing.verification.failureCount + (failure ? 1 : 0),
          lastVerifiedAt: Date.now(),
        },
        generatedFromRegistryId: params.generatedFromRegistryId ?? existing.generatedFromRegistryId,
        workflowRef: params.workflowRef ?? existing.workflowRef,
        updatedAt: Date.now(),
      }
    : {
        version: OCCASION_RUNTIME_VERSION,
        id: randomUUID(),
        agentId: params.occasion.agentId,
        kind: params.kind,
        name: params.name,
        summary: params.summary,
        artifactPath: params.paths.registryArtifact(
          `${params.kind}-${params.name}`,
          params.artifactExt,
        ),
        sourceOccasionIds: [params.occasion.id],
        status: "shadow",
        verification: {
          shadowCount: 1,
          successfulReuseCount: success ? 1 : 0,
          failureCount: failure ? 1 : 0,
          lastVerifiedAt: Date.now(),
        },
        ingression: {
          mode: "shadow",
          summary: "Pending verification from repeated successful reuse.",
        },
        generatedFromRegistryId: params.generatedFromRegistryId,
        workflowRef: params.workflowRef,
        updatedAt: Date.now(),
      };

  let mutationPhase: OccasionEventPhase = "mutation_proposed";
  let mutationAction: EvolutionMutationEvent["action"] = "candidate_written";
  let mutationReason = `${params.kind} candidate derived from occasion artifact.`;

  if (
    item.status !== "live" &&
    item.verification.shadowCount >= 2 &&
    item.verification.successfulReuseCount >= 1 &&
    item.verification.failureCount < 2
  ) {
    item.status = "live";
    item.ingression = {
      mode: "live",
      summary: "Promoted after repeated successful reuse.",
    };
    mutationPhase = "mutation_promoted";
    mutationAction = "promoted";
    mutationReason = `${params.kind} promoted after successful reuse.`;
  } else if (item.status === "live" && item.verification.failureCount >= 2) {
    item.status = "rolled_back";
    item.ingression = {
      mode: "rolled_back",
      summary: "Rolled back after repeated failures.",
    };
    mutationPhase = "mutation_rolled_back";
    mutationAction = "rolled_back";
    mutationReason = `${params.kind} rolled back after repeated failures.`;
  }

  await fs.mkdir(path.dirname(item.artifactPath), { recursive: true });
  if (params.artifactExt === "json") {
    await writeJsonFile(item.artifactPath, JSON.parse(params.artifactContent));
  } else {
    await fs.writeFile(item.artifactPath, `${params.artifactContent.trim()}\n`, "utf8");
  }
  if (existingIndex >= 0) {
    items[existingIndex] = item;
  } else {
    items.push(item);
  }
  await rewriteRegistryItems(params.paths.registryItems, items);
  await appendJsonl(params.paths.mutations, {
    timestamp: Date.now(),
    agentId: params.occasion.agentId,
    action: mutationAction,
    candidateId: item.id,
    score: params.occasion.evaluation?.score ?? 0,
    reason: mutationReason,
  } satisfies EvolutionMutationEvent);
  await emitOccasionEventRecord({
    paths: params.paths,
    record: {
      timestamp: Date.now(),
      runId: params.occasion.runId,
      agentId: params.occasion.agentId,
      occasionId: params.occasion.id,
      phase: mutationPhase,
      summary: mutationReason,
    },
  });
  return item;
}

function buildGeneratedSkillMarkdown(params: {
  item: EvolutionRegistryItem;
  workflowSummary?: string;
}): string {
  const description = snippet(params.item.summary, 180) ?? params.item.summary;
  return [
    "---",
    `name: ${params.item.name}`,
    `description: ${description}`,
    "---",
    "",
    "# Generated Skill",
    "",
    description,
    "",
    params.workflowSummary ? `Workflow reference: ${params.workflowSummary}` : "",
    `Registry id: ${params.item.id}`,
    "Use this skill when the current task closely matches the originating occasion pattern.",
  ]
    .filter(Boolean)
    .join("\n");
}

async function syncRegistryFromOccasion(params: {
  paths: EvolutionPaths;
  occasion: ActualOccasion;
}): Promise<void> {
  const workflowCandidates = params.occasion.satisfaction?.workflowCandidates ?? [];
  for (const workflowSummary of workflowCandidates) {
    const workflowName = toRegistryName(workflowSummary, "workflow");
    const workflow = await upsertRegistryItem({
      paths: params.paths,
      occasion: params.occasion,
      kind: "workflow-template",
      name: workflowName,
      summary: workflowSummary,
      artifactExt: "json",
      artifactContent: JSON.stringify(
        {
          summary: workflowSummary,
          subjectiveAim: params.occasion.subjectiveAim,
          toolOutcomeSummary: params.occasion.satisfaction?.toolOutcomeSummary ?? [],
        },
        null,
        2,
      ),
    });
    await upsertRegistryItem({
      paths: params.paths,
      occasion: params.occasion,
      kind: "skill-artifact",
      name: workflowName,
      summary: `Generated skill wrapper for workflow: ${workflowSummary}`,
      artifactExt: "md",
      artifactContent: buildGeneratedSkillMarkdown({
        item: workflow,
        workflowSummary,
      }),
      generatedFromRegistryId: workflow.id,
      workflowRef: workflow.id,
    });
  }
  for (const learnedPattern of params.occasion.satisfaction?.learnedPatterns.slice(0, 3) ?? []) {
    const fragmentName = toRegistryName(learnedPattern, "prompt-fragment");
    await upsertRegistryItem({
      paths: params.paths,
      occasion: params.occasion,
      kind: "prompt-fragment",
      name: fragmentName,
      summary: learnedPattern,
      artifactExt: "json",
      artifactContent: JSON.stringify({ summary: learnedPattern }, null, 2),
    });
  }
}

async function persistActualOccasion(params: {
  paths: EvolutionPaths;
  occasion: ActualOccasion;
}): Promise<void> {
  await appendJsonl(params.paths.actualOccasions, params.occasion);
  await writeJsonFile(
    path.join(params.paths.artifactsDir, `${params.occasion.id}.json`),
    params.occasion,
  );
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
  sessionId?: string;
  runId?: string;
  prompt?: string;
}): Promise<string> {
  const { config, live } = await readEvolutionLiveState(params);
  const v2Context = await buildEvolutionV2PromptContext(params);
  if (!config.enabled || !params.agentId) {
    return v2Context;
  }
  const paths = resolveEvolutionPaths(params.agentId);
  const wip = params.sessionId ? await readSessionWip(paths, params.sessionId) : undefined;
  const resume = params.sessionId ? await readSessionResume(paths, params.sessionId) : undefined;
  if (!live && !wip && !resume) {
    return v2Context;
  }
  const lines: string[] = [
    config.mode === "occasion" ? "OCCASION POLICY:" : "EVOLUTION POLICY:",
    "Use these learned guardrails only when they do not conflict with system or user instructions.",
  ];
  if (wip?.subjectiveAim) {
    lines.push(`- Current aim: ${wip.subjectiveAim}`);
  } else if (resume?.subjectiveAim) {
    lines.push(`- Current aim: ${resume.subjectiveAim}`);
  }
  if (resume?.resumePrompt) {
    lines.push(`- Resume unfinished work if still relevant: ${resume.resumePrompt}`);
  }
  if (live?.promptPolicy.executionMode === "lean") {
    lines.push(
      "- Recent runs have timed out; prefer leaner execution and fewer speculative tool loops.",
    );
  }
  for (const characteristic of live?.definingCharacteristics ?? []) {
    lines.push(`- Characteristic: ${characteristic}`);
  }
  for (const prehension of wip?.prehensions.slice(0, 3) ?? []) {
    if (prehension.kind === "physical") {
      lines.push(`- Context anchor: ${prehension.content}`);
    }
  }
  for (const watchout of live?.promptPolicy.watchouts ?? resume?.watchouts ?? []) {
    lines.push(`- Watchout: ${watchout}`);
  }
  if ((live?.promptPolicy.preferredTools.length ?? 0) > 0) {
    lines.push(`- Preferred tools: ${live?.promptPolicy.preferredTools.join(", ")}.`);
  }
  for (const rule of live?.promptPolicy.memoryRules ?? []) {
    lines.push(`- Memory rule: ${rule}`);
  }
  const joined = lines.join("\n").trim();
  const legacyContext =
    joined.length <= config.learning.promptContextLimit
      ? joined
      : `${joined.slice(0, config.learning.promptContextLimit - 1)}…`;
  if (v2Context && legacyContext) {
    return `${v2Context}\n\n${legacyContext}`;
  }
  return v2Context || legacyContext;
}

export async function recordEvolutionRun(params: RecordEvolutionRunParams): Promise<void> {
  if (!params.agentId) {
    return;
  }
  const toolTrace = collectToolTrace({
    messagesSnapshot: params.messagesSnapshot,
    toolMetas: params.toolMetas,
    lastToolError: params.lastToolError,
  });
  const assistantPreview = extractAssistantPreview(params.messagesSnapshot, params.assistantTexts);
  const cfg = resolveEvolutionConfig(params.cfg, params.agentId);
  if (!cfg.enabled) {
    await recordEvolutionV2RunBestEffort({
      cfg: params.cfg,
      agentId: params.agentId,
      sessionId: params.sessionId,
      runId: params.runId,
      trigger: params.trigger,
      prompt: params.prompt,
      assistantPreview,
      success: params.success,
      timedOut: params.timedOut,
      promptError: params.promptError,
      toolTrace,
    });
    return;
  }

  const paths = resolveEvolutionPaths(params.agentId);
  const existing = await readOccasions(paths.occasions);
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
    assistantPreview,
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
  const liveBeforePromotion = await readJsonFile<EvolutionLiveState>(paths.live);
  const stable = await readJsonFile<EvolutionLiveState>(paths.stable);
  const promoted = await maybePromoteCandidate({
    paths,
    candidate,
    live: liveBeforePromotion,
    stable,
    cfg,
  });
  const live = await maybeRollbackRegression({
    paths,
    live: promoted.live,
    stable: promoted.stable,
    cfg,
  });

  const effectiveLive = live ?? candidate;
  const wip = cfg.mode === "occasion" ? await readSessionWip(paths, params.sessionId) : undefined;
  const resume =
    cfg.mode === "occasion" ? await readSessionResume(paths, params.sessionId) : undefined;
  const synthesizedPrehensions = buildOccasionPrehensions({
    prompt: params.prompt,
    messagesSnapshot: params.messagesSnapshot,
    live: effectiveLive,
    resume,
  });
  const synthesizedPropositions = buildOccasionPropositions({
    prompt: params.prompt,
    live: effectiveLive,
    resume,
  });
  const satisfaction = buildSatisfactionArtifact({
    assistantPreview,
    toolTrace,
    learningSignals,
    live: effectiveLive,
  });
  const terminalLifecycle = params.success
    ? "immortalized"
    : params.timedOut
      ? "timed_out"
      : params.promptError || params.error
        ? "failed"
        : "archived";
  const actualOccasion: ActualOccasion = {
    version: OCCASION_RUNTIME_VERSION,
    id: wip?.occasionId ?? randomUUID(),
    runId: params.runId,
    agentId: params.agentId,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    trigger: params.trigger,
    provider: params.provider,
    model: params.model,
    lifecycle: terminalLifecycle,
    startedAt: wip?.startedAt ?? Date.now() - (params.durationMs ?? 0),
    updatedAt: Date.now(),
    endedAt: Date.now(),
    promptPreview: snippet(params.prompt, 240),
    assistantPreview,
    subjectiveAim: wip?.subjectiveAim ?? resolveSubjectiveAim({ prompt: params.prompt, resume }),
    prehensions: wip?.prehensions.length ? wip.prehensions : synthesizedPrehensions,
    propositions: wip?.propositions.length ? wip.propositions : synthesizedPropositions,
    decisions: [
      ...(wip?.decisions ??
        buildInitialDecisions({
          subjectiveAim: resolveSubjectiveAim({ prompt: params.prompt, resume }),
          resume,
        })),
      buildTerminalDecision({
        success: params.success,
        timedOut: params.timedOut,
        promptError: params.promptError,
        error: params.error,
        satisfaction,
      }),
    ],
    satisfaction,
    evaluation: buildOccasionEvaluation({
      evaluation: effectiveLive.evaluation,
      success: params.success,
      timedOut: params.timedOut,
      promptError: params.promptError,
      durationMs: params.durationMs,
      error: params.error,
    }),
    suspension: params.success
      ? { status: "none" }
      : {
          status: "resumable",
          reason: snippet(params.error, 180),
          resumePrompt:
            assistantPreview ??
            snippet(
              `Continue from the unfinished goal: ${wip?.subjectiveAim ?? params.prompt}`,
              220,
            ),
        },
  };

  if (cfg.mode === "occasion") {
    await emitOccasionEventRecord({
      paths,
      record: {
        timestamp: Date.now(),
        runId: params.runId,
        agentId: params.agentId,
        occasionId: actualOccasion.id,
        phase: "satisfying",
        summary: "Finalized the occasion artifact from the completed run.",
      },
    });
    await persistActualOccasion({ paths, occasion: actualOccasion });
    await emitOccasionEventRecord({
      paths,
      record: {
        timestamp: Date.now(),
        runId: params.runId,
        agentId: params.agentId,
        occasionId: actualOccasion.id,
        phase: terminalLifecycle,
        summary:
          terminalLifecycle === "immortalized"
            ? "Occasion satisfied and was immortalized into durable state."
            : terminalLifecycle === "timed_out"
              ? "Occasion timed out before satisfaction and was archived as resumable."
              : "Occasion ended without satisfaction and was archived for review.",
      },
    });
    await syncRegistryFromOccasion({ paths, occasion: actualOccasion });
    const resumable = buildResumeSnapshot({ occasion: actualOccasion, live: effectiveLive });
    if (resumable) {
      await writeJsonFile(paths.resume(params.sessionId), resumable);
    } else {
      await removeFileIfExists(paths.resume(params.sessionId));
    }
    await removeFileIfExists(paths.wip(params.sessionId));
  }
  await recordEvolutionV2RunBestEffort({
    cfg: params.cfg,
    agentId: params.agentId,
    sessionId: params.sessionId,
    runId: params.runId,
    trigger: params.trigger,
    prompt: params.prompt,
    assistantPreview,
    success: params.success,
    timedOut: params.timedOut,
    promptError: params.promptError,
    toolTrace,
  });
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

export async function noteOccasionToolStartBestEffort(params: {
  agentId?: string;
  sessionId?: string;
  runId: string;
  toolName: string;
  toolCallId: string;
  summary?: string;
}): Promise<void> {
  await appendOccasionDecisionBestEffort({
    agentId: params.agentId,
    sessionId: params.sessionId,
    runId: params.runId,
    phase: "tool_selected",
    summary: params.summary ?? `Selected tool ${params.toolName} for the active occasion.`,
    toolName: params.toolName,
    toolCallId: params.toolCallId,
  });
}

export async function noteOccasionToolEndBestEffort(params: {
  agentId?: string;
  sessionId?: string;
  runId: string;
  toolName: string;
  toolCallId: string;
  isError: boolean;
  summary?: string;
}): Promise<void> {
  await appendOccasionDecisionBestEffort({
    agentId: params.agentId,
    sessionId: params.sessionId,
    runId: params.runId,
    phase: "tool_finished",
    summary:
      params.summary ??
      (params.isError
        ? `Tool ${params.toolName} finished with an error.`
        : `Tool ${params.toolName} finished successfully.`),
    toolName: params.toolName,
    toolCallId: params.toolCallId,
  });
}

export async function noteOccasionCompactionBestEffort(params: {
  agentId?: string;
  sessionId?: string;
  runId: string;
  phase: "compaction_started" | "compaction_finished";
  compactionCount?: number;
  willRetry?: boolean;
}): Promise<void> {
  await appendOccasionDecisionBestEffort({
    agentId: params.agentId,
    sessionId: params.sessionId,
    runId: params.runId,
    phase: params.phase,
    summary:
      params.phase === "compaction_started"
        ? "Compaction started while the occasion was active."
        : `Compaction finished${params.willRetry ? " and scheduled a retry" : ""}.`,
    compactionTriggered: true,
    compactionCount: params.compactionCount,
  });
}

export async function noteOccasionRetryBestEffort(params: {
  agentId?: string;
  sessionId?: string;
  runId: string;
  retryKind: string;
  summary: string;
}): Promise<void> {
  await appendOccasionDecisionBestEffort({
    agentId: params.agentId,
    sessionId: params.sessionId,
    runId: params.runId,
    phase: "retry_scheduled",
    summary: params.summary,
    retryKind: params.retryKind,
  });
}

export async function readEvolutionActualOccasions(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
}): Promise<ActualOccasion[]> {
  const config = resolveEvolutionConfig(params.cfg, params.agentId);
  if (!config.enabled || !params.agentId) {
    return [];
  }
  return readActualOccasions(resolveEvolutionPaths(params.agentId).actualOccasions);
}

export async function readEvolutionOccasionEvents(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
}): Promise<OccasionEventRecord[]> {
  const config = resolveEvolutionConfig(params.cfg, params.agentId);
  if (!config.enabled || !params.agentId) {
    return [];
  }
  return readOccasionEvents(resolveEvolutionPaths(params.agentId).occasionEvents);
}

export async function readEvolutionRegistryItems(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
}): Promise<EvolutionRegistryItem[]> {
  const config = resolveEvolutionConfig(params.cfg, params.agentId);
  if (!config.enabled || !params.agentId) {
    return [];
  }
  return readRegistryItems(resolveEvolutionPaths(params.agentId).registryItems);
}

export async function promoteEvolutionRegistryItem(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
  id: string;
}): Promise<EvolutionRegistryItem | undefined> {
  if (!params.agentId) {
    return undefined;
  }
  const items = await readRegistryItems(resolveEvolutionPaths(params.agentId).registryItems);
  const index = items.findIndex((item) => item.id === params.id);
  if (index < 0) {
    return undefined;
  }
  const item = {
    ...items[index],
    status: "live" as const,
    ingression: {
      mode: "live" as const,
      summary: "Promoted manually.",
    },
    verification: {
      ...items[index].verification,
      lastVerifiedAt: Date.now(),
    },
    updatedAt: Date.now(),
  };
  items[index] = item;
  const paths = resolveEvolutionPaths(params.agentId);
  await rewriteRegistryItems(paths.registryItems, items);
  await appendJsonl(paths.mutations, {
    timestamp: Date.now(),
    agentId: params.agentId,
    action: "promoted",
    candidateId: item.id,
    score: 0,
    reason: "registry item promoted manually",
  } satisfies EvolutionMutationEvent);
  return item;
}

export async function rollbackEvolutionRegistryItem(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
  id: string;
}): Promise<EvolutionRegistryItem | undefined> {
  if (!params.agentId) {
    return undefined;
  }
  const items = await readRegistryItems(resolveEvolutionPaths(params.agentId).registryItems);
  const index = items.findIndex((item) => item.id === params.id);
  if (index < 0) {
    return undefined;
  }
  const item = {
    ...items[index],
    status: "rolled_back" as const,
    ingression: {
      mode: "rolled_back" as const,
      summary: "Rolled back manually.",
    },
    verification: {
      ...items[index].verification,
      lastVerifiedAt: Date.now(),
    },
    updatedAt: Date.now(),
  };
  items[index] = item;
  const paths = resolveEvolutionPaths(params.agentId);
  await rewriteRegistryItems(paths.registryItems, items);
  await appendJsonl(paths.mutations, {
    timestamp: Date.now(),
    agentId: params.agentId,
    action: "rolled_back",
    candidateId: item.id,
    score: 0,
    reason: "registry item rolled back manually",
  } satisfies EvolutionMutationEvent);
  return item;
}

export async function materializeEvolutionRegistrySkill(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
  id: string;
}): Promise<{ item?: EvolutionRegistryItem; skillPath?: string }> {
  if (!params.cfg || !params.agentId) {
    return {};
  }
  const paths = resolveEvolutionPaths(params.agentId);
  const items = await readRegistryItems(paths.registryItems);
  const source = items.find((item) => item.id === params.id);
  if (!source) {
    return {};
  }
  let item = source;
  if (source.kind !== "skill-artifact") {
    const generatedName = toRegistryName(source.name || source.summary, "generated-skill");
    item = await upsertRegistryItem({
      paths,
      occasion: {
        version: OCCASION_RUNTIME_VERSION,
        id: randomUUID(),
        runId: "manual-materialize",
        agentId: params.agentId,
        sessionId: "manual-materialize",
        lifecycle: "immortalized",
        startedAt: Date.now(),
        updatedAt: Date.now(),
        endedAt: Date.now(),
        subjectiveAim: source.summary,
        prehensions: [],
        propositions: [],
        decisions: [],
        satisfaction: {
          epistemicClaims: [],
          toolOutcomeSummary: [],
          learnedPatterns: [],
          workflowCandidates: [source.summary],
          memoryWrites: [],
          identityDeltas: [],
          mutationRequests: [],
        },
        evaluation: {
          score: 0,
          occasionCount: 0,
          successRate: 0,
          toolErrorRate: 0,
          timeoutRate: 0,
          success: true,
          timedOut: false,
          promptError: false,
        },
      },
      kind: "skill-artifact",
      name: generatedName,
      summary: `Generated skill wrapper for workflow: ${source.summary}`,
      artifactExt: "md",
      artifactContent: buildGeneratedSkillMarkdown({
        item: source,
        workflowSummary: source.summary,
      }),
      generatedFromRegistryId: source.id,
      workflowRef: source.id,
    });
  }

  const workspaceDir = resolveAgentWorkspaceDir(params.cfg, params.agentId);
  const skillDir = path.join(workspaceDir, "skills", "generated", sanitizeFileToken(item.name));
  const skillPath = path.join(skillDir, "SKILL.md");
  await fs.mkdir(skillDir, { recursive: true });
  const registryMarkdown = await fs.readFile(item.artifactPath, "utf8");
  await fs.writeFile(skillPath, registryMarkdown, "utf8");
  return { item, skillPath };
}

export async function readEvolutionMutationEvents(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
}): Promise<EvolutionMutationEvent[]> {
  const config = resolveEvolutionConfig(params.cfg, params.agentId);
  if (!config.enabled || !params.agentId) {
    return [];
  }
  return readMutationEvents(resolveEvolutionPaths(params.agentId).mutations);
}
