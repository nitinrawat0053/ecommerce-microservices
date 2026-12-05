import { logger } from "@packages/logger";
import type {
  AgentStateType,
  AgentUpdateType,
  ToolExecutionRecord,
} from "./state.js";
import { planAgentTurn, planAgentTurnFallback } from "./planner.js";
import type {
  AgentPlan,
  CartActionResult,
  CartSnapshot,
  PlannedStep,
  WorkflowResult,
} from "../schemas/agent-workflow.schema.js";
import type {
  AssistantIntentType,
  ProductComparison,
  ProductRequirements,
  RecommendedProduct,
} from "../schemas/product-discovery.schema.js";
import {
  extractProductRequirements,
  extractRequirementsFallback,
  isSpecFallbackConsent,
  isSpecFallbackDecline,
  mergeFollowUpRequirements,
} from "../services/requirement-extractor.service.js";
import {
  buildProductComparison,
  discoverAndRankProducts,
  formatDiscoveryFallbackReply,
  formatMissingSpecificationReply,
  getClarifyingQuestions,
  resolveComparisonProducts,
  toRecommendedProduct,
} from "../services/recommendation.service.js";
import {
  fetchBrands,
  fetchCategories,
  fetchProductsFromCatalog,
  type CatalogProduct,
} from "../tools/product.tool.js";
import { getOrderById, getUserOrders } from "../tools/order.tool.js";
import { getOrderPayment, getUserPayments } from "../tools/payment.tool.js";
import { getUserSupportContext } from "../tools/user.tool.js";
import { lookupFaq } from "../tools/faq.tool.js";
import {
  addItemToCart,
  getCartSummary,
  removeItemFromCart,
  updateCartItemQuantity,
} from "../tools/cart.tool.js";
import {
  executeConfirmedCancelOrder,
  executeConfirmedReturnWorkflow,
  prepareCancelOrderWorkflow,
  prepareReturnOrderWorkflow,
} from "../tools/workflow.tool.js";
import {
  callLlm,
  generateAgentSynthesisReply,
  generateGroundedComparisonReply,
  generateGroundedDiscoveryReply,
} from "../services/llm.service.js";

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`Operation timed out after ${ms / 1000} seconds`)),
        ms
      )
    ),
  ]);
}

function cleanProductRefName(raw: string): string {
  return raw
    .replace(/^(the|my|this|that|a|an)\s+/i, "")
    .replace(/\s+(item|product|one)$/i, "")
    .trim();
}

function isPronounRef(ref?: string): boolean {
  if (!ref) return true;
  const norm = ref.trim().toLowerCase();
  return /^(it|that|this|that one|this one|the one|the item|the product|same)$/i.test(
    norm
  );
}

