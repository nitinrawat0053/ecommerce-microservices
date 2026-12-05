import { logger } from "@packages/logger";
import {
  generateGroundedComparisonReply,
  generateGroundedDiscoveryReply,
} from "./llm.service.js";
import {
  extractProductRequirements,
  isSpecFallbackConsent,
  isSpecFallbackDecline,
  mergeFollowUpRequirements,
} from "./requirement-extractor.service.js";
import {
  buildProductComparison,
  discoverAndRankProducts,
  formatDiscoveryFallbackReply,
  formatMissingSpecificationReply,
  getClarifyingQuestions,
  resolveComparisonProducts,
} from "./recommendation.service.js";
import { getUserOrders, getOrderById } from "../tools/order.tool.js";
import { getUserPayments } from "../tools/payment.tool.js";
import { lookupFaq } from "../tools/faq.tool.js";
import {
  fetchBrands,
  fetchCategories,
  fetchProductsFromCatalog,
} from "../tools/product.tool.js";
import {
  createNewSession,
  loadSession,
  saveSession,
} from "./session-memory.service.js";
import { runAssistantGraph } from "../graph/assistant.graph.js";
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
import type { ChatSession } from "../types/assistant.types.js";

const CHAT_DEDUP_TTL_SECONDS = 120;

async function getRedisClient() {
  const mod = await import("@packages/redis");
  return mod.redisClient;
}

async function getCachedChatResponse(
  key: string
): Promise<AssistantChatOutput | null> {
  try {
    const client = await getRedisClient();
    const raw = await client.get(key);
    return raw ? (JSON.parse(raw) as AssistantChatOutput) : null;
  } catch {
    return null;
  }
}

async function cacheChatResponse(
  key: string,
  output: AssistantChatOutput
): Promise<void> {
  try {
    const client = await getRedisClient();
    await client.setex(key, CHAT_DEDUP_TTL_SECONDS, JSON.stringify(output));
  } catch {
    // non-fatal if Redis is unavailable
  }
}

// ─── Phase 1 Safe Deterministic Fallback ──────────────────────────────────────

