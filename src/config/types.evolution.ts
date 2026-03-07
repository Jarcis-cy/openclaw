import type { ThinkLevel } from "../auto-reply/thinking.js";

export type AgentEvolutionMode = "legacy" | "occasion";

export type AgentEvolutionMutationSurfaceConfig = {
  memory?: boolean;
  prompt?: boolean;
  skills?: boolean;
  config?: boolean;
};

export type AgentEvolutionLearningConfig = {
  maxOccasions?: number;
  minOccasionsBeforeMutation?: number;
  failureStreakThreshold?: number;
  toolErrorThreshold?: number;
  successStreakThreshold?: number;
  cooldownRuns?: number;
  promptContextLimit?: number;
};

export type AgentEvolutionPromotionConfig = {
  mode?: "auto" | "manual";
  minScoreDelta?: number;
  rollbackOnRegression?: boolean;
};

export type AgentEvolutionCompatConfig = {
  edict?: "off" | "soft" | "strong";
};

export type AgentEvolutionConfig = {
  enabled?: boolean;
  mode?: AgentEvolutionMode;
  mutationSurface?: AgentEvolutionMutationSurfaceConfig;
  learning?: AgentEvolutionLearningConfig;
  promotion?: AgentEvolutionPromotionConfig;
  compat?: AgentEvolutionCompatConfig;
};

export type EvolutionToolTrace = {
  toolName: string;
  meta?: string;
  ok: boolean;
  error?: string;
};

export type MutationProposal = {
  id: string;
  type: "prompt_watchout" | "preferred_tools" | "memory_rule" | "config_hint";
  summary: string;
  value: string | string[] | { thinkingDefault?: ThinkLevel };
};

export type LearningSignalSummary = {
  successfulTools: string[];
  toolErrors: string[];
  timeout: boolean;
  memoryRequested: boolean;
  promptError: boolean;
};

export type OccasionRecord = {
  version: 1;
  id: string;
  timestamp: number;
  runId: string;
  agentId: string;
  sessionId: string;
  sessionKey?: string;
  trigger?: string;
  provider?: string;
  model?: string;
  success: boolean;
  durationMs?: number;
  promptPreview?: string;
  assistantPreview?: string;
  error?: string;
  toolTrace: EvolutionToolTrace[];
  learningSignals: LearningSignalSummary;
  mutationCandidates: MutationProposal[];
};

export type EvolutionEvaluation = {
  score: number;
  occasionCount: number;
  successRate: number;
  toolErrorRate: number;
  timeoutRate: number;
};

export type OccasionPrehensionKind = "physical" | "conceptual" | "negative";

export type OccasionSubjectiveForm = {
  source: string;
  certainty: "observed" | "retrieved" | "inferred" | "hypothesized" | "guessed";
  relevance: number;
  recency: number;
  valence: "positive" | "neutral" | "negative";
  reasoningChainRef?: string;
};

export type OccasionPrehension = {
  id: string;
  kind: OccasionPrehensionKind;
  label: string;
  content: string;
  sourceRef?: string;
  subjectiveForm: OccasionSubjectiveForm;
};

export type OccasionProposition = {
  id: string;
  kind: "response" | "tool" | "workflow" | "memory" | "mutation";
  summary: string;
  confidence: number;
  selected: boolean;
  toolName?: string;
};

export type OccasionDecision = {
  id: string;
  phase:
    | "created"
    | "prehending"
    | "concrescing"
    | "tool_selected"
    | "tool_finished"
    | "retry_scheduled"
    | "compaction_started"
    | "compaction_finished"
    | "satisfying"
    | "immortalized"
    | "archived"
    | "cancelled"
    | "timed_out"
    | "failed";
  summary: string;
  rationale?: string;
  selectedPropositionId?: string;
  toolName?: string;
  toolCallId?: string;
  retryKind?: string;
  compactionTriggered?: boolean;
  timestamp: number;
};

export type OccasionEventPhase =
  | "created"
  | "prehending"
  | "concrescing"
  | "tool_selected"
  | "tool_finished"
  | "retry_scheduled"
  | "compaction_started"
  | "compaction_finished"
  | "satisfying"
  | "immortalized"
  | "archived"
  | "timed_out"
  | "failed"
  | "resumed"
  | "mutation_proposed"
  | "mutation_promoted"
  | "mutation_rolled_back";

