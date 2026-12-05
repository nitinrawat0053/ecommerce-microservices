import { END, START, StateGraph } from "@langchain/langgraph";
import {
  AgentGraphState,
  type AgentStateType,
  type ToolExecutionRecord,
} from "./state.js";
import { RedisCheckpointSaver } from "./redis-checkpointer.js";
import {
  clarifyNode,
  guidedWorkflowNode,
  intentPlannerNode,
  loadContextNode,
  synthesizeResponseNode,
  toolExecutorNode,
} from "./nodes.js";
import type {
  CartActionResult,
  CartSnapshot,
  PendingConfirmation,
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

function routeAfterPlanner(
  state: AgentStateType
): "clarify" | "guided_workflow" | "execute_tool" | "synthesize" {
  if (state.route === "clarify") return "clarify";
  if (state.route === "general_greeting") return "synthesize";

  const firstTool = state.plannedSteps[0]?.tool;
  if (
    state.route === "guided_workflow" ||
    firstTool === "guided_cancel_order" ||
    firstTool === "guided_return_order" ||
    firstTool === "confirm_pending_action" ||
    firstTool === "decline_pending_action"
  ) {
    return "guided_workflow";
  }

  if (state.plannedSteps.length > 0) {
    return "execute_tool";
  }

  return "synthesize";
}

function routeAfterToolExecution(
  state: AgentStateType
): "execute_tool" | "synthesize" {
  if (state.currentStepIndex < state.plannedSteps.length) {
    return "execute_tool";
  }
  return "synthesize";
}

const checkpointer = new RedisCheckpointSaver();

const workflow = new StateGraph(AgentGraphState)
  .addNode("load_context", loadContextNode)
  .addNode("intent_planner", intentPlannerNode)
  .addNode("clarify", clarifyNode)
  .addNode("guided_workflow", guidedWorkflowNode)
  .addNode("execute_tool", toolExecutorNode)
  .addNode("synthesize", synthesizeResponseNode)
  .addEdge(START, "load_context")
  .addEdge("load_context", "intent_planner")
  .addConditionalEdges("intent_planner", routeAfterPlanner, {
    clarify: "clarify",
    guided_workflow: "guided_workflow",
    execute_tool: "execute_tool",
    synthesize: "synthesize",
  })
  .addConditionalEdges("execute_tool", routeAfterToolExecution, {
    execute_tool: "execute_tool",
    synthesize: "synthesize",
  })
  .addEdge("clarify", END)
  .addEdge("guided_workflow", END)
  .addEdge("synthesize", END);

export const assistantGraph = workflow.compile({ checkpointer });

export interface RunAssistantGraphInput {
  userId: string;
  sessionId: string;
  actionId?: string;
  userMessage: string;
  history: ChatMessage[];
  discoveryContext?: DiscoverySessionContext;
  cartContext?: CartSessionContext;
  pendingConfirmation?: PendingConfirmation | null;
}

export interface RunAssistantGraphOutput {
  reply: string;
  intent?: AssistantIntentType;
  extractedRequirements?: ProductRequirements;
  recommendations?: RecommendedProduct[];
  comparison?: ProductComparison;
  clarifyingQuestions?: string[];
  cart?: CartSnapshot;
  cartAction?: CartActionResult;
  pendingConfirmation: PendingConfirmation | null;
  workflowResult?: WorkflowResult;
  executedTools: string[];
  toolResults: ToolExecutionRecord[];
  discoveryContext?: DiscoverySessionContext;
  cartContext?: CartSessionContext;
}

/**
 * Invoke the compiled LangGraph workflow with per-user + per-session Redis checkpointing.
 */
export async function runAssistantGraph(
  input: RunAssistantGraphInput
): Promise<RunAssistantGraphOutput> {
  const threadId = `${input.userId}:${input.sessionId}`;

  const invokeInput: Record<string, unknown> = {
    userId: input.userId,
    sessionId: input.sessionId,
    actionId: input.actionId,
    userMessage: input.userMessage,
    history: input.history,
  };
  if (input.discoveryContext !== undefined) {
    invokeInput.discoveryContext = input.discoveryContext;
  }
  if (input.cartContext !== undefined) {
    invokeInput.cartContext = input.cartContext;
  }
  if (input.pendingConfirmation !== undefined) {
    invokeInput.pendingConfirmation = input.pendingConfirmation;
  }

  const finalState = await assistantGraph.invoke(
    invokeInput,
    {
      configurable: { thread_id: threadId },
      recursionLimit: 25,
    }
  );

  return {
    reply:
      finalState.finalReply ||
      "I'm your ShopMicro AI Shopping Assistant. How can I help you today?",
    intent: finalState.responseIntent,
    extractedRequirements: finalState.extractedRequirements,
    recommendations: finalState.recommendations,
    comparison: finalState.comparison,
    clarifyingQuestions: finalState.clarifyingQuestions,
    cart: finalState.cart,
    cartAction: finalState.cartAction,
    pendingConfirmation: finalState.pendingConfirmation ?? null,
    workflowResult: finalState.workflowResult,
    executedTools: finalState.executedTools ?? [],
    toolResults: finalState.toolResults ?? [],
    discoveryContext: finalState.discoveryContext,
    cartContext: finalState.cartContext,
  };
}