export async function buildSafeFallbackReply(
  userId: string,
  message: string
): Promise<string> {
  const lower = message.toLowerCase();
  const orderIdMatch = message.match(/#?([0-9a-f]{6,24})\b/i);

  if (
    /\b(order|orders|track|tracking|cancel|status|delivered|shipped)\b/.test(
      lower
    )
  ) {
    if (orderIdMatch) {
      const orderRes = await getOrderById(orderIdMatch[1], userId);
      if (orderRes.success && orderRes.data) {
        const o = orderRes.data;
        return (
          `Order **${o.shortId}** (${o.productName ?? "Item"} × ${o.quantity}) is currently **${o.status}**.\n` +
          `• **Total:** ₹${o.totalAmount.toLocaleString("en-IN")}\n` +
          `• **Payment:** ${o.paymentStatus ?? "Not recorded"}\n` +
          (o.eligibility
            ? `• **Eligibility:** ${o.eligibility.cancellationReason}`
            : "")
        );
      }
      return (
        orderRes.error ||
        "I could not find that order. Please verify your order ID in **My Orders**."
      );
    }

    const ordersRes = await getUserOrders(userId, 1, 5);
    if (ordersRes.success && ordersRes.data) {
      if (ordersRes.data.length === 0) {
        return "You don't have any orders on your account yet.";
      }
      const summaryLines = ordersRes.data.map(
        (o) =>
          `• **${o.shortId}** — ${o.productName ?? "Item"} (Qty ${o.quantity}, ₹${o.totalAmount.toLocaleString("en-IN")}): **${o.status}**`
      );
      return `Here are your recent orders:\n${summaryLines.join("\n")}\n\nLet me know an order ID if you need payment details or want to start a cancellation/return.`;
    }
  }

  if (/\b(payment|paid|failed|debited|refund)\b/.test(lower)) {
    const payRes = await getUserPayments(userId);
    if (payRes.success && payRes.data) {
      if (payRes.data.length === 0) {
        return "You do not have any recorded payment transactions yet.";
      }
      const lines = payRes.data
        .slice(0, 5)
        .map(
          (p) =>
            `• Order **${p.shortOrderId}** — **${p.status}** via ${p.paymentMethod} (₹${p.amount.toLocaleString("en-IN")})` +
            (p.failureReason ? ` (${p.failureReason})` : "")
        );
      return `Here are your recent payments:\n${lines.join("\n")}`;
    }
  }

  if (
    /\b(return|refund|cancel|shipping|cod|warranty|policy|support|contact)\b/.test(
      lower
    )
  ) {
    const matches = lookupFaq(lower);
    if (matches.length > 0) {
      return matches
        .slice(0, 2)
        .map((m) => m.answer)
        .join("\n\n");
    }
  }

  return (
    "I'm your ShopMicro AI Shopping & Support Assistant! I can help you **discover and compare real products** in our catalog, **manage your cart**, " +
    "and check **order status**, **payment status**, **return & cancellation eligibility**, and **shipping policies**. " +
    "What would you like help with today?"
  );
}

// ─── Phase 2 Discovery & Comparison Helpers (for /discover & /compare endpoints) ─

function formatComparisonFallbackReply(comparison: ProductComparison): string {
  const names = comparison.products.map((p) => `**${p.name}**`).join(" vs ");
  const highlights =
    comparison.highlights.length > 0
      ? `\n\n${comparison.highlights.join("\n")}`
      : "";
  return `Here is a side-by-side comparison of ${names} based on live ShopMicro catalog data:${highlights}`;
}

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

async function runDiscoveryFlow(params: {
  message: string;
  requirements: ProductRequirements;
  session: ChatSession;
}): Promise<{
  reply: string;
  intent: AssistantIntentType;
  extractedRequirements: ProductRequirements;
  recommendations: RecommendedProduct[];
  clarifyingQuestions?: string[];
}> {
  const { message, requirements, session } = params;
  const pendingFallback = session.discoveryContext?.pendingSpecFallback;

  if (pendingFallback && isSpecFallbackDecline(message)) {
    session.discoveryContext = {
      ...session.discoveryContext,
      pendingSpecFallback: null,
      updatedAt: Date.now(),
    };
    return {
      reply:
        "Understood! I've left your filters unchanged. Let me know if you'd like to adjust your budget, explore another brand, or search for a different product.",
      intent: "product_discovery",
      extractedRequirements: pendingFallback.requirements,
      recommendations: [],
    };
  }

  const isConsentReply =
    Boolean(pendingFallback) && isSpecFallbackConsent(message);
  const merged = mergeFollowUpRequirements(requirements, session.discoveryContext);

  const clarifyingQuestions = getClarifyingQuestions(merged);
  if (clarifyingQuestions.length > 0) {
    const reply =
      `I'd love to help you find the right product! Could you share a bit more detail?\n\n` +
      clarifyingQuestions.map((q) => `• ${q}`).join("\n");
    return {
      reply,
      intent: "clarification_needed",
      extractedRequirements: merged,
      recommendations: [],
      clarifyingQuestions,
    };
  }

  const catalogRes = await fetchProductsFromCatalog({ limit: 100 });
  if (!catalogRes.success || !catalogRes.data) {
    return {
      reply:
        "I'm unable to reach the product catalog right now. Please try again shortly or browse products directly from the store page.",
      intent: "product_discovery",
      extractedRequirements: merged,
      recommendations: [],
    };
  }

  const prevType = session.discoveryContext?.lastRequirements?.productType;
  const typeChanged = Boolean(
    prevType && merged.productType && prevType !== merged.productType
  );
  const activeIgnoredSpecs = typeChanged
    ? []
    : [...(session.discoveryContext?.ignoredSpecifications ?? [])];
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

  const catalog = catalogRes.data;
  let discovery = discoverAndRankProducts(merged, catalog, 6, {
    ignoredSpecifications: activeIgnoredSpecs,
  });

  if (
    merged.followUpAction === "cheaper" &&
    discovery.recommendations.length === 0 &&
    (session.discoveryContext?.lastRecommendedProducts?.length ?? 0) > 0
  ) {
    const prevPrices = session.discoveryContext!.lastRecommendedProducts!.map(
      (p) => p.price
    );
    const maxShown = Math.max(...prevPrices);
    const minShown = Math.min(...prevPrices);

    if (minShown < maxShown) {
      const relaxed = { ...merged, maxPrice: maxShown - 1 };
      discovery = discoverAndRankProducts(relaxed, catalog, 6, {
        ignoredSpecifications: activeIgnoredSpecs,
      });
    }

    if (discovery.recommendations.length === 0) {
      const cheapestShown = session.discoveryContext!.lastRecommendedProducts!.reduce(
        (acc, cur) => (cur.price < acc.price ? cur : acc)
      );
      return {
        reply: `**${cheapestShown.name}** at **₹${cheapestShown.price.toLocaleString("en-IN")}** is already the lowest-priced matching option available in our catalog right now. Would you like to explore a different category or brand?`,
        intent: "product_discovery",
        extractedRequirements: merged,
        recommendations: [cheapestShown],
      };
    }
  }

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

    session.discoveryContext = {
      ...session.discoveryContext,
      lastRequirements: merged,
      lastRecommendedProducts:
        session.discoveryContext?.lastRecommendedProducts ?? [],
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
      reply: missingSpecPrompt,
      intent: "clarification_needed",
      extractedRequirements: merged,
      recommendations: [],
    };
  }

  if (discovery.recommendations.length > 0) {
    session.discoveryContext = {
      ...session.discoveryContext,
      lastRequirements: merged,
      lastRecommendedProducts: discovery.recommendations,
      pendingSpecFallback: null,
      ignoredSpecifications: activeIgnoredSpecs,
      updatedAt: Date.now(),
    };
  } else {
    session.discoveryContext = {
      ...session.discoveryContext,
      lastRequirements: merged,
      lastRecommendedProducts:
        merged.followUpAction === "cheaper"
          ? session.discoveryContext?.lastRecommendedProducts
          : [],
      pendingSpecFallback: null,
      ignoredSpecifications: activeIgnoredSpecs,
      updatedAt: Date.now(),
    };
  }

  let reply: string;
  try {
    reply = await withTimeout(
      generateGroundedDiscoveryReply({
        userMessage: message,
        requirements: merged,
        recommendations: discovery.recommendations,
        nearBudgetAlternatives: discovery.nearBudgetAlternatives,
        usedCrossCategoryBrandFallback:
          discovery.usedCrossCategoryBrandFallback,
        unavailableSpecifications: discovery.unavailableSpecifications,
        acknowledgedUnavailableSpecifications: acknowledgedSpecs,
      }),
      20000
    );
  } catch (err: any) {
    logger.error(
      `[ai-assistant] Discovery reply LLM fallback: ${err?.message ?? String(err)}`
    );
    reply = formatDiscoveryFallbackReply({
      requirements: merged,
      recommendations: discovery.recommendations,
      nearBudgetAlternatives: discovery.nearBudgetAlternatives,
      usedCrossCategoryBrandFallback: discovery.usedCrossCategoryBrandFallback,
      includeCardHint: true,
      acknowledgedUnavailableSpecifications: acknowledgedSpecs,
    });
  }

  return {
    reply,
    intent: "product_discovery",
    extractedRequirements: merged,
    recommendations: discovery.recommendations,
  };
}