function extractRefOrdinal(ref?: string): number | undefined {
  if (!ref) return undefined;
  const lower = ref.toLowerCase();
  if (/\b(first|1st|#1|1)\b/.test(lower)) return 1;
  if (/\b(second|2nd|#2|2)\b/.test(lower)) return 2;
  if (/\b(third|3rd|#3|3)\b/.test(lower)) return 3;
  if (/\b(fourth|4th|#4|4)\b/.test(lower)) return 4;
  return undefined;
}

function findBestCatalogProduct(
  query: string,
  catalog: CatalogProduct[]
): CatalogProduct | undefined {
  const clean = cleanProductRefName(query).toLowerCase();
  if (!clean) return undefined;

  // 1. Exact or substring match
  const exact = catalog.find((p) => p.name.toLowerCase() === clean);
  if (exact) return exact;

  const substringMatches = catalog.filter(
    (p) =>
      p.name.toLowerCase().includes(clean) ||
      clean.includes(p.name.toLowerCase())
  );
  if (substringMatches.length > 0) {
    // Prefer in-stock match
    return (
      substringMatches.find((p) => p.stock > 0) ?? substringMatches[0]
    );
  }

  // 2. Token overlap scoring
  const tokens = clean
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !/^(the|for|with|and|from|to|cart)$/.test(t));
  if (tokens.length === 0) return undefined;

  let bestProduct: CatalogProduct | undefined;
  let bestScore = 0;

  for (const product of catalog) {
    const hay = `${product.name} ${product.brand ?? ""} ${product.category} ${product.description}`.toLowerCase();
    let score = 0;
    for (const tok of tokens) {
      if (product.name.toLowerCase().includes(tok)) score += 3;
      else if (hay.includes(tok)) score += 1;
    }
    if (product.stock > 0) score += 0.5;
    if (score > bestScore && score >= 2) {
      bestScore = score;
      bestProduct = product;
    }
  }

  return bestProduct;
}

async function resolveProductForCartAdd(
  step: PlannedStep,
  state: AgentStateType
): Promise<{
  product?: RecommendedProduct;
  reason?: string;
}> {
  const ref = step.productRef?.trim();
  const candidates =
    state.recommendations?.length
      ? state.recommendations
      : state.discoveryContext?.lastRecommendedProducts ?? [];
  const compared = state.discoveryContext?.lastComparison?.products ?? [];

  // 1. Explicit 24-char catalog ID
  if (ref && /^[0-9a-fA-F]{24}$/.test(ref)) {
    const fromPrev = candidates.find((p) => p.id === ref);
    if (fromPrev) return { product: fromPrev };
    const catRes = await fetchProductsFromCatalog({ limit: 100 });
    const match = catRes.data?.find((p) => p._id === ref);
    if (match) return { product: toRecommendedProduct(match) };
  }

  // 2. Price superlative reference ("cheapest", "cheaper one", "most expensive")
  if (ref && /\b(cheapest|cheaper|lowest|affordable|budget)\b/i.test(ref)) {
    const pool =
      !state.recommendations?.length && compared.length >= 2
        ? compared
        : candidates;
    if (pool.length > 0) {
      const inStockPool = pool.filter((p) => p.stock > 0);
      const effectivePool = inStockPool.length > 0 ? inStockPool : pool;
      const cheapest = [...effectivePool].sort((a, b) => a.price - b.price)[0];
      return { product: cheapest };
    }
  }

  if (ref && /\b(expensive|priciest|highest|best|top)\b/i.test(ref)) {
    const pool =
      !state.recommendations?.length && compared.length >= 2
        ? compared
        : candidates;
    if (pool.length > 0) {
      const inStockPool = pool.filter((p) => p.stock > 0);
      const effectivePool = inStockPool.length > 0 ? inStockPool : pool;
      const picked = /\b(best|top)\b/i.test(ref)
        ? effectivePool[0]
        : [...effectivePool].sort((a, b) => b.price - a.price)[0];
      return { product: picked };
    }
  }

  // 3. Explicit ordinal index (step.productIndex or ordinal words in productRef)
  const ordIndex = step.productIndex ?? extractRefOrdinal(ref);
  if (ordIndex !== undefined && candidates.length > 0) {
    if (ordIndex >= 1 && ordIndex <= candidates.length) {
      return { product: candidates[ordIndex - 1] };
    }
    return {
      reason: `Only ${candidates.length} product recommendation(s) were shown. Please choose a number between 1 and ${candidates.length}.`,
    };
  }

  // 4. Contextual pronoun ("that one", "it", "this one")
  if (isPronounRef(ref)) {
    if (candidates.length === 1) {
      return { product: candidates[0] };
    }
    if (candidates.length > 1) {
      const topInStock = candidates.find((p) => p.stock > 0) ?? candidates[0];
      return { product: topInStock };
    }
    if (compared.length > 0) {
      const topInStock = compared.find((p) => p.stock > 0) ?? compared[0];
      return { product: topInStock };
    }
    return {
      reason:
        "Could you tell me which product you'd like to add to your cart? You can search for a product first or share its name.",
    };
  }

  // 5. Named product match in session recommendations first, then full real catalog
  if (ref) {
    const clean = cleanProductRefName(ref).toLowerCase();
    const fromCandidates = candidates.find(
      (p) =>
        p.name.toLowerCase().includes(clean) ||
        clean.includes(p.name.toLowerCase())
    );
    if (fromCandidates) return { product: fromCandidates };

    const catRes = await fetchProductsFromCatalog({ limit: 100 });
    if (catRes.success && catRes.data) {
      const match = findBestCatalogProduct(ref, catRes.data);
      if (match) {
        return { product: toRecommendedProduct(match) };
      }
    }

    return {
      reason: `I couldn't find an exact product matching **"${clean}"** in the ShopMicro catalog.`,
    };
  }

  return {
    reason: "Please tell me which product you would like to add to your cart.",
  };
}

function resolveItemInCart(
  step: PlannedStep,
  state: AgentStateType,
  cart: CartSnapshot
): {
  productId?: string;
  productName?: string;
  reason?: string;
} {
  if (cart.items.length === 0) {
    return { reason: "Your cart is currently empty." };
  }

  const ref = step.productRef?.trim();

  // 1. Explicit 24-char ObjectId
  if (ref && /^[0-9a-fA-F]{24}$/.test(ref)) {
    const exact = cart.items.find((i) => i.productId === ref);
    if (exact) return { productId: exact.productId, productName: exact.name };
  }

  // 2. Ordinal index against current cart items
  const ordIdx = step.productIndex ?? extractRefOrdinal(ref);
  if (ordIdx !== undefined) {
    if (ordIdx >= 1 && ordIdx <= cart.items.length) {
      const item = cart.items[ordIdx - 1];
      return { productId: item.productId, productName: item.name };
    }
    return {
      reason: `You currently have ${cart.items.length} item(s) in your cart.`,
    };
  }

  // 3. Explicit product name inside cart
  if (ref && !isPronounRef(ref)) {
    const clean = cleanProductRefName(ref).toLowerCase();
    const matched = cart.items.find(
      (i) =>
        i.name.toLowerCase().includes(clean) ||
        clean.includes(i.name.toLowerCase())
    );
    if (matched) return { productId: matched.productId, productName: matched.name };

    const tokens = clean.split(/\s+/).filter((t) => t.length >= 2);
    if (tokens.length > 0) {
      const tokenMatch = cart.items.find((i) =>
        tokens.every((t) => i.name.toLowerCase().includes(t))
      );
      if (tokenMatch) {
        return { productId: tokenMatch.productId, productName: tokenMatch.name };
      }
    }

    return {
      reason: `I couldn't find **"${clean}"** in your cart. Your cart currently has: ${cart.items
        .map((i) => `**${i.name}** (qty ${i.quantity})`)
        .join(", ")}.`,
    };
  }

  // 4. Contextual pronoun ("it", "that", "this") -> cartContext.lastTargetProductId
  const lastTargetId = state.cartContext?.lastTargetProductId;
  if (lastTargetId) {
    const targetItem = cart.items.find((i) => i.productId === lastTargetId);
    if (targetItem) {
      return { productId: targetItem.productId, productName: targetItem.name };
    }
  }

  // 5. Unambiguous single-item cart fallback
  if (cart.items.length === 1) {
    return {
      productId: cart.items[0].productId,
      productName: cart.items[0].name,
    };
  }

  return {
    reason: `You have multiple items in your cart (${cart.items
      .map((i, idx) => `${idx + 1}. **${i.name}** (qty ${i.quantity})`)
      .join(", ")}). Which one would you like to modify?`,
  };
}

// ─── Fallback Response Formatters ─────────────────────────────────────────────

function formatComparisonFallbackReply(comparison: ProductComparison): string {
  const names = comparison.products.map((p) => `**${p.name}**`).join(" vs ");
  const highlights =
    comparison.highlights.length > 0
      ? `\n\n${comparison.highlights.join("\n")}`
      : "";
  return `Here is a side-by-side comparison of ${names} based on live ShopMicro catalog data:${highlights}`;
}

function buildDeterministicToolReply(state: AgentStateType): string {
  const parts: string[] = [];

  if (state.recommendations && state.recommendations.length > 0) {
    const topLines = state.recommendations
      .slice(0, 4)
      .map(
        (p, idx) =>
          `${idx + 1}. **${p.name}** — **₹${p.price.toLocaleString("en-IN")}** (${
            p.stock > 0 ? `${p.stock} in stock` : "Out of stock"
          })`
      );
    parts.push(`Here are matching options from the catalog:\n${topLines.join("\n")}`);
  } else if (state.extractedRequirements && state.executedTools.includes("discover_products")) {
    parts.push(
      formatDiscoveryFallbackReply({
        requirements: state.extractedRequirements,
        recommendations: [],
        nearBudgetAlternatives: [],
        usedCrossCategoryBrandFallback: false,
      })
    );
  }

  if (state.comparison) {
    parts.push(formatComparisonFallbackReply(state.comparison));
  }

  if (state.cartAction) {
    parts.push(state.cartAction.message);
    if (state.cart && state.cartAction.action !== "get") {
      if (state.cart.items.length === 0) {
        parts.push("Your cart is now empty.");
      } else {
        parts.push(
          `Your cart now has **${state.cart.itemCount}** item${
            state.cart.itemCount === 1 ? "" : "s"
          } totaling **₹${state.cart.totalAmount.toLocaleString("en-IN")}**.`
        );
      }
    }
  } else if (state.cart && state.executedTools.includes("get_cart")) {
    if (state.cart.items.length === 0) {
      parts.push("Your shopping cart is currently empty.");
    } else {
      const lines = state.cart.items.map(
        (i, idx) =>
          `${idx + 1}. **${i.name}** × ${i.quantity} — **₹${i.lineTotal.toLocaleString("en-IN")}**`
      );
      parts.push(
        `Here is your shopping cart (**${state.cart.itemCount}** item${
          state.cart.itemCount === 1 ? "" : "s"
        }, Total: **₹${state.cart.totalAmount.toLocaleString("en-IN")}**):\n${lines.join("\n")}`
      );
    }
  }

  for (const rec of state.toolResults) {
    if (rec.tool === "lookup_orders") {
      if (!rec.success) {
        parts.push(rec.summary);
      } else if (Array.isArray(rec.data)) {
        const orders = rec.data as any[];
        if (orders.length === 0) {
          parts.push("You don't have any orders on your account yet.");
        } else {
          const lines = orders.map(
            (o) =>
              `• Order **${o.shortId}** (${o.productName ?? "Item"} × ${o.quantity}) — Status: **${o.status}**, Payment: **${o.paymentStatus ?? "N/A"}**, Total: **₹${Number(o.totalAmount ?? 0).toLocaleString("en-IN")}**`
          );
          parts.push(`Your recent orders:\n${lines.join("\n")}`);
        }
      } else if (rec.data) {
        const o = rec.data as any;
        parts.push(
          `Order **${o.shortId}** (${o.productName ?? "Item"} × ${o.quantity}): Status is **${o.status}**, Payment is **${o.paymentStatus ?? "N/A"}**, Total is **₹${Number(o.totalAmount ?? 0).toLocaleString("en-IN")}**.${
            o.eligibility?.cancellationReason ? ` ${o.eligibility.cancellationReason}` : ""
          }`
        );
      }
    }

    if (rec.tool === "lookup_payments") {
      if (!rec.success) {
        parts.push(rec.summary);
      } else if (Array.isArray(rec.data)) {
        const payments = rec.data as any[];
        if (payments.length === 0) {
          parts.push("You don't have any recorded payment transactions yet.");
        } else {
          const lines = payments
            .slice(0, 5)
            .map(
              (p) =>
                `• Order **${p.shortOrderId}** — **${p.status}** via **${p.paymentMethod}** (₹${Number(p.amount ?? 0).toLocaleString("en-IN")})${p.failureReason ? ` · Reason: ${p.failureReason}` : ""}`
            );
          parts.push(`Your payment transactions:\n${lines.join("\n")}`);
        }
      } else if (rec.data) {
        const p = rec.data as any;
        parts.push(
          `Payment for order **${p.shortOrderId}**: **${p.status}** via **${p.paymentMethod}** for **₹${Number(p.amount ?? 0).toLocaleString("en-IN")}**.${
            p.failureReason ? ` Failure reason: ${p.failureReason}.` : ""
          }`
        );
      }
    }

    if (rec.tool === "lookup_account") {
      parts.push(rec.summary);
    }

    if (rec.tool === "lookup_faq" && Array.isArray(rec.data)) {
      const faqs = (rec.data as Array<{ answer: string }>).slice(0, 2);
      if (faqs.length > 0) {
        parts.push(faqs.map((f) => f.answer).join("\n\n"));
      }
    }
  }

  if (state.workflowResult) {
    parts.push(state.workflowResult.message);
  }

  if (parts.length > 0) {
    return parts.join("\n\n");
  }

  return (
    "I'm your ShopMicro AI Shopping & Support Assistant! I can help you **discover and compare products**, **manage your cart**, check **order & payment status**, or assist with **cancellations, returns, and store policies**."
  );
}

// ─── Graph Nodes ──────────────────────────────────────────────────────────────

/**
 * Node 1: Load session/catalog metadata & reset per-turn output channels
 * (vital when using a persistent LangGraph checkpointer across turns).
 */
export async function loadContextNode(
  state: AgentStateType
): Promise<AgentUpdateType> {
  let knownCategories = state.knownCategories;
  let knownBrands = state.knownBrands;

  if (knownCategories.length === 0 || knownBrands.length === 0) {
    const [cats, brands] = await Promise.all([
      fetchCategories().catch(() => []),
      fetchBrands().catch(() => []),
    ]);
    knownCategories = cats;
    knownBrands = brands;
  }

  return {
    knownCategories,
    knownBrands,
    route: "tools",
    plannedSteps: [],
    currentStepIndex: 0,
    toolResults: [],
    executedTools: [],
    responseIntent: undefined,
    extractedRequirements: undefined,
    recommendations: undefined,
    comparison: undefined,
    cart: undefined,
    cartAction: undefined,
    workflowResult: undefined,
    clarifyingQuestions: undefined,
    finalReply: "",
  };
}

/**
 * Node 2: Dynamic LLM + heuristic planner that classifies the customer's turn,
 * breaks multi-intent prompts into ordered tool steps, and picks the graph route.
 */
export async function intentPlannerNode(
  state: AgentStateType
): Promise<AgentUpdateType> {
  let plan: AgentPlan;
  try {
    plan = await withTimeout(
      planAgentTurn({
        message: state.userMessage,
        pendingConfirmation: state.pendingConfirmation,
        discoveryContext: state.discoveryContext,
        cartContext: state.cartContext,
        knownCategories: state.knownCategories,
        knownBrands: state.knownBrands,
      }),
      7000
    );
  } catch (err: any) {
    logger.error(
      `[ai-assistant] Planner timeout/error, using deterministic fallback: ${err?.message ?? err}`
    );
    plan = planAgentTurnFallback({
      message: state.userMessage,
      pendingConfirmation: state.pendingConfirmation,
      discoveryContext: state.discoveryContext,
      cartContext: state.cartContext,
    });
  }

  // Guard against LLM planner mistakenly discarding active discovery context
  // on a contextual follow-up (e.g. routing "It should have 8GB RAM." or "Yes" to clarify).
  if (
    (state.discoveryContext?.lastRequirements ||
      state.discoveryContext?.pendingSpecFallback) &&
    (plan.route === "clarify" ||
      plan.route === "general_greeting" ||
      (plan.route === "tools" && plan.steps.length === 0))
  ) {
    const fallbackPlan = planAgentTurnFallback({
      message: state.userMessage,
      pendingConfirmation: state.pendingConfirmation,
      discoveryContext: state.discoveryContext,
      cartContext: state.cartContext,
    });
    if (fallbackPlan.route === "tools" && fallbackPlan.steps.length > 0) {
      plan = fallbackPlan;
    }
  }

  return {
    route: plan.route,
    plannedSteps: plan.steps,
    currentStepIndex: 0,
    clarifyingQuestions:
      plan.clarifyingQuestions.length > 0 ? plan.clarifyingQuestions : undefined,
  };
}

/**
 * Node 3: Clarification handler when critical requirements are missing.
 */
export async function clarifyNode(
  state: AgentStateType
): Promise<AgentUpdateType> {
  const questions =
    state.clarifyingQuestions && state.clarifyingQuestions.length > 0
      ? state.clarifyingQuestions
      : [
          "What product or category are you looking for (e.g., phone, laptop, headphones, fashion)?",
          "Do you have a target budget range in ₹ or a preferred brand?",
        ];

  const finalReply =
    `I'd be happy to help you find the right option! Could you share a bit more detail?\n\n` +
    questions.map((q) => `• ${q}`).join("\n");

  return {
    responseIntent: "clarification_needed",
    clarifyingQuestions: questions,
    finalReply,
  };
}

async function runWorkflowStep(
  step: PlannedStep,
  state: AgentStateType
): Promise<AgentUpdateType> {
  const executed = [...state.executedTools];

  if (step.tool === "confirm_pending_action") {
    if (!state.pendingConfirmation) {
      return {
        responseIntent: "customer_support",
        finalReply:
          "There isn't an active cancellation or return request waiting for confirmation right now. Let me know the order ID if you'd like to start one.",
      };
    }

    const result: WorkflowResult =
      state.pendingConfirmation.action === "cancel_order"
        ? await executeConfirmedCancelOrder({
            userId: state.userId,
            pending: state.pendingConfirmation,
          })
        : await executeConfirmedReturnWorkflow({
            userId: state.userId,
            pending: state.pendingConfirmation,
          });

    executed.push(
      state.pendingConfirmation.action === "cancel_order"
        ? "execute_cancel_order"
        : "execute_return_order"
    );

    return {
      pendingConfirmation: null,
      workflowResult: result,
      executedTools: executed,
      responseIntent: "customer_support",
      finalReply: result.message,
    };
  }

  if (step.tool === "decline_pending_action") {
    const pending = state.pendingConfirmation;
    if (!pending) {
      return {
        pendingConfirmation: null,
        responseIntent: "customer_support",
        finalReply: "No changes were made. How else can I help you today?",
      };
    }

    const result: WorkflowResult = {
      workflow: pending.action,
      status: "cancelled_by_user",
      orderId: pending.orderId,
      shortOrderId: pending.shortOrderId,
      orderStatus: pending.orderStatus,
      message: `No problem — I have cancelled this request and kept order **${pending.shortOrderId}** unchanged.`,
    };
    executed.push("decline_pending_action");

    return {
      pendingConfirmation: null,
      workflowResult: result,
      executedTools: executed,
      responseIntent: "customer_support",
      finalReply: result.message,
    };
  }

  const isCancel = step.tool === "guided_cancel_order";
  const toolName = isCancel ? "guided_cancel_order" : "guided_return_order";
  executed.push(toolName);

  let targetOrderId = step.orderId;

  // If the customer didn't give an order ID, look up their own orders
  if (!targetOrderId) {
    const ordersRes = await getUserOrders(state.userId, 1, 5);
    if (!ordersRes.success || !ordersRes.data) {
      return {
        executedTools: executed,
        responseIntent: "customer_support",
        finalReply:
          ordersRes.error ||
          "I couldn't look up your orders right now. Please visit **My Orders** or try again shortly.",
      };
    }

    const orders = ordersRes.data;
    if (orders.length === 0) {
      return {
        executedTools: executed,
        responseIntent: "customer_support",
        finalReply: "You don't have any orders on your account yet.",
      };
    }

    const wantsLatest = /\b(latest|last|most recent|newest|recent)\b/i.test(
      state.userMessage
    );
    if (orders.length === 1 || wantsLatest) {
      targetOrderId = orders[0].id;
    } else {
      const list = orders
        .slice(0, 3)
        .map((o) => {
          const eligText = isCancel
            ? o.eligibility?.canCancel
              ? "Eligible for cancellation"
              : `Cannot cancel (${o.status})`
            : o.eligibility?.canReturn
              ? "Eligible for return"
              : `Not returnable (${o.status})`;
          return `• **${o.shortId}** (${o.productName ?? "Item"}, ₹${o.totalAmount.toLocaleString("en-IN")}) — **${o.status}** · ${eligText}`;
        })
        .join("\n");

      return {
        pendingConfirmation: null,
        executedTools: executed,
        responseIntent: "customer_support",
        finalReply:
          `Which order would you like to ${isCancel ? "cancel" : "return"}? Here are your recent orders:\n${list}\n\n` +
          `Please share the 8-character order ID (for example, **${orders[0].shortId}**).`,
      };
    }
  }

  const outcome = isCancel
    ? await prepareCancelOrderWorkflow(state.userId, targetOrderId)
    : await prepareReturnOrderWorkflow(state.userId, targetOrderId);

  if (!outcome.ok || !outcome.workflowResult) {
    return {
      pendingConfirmation: null,
      executedTools: executed,
      responseIntent: "customer_support",
      finalReply:
        outcome.error ||
        "I couldn't verify that order for your account. Please double-check the order ID in **My Orders**.",
    };
  }

  return {
    pendingConfirmation: outcome.pendingConfirmation ?? null,
    workflowResult: outcome.workflowResult,
    executedTools: executed,
    responseIntent: "customer_support",
    finalReply: outcome.workflowResult.message,
  };
}

/**
 * Node 4: Guided Workflow node for explicit-confirmation order cancellations and returns.
 * Never executes a destructive order change without prior confirmation.
 */
export async function guidedWorkflowNode(
  state: AgentStateType
): Promise<AgentUpdateType> {
  const step = state.plannedSteps[0];
  if (!step) {
    return {
      responseIntent: "customer_support",
      finalReply:
        "Please share your order ID if you would like to check cancellation or return eligibility.",
    };
  }
  return runWorkflowStep(step, state);
}

/**
 * Node 5: Dynamic Tool Executor node running one step per pass so multi-intent
 * chains (e.g. discover_products -> add_to_cart) share updated context in state.
 */
export async function toolExecutorNode(
  state: AgentStateType
): Promise<AgentUpdateType> {
  const idx = state.currentStepIndex;
  const step = state.plannedSteps[idx];
  if (!step) {
    return { currentStepIndex: state.plannedSteps.length };
  }

  const nextResults: ToolExecutionRecord[] = [...state.toolResults];
  const nextExecuted = [...state.executedTools, step.tool];
  let discoveryContext = state.discoveryContext;
  let cartContext = state.cartContext;
  let responseIntent: AssistantIntentType | undefined = state.responseIntent;
  let extractedRequirements = state.extractedRequirements;
  let recommendations = state.recommendations;
  let comparison = state.comparison;
  let cart = state.cart;
  let cartAction: CartActionResult | undefined = state.cartAction;
  let clarifyingQuestions = state.clarifyingQuestions;
  let nextStepIndex = idx + 1;

  if (
    step.tool === "guided_cancel_order" ||
    step.tool === "guided_return_order" ||
    step.tool === "confirm_pending_action" ||
    step.tool === "decline_pending_action"
  ) {
    const wfUpdate = await runWorkflowStep(step, state);
    return {
      ...wfUpdate,
      currentStepIndex: nextStepIndex,
    };
  }

  if (step.tool === "discover_products") {
    const queryText = step.query || state.userMessage;
    const pendingFallback = discoveryContext?.pendingSpecFallback;

    // 1. Handle negative reply to pending unavailable-spec confirmation
    if (pendingFallback && isSpecFallbackDecline(state.userMessage)) {
      discoveryContext = {
        ...discoveryContext,
        pendingSpecFallback: null,
        updatedAt: Date.now(),
      };
      nextResults.push({
        tool: "discover_products",
        success: true,
        summary: "Customer declined recommendations without requested unavailable specification.",
      });
      return {
        currentStepIndex: state.plannedSteps.length,
        toolResults: nextResults,
        executedTools: nextExecuted,
        discoveryContext,
        cartContext,
        responseIntent: "product_discovery",
        extractedRequirements: pendingFallback.requirements,
        recommendations: [],
        comparison,
        cart,
        cartAction,
        clarifyingQuestions: undefined,
        finalReply:
          "Understood! I've left your filters unchanged. Let me know if you'd like to adjust your budget, explore another brand, or search for a different product.",
      };
    }

    const isConsentReply =
      Boolean(pendingFallback) && isSpecFallbackConsent(state.userMessage);

    const rawExtracted = await withTimeout(
      extractProductRequirements(
        queryText,
        discoveryContext,
        state.knownCategories,
        state.knownBrands
      ),
      10000
    ).catch(() =>
      extractRequirementsFallback(
        queryText,
        discoveryContext,
        state.knownCategories,
        state.knownBrands
      )
    );

    let effectiveExtracted = rawExtracted;
    if (
      (effectiveExtracted.intentType === "clarification_needed" ||
        effectiveExtracted.intentType === "general_greeting") &&
      (discoveryContext?.lastRequirements || pendingFallback)
    ) {
      const rescued = extractRequirementsFallback(
        queryText,
        discoveryContext,
        state.knownCategories,
        state.knownBrands
      );
      if (rescued.intentType === "follow_up_refinement") {
        effectiveExtracted = rescued;
      }
    }

    const normalized: ProductRequirements =
      effectiveExtracted.intentType === "customer_support" ||
      effectiveExtracted.intentType === "general_greeting"
        ? { ...effectiveExtracted, intentType: "product_discovery" }
        : effectiveExtracted;

    const merged = mergeFollowUpRequirements(normalized, discoveryContext);
    extractedRequirements = merged;

    // Reset ignoredSpecifications if user switched to a different product type
    const prevType = discoveryContext?.lastRequirements?.productType;
    const typeChanged =
      Boolean(prevType && merged.productType && prevType !== merged.productType);
    let activeIgnoredSpecs = typeChanged
      ? []
      : [...(discoveryContext?.ignoredSpecifications ?? [])];
    const acknowledgedSpecs: string[] = [];

    if (isConsentReply && pendingFallback) {
      for (const spec of pendingFallback.unavailableSpecs) {
        const lowerSpec = spec.toLowerCase().trim();
        if (!activeIgnoredSpecs.includes(lowerSpec)) {
          activeIgnoredSpecs.push(lowerSpec);
        }
        acknowledgedSpecs.push(spec);
      }
    }

    const questions = getClarifyingQuestions(merged);
    if (questions.length > 0) {
      clarifyingQuestions = questions;
      recommendations = [];
      responseIntent = "clarification_needed";
      nextResults.push({
        tool: "discover_products",
        success: true,
        summary: "Clarifying questions needed before product search.",
      });
      // Stop dependent steps (e.g., add_to_cart) until the user clarifies
      nextStepIndex = state.plannedSteps.length;
    } else {
      const catalogRes = await fetchProductsFromCatalog({ limit: 100 });
      if (!catalogRes.success || !catalogRes.data) {
        nextResults.push({
          tool: "discover_products",
          success: false,
          summary: "Product catalog is temporarily unreachable.",
        });
        recommendations = [];
      } else {
        const catalog = catalogRes.data;
        let discovery = discoverAndRankProducts(merged, catalog, 6, {
          ignoredSpecifications: activeIgnoredSpecs,
        });

        if (
          merged.followUpAction === "cheaper" &&
          discovery.recommendations.length === 0 &&
          (discoveryContext?.lastRecommendedProducts?.length ?? 0) > 0
        ) {
          const prevPrices = discoveryContext!.lastRecommendedProducts!.map(
            (p) => p.price
          );
          const maxShown = Math.max(...prevPrices);
          const minShown = Math.min(...prevPrices);
          if (minShown < maxShown) {
            discovery = discoverAndRankProducts(
              { ...merged, maxPrice: maxShown - 1 },
              catalog,
              6,
              { ignoredSpecifications: activeIgnoredSpecs }
            );
          }
        }

        // ── Unavailable-specification confirmation gate ───────────────────────
        // When a requested spec (e.g., RAM on phones) is not reliably stored
        // in the catalog and the customer hasn't agreed yet:
        // - Explain that the catalog doesn't contain that information.
        // - Ask whether they want recommendations using available information.
        // - Preserve original category, budget, supported requirements AND
        //   previous lastRecommendedProducts (Requirement 8).
        if (discovery.needsUnavailableSpecConfirmation) {
          const unavailableSpecs = discovery.unavailableSpecifications;
          const missingSpecPrompt = formatMissingSpecificationReply({
            unavailableSpecs,
            productType: merged.productType,
            requirements: merged,
            mismatchNotes: discovery.mismatchNotes,
            hasRecommendations: false,
            hasAgreedToProceed: false,
          });

          nextResults.push({
            tool: "discover_products",
            success: true,
            summary:
              "Requested specification unavailable in catalog — awaiting customer confirmation.",
            data: {
              recommendations: [],
              unavailableSpecifications: unavailableSpecs,
            },
          });

          discoveryContext = {
            ...discoveryContext,
            lastRequirements: merged,
            lastRecommendedProducts:
              discoveryContext?.lastRecommendedProducts ?? [],
            pendingSpecFallback: {
              unavailableSpecs,
              explicitMismatchNotes: discovery.mismatchNotes,
              requirements: merged,
              askedAt: Date.now(),
            },
            ignoredSpecifications: activeIgnoredSpecs,
            updatedAt: Date.now(),
          };

          return {
            currentStepIndex: state.plannedSteps.length,
            toolResults: nextResults,
            executedTools: nextExecuted,
            discoveryContext,
            cartContext,
            responseIntent: "clarification_needed",
            extractedRequirements: merged,
            recommendations: [],
            comparison,
            cart,
            cartAction,
            clarifyingQuestions: undefined,
            finalReply: missingSpecPrompt,
          };
        }

        recommendations = discovery.recommendations;
        responseIntent =
          merged.followUpAction !== "none" && !isConsentReply
            ? "follow_up_refinement"
            : "product_discovery";
        discoveryContext = {
          ...discoveryContext,
          lastRequirements: merged,
          lastRecommendedProducts:
            discovery.recommendations.length > 0
              ? discovery.recommendations
              : merged.followUpAction === "cheaper"
                ? discoveryContext?.lastRecommendedProducts
                : [],
          pendingSpecFallback: null,
          ignoredSpecifications: activeIgnoredSpecs,
          updatedAt: Date.now(),
        };

        nextResults.push({
          tool: "discover_products",
          success: true,
          summary: `Found ${discovery.recommendations.length} matching products.`,
          data: {
            recommendations: discovery.recommendations,
            nearBudgetAlternatives: discovery.nearBudgetAlternatives,
            usedCrossCategoryBrandFallback:
              discovery.usedCrossCategoryBrandFallback,
            unavailableSpecifications: discovery.unavailableSpecifications,
            acknowledgedUnavailableSpecifications: acknowledgedSpecs,
          },
        });
      }
    }
  } else if (step.tool === "compare_products") {
    const catalogRes = await fetchProductsFromCatalog({ limit: 100 });
    const catalog = catalogRes.success && catalogRes.data ? catalogRes.data : [];
    const prevRecs =
      recommendations ?? discoveryContext?.lastRecommendedProducts ?? [];

    let indices = step.compareIndices ?? [];
    let names = step.compareNames ?? [];
    if (indices.length === 0 && names.length === 0) {
      const cmpExtracted = extractRequirementsFallback(
        step.query || state.userMessage,
        discoveryContext,
        state.knownCategories,
        state.knownBrands
      );
      if (cmpExtracted.compareTargetIndices.length > 0) {
        indices = cmpExtracted.compareTargetIndices;
      }
      if (cmpExtracted.compareTargetNames.length > 0) {
        names = cmpExtracted.compareTargetNames;
      }
    }
    if (
      indices.length === 0 &&
      names.length === 0 &&
      prevRecs.length >= 2 &&
      /\b(them|these|those|above|shown|first two)\b/i.test(state.userMessage)
    ) {
      indices = prevRecs.length >= 3 && /\b(them|these|those)\b/i.test(state.userMessage)
        ? [1, 2, 3]
        : [1, 2];
    }

    const targets = resolveComparisonProducts({
      indices,
      names,
      lastRecommendedProducts: prevRecs,
      catalog,
    });

    if (targets.length < 2) {
      const q =
        prevRecs.length >= 2
          ? [
              `Which recommended products would you like to compare? For example, say **"Compare the first two"** or name them (e.g., **${prevRecs[0].name} vs ${prevRecs[1].name}**).`,
            ]
          : [
              "Which two or more products would you like to compare? Share the product names or search for a product category first.",
            ];
      clarifyingQuestions = q;
      responseIntent = responseIntent ?? "clarification_needed";
      nextResults.push({
        tool: "compare_products",
        success: false,
        summary: q[0],
      });
    } else {
      comparison = buildProductComparison(targets);
      responseIntent = "product_comparison";
      discoveryContext = {
        ...discoveryContext,
        lastComparison: comparison,
        pendingSpecFallback: null,
        updatedAt: Date.now(),
      };
      nextResults.push({
        tool: "compare_products",
        success: true,
        summary: `Compared ${targets.map((t) => t.name).join(" vs ")}.`,
        data: comparison,
      });
    }
  } else if (step.tool === "get_cart") {
    const cartRes = await getCartSummary(state.userId);
    if (cartRes.success && cartRes.cart) {
      cart = cartRes.cart;
      cartContext = {
        lastCart: cartRes.cart,
        lastTargetProductId:
          cartRes.cart.items.length === 1
            ? cartRes.cart.items[0].productId
            : cartContext?.lastTargetProductId,
        lastTargetProductName:
          cartRes.cart.items.length === 1
            ? cartRes.cart.items[0].name
            : cartContext?.lastTargetProductName,
        updatedAt: Date.now(),
      };
      cartAction = {
        action: "get",
        success: true,
        message: `You have ${cartRes.cart.itemCount} item(s) in your cart.`,
        cart: cartRes.cart,
      };
      nextResults.push({
        tool: "get_cart",
        success: true,
        summary: cartAction.message,
        data: cartRes.cart,
      });
    } else {
      nextResults.push({
        tool: "get_cart",
        success: false,
        summary: cartRes.error || "Unable to retrieve cart.",
      });
    }
    responseIntent = responseIntent ?? "customer_support";
  } else if (step.tool === "add_to_cart") {
    const resolved = await resolveProductForCartAdd(step, state);
    if (!resolved.product) {
      cartAction = {
        action: "add",
        success: false,
        message:
          resolved.reason || "Could not identify which product to add to your cart.",
      };
      nextResults.push({
        tool: "add_to_cart",
        success: false,
        summary: cartAction.message,
      });
    } else {
      const qty = Math.max(1, step.quantity ?? 1);
      const idempotencyKey = state.actionId ? `${state.actionId}:${idx}` : undefined;
      const res = await addItemToCart({
        userId: state.userId,
        productId: resolved.product.id,
        quantity: qty,
        idempotencyKey,
      });
      cartAction = res;
      if (res.cart) {
        cart = res.cart;
      }
      cartContext = {
        lastCart: res.cart ?? cartContext?.lastCart,
        lastTargetProductId: res.productId ?? resolved.product.id,
        lastTargetProductName: res.productName ?? resolved.product.name,
        updatedAt: Date.now(),
      };
      nextResults.push({
        tool: "add_to_cart",
        success: res.success,
        summary: res.message,
        data: res,
      });
    }
    responseIntent = responseIntent ?? "product_discovery";
  } else if (step.tool === "update_cart_quantity") {
    const cartRes = await getCartSummary(state.userId);
    if (!cartRes.success || !cartRes.cart) {
      cartAction = {
        action: "update",
        success: false,
        message: cartRes.error || "Unable to access your cart right now.",
      };
      nextResults.push({
        tool: "update_cart_quantity",
        success: false,
        summary: cartAction.message,
      });
    } else {
      const target = resolveItemInCart(step, state, cartRes.cart);
      if (!target.productId) {
        cart = cartRes.cart;
        cartAction = {
          action: "update",
          success: false,
          message:
            target.reason || "Could not determine which cart item to update.",
          cart: cartRes.cart,
        };
        nextResults.push({
          tool: "update_cart_quantity",
          success: false,
          summary: cartAction.message,
        });
      } else {
        const qty = step.quantity ?? 1;
        const idempotencyKey = state.actionId ? `${state.actionId}:${idx}` : undefined;
        const res = await updateCartItemQuantity({
          userId: state.userId,
          productId: target.productId,
          quantity: qty,
          idempotencyKey,
        });
        cartAction = res;
        if (res.cart) cart = res.cart;
        cartContext = {
          lastCart: res.cart ?? cartContext?.lastCart,
          lastTargetProductId:
            qty === 0 ? undefined : (res.productId ?? target.productId),
          lastTargetProductName:
            qty === 0 ? undefined : (res.productName ?? target.productName),
          updatedAt: Date.now(),
        };
        nextResults.push({
          tool: "update_cart_quantity",
          success: res.success,
          summary: res.message,
          data: res,
        });
      }
    }
    responseIntent = responseIntent ?? "customer_support";
  } else if (step.tool === "remove_from_cart") {
    const cartRes = await getCartSummary(state.userId);
    if (!cartRes.success || !cartRes.cart) {
      cartAction = {
        action: "remove",
        success: false,
        message: cartRes.error || "Unable to access your cart right now.",
      };
      nextResults.push({
        tool: "remove_from_cart",
        success: false,
        summary: cartAction.message,
      });
    } else {
      const target = resolveItemInCart(step, state, cartRes.cart);
      if (!target.productId) {
        cart = cartRes.cart;
        cartAction = {
          action: "remove",
          success: false,
          message:
            target.reason || "Could not determine which item to remove from your cart.",
          cart: cartRes.cart,
        };
        nextResults.push({
          tool: "remove_from_cart",
          success: false,
          summary: cartAction.message,
        });
      } else {
        const idempotencyKey = state.actionId ? `${state.actionId}:${idx}` : undefined;
        const res = await removeItemFromCart({
          userId: state.userId,
          productId: target.productId,
          idempotencyKey,
        });
        cartAction = res;
        if (res.cart) cart = res.cart;
        cartContext = {
          lastCart: res.cart ?? cartContext?.lastCart,
          lastTargetProductId:
            res.cart && res.cart.items.length === 1
              ? res.cart.items[0].productId
              : undefined,
          lastTargetProductName:
            res.cart && res.cart.items.length === 1
              ? res.cart.items[0].name
              : undefined,
          updatedAt: Date.now(),
        };
        nextResults.push({
          tool: "remove_from_cart",
          success: res.success,
          summary: res.message,
          data: res,
        });
      }
    }
    responseIntent = responseIntent ?? "customer_support";
  } else if (step.tool === "lookup_orders") {
    const orderRes = step.orderId
      ? await getOrderById(step.orderId, state.userId)
      : await getUserOrders(state.userId, 1, 5);
    nextResults.push({
      tool: "lookup_orders",
      success: orderRes.success,
      summary: orderRes.success
        ? "Retrieved verified order details."
        : orderRes.error || "Could not retrieve orders.",
      data: orderRes.data,
    });
    responseIntent = responseIntent ?? "customer_support";
  } else if (step.tool === "lookup_payments") {
    const payRes = step.orderId
      ? await getOrderPayment(step.orderId, state.userId)
      : await getUserPayments(state.userId);
    nextResults.push({
      tool: "lookup_payments",
      success: payRes.success,
      summary: payRes.success
        ? "Retrieved verified payment details."
        : payRes.error || "Could not retrieve payments.",
      data: payRes.data,
    });
    responseIntent = responseIntent ?? "customer_support";
  } else if (step.tool === "lookup_account") {
    const acctRes = await getUserSupportContext(state.userId);
    nextResults.push({
      tool: "lookup_account",
      success: acctRes.success,
      summary: acctRes.success && acctRes.data
        ? `Account: ${acctRes.data.name ?? "Customer"} (verified: ${acctRes.data.isVerified}), saved addresses: ${acctRes.data.addresses.length}.`
        : acctRes.error || "Could not retrieve account details.",
      data: acctRes.data,
    });
    responseIntent = responseIntent ?? "customer_support";
  } else if (step.tool === "lookup_faq") {
    const entries = lookupFaq(step.topic || state.userMessage);
    nextResults.push({
      tool: "lookup_faq",
      success: true,
      summary: `Found ${entries.length} ShopMicro policy entries.`,
      data: entries,
    });
    responseIntent = responseIntent ?? "customer_support";
  }

  return {
    currentStepIndex: nextStepIndex,
    toolResults: nextResults,
    executedTools: nextExecuted,
    discoveryContext,
    cartContext,
    responseIntent,
    extractedRequirements,
    recommendations,
    comparison,
    cart,
    cartAction,
    clarifyingQuestions,
  };
}

/**
 * Node 6: Grounded Response Synthesizer summarizing real tool outputs without fabrication.
 */
export async function synthesizeResponseNode(
  state: AgentStateType
): Promise<AgentUpdateType> {
  if (state.finalReply) {
    return {};
  }

  if (state.route === "general_greeting") {
    try {
      const reply = await withTimeout(
        callLlm({
          userId: state.userId,
          history: state.history,
          userMessage: state.userMessage,
        }),
        12000
      );
      return {
        responseIntent: "general_greeting",
        finalReply: reply,
      };
    } catch {
      return {
        responseIntent: "general_greeting",
        finalReply:
          "Hello! I'm your **ShopMicro AI Shopping & Support Assistant**. I can help you **find and compare products**, **add or manage items in your cart**, check **orders and payments**, or assist with **cancellations and returns**. What can I help you with today?",
      };
    }
  }

  if (
    state.clarifyingQuestions &&
    state.clarifyingQuestions.length > 0 &&
    !state.recommendations?.length &&
    !state.cartAction &&
    !state.comparison
  ) {
    return {
      responseIntent: "clarification_needed",
      finalReply:
        `I'd be happy to help! Could you clarify:\n\n` +
        state.clarifyingQuestions.map((q) => `• ${q}`).join("\n"),
    };
  }

  // Pure discovery -> preserve Phase 2 grounded discovery narrative
  if (
    state.executedTools.length === 1 &&
    state.executedTools[0] === "discover_products" &&
    state.extractedRequirements
  ) {
    const discRecord = state.toolResults.find(
      (r) => r.tool === "discover_products" && r.success
    )?.data as
      | {
          recommendations?: RecommendedProduct[];
          nearBudgetAlternatives?: RecommendedProduct[];
          usedCrossCategoryBrandFallback?: boolean;
          unavailableSpecifications?: string[];
          acknowledgedUnavailableSpecifications?: string[];
        }
      | undefined;

    const recs = state.recommendations ?? discRecord?.recommendations ?? [];
    const nearBudget = discRecord?.nearBudgetAlternatives ?? [];
    const usedBrandFallback = Boolean(
      discRecord?.usedCrossCategoryBrandFallback
    );
    const unavailableSpecs = discRecord?.unavailableSpecifications ?? [];
    const acknowledgedSpecs =
      discRecord?.acknowledgedUnavailableSpecifications ?? [];

    if (
      state.extractedRequirements.followUpAction === "cheaper" &&
      recs.length === 0 &&
      (state.discoveryContext?.lastRecommendedProducts?.length ?? 0) > 0
    ) {
      const cheapestShown = state.discoveryContext!.lastRecommendedProducts!.reduce(
        (acc, cur) => (cur.price < acc.price ? cur : acc)
      );
      return {
        recommendations: [cheapestShown],
        finalReply: `**${cheapestShown.name}** at **₹${cheapestShown.price.toLocaleString("en-IN")}** is already the lowest-priced matching option available in our catalog right now. Would you like me to add it to your cart or explore another brand?`,
      };
    }

    try {
      const reply = await withTimeout(
        generateGroundedDiscoveryReply({
          userMessage: state.userMessage,
          requirements: state.extractedRequirements,
          recommendations: recs,
          nearBudgetAlternatives: nearBudget,
          usedCrossCategoryBrandFallback: usedBrandFallback,
          unavailableSpecifications: unavailableSpecs,
          acknowledgedUnavailableSpecifications: acknowledgedSpecs,
        }),
        12000
      );
      return { finalReply: reply };
    } catch (err: any) {
      logger.error(
        `[ai-assistant] Discovery synthesis fallback: ${err?.message ?? err}`
      );
      return {
        finalReply: formatDiscoveryFallbackReply({
          requirements: state.extractedRequirements,
          recommendations: recs,
          nearBudgetAlternatives: nearBudget,
          usedCrossCategoryBrandFallback: usedBrandFallback,
          acknowledgedUnavailableSpecifications: acknowledgedSpecs,
        }),
      };
    }
  }

  // Pure comparison -> preserve Phase 2 grounded comparison narrative
  if (
    state.executedTools.length === 1 &&
    state.executedTools[0] === "compare_products" &&
    state.comparison
  ) {
    try {
      const reply = await withTimeout(
        generateGroundedComparisonReply({
          userMessage: state.userMessage,
          comparison: state.comparison,
        }),
        12000
      );
      return { finalReply: reply };
    } catch (err: any) {
      logger.error(
        `[ai-assistant] Comparison synthesis fallback: ${err?.message ?? err}`
      );
      return {
        finalReply: formatComparisonFallbackReply(state.comparison),
      };
    }
  }

  const isPurePhase1Support =
    state.executedTools.length > 0 &&
    state.executedTools.every((t) =>
      ["lookup_orders", "lookup_payments", "lookup_account", "lookup_faq"].includes(t)
    );

  if (isPurePhase1Support) {
    try {
      const reply = await withTimeout(
        callLlm({
          userId: state.userId,
          history: state.history,
          userMessage: state.userMessage,
        }),
        20000
      );
      return {
        responseIntent: state.responseIntent ?? "customer_support",
        finalReply: reply,
      };
    } catch (err: any) {
      logger.error(
        `[ai-assistant] Phase 1 support synthesis fallback: ${err?.message ?? err}`
      );
      return {
        responseIntent: state.responseIntent ?? "customer_support",
        finalReply: buildDeterministicToolReply(state),
      };
    }
  }

  // Cart, multi-intent, and combined turns -> grounded agent synthesis with deterministic fallback
  try {
    const reply = await withTimeout(
      generateAgentSynthesisReply({
        userMessage: state.userMessage,
        history: state.history,
        toolResults: state.toolResults,
        recommendations: state.recommendations,
        comparison: state.comparison,
        cartAction: state.cartAction,
        cart: state.cart,
      }),
      12000
    );
    return { finalReply: reply };
  } catch (err: any) {
    logger.error(
      `[ai-assistant] Agent synthesis fallback: ${err?.message ?? err}`
    );
    return {
      finalReply: buildDeterministicToolReply(state),
    };
  }
}
