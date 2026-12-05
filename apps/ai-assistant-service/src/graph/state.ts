import { Annotation } from "@langchain/langgraph";
import type {
  CartActionResult,
  CartSnapshot,
  PendingConfirmation,
  PlannedStep,
  WorkflowResult,
} from "../schemas/agent-workflow.schema.js";
import type {
  AssistantIntentType,
  ProductComparison,
  ProductRequirements,
  RecommendedProduct,
} from "../schemas/product-discovery.schema.js";
import type {
  CartSessionContext,
  ChatMessage,
  DiscoverySessionContext,
} from "../types/assistant.types.js";

export interface ToolExecutionRecord {
  tool: string;
  success: boolean;
  summary: string;
  data?: unknown;
}

export const AgentGraphState = Annotation.Root({
  // Immutable / Turn Inputs
  userId: Annotation<string>(),
  sessionId: Annotation<string>(),
  actionId: Annotation<string | undefined>(),
  userMessage: Annotation<string>(),
  history: Annotation<ChatMessage[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  knownCategories: Annotation<string[]>({
    reducer: (prev, next) => (next === undefined ? prev : next),
    default: () => [],
  }),
  knownBrands: Annotation<string[]>({
    reducer: (prev, next) => (next === undefined ? prev : next),
    default: () => [],
  }),

  // Persistent Conversational Context (synced with Redis ChatSession)
  discoveryContext: Annotation<DiscoverySessionContext | undefined>({
    reducer: (prev, next) => (next === undefined ? prev : next),
    default: () => undefined,
  }),
  cartContext: Annotation<CartSessionContext | undefined>({
    reducer: (prev, next) => (next === undefined ? prev : next),
    default: () => undefined,
  }),
  pendingConfirmation: Annotation<PendingConfirmation | null>({
    reducer: (prev, next) => (next === undefined ? prev : next),
    default: () => null,
  }),

  // Per-Turn Planning & Execution State
  route: Annotation<"tools" | "guided_workflow" | "clarify" | "general_greeting">({
    reducer: (_prev, next) => next,
    default: () => "tools",
  }),
  plannedSteps: Annotation<PlannedStep[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  currentStepIndex: Annotation<number>({
    reducer: (_prev, next) => next,
    default: () => 0,
  }),
  toolResults: Annotation<ToolExecutionRecord[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  executedTools: Annotation<string[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),

  // Structured Turn Outputs
  responseIntent: Annotation<AssistantIntentType | undefined>({
    reducer: (_prev, next) => next,
    default: () => undefined,
  }),
  extractedRequirements: Annotation<ProductRequirements | undefined>({
    reducer: (_prev, next) => next,
    default: () => undefined,
  }),
  recommendations: Annotation<RecommendedProduct[] | undefined>({
    reducer: (_prev, next) => next,
    default: () => undefined,
  }),
  comparison: Annotation<ProductComparison | undefined>({
    reducer: (_prev, next) => next,
    default: () => undefined,
  }),
  cart: Annotation<CartSnapshot | undefined>({
    reducer: (_prev, next) => next,
    default: () => undefined,
  }),
  cartAction: Annotation<CartActionResult | undefined>({
    reducer: (_prev, next) => next,
    default: () => undefined,
  }),
  workflowResult: Annotation<WorkflowResult | undefined>({
    reducer: (_prev, next) => next,
    default: () => undefined,
  }),
  clarifyingQuestions: Annotation<string[] | undefined>({
    reducer: (_prev, next) => next,
    default: () => undefined,
  }),
  finalReply: Annotation<string>({
    reducer: (_prev, next) => next,
    default: () => "",
  }),
});

export type AgentStateType = typeof AgentGraphState.State;
export type AgentUpdateType = typeof AgentGraphState.Update;