async function runComparisonFlow(params: {
  message: string;
  requirements?: ProductRequirements;
  explicitProductIds?: string[];
  explicitProductNames?: string[];
  explicitIndices?: number[];
  session: ChatSession;
}): Promise<{
  reply: string;
  comparison?: ProductComparison;
  clarifyingQuestions?: string[];
}> {
  const {
    message,
    requirements,
    explicitProductIds,
    explicitProductNames,
    explicitIndices,
    session,
  } = params;

  const catalogRes = await fetchProductsFromCatalog({ limit: 100 });
  const catalog = catalogRes.success && catalogRes.data ? catalogRes.data : [];

  const prevRecs = session.discoveryContext?.lastRecommendedProducts ?? [];

  let indices = explicitIndices?.length
    ? explicitIndices
    : requirements?.compareTargetIndices ?? [];
  const names = explicitProductNames?.length
    ? explicitProductNames
    : requirements?.compareTargetNames ?? [];

  if (
    indices.length === 0 &&
    names.length === 0 &&
    (!explicitProductIds || explicitProductIds.length === 0) &&
    prevRecs.length >= 2 &&
    /\b(them|these|those|above|shown)\b/i.test(message)
  ) {
    indices = prevRecs.length >= 3 ? [1, 2, 3] : [1, 2];
  }

  const targets = resolveComparisonProducts({
    productIds: explicitProductIds,
    indices,
    names,
    lastRecommendedProducts: prevRecs,
    catalog,
  });

  if (targets.length < 2) {
    const clarifyingQuestions =
      prevRecs.length >= 2
        ? [
            `Which of your recommended products would you like to compare? For example, say **"Compare the first two"** or name them (e.g., **${prevRecs[0].name} vs ${prevRecs[1].name}**).`,
          ]
        : [
            "Which two or more products would you like to compare? Share the product names or tell me what category and budget you're shopping for first.",
          ];

    return {
      reply: clarifyingQuestions[0],
      clarifyingQuestions,
    };
  }

  const comparison = buildProductComparison(targets);
  session.discoveryContext = {
    ...session.discoveryContext,
    lastComparison: comparison,
    updatedAt: Date.now(),
  };

  let reply: string;
  try {
    reply = await withTimeout(
      generateGroundedComparisonReply({
        userMessage: message,
        comparison,
      }),
      20000
    );
  } catch (err: any) {
    logger.error(
      `[ai-assistant] Comparison reply LLM fallback: ${err?.message ?? String(err)}`
    );
    reply = formatComparisonFallbackReply(comparison);
  }

  return { reply, comparison };
}