export type OccasionEventRecord = {
  timestamp: number;
  runId: string;
  agentId: string;
  occasionId: string;
  phase: OccasionEventPhase;
  decisionId?: string;
  toolCallId?: string;
  toolName?: string;
  compactionCount?: number;
  retryReason?: string;
  resumeFromOccasionId?: string;
  summary: string;
};

export type SatisfactionArtifact = {
  finalResponse?: string;
  epistemicClaims: string[];
  toolOutcomeSummary: string[];
  learnedPatterns: string[];
  workflowCandidates: string[];
  memoryWrites: string[];
  identityDeltas: string[];
  mutationRequests: MutationProposal[];
};

export type OccasionEvaluation = EvolutionEvaluation & {
  success: boolean;
  timedOut: boolean;
  promptError: boolean;
  durationMs?: number;
  error?: string;
};

export type OccasionSuspension = {
  status: "none" | "resumable";
  reason?: string;
  resumePrompt?: string;
};

export type ActualOccasion = {
  version: 1;
  id: string;
  runId: string;
  agentId: string;
  sessionId: string;
  sessionKey?: string;
  trigger?: string;
  provider?: string;
  model?: string;
  lifecycle:
    | "created"
    | "prehending"
    | "concrescing"
    | "satisfying"
    | "immortalized"
    | "archived"
    | "cancelled"
    | "timed_out"
    | "failed";
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  promptPreview?: string;
  assistantPreview?: string;
  subjectiveAim?: string;
  prehensions: OccasionPrehension[];
  propositions: OccasionProposition[];
  decisions: OccasionDecision[];
  satisfaction?: SatisfactionArtifact;
  evaluation?: OccasionEvaluation;
  suspension?: OccasionSuspension;
};

export type OccasionWorkInProgress = {
  version: 1;
  occasionId: string;
  runId: string;
  agentId: string;
  sessionId: string;
  sessionKey?: string;
  trigger?: string;
  provider?: string;
  model?: string;
  startedAt: number;
  updatedAt: number;
  promptPreview?: string;
  subjectiveAim?: string;
  prehensions: OccasionPrehension[];
  propositions: OccasionProposition[];
  decisions: OccasionDecision[];
  lifecycle?: ActualOccasion["lifecycle"];
  resumedFromOccasionId?: string;
};

export type OccasionResumeSnapshot = {
  version: 1;
  occasionId: string;
  agentId: string;
  sessionId: string;
  updatedAt: number;
  subjectiveAim?: string;
  resumePrompt?: string;
  watchouts: string[];
};

export type EvolutionRegistryItemKind = "workflow-template" | "skill-artifact" | "prompt-fragment";

export type EvolutionRegistryVerification = {
  shadowCount: number;
  successfulReuseCount: number;
  failureCount: number;
  lastVerifiedAt?: number;
};

export type EvolutionRegistryIngression = {
  mode: "shadow" | "live" | "rolled_back";
  summary: string;
};

export type EvolutionRegistryItem = {
  version: 1;
  id: string;
  agentId: string;
  kind: EvolutionRegistryItemKind;
  name: string;
  summary: string;
  artifactPath: string;
  sourceOccasionIds: string[];
  status: "shadow" | "live" | "rolled_back";
  verification: EvolutionRegistryVerification;
  ingression: EvolutionRegistryIngression;
  generatedFromRegistryId?: string;
  workflowRef?: string;
  updatedAt: number;
};

export type EvolutionLiveState = {
  version: 1;
  id: string;
  updatedAt: number;
  promotedAt: number;
  basedOnOccasionIds: string[];
  totalOccasionCount?: number;
  evaluation: EvolutionEvaluation;
  promptPolicy: {
    watchouts: string[];
    preferredTools: string[];
    memoryRules: string[];
    executionMode?: "balanced" | "lean";
  };
  definingCharacteristics?: string[];
  configPolicy?: {
    thinkingDefault?: ThinkLevel;
  };
  proposals: MutationProposal[];
  compat?: AgentEvolutionCompatConfig;
};

export type EvolutionMutationEvent = {
  timestamp: number;
  agentId: string;
  action: "candidate_written" | "promoted" | "rolled_back";
  candidateId: string;
  score: number;
  previousId?: string;
  reason: string;
};
