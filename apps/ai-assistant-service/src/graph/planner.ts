import { GoogleGenerativeAI, SchemaType } from "@google/generative-ai";
import { config } from "@packages/config";
import { logger } from "@packages/logger";
import {
  agentPlanSchema,
  type AgentPlan,
  type PendingConfirmation,
  type PlannedStep,
} from "../schemas/agent-workflow.schema.js";
import type {
  CartSessionContext,
  DiscoverySessionContext,
} from "../types/assistant.types.js";
import {
  isSpecFallbackConsent,
  isSpecFallbackDecline,
} from "../services/requirement-extractor.service.js";

const unavailablePlannerModels = new Set<string>();

function getPlannerModelCandidates(): string[] {
  const configured =
    process.env.GEMINI_EXTRACTION_MODEL ||
    config.GEMINI_EXTRACTION_MODEL ||
    "gemini-2.5-flash";
  const general =
    process.env.GEMINI_MODEL || config.GEMINI_MODEL || "gemini-3.5-flash-lite";
  return Array.from(
    new Set([configured, general, "gemini-3.5-flash-lite", "gemini-3.8-flash"])
  ).filter((m) => m && !unavailablePlannerModels.has(m));
}

function extractOrderIdFromText(message: string): string | undefined {
  const full = message.match(/\b([0-9a-f]{24})\b/i);
  if (full) return full[1];
  const shortHash = message.match(/#([0-9a-f]{6,8})\b/i);
  if (shortHash) return `#${shortHash[1]}`;
  const orderWordShort = message.match(/\border\s+(?:id\s*)?#?([0-9a-f]{6,8})\b/i);
  if (orderWordShort) return orderWordShort[1];
  return undefined;
}

function extractQuantityFromText(message: string): number {
  const m =
    message.match(/\b(?:to|quantity(?:\s*to)?|qty(?:\s*to)?|x)\s*(\d{1,2})\b/i) ||
    message.match(/\b(\d{1,2})\s+(?:units?|items?|pieces?|of)\b/i);
  if (m) {
    const n = parseInt(m[1], 10);
    if (n >= 0 && n <= 50) return n;
  }
  return 1;
}

function extractOrdinalIndex(message: string): number | undefined {
  const lower = message.toLowerCase();
  if (/\b(first|1st|#1|option\s*1|number\s*1)\b/.test(lower)) return 1;
  if (/\b(second|2nd|#2|option\s*2|number\s*2)\b/.test(lower)) return 2;
  if (/\b(third|3rd|#3|option\s*3|number\s*3)\b/.test(lower)) return 3;
  if (/\b(fourth|4th|#4|option\s*4|number\s*4)\b/.test(lower)) return 4;
  return undefined;
}

function extractCompareIndices(message: string): number[] {
  const lower = message.toLowerCase();
  if (/\bfirst\s+two\b|\btop\s+two\b/.test(lower)) return [1, 2];
  if (/\bfirst\s+three\b|\btop\s+three\b/.test(lower)) return [1, 2, 3];
  const nums = [...lower.matchAll(/(?:#|\boption\s*|\bproduct\s*)(\d+)\b/g)]
    .map((m) => parseInt(m[1], 10))
    .filter((n) => n >= 1 && n <= 10);
  if (nums.length >= 2) return Array.from(new Set(nums)).slice(0, 4);
  const pair = lower.match(/\b([1-5])\s*(?:and|&|,|vs)\s*([1-5])\b/);
  if (pair) return [parseInt(pair[1], 10), parseInt(pair[2], 10)];
  return [];
}

function isAffirmativeConfirmation(message: string): boolean {
  const lower = message.toLowerCase().trim();
  return (
    /^(yes|yeah|yep|yup|sure|confirm|confirmed|proceed|go ahead|do it|ok|okay|approve)\b/i.test(
      lower
    ) ||
    /\b(yes,?\s*(confirm|cancel|return|please|go ahead|do it)|confirm\s+(the\s+)?(cancellation|cancel|return)|proceed\s+with)\b/i.test(
      lower
    )
  );
}

function isNegativeConfirmation(message: string): boolean {
  const lower = message.toLowerCase().trim();
  return (
    /^(no|nope|nah|cancel that|nevermind|never mind|abort|stop)\b/i.test(lower) ||
    /\b(keep\s+(my\s+)?order|keep\s+it|don'?t\s+cancel|do\s+not\s+cancel|don'?t\s+return|do\s+not\s+return)\b/i.test(
      lower
    )
  );
}

/**
 * Fast deterministic planner used as an instant fallback (and for clear
 * confirmation/greeting cases) so the LangGraph agent always works reliably.
 */
export function planAgentTurnFallback(params: {
  message: string;
  pendingConfirmation?: PendingConfirmation | null;
  discoveryContext?: DiscoverySessionContext;
  cartContext?: CartSessionContext;
}): AgentPlan {
  const { message, pendingConfirmation, discoveryContext } = params;
  const lower = message.toLowerCase().trim();

  // 1. Active confirmation workflow takes top priority when user replies yes/no
  if (pendingConfirmation) {
    if (isAffirmativeConfirmation(message)) {
      return agentPlanSchema.parse({
        route: "guided_workflow",
        steps: [{ tool: "confirm_pending_action" }],
      });
    }
    if (isNegativeConfirmation(message)) {
      return agentPlanSchema.parse({
        route: "guided_workflow",
        steps: [{ tool: "decline_pending_action" }],
      });
    }
  }

  // 1b. Active unavailable-spec fallback consent/decline ("Yes, show me" / "No thanks")
  if (discoveryContext?.pendingSpecFallback) {
    if (isSpecFallbackConsent(message) || isSpecFallbackDecline(message)) {
      return agentPlanSchema.parse({
        route: "tools",
        steps: [{ tool: "discover_products", query: message }],
      });
    }
  }

  // 2. Greetings without action requests
  if (
    /^(hi+|hello+|hey+|good (morning|afternoon|evening)|thanks?|thank you)[!.\s]*$/i.test(
      lower
    )
  ) {
    return agentPlanSchema.parse({
      route: "general_greeting",
      steps: [],
    });
  }

  const steps: PlannedStep[] = [];
  const hasAndSeparator = /\s+(?:and then|and also|and|then)\s+/i.test(lower);

  // Split multi-intent clauses cleanly when joined by "and" / "then"
  const hasNonShoppingIntentCue =
    /\b(cart|bag|my orders?|track|order status|cancel|return|refund|payment|payments|paid|transaction|policy|delivery|shipping|cod|warranty)\b/i.test(
      lower.replace(/\b(and\s+add|and\s+put|then\s+add)\b.*$/, "")
    );

  // Detect contextual follow-ups when a prior search exists:
  // - specification refinements ("It should have 8GB RAM", "Must have 5G", "128GB storage")
  // - budget refinements ("Under 40000", "Between 20k and 40k")
  // - usage refinements ("For gaming", "For photography")
  // - recommendation asks ("Which one would you recommend?", "Which should I buy?")
  const isContextualFollowUp =
    Boolean(discoveryContext?.lastRequirements) &&
    !hasNonShoppingIntentCue &&
    !(/\b(add|put|remove|delete|update|change|set)\b.*\b(cart|bag|quantity|qty)\b/i.test(
      lower
    )) &&
    (/\b(\d+\s*(?:gb|tb|mb|mp|mah|inch|hz|w|watts?)|ram|memory|storage|ssd|hdd|battery|camera|display|screen|processor|cpu|gpu|snapdragon|dimensity|amoled|oled|5g|4g|lte|wifi|bluetooth|nfc|fingerprint|waterproof|water resistant|ip68|ip67|dual sim|fast charging)\b/i.test(
      lower
    ) ||
      /\b(?:under|below|less than|max|budget|upto|up to|within|between|above|over)\s*(?:₹|rs\.?|inr)?\s*\d/i.test(
        lower
      ) ||
      /\b(?:for\s+)?(gaming|photography|office|work|students?|coding|programming|travel)\b/i.test(
        lower
      ) ||
      /\b(which one|which should|which is better|which would you|which do you|recommend\b|best one|top pick|go with|pick one)\b/i.test(
        lower
      ));

  const wantsDiscover =
    isContextualFollowUp ||
    (/\b(find|recommend|suggest|looking for|want to buy|buy|show me|cheaper|more affordable|what about|how about)\b/.test(
      lower
    ) &&
      !hasNonShoppingIntentCue &&
      (/\b(phone|smartphone|mobile|laptop|tv|headphone|earphone|watch|sneaker|shoe|shirt|dress|jeans|sofa|chair|desk|book|serum|lipstick|cooker|fryer|yoga|cricket|football|car|pet|stroller|lego|under\s*\d+|budget|cheaper|hp|apple|samsung|nokia|redmi|sony|google|nothing|oneplus|realme|vivo|oppo|xiaomi|poco|motorola)\b/.test(
        lower
      ) ||
        Boolean(discoveryContext?.lastRequirements && /\b(cheaper|what about|how about)\b/.test(lower))));

  const wantsCompare = /\b(compare|comparison|vs\.?|versus|difference between)\b/.test(
    lower
  );

  const wantsAddToCart =
    /\b(add|put)\b.*\b(cart|bag)\b/.test(lower) ||
    /\badd\s+(that|this|it|the\s+(?:first|second|third|cheapest|1st|2nd))\b/.test(lower);

  const wantsUpdateCartQty =
    /\b(update|change|set|increase|decrease)\b.*\b(quantity|qty|count|items?)\b/.test(
      lower
    ) || /\b(change|update|set)\s+(?:it|that|this)\s+to\s+\d+\b/.test(lower);

  const wantsRemoveFromCart =
    /\b(remove|delete|drop|take out)\b.*\b(cart|bag|it|that|this|from cart)\b/.test(
      lower
    ) || /\bremove\s+from\s+(?:my\s+)?cart\b/.test(lower);

  const wantsViewCart =
    /\b(view|show|check|what'?s in|what is in|open|see)\b.*\b(my\s+)?cart\b/.test(
      lower
    ) &&
    !wantsAddToCart &&
    !wantsUpdateCartQty &&
    !wantsRemoveFromCart;

  const wantsCancelOrder =
    /\b(cancel)\b/.test(lower) &&
    (/\border\b/.test(lower) || Boolean(extractOrderIdFromText(message))) &&
    !/\b(policy|can i cancel.*policy|cancellation policy)\b/.test(lower);

  const wantsReturnOrder =
    /\b(return)\b/.test(lower) &&
    (/\border\b/.test(lower) || Boolean(extractOrderIdFromText(message))) &&
    !/\b(policy|return policy|how many days)\b/.test(lower);

  const wantsOrders =
    /\b(my orders?|track(ing)?|order status|recent orders?)\b/.test(lower) ||
    (Boolean(extractOrderIdFromText(message)) && !wantsCancelOrder && !wantsReturnOrder);

  const wantsPayments =
    /\b(payment|payments|paid|failed payment|transaction|refund status|invoice|debited)\b/.test(
      lower
    );

  const wantsFaq =
    /\b(return policy|refund policy|refund timeline|cancellation policy|shipping|delivery|cod|cash on delivery|warranty|payment methods?|support|contact)\b/.test(
      lower
    );

  // Order matters for multi-intent pipelines (discover -> compare -> add_to_cart)
  if (wantsDiscover) {
    const discoveryClause = hasAndSeparator
      ? message.split(/\s+(?:and then|and also|and|then)\s+(?=(?:add|put|compare|show my cart|check))/i)[0]
      : message;
    steps.push({ tool: "discover_products", query: discoveryClause.trim() });
  }

  if (wantsCompare) {
    const compareIndices = extractCompareIndices(message);
    const compareNames: string[] = [];
    if (compareIndices.length === 0) {
      const m = message.match(
        /\b(?:between|compare)\s+(.+?)\s+(?:and|vs\.?|versus)\s+(.+?)[?.!\s]*$/i
      );
      if (m) {
        compareNames.push(m[1].trim(), m[2].trim());
      }
    }
    steps.push({
      tool: "compare_products",
      query: message,
      compareIndices: compareIndices.length >= 2 ? compareIndices : undefined,
      compareNames: compareNames.length >= 2 ? compareNames : undefined,
    });
  }

  if (wantsAddToCart) {
    const qty = extractQuantityFromText(message);
    const idx = extractOrdinalIndex(message);
    let productRef: string | undefined;
    if (/\b(cheapest|lowest|most affordable)\b/.test(lower)) {
      productRef = "cheapest";
    } else if (/\b(that one|this one|that|this|it)\b/.test(lower) && !idx) {
      productRef = "that one";
    } else if (!idx) {
      // Try extracting product name between add/put and to cart
      const m = message.match(
        /(?:add|put)\s+(?:\d+\s+(?:of\s+)?)?(.+?)\s+(?:to|into)\s+(?:my\s+)?cart/i
      );
      if (m && m[1]) {
        productRef = m[1].replace(/^(the|a|an)\s+/i, "").trim();
      }
    }

    steps.push({
      tool: "add_to_cart",
      productRef,
      productIndex: idx,
      quantity: qty,
    });
  }

  if (wantsUpdateCartQty) {
    const qty = extractQuantityFromText(message);
    const idx = extractOrdinalIndex(message);
    let productRef: string | undefined;
    const m = message.match(
      /(?:update|change|set)\s+(?:the\s+)?(?:quantity|qty)\s+(?:of\s+)?(.+?)\s+(?:to|=)\s*\d+/i
    );
    if (m && m[1] && !/^(it|that|this)$/i.test(m[1].trim())) {
      productRef = m[1].trim();
    } else if (/\b(it|that|this)\b/.test(lower)) {
      productRef = "it";
    }
    steps.push({
      tool: "update_cart_quantity",
      productRef,
      productIndex: idx,
      quantity: qty,
    });
  }

  if (wantsRemoveFromCart) {
    const idx = extractOrdinalIndex(message);
    let productRef: string | undefined;
    const m = message.match(
      /(?:remove|delete|drop)\s+(.+?)\s+from\s+(?:my\s+)?cart/i
    );
    if (m && m[1] && !/^(it|that|this|item)$/i.test(m[1].trim())) {
      productRef = m[1].trim();
    } else {
      productRef = "it";
    }
    steps.push({
      tool: "remove_from_cart",
      productRef,
      productIndex: idx,
    });
  }

  if (wantsViewCart) {
    steps.push({ tool: "get_cart" });
  }

  if (wantsCancelOrder) {
    return agentPlanSchema.parse({
      route: "guided_workflow",
      steps: [
        {
          tool: "guided_cancel_order",
          orderId: extractOrderIdFromText(message),
          query: message,
        },
      ],
    });
  }

  if (wantsReturnOrder) {
    return agentPlanSchema.parse({
      route: "guided_workflow",
      steps: [
        {
          tool: "guided_return_order",
          orderId: extractOrderIdFromText(message),
          query: message,
        },
      ],
    });
  }

  if (wantsOrders) {
    steps.push({
      tool: "lookup_orders",
      orderId: extractOrderIdFromText(message),
      query: message,
    });
  }

  if (wantsPayments) {
    steps.push({
      tool: "lookup_payments",
      orderId: extractOrderIdFromText(message),
      query: message,
    });
  }

  if (wantsFaq && steps.length === 0) {
    steps.push({ tool: "lookup_faq", topic: message });
  }

  if (steps.length === 0) {
    if (/\b(help me find|suggest something|recommend something|deals?)\b/.test(lower)) {
      return agentPlanSchema.parse({
        route: "clarify",
        clarifyingQuestions: [
          "What type of product or category are you looking for (e.g., phone, laptop, headphones, fashion, home & kitchen)?",
          "Do you have a budget range in ₹ or a preferred brand?",
        ],
      });
    }
    // Fallback to discover if shopping-like or faq if general
    steps.push({ tool: "discover_products", query: message });
  }

  return agentPlanSchema.parse({
    route: "tools",
    steps: steps.slice(0, 5),
  });
}

// ─── Gemini Structured Planner ────────────────────────────────────────────────

const PLANNER_SCHEMA = {
  type: SchemaType.OBJECT,
  properties: {
    route: {
      type: SchemaType.STRING,
      description: "One of: tools, guided_workflow, clarify, general_greeting",
    },
    steps: {
      type: SchemaType.ARRAY,
      items: {
        type: SchemaType.OBJECT,
        properties: {
          tool: {
            type: SchemaType.STRING,
            description:
              "One of: discover_products, compare_products, get_cart, add_to_cart, update_cart_quantity, remove_from_cart, lookup_orders, lookup_payments, lookup_account, lookup_faq, guided_cancel_order, guided_return_order, confirm_pending_action, decline_pending_action",
          },
          query: { type: SchemaType.STRING, nullable: true },
          productRef: { type: SchemaType.STRING, nullable: true },
          productIndex: { type: SchemaType.NUMBER, nullable: true },
          quantity: { type: SchemaType.NUMBER, nullable: true },
          orderId: { type: SchemaType.STRING, nullable: true },
          compareIndices: {
            type: SchemaType.ARRAY,
            items: { type: SchemaType.NUMBER },
          },
          compareNames: {
            type: SchemaType.ARRAY,
            items: { type: SchemaType.STRING },
          },
          topic: { type: SchemaType.STRING, nullable: true },
        },
        required: ["tool"],
      },
    },
    clarifyingQuestions: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.STRING },
    },
  },
  required: ["route", "steps"],
};

function sanitizeStepNulls(raw: any): any {
  if (!raw || typeof raw !== "object") return raw;
  const steps = Array.isArray(raw.steps)
    ? raw.steps.map((s: any) => {
        const cleaned: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(s ?? {})) {
          if (v !== null && v !== undefined && v !== "") {
            cleaned[k] = v;
          }
        }
        return cleaned;
      })
    : [];
  return {
    route: raw.route,
    steps,
    clarifyingQuestions: Array.isArray(raw.clarifyingQuestions)
      ? raw.clarifyingQuestions.filter(Boolean)
      : [],
  };
}

/**
 * Dynamic Gemini planner producing a Zod-validated multi-step execution plan
 * for the LangGraph state graph.
 */
export async function planAgentTurn(params: {
  message: string;
  pendingConfirmation?: PendingConfirmation | null;
  discoveryContext?: DiscoverySessionContext;
  cartContext?: CartSessionContext;
  knownCategories?: string[];
  knownBrands?: string[];
}): Promise<AgentPlan> {
  const {
    message,
    pendingConfirmation,
    discoveryContext,
    cartContext,
    knownCategories = [],
    knownBrands = [],
  } = params;

  // Handle direct pending confirmation replies fast and deterministically
  if (pendingConfirmation) {
    if (isAffirmativeConfirmation(message)) {
      return agentPlanSchema.parse({
        route: "guided_workflow",
        steps: [{ tool: "confirm_pending_action" }],
      });
    }
    if (isNegativeConfirmation(message)) {
      return agentPlanSchema.parse({
        route: "guided_workflow",
        steps: [{ tool: "decline_pending_action" }],
      });
    }
  }

  const key = process.env.GEMINI_API_KEY || config.GEMINI_API_KEY;
  if (!key) {
    return planAgentTurnFallback(params);
  }

  const contextSummary = [
    discoveryContext?.lastRequirements
      ? `Active search requirements in this session: ${JSON.stringify(
          discoveryContext.lastRequirements
        )}`
      : "No active search requirements yet.",
    discoveryContext?.lastRecommendedProducts?.length
      ? `Previously recommended products:\n${discoveryContext.lastRecommendedProducts
          .map((p, i) => `${i + 1}. ${p.name} (₹${p.price}, brand=${p.brand ?? "n/a"})`)
          .join("\n")}`
      : "No previously recommended products.",
    discoveryContext?.lastComparison?.products?.length
      ? `Last compared products: ${discoveryContext.lastComparison.products
          .map((p) => p.name)
          .join(" vs ")}`
      : "No active comparison.",
    cartContext?.lastCart?.items?.length
      ? `Current known cart items:\n${cartContext.lastCart.items
          .map((c, i) => `${i + 1}. ${c.name} (qty=${c.quantity}, ₹${c.price})`)
          .join("\n")}`
      : "Cart context empty/unloaded.",
    pendingConfirmation
      ? `Pending confirmation waiting: ${pendingConfirmation.summary}`
      : "No pending confirmation.",
    discoveryContext?.pendingSpecFallback
      ? `Pending unavailable-spec confirmation: assistant explained ${JSON.stringify(
          discoveryContext.pendingSpecFallback.unavailableSpecs
        )} is missing in catalog and asked if customer wants recommendations using available info.`
      : "No pending unavailable-spec prompt.",
  ].join("\n\n");

  const prompt = `Plan the tool execution steps for ShopMicro's conversational AI agent.
Known categories: ${knownCategories.join(", ")}
Known brands: ${knownBrands.join(", ")}

${contextSummary}

Planning rules:
- Use route="general_greeting" for simple greetings ("hi", "hello", "thanks") with empty steps.
- Use route="clarify" when the customer asks vague product help with no category, brand, product type, or budget AND there is no prior discovery context to inherit from (e.g., "Help me find the right product").
- IMPORTANT: If pending unavailable-spec confirmation is active and the customer replies affirmatively ("yes", "sure", "ok", "go ahead", "show me recommendations") or declines ("no", "no thanks"), ALWAYS use route="tools" with tool="discover_products". Do NOT route to "clarify".
- IMPORTANT: If previous recommended products exist and the user adds a constraint (RAM, camera, battery, connectivity, feature like 5G) without restating the product category — treat it as route="tools" with tool="discover_products". Example: "It should have 8GB RAM" (after showing phones) -> { tool: "discover_products", query: "It should have 8GB RAM" }. Do NOT route to "clarify" in this case.
- Use route="guided_workflow" for cancelling an order ("guided_cancel_order") or requesting a return ("guided_return_order") on a customer's order, or confirming/declining a pending confirmation.
- Use route="tools" for discovery, comparison, cart operations (get_cart, add_to_cart, update_cart_quantity, remove_from_cart), order status, payments, account delivery context, and FAQs.
- Support multi-intent queries by ordering steps logically! Example: "Find phones under 20000 and add the cheapest one to my cart" -> step 1: { tool: "discover_products", query: "phones under 20000" }, step 2: { tool: "add_to_cart", productRef: "cheapest", quantity: 1 }.
- Example: "Compare the first two" -> { tool: "compare_products", compareIndices: [1, 2] }.
- Example: "Add that one to my cart" -> { tool: "add_to_cart", productRef: "that one", quantity: 1 }.
- Example: "Change its quantity to 3" -> { tool: "update_cart_quantity", productRef: "it", quantity: 3 }.
- Example: "Remove it from my cart" -> { tool: "remove_from_cart", productRef: "it" }.
- Example: "Show cheaper options" (after showing phones) -> { tool: "discover_products", query: "Show cheaper options" }.
- Example: "Which one would you recommend?" (after showing phones) -> { tool: "discover_products", query: "Which one would you recommend?" }.
- Policy questions ("What is your return policy?", "Can I cancel shipped orders?") use tool="lookup_faq" (NOT guided_cancel_order/guided_return_order).

Customer message: ${JSON.stringify(message)}`;

  const genAI = new GoogleGenerativeAI(key);
  for (const modelName of getPlannerModelCandidates().slice(0, 2)) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: 500,
          responseMimeType: "application/json",
          responseSchema: PLANNER_SCHEMA as any,
        },
      });

      const res = await Promise.race([
        model.generateContent(prompt),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`${modelName} planner timed out`)), 3500)
        ),
      ]);
      const rawJson = JSON.parse(res.response.text());
      const validated = agentPlanSchema.safeParse(sanitizeStepNulls(rawJson));
      if (validated.success) {
        return validated.data;
      }
      logger.error(
        `[ai-assistant] Zod rejected agent plan from ${modelName}: ${validated.error.message}`
      );
    } catch (err: any) {
      const msg = String(err?.message ?? "");
      if (err?.status === 404 || msg.includes("404") || msg.toLowerCase().includes("not found")) {
        unavailablePlannerModels.add(modelName);
      }
      logger.error(`[ai-assistant] Planner model ${modelName} failed: ${msg}`);
    }
  }

  return planAgentTurnFallback(params);
}