// ─── Public API ───────────────────────────────────────────────────────────────

export interface AssistantChatInput {
  userId: string;
  message: string;
  sessionId?: string;
  actionId?: string;
}

export interface AssistantChatOutput {
  reply: string;
  sessionId: string;
  intent?: AssistantIntentType;
  extractedRequirements?: ProductRequirements;
  recommendations?: RecommendedProduct[];
  comparison?: ProductComparison;
  clarifyingQuestions?: string[];
  cart?: CartSnapshot;
  cartAction?: CartActionResult;
  pendingConfirmation?: PendingConfirmation | null;
  workflowResult?: WorkflowResult;
  executedTools?: string[];
}

/**
 * Unified Phase 1 + Phase 2 + Phase 3 LangGraph Agentic Chat handler.
 * Orchestrates stateful multi-turn workflows, tool execution, cart actions,
 * guided order workflows with explicit confirmation, and Redis session persistence.
 */
export async function processChat(
  input: AssistantChatInput
): Promise<AssistantChatOutput> {
  const { userId, message, sessionId, actionId } = input;

  const session = sessionId
    ? await loadSession(sessionId, userId)
    : createNewSession(userId);

  const chatDedupKey = actionId
    ? `dedup:ai-chat:${userId}:${session.sessionId}:${actionId}`
    : null;
  if (chatDedupKey) {
    const cached = await getCachedChatResponse(chatDedupKey);
    if (cached) {
      return cached;
    }
  }

  let output: AssistantChatOutput;
  try {
    const graphOut = await withTimeout(
      runAssistantGraph({
        userId,
        sessionId: session.sessionId,
        actionId,
        userMessage: message,
        history: session.history.slice(-20),
        discoveryContext: session.discoveryContext,
        cartContext: session.cartContext,
        pendingConfirmation: session.pendingConfirmation ?? null,
      }),
      30000
    );

    session.discoveryContext = graphOut.discoveryContext;
    session.cartContext = graphOut.cartContext;
    session.pendingConfirmation = graphOut.pendingConfirmation;

    output = {
      reply: graphOut.reply,
      sessionId: session.sessionId,
      intent: graphOut.intent,
      extractedRequirements: graphOut.extractedRequirements,
      recommendations: graphOut.recommendations,
      comparison: graphOut.comparison,
      clarifyingQuestions: graphOut.clarifyingQuestions,
      cart: graphOut.cart,
      cartAction: graphOut.cartAction,
      pendingConfirmation: graphOut.pendingConfirmation ?? undefined,
      workflowResult: graphOut.workflowResult,
      executedTools:
        graphOut.executedTools.length > 0 ? graphOut.executedTools : undefined,
    };
  } catch (err: any) {
    logger.error(
      `[ai-assistant] LangGraph orchestration failed, using safe fallback: ${err?.message ?? String(err)}`
    );
    const reply = await buildSafeFallbackReply(userId, message);
    output = {
      reply,
      sessionId: session.sessionId,
      intent: "customer_support",
    };
  }

  session.history.push(
    { role: "user", content: message },
    { role: "model", content: output.reply }
  );

  if (actionId) {
    session.processedActionKeys = [
      ...(session.processedActionKeys ?? []),
      actionId,
    ];
  }

  await saveSession(session);

  if (chatDedupKey) {
    await cacheChatResponse(chatDedupKey, output);
  }

  return output;
}

