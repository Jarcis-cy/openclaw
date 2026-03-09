import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { OpenClawConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import type {
  AgentEvolutionConfig,
  AgentEvolutionV2Config,
  EvolutionToolTrace,
  EvolutionV2Fingerprint,
  EvolutionV2HeuristicStatus,
  EvolutionV2HeuristicType,
  EvolutionV2RecallCard,
} from "../config/types.evolution.js";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { resolveUserPath } from "../utils.js";
import { log } from "./pi-embedded-runner/logger.js";

const EVOLUTION_V2_SCHEMA_VERSION = 1;

export type ResolvedEvolutionV2Config = {
  enabled: boolean;
  storage: {
    driver: "sqlite";
    path?: string;
  };
  migration: {
    importLegacy: boolean;
  };
  shadowMode: "off" | "all" | "non-taizi";
  promotionThresholds: {
    shadowHits: number;
    successfulReuse: number;
    maxMisleadingHits: number;
    verifyWindowDays: number;
  };
  recall: {
    maxCards: number;
    maxChars: number;
  };
  exclusionTriggers: string[];
  domainExtractors: string[];
  reflection: {
    enabled: boolean;
  };
  heuristicMaterialization: {
    enabled: boolean;
  };
};

type DeepPartial<T> = {
  [Key in keyof T]?: T[Key] extends Array<infer Value>
    ? Array<DeepPartial<Value>>
    : T[Key] extends Record<string, unknown>
      ? DeepPartial<T[Key]>
      : T[Key];
};

type V2OccasionInput = {
  occasionId: string;
  runId: string;
  agentId: string;
  sessionId: string;
  trigger?: string;
  prompt: string;
  assistantPreview?: string;
  success: boolean;
  timedOut?: boolean;
  promptError?: boolean;
  toolTrace: EvolutionToolTrace[];
  createdAt?: number;
};

type HeuristicCandidate = {
  type: EvolutionV2HeuristicType;
  domain: EvolutionV2Fingerprint["domain"];
  title: string;
  summary: string;
  guidance: string[];
  fingerprintKey: string;
  source: string;
};

type StoredHeuristic = {
  id: string;
  type: EvolutionV2HeuristicType;
  status: EvolutionV2HeuristicStatus;
  domain: EvolutionV2Fingerprint["domain"];
  title: string;
  summary: string;
  guidance: string[];
  fingerprintKey: string;
  confidence: number;
  source: string;
  shadowHits: number;
  successfulReuse: number;
  misleadingHits: number;
  sourceCount: number;
  lastMatchedAt: number;
  lastVerifiedAt?: number;
  createdAt: number;
  updatedAt: number;
};

type RecallRow = {
  heuristicId: string;
  status: "suggested" | "used" | "missed_recall" | "late_recall" | "misleading";
};

export type EvolutionV2HeuristicView = StoredHeuristic;

export type EvolutionV2RecallView = {
  id: string;
  runId?: string;
  agentId: string;
  sessionId?: string;
  fingerprintKey?: string;
  heuristicId: string;
  heuristicTitle?: string;
  status: "suggested" | "used" | "missed_recall" | "late_recall" | "misleading";
  reason: string;
  createdAt: number;
};

export type EvolutionV2Summary = {
  heuristicCount: number;
  byStatus: Record<string, number>;
  byType: Record<string, number>;
  recallCount: number;
  recallByStatus: Record<string, number>;
};

const DEFAULT_EVOLUTION_V2_CONFIG: ResolvedEvolutionV2Config = {
  enabled: false,
  storage: {
    driver: "sqlite",
  },
  migration: {
    importLegacy: false,
  },
  shadowMode: "non-taizi",
  promotionThresholds: {
    shadowHits: 3,
    successfulReuse: 2,
    maxMisleadingHits: 0,
    verifyWindowDays: 14,
  },
  recall: {
    maxCards: 3,
    maxChars: 900,
  },
  exclusionTriggers: ["heartbeat", "memory"],
  domainExtractors: ["browser", "messaging", "memory", "workspace"],
  reflection: {
    enabled: true,
  },
  heuristicMaterialization: {
    enabled: false,
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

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

export function resolveEvolutionV2Config(
  cfg: OpenClawConfig | undefined,
  agentId?: string,
): ResolvedEvolutionV2Config {
  const defaults = cfg?.agents?.defaults?.evolution;
  const override = resolveAgentEvolutionOverride(cfg, agentId);
  const merged = mergeDefined(
    DEFAULT_EVOLUTION_V2_CONFIG,
    mergeDefined(defaults?.v2 ?? {}, override?.v2),
  );
  return merged;
}

function resolveEvolutionV2StatePath(agentId: string, cfg: ResolvedEvolutionV2Config): string {
  const configured = cfg.storage.path?.trim();
  if (configured) {
    return resolveUserPath(configured.replaceAll("{agentId}", agentId));
  }
  return path.join(resolveStateDir(), "agents", agentId, "evolution-v2", "state.sqlite");
}

function openDatabase(dbPath: string): DatabaseSync {
  const { DatabaseSync } = requireNodeSqlite();
  return new DatabaseSync(dbPath);
}

function ensureSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS occasions (
      occasion_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      trigger_name TEXT,
      success INTEGER NOT NULL,
      timed_out INTEGER NOT NULL,
      prompt_error INTEGER NOT NULL,
      trivial INTEGER NOT NULL,
      prompt_preview TEXT,
      assistant_preview TEXT,
      fingerprint_key TEXT NOT NULL,
      fingerprint_json TEXT NOT NULL,
      tool_trace_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS case_records (
      case_id TEXT PRIMARY KEY,
      occasion_id TEXT NOT NULL UNIQUE,
      domain TEXT NOT NULL,
      fingerprint_key TEXT NOT NULL,
      summary TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dossiers (
      fingerprint_key TEXT PRIMARY KEY,
      domain TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      case_count INTEGER NOT NULL DEFAULT 0,
      last_case_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS heuristics (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      domain TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      guidance_json TEXT NOT NULL,
      fingerprint_key TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.5,
      source TEXT NOT NULL,
      shadow_hits INTEGER NOT NULL DEFAULT 0,
      successful_reuse INTEGER NOT NULL DEFAULT 0,
      misleading_hits INTEGER NOT NULL DEFAULT 0,
      source_count INTEGER NOT NULL DEFAULT 0,
      last_matched_at INTEGER NOT NULL,
      last_verified_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recalls (
      id TEXT PRIMARY KEY,
      run_id TEXT,
      agent_id TEXT NOT NULL,
      session_id TEXT,
      fingerprint_key TEXT,
      heuristic_id TEXT NOT NULL,
      status TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_heuristics_type_fingerprint
      ON heuristics(type, fingerprint_key);
    CREATE INDEX IF NOT EXISTS idx_heuristics_status_domain
      ON heuristics(status, domain, last_verified_at);
    CREATE INDEX IF NOT EXISTS idx_recalls_run_id ON recalls(run_id);
  `);
  db.prepare(
    `INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)`,
  ).run(String(EVOLUTION_V2_SCHEMA_VERSION));
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function snippet(text: string | undefined, maxChars = 240): string | undefined {
  if (!text) {
    return undefined;
  }
  const compact = normalizeWhitespace(text);
  if (!compact) {
    return undefined;
  }
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 1)}…`;
}

function normalizeToolName(toolName: string): string {
  return toolName.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
}

function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) {
    return fallback;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function hasAny(text: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

function extractFingerprint(params: {
  prompt: string;
  assistantPreview?: string;
  toolTrace?: EvolutionToolTrace[];
}): EvolutionV2Fingerprint {
  const normalizedPrompt = params.prompt.toLowerCase();
  const assistant = params.assistantPreview?.toLowerCase() ?? "";
  const toolNames = uniqueStrings((params.toolTrace ?? []).map((entry) => normalizeToolName(entry.toolName)));
  const haystack = [normalizedPrompt, assistant, toolNames.join(" ")].join(" ");
  const symptoms: string[] = [];
  const riskTags: string[] = [];

  const browserPatterns = [
    /\b403\b/,
    /\bcaptcha\b/,
    /headless/,
    /webdriver/,
    /anti[- ]?bot/,
    /playwright/,
    /puppeteer/,
    /\bweb_fetch\b/,
    /\bbrowser\b/,
    /\bcookie\b/,
    /\blogin\b/,
  ];
  const messagingPatterns = [
    /\bsessions_send\b/,
    /\bmessage\b/,
    /\bsend\b/,
    /通知/,
    /回复/,
    /feishu|slack|telegram|discord/,
  ];
  const memoryPatterns = [/\bremember\b/, /记住/, /记下来/, /memorize/];
  const workspacePatterns = [/\bexec\b/, /\bread\b/, /\bshell\b/, /permission denied/, /文件/];

  let domain: EvolutionV2Fingerprint["domain"] = "general";
  if (hasAny(haystack, memoryPatterns)) {
    domain = "memory";
  } else if (hasAny(haystack, browserPatterns)) {
    domain = "browser";
  } else if (hasAny(haystack, messagingPatterns)) {
    domain = "messaging";
  } else if (hasAny(haystack, workspacePatterns)) {
    domain = "workspace";
  }

  if (/\b403\b/.test(haystack)) {
    symptoms.push("http_403");
  }
  if (/captcha/.test(haystack)) {
    symptoms.push("captcha");
    riskTags.push("anti_bot");
  }
  if (/headless/.test(haystack)) {
    symptoms.push("headless");
    riskTags.push("anti_bot");
  }
  if (/webdriver/.test(haystack)) {
    symptoms.push("webdriver");
    riskTags.push("anti_bot");
  }
  if (/anti[- ]?bot/.test(haystack)) {
    symptoms.push("anti_bot");
    riskTags.push("anti_bot");
  }
  if (hasAny(haystack, memoryPatterns)) {
    symptoms.push("remember_durable");
  }
  if (/permission denied/.test(haystack)) {
    symptoms.push("permission_denied");
  }
  if (/timeout|timed out/.test(haystack)) {
    symptoms.push("timeout");
  }
  if (/sessions_send/.test(haystack) || (domain === "messaging" && /\bsend\b/.test(haystack))) {
    symptoms.push("cross_context_send");
  }
  if (toolNames.includes("web_fetch")) {
    symptoms.push("web_fetch");
  }
  if (toolNames.includes("sessions_send")) {
    symptoms.push("sessions_send");
  }

  const finalSymptoms = uniqueStrings(symptoms);
  const finalRiskTags = uniqueStrings(riskTags);
  const keyParts = [domain, finalSymptoms.sort().join("+") || "general"];
  if (toolNames.length > 0) {
    keyParts.push(toolNames.slice(0, 2).sort().join("+"));
  }
  return {
    domain,
    symptoms: finalSymptoms,
    riskTags: finalRiskTags,
    relatedTools: toolNames,
    summary: [domain, ...finalSymptoms].join(" / "),
    key: keyParts.join("|"),
  };
}

function isTrivialOccasion(
  params: V2OccasionInput,
  cfg: ResolvedEvolutionV2Config,
  fingerprint: EvolutionV2Fingerprint,
): boolean {
  const trigger = params.trigger?.trim().toLowerCase();
  if (trigger && cfg.exclusionTriggers.includes(trigger)) {
    return true;
  }
  const assistantPreview = params.assistantPreview?.trim();
  if (assistantPreview === "HEARTBEAT_OK") {
    return true;
  }
  if (
    params.success &&
    !params.promptError &&
    !params.timedOut &&
    params.toolTrace.length === 0 &&
    !fingerprint.symptoms.includes("remember_durable")
  ) {
    return true;
  }
  return false;
}

function buildCandidateHeuristics(params: {
  fingerprint: EvolutionV2Fingerprint;
  prompt: string;
  toolTrace: EvolutionToolTrace[];
}): HeuristicCandidate[] {
  const candidates: HeuristicCandidate[] = [];
  const toolErrors = new Set(
    params.toolTrace.filter((entry) => !entry.ok).map((entry) => normalizeToolName(entry.toolName)),
  );

  if (
    params.fingerprint.domain === "browser" &&
    params.fingerprint.symptoms.some((value) =>
      ["http_403", "captcha", "headless", "webdriver", "anti_bot"].includes(value),
    )
  ) {
    candidates.push({
      type: "diagnostic",
      domain: "browser",
      title: "Browser anti-bot / 403 guard",
      summary:
        "When browser automation hits 403, captcha, or anti-bot signals, prioritize fingerprint and headed-mode checks before assuming auth or network issues.",
      guidance: [
        "Check headed vs headless behavior first.",
        "Inspect webdriver/headless fingerprints before retrying blind refresh loops.",
        "Only fall back to auth, proxy, or cookie diagnosis after anti-bot checks.",
      ],
      fingerprintKey: "browser|anti_bot_guard",
      source: "browser anti-bot fingerprint",
    });
  }

  if (params.fingerprint.symptoms.includes("remember_durable")) {
    candidates.push({
      type: "workflow",
      domain: "memory",
      title: "Persist explicit durable memory requests",
      summary:
        "When the user explicitly asks to remember durable information, write it to memory instead of relying on transient session context.",
      guidance: [
        "Persist durable facts when the user says remember / 记住 / memorize.",
        "If scope is ambiguous, ask whether it is global, domain-specific, or project-specific.",
      ],
      fingerprintKey: "memory|remember_durable",
      source: "explicit durable memory request",
    });
  }

  if (toolErrors.has("sessions_send") || params.fingerprint.symptoms.includes("cross_context_send")) {
    candidates.push({
      type: "diagnostic",
      domain: "messaging",
      title: "Messaging send preflight",
      summary:
        "Before sending cross-context messages, verify target, permissions, and payload shape instead of retrying the same send path.",
      guidance: [
        "Confirm the target session or channel before calling send.",
        "Validate permissions and payload fields before a retry.",
      ],
      fingerprintKey: "messaging|sessions_send_preflight",
      source: "repeated sessions_send failure pattern",
    });
  }

  if (toolErrors.has("web_fetch")) {
    candidates.push({
      type: "diagnostic",
      domain: params.fingerprint.domain === "browser" ? "browser" : "workspace",
      title: "Web fetch preflight",
      summary:
        "Before retrying fetches, verify URL shape, headers, auth state, and whether the target is blocking automation or scripted traffic.",
      guidance: [
        "Check URL, auth headers, and session state before retrying.",
        "If the target looks protected, treat anti-bot blocking as a first-class hypothesis.",
      ],
      fingerprintKey: "workspace|web_fetch_preflight",
      source: "repeated web_fetch failure pattern",
    });
  }

  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = `${candidate.type}:${candidate.fingerprintKey}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function computeConfidence(params: {
  shadowHits: number;
  successfulReuse: number;
  misleadingHits: number;
}): number {
  const raw =
    0.35 +
    params.shadowHits * 0.08 +
    params.successfulReuse * 0.12 -
    params.misleadingHits * 0.2;
  return Math.max(0.05, Math.min(0.98, Number(raw.toFixed(2))));
}

function isShadowOnlyAgent(cfg: ResolvedEvolutionV2Config, agentId: string): boolean {
  if (cfg.shadowMode === "all") {
    return true;
  }
  if (cfg.shadowMode === "non-taizi" && agentId !== "taizi") {
    return true;
  }
  return false;
}

function deriveNextStatus(params: {
  current?: EvolutionV2HeuristicStatus;
  shadowHits: number;
  successfulReuse: number;
  misleadingHits: number;
  shadowOnlyAgent: boolean;
  cfg: ResolvedEvolutionV2Config;
}): EvolutionV2HeuristicStatus {
  const current = params.current ?? "shadow";
  const eligibleForActive =
    params.shadowHits >= params.cfg.promotionThresholds.shadowHits &&
    params.successfulReuse >= params.cfg.promotionThresholds.successfulReuse &&
    params.misleadingHits <= params.cfg.promotionThresholds.maxMisleadingHits;
  if (current === "deprecated") {
    if (!eligibleForActive) {
      return "deprecated";
    }
    return params.shadowOnlyAgent ? "shadow" : "active";
  }
  if (
    current === "watch" &&
    params.misleadingHits > params.cfg.promotionThresholds.maxMisleadingHits + 1
  ) {
    return "deprecated";
  }
  if (
    current === "active" &&
    params.misleadingHits > params.cfg.promotionThresholds.maxMisleadingHits
  ) {
    return "watch";
  }
  if (eligibleForActive && !params.shadowOnlyAgent) {
    return "active";
  }
  return "shadow";
}

function readHeuristicRow(row: Record<string, unknown>): StoredHeuristic {
  return {
    id: String(row.id),
    type: String(row.type) as EvolutionV2HeuristicType,
    status: String(row.status) as EvolutionV2HeuristicStatus,
    domain: String(row.domain) as EvolutionV2Fingerprint["domain"],
    title: String(row.title),
    summary: String(row.summary),
    guidance: parseJson<string[]>(String(row.guidance_json ?? "[]"), []),
    fingerprintKey: String(row.fingerprint_key),
    confidence: Number(row.confidence ?? 0.5),
    source: String(row.source),
    shadowHits: Number(row.shadow_hits ?? 0),
    successfulReuse: Number(row.successful_reuse ?? 0),
    misleadingHits: Number(row.misleading_hits ?? 0),
    sourceCount: Number(row.source_count ?? 0),
    lastMatchedAt: Number(row.last_matched_at ?? 0),
    lastVerifiedAt:
      row.last_verified_at == null ? undefined : Number(row.last_verified_at),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

function upsertCaseArtifacts(
  db: DatabaseSync,
  occasion: V2OccasionInput,
  fingerprint: EvolutionV2Fingerprint,
  createdAt: number,
): void {
  const summary =
    snippet(occasion.assistantPreview, 180) ??
    snippet(occasion.prompt, 180) ??
    fingerprint.summary;
  db.prepare(
    `INSERT OR IGNORE INTO case_records(case_id, occasion_id, domain, fingerprint_key, summary, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), occasion.occasionId, fingerprint.domain, fingerprint.key, summary, createdAt);

  db.prepare(
    `INSERT INTO dossiers(fingerprint_key, domain, title, summary, case_count, last_case_at)
     VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT(fingerprint_key) DO UPDATE SET
       case_count = dossiers.case_count + 1,
       title = excluded.title,
       summary = excluded.summary,
       last_case_at = excluded.last_case_at`,
  ).run(
    fingerprint.key,
    fingerprint.domain,
    fingerprint.summary,
    summary,
    createdAt,
  );
}

function upsertHeuristic(
  db: DatabaseSync,
  params: {
    occasion: V2OccasionInput;
    candidate: HeuristicCandidate;
    cfg: ResolvedEvolutionV2Config;
    createdAt: number;
  },
): void {
  const row = db
    .prepare(`SELECT * FROM heuristics WHERE type = ? AND fingerprint_key = ?`)
    .get(params.candidate.type, params.candidate.fingerprintKey) as Record<string, unknown> | undefined;
  const existing = row ? readHeuristicRow(row) : undefined;
  const shadowHits = (existing?.shadowHits ?? 0) + 1;
  const successfulReuse = (existing?.successfulReuse ?? 0) + (params.occasion.success ? 1 : 0);
  const misleadingHits = params.occasion.success
    ? Math.max(
        0,
        (existing?.misleadingHits ?? 0) - (existing?.status === "deprecated" ? 1 : 0),
      )
    : (existing?.misleadingHits ?? 0) + 1;
  const sourceCount = (existing?.sourceCount ?? 0) + 1;
  const shadowOnlyAgent = isShadowOnlyAgent(params.cfg, params.occasion.agentId);
  const status = deriveNextStatus({
    current: existing?.status,
    shadowHits,
    successfulReuse,
    misleadingHits,
    shadowOnlyAgent,
    cfg: params.cfg,
  });
  const confidence = computeConfidence({ shadowHits, successfulReuse, misleadingHits });

  if (existing) {
    db.prepare(
      `UPDATE heuristics
       SET status = ?, title = ?, summary = ?, guidance_json = ?, domain = ?, confidence = ?,
           source = ?, shadow_hits = ?, successful_reuse = ?, misleading_hits = ?,
           source_count = ?, last_matched_at = ?, last_verified_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      status,
      params.candidate.title,
      params.candidate.summary,
      JSON.stringify(params.candidate.guidance),
      params.candidate.domain,
      confidence,
      params.candidate.source,
      shadowHits,
      successfulReuse,
      misleadingHits,
      sourceCount,
      params.createdAt,
      params.occasion.success ? params.createdAt : existing.lastVerifiedAt ?? null,
      params.createdAt,
      existing.id,
    );
    return;
  }

  db.prepare(
    `INSERT INTO heuristics(
       id, type, status, domain, title, summary, guidance_json, fingerprint_key,
       confidence, source, shadow_hits, successful_reuse, misleading_hits,
       source_count, last_matched_at, last_verified_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    params.candidate.type,
    status,
    params.candidate.domain,
    params.candidate.title,
    params.candidate.summary,
    JSON.stringify(params.candidate.guidance),
    params.candidate.fingerprintKey,
    confidence,
    params.candidate.source,
    shadowHits,
    successfulReuse,
    misleadingHits,
    sourceCount,
    params.createdAt,
    params.occasion.success ? params.createdAt : null,
    params.createdAt,
    params.createdAt,
  );
}

function scoreHeuristicMatch(
  heuristic: StoredHeuristic,
  fingerprint: EvolutionV2Fingerprint,
): number {
  let score = 0;
  if (heuristic.domain === fingerprint.domain) {
    score += 4;
  }
  if (heuristic.fingerprintKey === fingerprint.key) {
    score += 6;
  }
  const needle = heuristic.fingerprintKey.toLowerCase();
  for (const symptom of fingerprint.symptoms) {
    if (needle.includes(symptom.toLowerCase())) {
      score += 2;
    }
  }
  for (const toolName of fingerprint.relatedTools) {
    if (needle.includes(toolName.toLowerCase())) {
      score += 1;
    }
  }
  return score;
}

function formatRecallContext(
  cards: EvolutionV2RecallCard[],
  cfg: ResolvedEvolutionV2Config,
): string {
  if (cards.length === 0) {
    return "";
  }
  const lines = ["EVOLUTION V2 RECALL:", "Use these recall cards before acting:"];
  for (const card of cards) {
    lines.push(`- [${card.type}] ${card.title}`);
    lines.push(`  Summary: ${card.summary}`);
    lines.push(`  Guidance: ${card.guidance.join(" ")}`);
  }
  const joined = lines.join("\n");
  if (joined.length <= cfg.recall.maxChars) {
    return joined;
  }
  return `${joined.slice(0, cfg.recall.maxChars - 1)}…`;
}

async function importLegacyEvolutionArtifacts(
  db: DatabaseSync,
  cfg: ResolvedEvolutionV2Config,
  agentId: string,
): Promise<void> {
  const imported = db.prepare(`SELECT value FROM meta WHERE key = 'legacy_import_done'`).get() as
    | { value?: string }
    | undefined;
  if (imported?.value === "1" || !cfg.migration.importLegacy) {
    return;
  }
  const legacyPath = path.join(resolveStateDir(), "agents", agentId, "evolution", "actual-occasions.jsonl");
  let raw = "";
  try {
    raw = await fs.readFile(legacyPath, "utf8");
  } catch {
    db.prepare(`INSERT OR REPLACE INTO meta(key, value) VALUES ('legacy_import_done', '1')`).run();
    return;
  }
  const rows = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as {
          id: string;
          runId: string;
          sessionId: string;
          trigger?: string;
          promptPreview?: string;
          assistantPreview?: string;
          evaluation?: { success?: boolean; timedOut?: boolean; promptError?: boolean };
          satisfaction?: { toolOutcomeSummary?: string[] };
          updatedAt?: number;
        };
      } catch {
        return undefined;
      }
    })
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));

  for (const row of rows) {
    const toolTrace = (row.satisfaction?.toolOutcomeSummary ?? []).map((entry) => {
      const [left, right] = entry.split(":");
      const toolName = normalizeToolName(left || "unknown");
      const ok = !/\berror\b|failed|denied|timeout/i.test(right ?? "");
      return {
        toolName,
        ok,
        error: ok ? undefined : snippet(right, 120),
      } satisfies EvolutionToolTrace;
    });
    await recordEvolutionV2Occurrence(
      db,
      cfg,
      {
        occasionId: row.id,
        runId: row.runId,
        agentId,
        sessionId: row.sessionId,
        trigger: row.trigger,
        prompt: row.promptPreview ?? "",
        assistantPreview: row.assistantPreview,
        success: row.evaluation?.success === true,
        timedOut: row.evaluation?.timedOut === true,
        promptError: row.evaluation?.promptError === true,
        toolTrace,
        createdAt: row.updatedAt,
      },
      false,
    );
  }
  db.prepare(`INSERT OR REPLACE INTO meta(key, value) VALUES ('legacy_import_done', '1')`).run();
}

async function withEvolutionV2Db<T>(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
  fn: (db: DatabaseSync, resolvedCfg: ResolvedEvolutionV2Config) => Promise<T> | T;
}): Promise<T | undefined> {
  if (!params.agentId) {
    return undefined;
  }
  const resolvedCfg = resolveEvolutionV2Config(params.cfg, params.agentId);
  if (!resolvedCfg.enabled) {
    return undefined;
  }
  const dbPath = resolveEvolutionV2StatePath(params.agentId, resolvedCfg);
  await fs.mkdir(path.dirname(dbPath), { recursive: true });
  const db = openDatabase(dbPath);
  try {
    ensureSchema(db);
    await importLegacyEvolutionArtifacts(db, resolvedCfg, params.agentId);
    return await params.fn(db, resolvedCfg);
  } finally {
    db.close();
  }
}

async function recordEvolutionV2Occurrence(
  db: DatabaseSync,
  cfg: ResolvedEvolutionV2Config,
  occasion: V2OccasionInput,
  finalizeRecalls: boolean,
): Promise<EvolutionV2Fingerprint> {
  const createdAt = occasion.createdAt ?? Date.now();
  const fingerprint = extractFingerprint({
    prompt: occasion.prompt,
    assistantPreview: occasion.assistantPreview,
    toolTrace: occasion.toolTrace,
  });
  const trivial = isTrivialOccasion(occasion, cfg, fingerprint);

  db.prepare(
    `INSERT OR REPLACE INTO occasions(
       occasion_id, run_id, agent_id, session_id, trigger_name, success, timed_out,
       prompt_error, trivial, prompt_preview, assistant_preview, fingerprint_key,
       fingerprint_json, tool_trace_json, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    occasion.occasionId,
    occasion.runId,
    occasion.agentId,
    occasion.sessionId,
    occasion.trigger ?? null,
    occasion.success ? 1 : 0,
    occasion.timedOut ? 1 : 0,
    occasion.promptError ? 1 : 0,
    trivial ? 1 : 0,
    snippet(occasion.prompt, 240) ?? null,
    snippet(occasion.assistantPreview, 240) ?? null,
    fingerprint.key,
    JSON.stringify(fingerprint),
    JSON.stringify(occasion.toolTrace),
    createdAt,
  );

  if (!trivial) {
    upsertCaseArtifacts(db, occasion, fingerprint, createdAt);
    for (const candidate of buildCandidateHeuristics({
      fingerprint,
      prompt: occasion.prompt,
      toolTrace: occasion.toolTrace,
    })) {
      upsertHeuristic(db, {
        occasion,
        candidate,
        cfg,
        createdAt,
      });
    }
  }

  if (finalizeRecalls) {
    const existingRecalls = db
      .prepare(`SELECT heuristic_id, status FROM recalls WHERE run_id = ?`)
      .all(occasion.runId) as Array<{ heuristic_id: string; status: string }>;
    if (existingRecalls.length > 0) {
      const nextStatus = occasion.success ? "used" : "misleading";
      db.prepare(`UPDATE recalls SET status = ? WHERE run_id = ? AND status = 'suggested'`).run(
        nextStatus,
        occasion.runId,
      );
    } else {
      const active = db
        .prepare(`SELECT * FROM heuristics WHERE status = 'active'`)
        .all()
        .map((row) => readHeuristicRow(row as Record<string, unknown>));
      const best = active
        .map((heuristic) => ({ heuristic, score: scoreHeuristicMatch(heuristic, fingerprint) }))
        .filter((entry) => entry.score > 0)
        .sort((left, right) => right.score - left.score || right.heuristic.successfulReuse - left.heuristic.successfulReuse)[0];
      if (best) {
        db.prepare(
          `INSERT INTO recalls(id, run_id, agent_id, session_id, fingerprint_key, heuristic_id, status, reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'missed_recall', ?, ?)`,
        ).run(
          randomUUID(),
          occasion.runId,
          occasion.agentId,
          occasion.sessionId,
          fingerprint.key,
          best.heuristic.id,
          "Matching active heuristic existed but was not suggested before the run completed.",
          createdAt,
        );
      }
    }
  }

  return fingerprint;
}

export async function recordEvolutionV2RunBestEffort(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
  sessionId: string;
  runId: string;
  trigger?: string;
  prompt: string;
  assistantPreview?: string;
  success: boolean;
  timedOut?: boolean;
  promptError?: boolean;
  toolTrace: EvolutionToolTrace[];
}): Promise<void> {
  try {
    await withEvolutionV2Db({
      cfg: params.cfg,
      agentId: params.agentId,
      fn: async (db, resolvedCfg) => {
        await recordEvolutionV2Occurrence(
          db,
          resolvedCfg,
          {
            occasionId: randomUUID(),
            runId: params.runId,
            agentId: params.agentId || "",
            sessionId: params.sessionId,
            trigger: params.trigger,
            prompt: params.prompt,
            assistantPreview: params.assistantPreview,
            success: params.success,
            timedOut: params.timedOut,
            promptError: params.promptError,
            toolTrace: params.toolTrace,
          },
          true,
        );
      },
    });
  } catch (error) {
    log.warn(`evolution v2 persistence failed: ${String(error)}`);
  }
}

export async function buildEvolutionV2PromptContext(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
  sessionId?: string;
  runId?: string;
  prompt?: string;
}): Promise<string> {
  if (!params.prompt?.trim()) {
    return "";
  }
  const result = await withEvolutionV2Db({
    cfg: params.cfg,
    agentId: params.agentId,
    fn: async (db, resolvedCfg) => {
      if (isShadowOnlyAgent(resolvedCfg, params.agentId || "")) {
        return "";
      }
      const fingerprint = extractFingerprint({ prompt: params.prompt || "" });
      const minVerifiedAt =
        Date.now() - resolvedCfg.promotionThresholds.verifyWindowDays * 24 * 60 * 60 * 1000;
      const candidates = db
        .prepare(
          `SELECT * FROM heuristics
           WHERE status = 'active'
             AND (last_verified_at IS NULL OR last_verified_at >= ?)`,
        )
        .all(minVerifiedAt)
        .map((row) => readHeuristicRow(row as Record<string, unknown>))
        .map((heuristic) => ({ heuristic, score: scoreHeuristicMatch(heuristic, fingerprint) }))
        .filter((entry) => entry.score > 0)
        .sort(
          (left, right) =>
            right.score - left.score ||
            right.heuristic.successfulReuse - left.heuristic.successfulReuse ||
            right.heuristic.confidence - left.heuristic.confidence,
        )
        .slice(0, resolvedCfg.recall.maxCards);
      const cards: EvolutionV2RecallCard[] = candidates.map(({ heuristic }) => ({
        heuristicId: heuristic.id,
        type: heuristic.type,
        title: heuristic.title,
        summary: heuristic.summary,
        guidance: heuristic.guidance,
        confidence: heuristic.confidence,
        source: heuristic.source,
      }));
      if (cards.length === 0) {
        return "";
      }
      if (params.runId) {
        const insert = db.prepare(
          `INSERT INTO recalls(id, run_id, agent_id, session_id, fingerprint_key, heuristic_id, status, reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'suggested', ?, ?)`,
        );
        for (const card of cards) {
          insert.run(
            randomUUID(),
            params.runId,
            params.agentId || "",
            params.sessionId ?? null,
            fingerprint.key,
            card.heuristicId,
            `Suggested before acting on ${fingerprint.summary}.`,
            Date.now(),
          );
        }
      }
      return formatRecallContext(cards, resolvedCfg);
    },
  });
  return result ?? "";
}

export async function readEvolutionV2Heuristics(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
  status?: EvolutionV2HeuristicStatus;
}): Promise<EvolutionV2HeuristicView[]> {
  const result = await withEvolutionV2Db({
    cfg: params.cfg,
    agentId: params.agentId,
    fn: (db) => {
      const rows = params.status
        ? db.prepare(`SELECT * FROM heuristics WHERE status = ? ORDER BY updated_at DESC`).all(params.status)
        : db.prepare(`SELECT * FROM heuristics ORDER BY updated_at DESC`).all();
      return rows.map((row) => readHeuristicRow(row as Record<string, unknown>));
    },
  });
  return result ?? [];
}

export async function readEvolutionV2RecallRows(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
  runId: string;
}): Promise<RecallRow[]> {
  const result = await withEvolutionV2Db({
    cfg: params.cfg,
    agentId: params.agentId,
    fn: (db) =>
      db
        .prepare(`SELECT heuristic_id, status FROM recalls WHERE run_id = ? ORDER BY created_at ASC`)
        .all(params.runId) as RecallRow[],
  });
  return result ?? [];
}

export async function readEvolutionV2HeuristicById(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
  id: string;
}): Promise<EvolutionV2HeuristicView | undefined> {
  const result = await withEvolutionV2Db({
    cfg: params.cfg,
    agentId: params.agentId,
    fn: (db) => {
      const row = db.prepare(`SELECT * FROM heuristics WHERE id = ?`).get(params.id) as
        | Record<string, unknown>
        | undefined;
      return row ? readHeuristicRow(row) : undefined;
    },
  });
  return result;
}

export async function readEvolutionV2Recalls(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
  runId: string;
}): Promise<EvolutionV2RecallView[]> {
  const result = await withEvolutionV2Db({
    cfg: params.cfg,
    agentId: params.agentId,
    fn: (db) =>
      db
        .prepare(
          `SELECT
             recalls.id,
             recalls.run_id,
             recalls.agent_id,
             recalls.session_id,
             recalls.fingerprint_key,
             recalls.heuristic_id,
             heuristics.title AS heuristic_title,
             recalls.status,
             recalls.reason,
             recalls.created_at
           FROM recalls
           LEFT JOIN heuristics ON heuristics.id = recalls.heuristic_id
           WHERE recalls.run_id = ?
           ORDER BY recalls.created_at ASC`,
        )
        .all(params.runId)
        .map((row) => {
          const value = row as Record<string, unknown>;
          return {
            id: String(value.id),
            runId: value.run_id == null ? undefined : String(value.run_id),
            agentId: String(value.agent_id),
            sessionId: value.session_id == null ? undefined : String(value.session_id),
            fingerprintKey:
              value.fingerprint_key == null ? undefined : String(value.fingerprint_key),
            heuristicId: String(value.heuristic_id),
            heuristicTitle:
              value.heuristic_title == null ? undefined : String(value.heuristic_title),
            status: String(value.status) as EvolutionV2RecallView["status"],
            reason: String(value.reason),
            createdAt: Number(value.created_at),
          } satisfies EvolutionV2RecallView;
        }),
  });
  return result ?? [];
}

export async function readEvolutionV2Summary(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
}): Promise<EvolutionV2Summary | undefined> {
  return withEvolutionV2Db({
    cfg: params.cfg,
    agentId: params.agentId,
    fn: (db) => {
      const heuristicRows = db.prepare(`SELECT status, type FROM heuristics`).all() as Array<{
        status: string;
        type: string;
      }>;
      const recallRows = db.prepare(`SELECT status FROM recalls`).all() as Array<{ status: string }>;
      const byStatus: Record<string, number> = {};
      const byType: Record<string, number> = {};
      const recallByStatus: Record<string, number> = {};
      for (const row of heuristicRows) {
        byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
        byType[row.type] = (byType[row.type] ?? 0) + 1;
      }
      for (const row of recallRows) {
        recallByStatus[row.status] = (recallByStatus[row.status] ?? 0) + 1;
      }
      return {
        heuristicCount: heuristicRows.length,
        byStatus,
        byType,
        recallCount: recallRows.length,
        recallByStatus,
      } satisfies EvolutionV2Summary;
    },
  });
}
