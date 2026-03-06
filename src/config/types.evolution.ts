import type { ThinkLevel } from "../auto-reply/thinking.js";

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

export type EvolutionLiveState = {
  version: 1;
  id: string;
  updatedAt: number;
  promotedAt: number;
  basedOnOccasionIds: string[];
  evaluation: EvolutionEvaluation;
  promptPolicy: {
    watchouts: string[];
    preferredTools: string[];
    memoryRules: string[];
    executionMode?: "balanced" | "lean";
  };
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