/**
 * Dedicated Phase 2 Discovery endpoint handler.
 */
export async function processDiscover(input: {
  userId: string;
  query: string;
  sessionId?: string;
}) {
  const session = input.sessionId
    ? await loadSession(input.sessionId, input.userId)
    : createNewSession(input.userId);

  const [knownCategories, knownBrands] = await Promise.all([
    fetchCategories(),
    fetchBrands(),
  ]);

  const extracted = await extractProductRequirements(
    input.query,
    session.discoveryContext,
    knownCategories,
    knownBrands
  );

  const normalized: ProductRequirements =
    extracted.intentType === "customer_support" ||
    extracted.intentType === "general_greeting"
      ? { ...extracted, intentType: "product_discovery" }
      : extracted;

  const disc = await runDiscoveryFlow({
    message: input.query,
    requirements: normalized,
    session,
  });

  session.history.push(
    { role: "user", content: input.query },
    { role: "model", content: disc.reply }
  );
  await saveSession(session);

  return {
    reply: disc.reply,
    sessionId: session.sessionId,
    extractedRequirements: disc.extractedRequirements,
    recommendations: disc.recommendations,
    clarifyingQuestions: disc.clarifyingQuestions,
  };
}

/**
 * Dedicated Phase 2 Comparison endpoint handler.
 */
export async function processCompare(input: {
  userId: string;
  query?: string;
  productIds?: string[];
  productNames?: string[];
  indices?: number[];
  sessionId?: string;
}) {
  const session = input.sessionId
    ? await loadSession(input.sessionId, input.userId)
    : createNewSession(input.userId);

  const queryText = input.query ?? "Compare selected products";
  let extracted: ProductRequirements | undefined;

  if (input.query) {
    const [knownCategories, knownBrands] = await Promise.all([
      fetchCategories(),
      fetchBrands(),
    ]);
    extracted = await extractProductRequirements(
      input.query,
      session.discoveryContext,
      knownCategories,
      knownBrands
    );
  }

  const cmp = await runComparisonFlow({
    message: queryText,
    requirements: extracted,
    explicitProductIds: input.productIds,
    explicitProductNames: input.productNames,
    explicitIndices: input.indices,
    session,
  });

  session.history.push(
    { role: "user", content: queryText },
    { role: "model", content: cmp.reply }
  );
  await saveSession(session);

  return {
    reply: cmp.reply,
    sessionId: session.sessionId,
    comparison: cmp.comparison,
    clarifyingQuestions: cmp.clarifyingQuestions,
  };
}
