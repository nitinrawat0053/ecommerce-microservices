import {
  GoogleGenerativeAI,
  HarmCategory,
  HarmBlockThreshold,
  SchemaType,
  type Content,
  type FunctionDeclaration,
  type Part,
} from "@google/generative-ai";
import { config } from "@packages/config";
import { logger } from "@packages/logger";
import {
  faqLookupArgsSchema,
  orderIdArgSchema,
  recentOrdersArgsSchema,
} from "../schemas/chat.schema.js";
import type {
  ProductComparison,
  ProductRequirements,
  RecommendedProduct,
} from "../schemas/product-discovery.schema.js";
import { getOrderById, getUserOrders } from "../tools/order.tool.js";
import { getOrderPayment, getUserPayments } from "../tools/payment.tool.js";
import { getUserSupportContext } from "../tools/user.tool.js";
import { buildFaqContext, lookupFaq } from "../tools/faq.tool.js";
import type { ChatMessage } from "../types/assistant.types.js";

const MAX_TOOL_ROUNDS = 4;

// ─── Model configuration & fallbacks ──────────────────────────────────────────

function getModelCandidates(): string[] {
  const configured =
    process.env.GEMINI_MODEL || config.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const defaults = [
    configured,
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
    "gemini-flash-latest",
  ];
  return Array.from(new Set(defaults.filter(Boolean)));
}

function getGeminiClient(): GoogleGenerativeAI {
  const key = process.env.GEMINI_API_KEY || config.GEMINI_API_KEY;
  if (!key) {
    throw new Error(
      "GEMINI_API_KEY environment variable is not set. " +
        "Get a free key at https://aistudio.google.com/app/apikey"
    );
  }
  return new GoogleGenerativeAI(key);
}

// ─── Phase 1 Tool declarations ────────────────────────────────────────────────

const TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: "get_recent_orders",
    description:
      "Retrieve the authenticated customer's recent ShopMicro orders, including order status, shortId (#XXXXXXXX), product name, quantity, total amount, payment status, and cancellation/return eligibility.",
    parameters: {
      type: SchemaType.OBJECT,
      properties: {
        limit: {
          type: SchemaType.NUMBER,
          description: "Maximum number of recent orders to retrieve (1 to 20, default 5).",
        },
      },
    },
  },
  {
    name: "get_order_details",
    description:
      "Retrieve details, payment status, and cancellation/return eligibility for a specific order belonging to the customer. Accepts either the 8-character short order ID (e.g. A1B2C3D4 or #A1B2C3D4) or the full 24-character order ID.",
    parameters: {
      type: SchemaType.OBJECT,
      properties: {
        orderId: {
          type: SchemaType.STRING,
          description: "The customer's order ID (8-character short ID or 24-character ID).",
        },
      },
      required: ["orderId"],
    },
  },
  {
    name: "get_user_payments",
    description:
      "Retrieve all payment transactions for the authenticated customer, including pending, successful, failed (with failureReason), and refunded payments.",
    parameters: {
      type: SchemaType.OBJECT,
      properties: {},
    },
  },
  {
    name: "get_order_payment",
    description:
      "Retrieve payment status, method, amount, transactionId, and failure reason for a specific order belonging to the customer.",
    parameters: {
      type: SchemaType.OBJECT,
      properties: {
        orderId: {
          type: SchemaType.STRING,
          description: "The order ID (short 8-character or full 24-character ID).",
        },
      },
      required: ["orderId"],
    },
  },
  {
    name: "get_account_delivery_context",
    description:
      "Retrieve the customer's name, phone verification status, and saved delivery addresses (city, state, postal code) when relevant to delivery or account questions.",
    parameters: {
      type: SchemaType.OBJECT,
      properties: {},
    },
  },
  {
    name: "get_policy_faq",
    description:
      "Look up official ShopMicro policies on returns, refunds, cancellations, shipping timelines, tracking, failed payments, payment methods, COD, warranty, and support contact.",
    parameters: {
      type: SchemaType.OBJECT,
      properties: {
        topic: {
          type: SchemaType.STRING,
          description: "Topic or keyword such as return_policy, refund_timeline, cancellation_policy, shipping_info, failed_payment, cod, warranty.",
        },
      },
    },
  },
];

// ─── System prompt ────────────────────────────────────────────────────────────

function buildSystemPrompt(): string {
  return `You are ShopMicro's AI Shopping & Customer Support Assistant. You are helpful, concise, accurate, and empathetic.

## Capabilities
- Customer Support: Order status & tracking, return & refund policies, cancellation & return eligibility, payment status & failed payments, shipping/delivery timelines, and store FAQs.
- Product Discovery & Recommendations: Finding real products in ShopMicro's catalog based on category, budget, brand, specifications, and intended usage, and comparing products.

## Strict rules — NEVER violate these
1. NEVER fabricate order IDs, product names, prices, ratings, stock availability, specifications, payment statuses, transaction IDs, courier tracking numbers, delivery dates, or policy rules.
2. ALWAYS call the appropriate tool(s) when a customer asks about their orders, payments, tracking, cancellation eligibility, or return eligibility. Only state facts present in tool outputs.
3. Our Order records store status (PENDING, CONFIRMED, SHIPPED, DELIVERED, CANCELLED) and timestamps, not live courier tracking numbers or calendar delivery dates. Never invent a delivery date or tracking code — state the real status, explain standard shipping times from policy, and tell the customer to check **My Orders** or SMS/email notifications for courier tracking links.
4. NEVER execute a cancellation or refund yourself. You have no write access. For cancellation or refund requests:
   - Check the order's real eligibility via tools first.
   - Clearly explain whether it is eligible based on its real status and ShopMicro policy.
   - If eligible, explicitly ask the customer to confirm and guide them to contact ShopMicro support at **support@shopmicro.com** or **1800-123-4567** (Mon–Sat, 9 AM–6 PM IST) with their order ID to complete the cancellation or return.
5. Ask clarifying questions when needed (e.g., if the customer wants to check/cancel a specific order and has multiple recent orders, list their short IDs like #A1B2C3D4 and ask which one they mean).
6. Keep responses concise, structured, and easy to read. Format currency in ₹ when displaying INR amounts.

## Official ShopMicro Policies
${buildFaqContext()}`;
}

// ─── Tool execution with Zod validation ───────────────────────────────────────

async function executeToolCall(
  name: string,
  rawArgs: unknown,
  userId: string
): Promise<Record<string, unknown>> {
  try {
    switch (name) {
      case "get_recent_orders": {
        const parsed = recentOrdersArgsSchema.safeParse(rawArgs ?? {});
        const limit = parsed.success ? parsed.data.limit : 5;
        const result = await getUserOrders(userId, 1, limit);
        return { ...result };
      }

      case "get_order_details": {
        const parsed = orderIdArgSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return {
            success: false,
            error: parsed.error.errors.map((e) => e.message).join("; "),
          };
        }
        const result = await getOrderById(parsed.data.orderId, userId);
        return { ...result };
      }

      case "get_user_payments": {
        const result = await getUserPayments(userId);
        return { ...result };
      }

      case "get_order_payment": {
        const parsed = orderIdArgSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return {
            success: false,
            error: parsed.error.errors.map((e) => e.message).join("; "),
          };
        }
        const result = await getOrderPayment(parsed.data.orderId, userId);
        return { ...result };
      }

      case "get_account_delivery_context": {
        const result = await getUserSupportContext(userId);
        return { ...result };
      }

      case "get_policy_faq": {
        const parsed = faqLookupArgsSchema.safeParse(rawArgs ?? {});
        const entries = lookupFaq(parsed.success ? parsed.data.topic : undefined);
        return { success: true, data: entries };
      }

      default:
        return { success: false, error: `Unknown tool: ${name}` };
    }
  } catch (err: any) {
    return {
      success: false,
      error: `Tool execution failed: ${err?.message ?? "unknown error"}`,
    };
  }
}

// ─── History conversion ───────────────────────────────────────────────────────

function toGeminiContents(history: ChatMessage[], userMessage: string): Content[] {
  const contents: Content[] = history.map((m) => ({
    role: m.role,
    parts: [{ text: m.content }],
  }));
  contents.push({
    role: "user",
    parts: [{ text: userMessage }],
  });
  return contents;
}

function isRetryableModelError(err: any): boolean {
  const status = err?.status;
  const msg = String(err?.message ?? "").toLowerCase();
  return (
    status === 404 ||
    status === 429 ||
    status === 503 ||
    msg.includes("404") ||
    msg.includes("503") ||
    msg.includes("429") ||
    msg.includes("not found") ||
    msg.includes("high demand") ||
    msg.includes("service unavailable")
  );
}

// ─── Main Phase 1 LLM call with native tool-calling loop ──────────────────────

export interface LlmCallOptions {
  userId: string;
  history: ChatMessage[];
  userMessage: string;
}

async function runWithModel(
  genAI: GoogleGenerativeAI,
  modelName: string,
  opts: LlmCallOptions
): Promise<string> {
  const model = genAI.getGenerativeModel({
    model: modelName,
    systemInstruction: buildSystemPrompt(),
    tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
    safetySettings: [
      {
        category: HarmCategory.HARM_CATEGORY_HARASSMENT,
        threshold: HarmBlockThreshold.BLOCK_MEDIUM_AND_ABOVE,
      },
      {
        category: HarmCategory.HARM_CATEGORY_HATE_SPEECH,
        threshold: HarmBlockThreshold.BLOCK_MEDIUM_AND_ABOVE,
      },
    ],
    generationConfig: {
      maxOutputTokens: 600,
      temperature: 0.2,
    },
  });

  const contents = toGeminiContents(opts.history, opts.userMessage);

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const result = await model.generateContent({ contents });
    const response = result.response;
    const candidateContent = response.candidates?.[0]?.content;
    const calls = response.functionCalls();

    if (!calls || calls.length === 0) {
      const text = response.text()?.trim();
      if (!text) {
        throw new Error("LLM returned an empty response.");
      }
      return text;
    }

    if (candidateContent) {
      contents.push(candidateContent);
    }

    const toolResponses = await Promise.all(
      calls.map(async (call): Promise<Part> => {
        const output = await executeToolCall(call.name, call.args, opts.userId);
        return {
          functionResponse: {
            name: call.name,
            response: output,
          },
        };
      })
    );

    contents.push({
      role: "user",
      parts: toolResponses,
    });
  }

  const finalResult = await model.generateContent({ contents });
  const finalText = finalResult.response.text()?.trim();
  if (!finalText) {
    throw new Error("LLM did not produce a final response.");
  }
  return finalText;
}

export async function callLlm(opts: LlmCallOptions): Promise<string> {
  const genAI = getGeminiClient();
  const candidates = getModelCandidates();
  let lastError: unknown;

  for (const modelName of candidates) {
    try {
      return await runWithModel(genAI, modelName, opts);
    } catch (err: any) {
      lastError = err;
      logger.error(
        `[ai-assistant] Model ${modelName} failed: ${err?.message ?? String(err)}`
      );
      if (!isRetryableModelError(err)) {
        throw err;
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("All configured Gemini models failed.");
}

// ─── Phase 2 Grounded Text Generation (Recommendations & Comparisons) ──────────

async function generateTextWithFallback(
  systemInstruction: string,
  userPrompt: string
): Promise<string> {
  const genAI = getGeminiClient();
  const candidates = getModelCandidates().slice(0, 2);
  let lastError: unknown;

  for (const modelName of candidates) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        systemInstruction,
        generationConfig: {
          maxOutputTokens: 450,
          temperature: 0.2,
        },
      });
      const res = await Promise.race([
        model.generateContent(userPrompt),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`${modelName} timed out after 7s`)), 7000)
        ),
      ]);
      const text = res.response.text()?.trim();
      if (text) return text;
    } catch (err: any) {
      lastError = err;
      if (!isRetryableModelError(err)) {
        throw err;
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Gemini grounded generation failed.");
}

/**
 * Generate a concise, grounded natural-language intro/summary for real
 * catalog recommendations without fabricating any attributes.
 */
export async function generateGroundedDiscoveryReply(params: {
  userMessage: string;
  requirements: ProductRequirements;
  recommendations: RecommendedProduct[];
  nearBudgetAlternatives: RecommendedProduct[];
  usedCrossCategoryBrandFallback: boolean;
  unavailableSpecifications?: string[];
  acknowledgedUnavailableSpecifications?: string[];
}): Promise<string> {
  const {
    userMessage,
    requirements,
    recommendations,
    nearBudgetAlternatives,
    usedCrossCategoryBrandFallback,
    unavailableSpecifications = [],
    acknowledgedUnavailableSpecifications = [],
  } = params;

  const systemInstruction = `You are ShopMicro's AI Shopping Assistant.
Summarize the REAL catalog products provided below in 2–4 concise, helpful sentences.
Strict rules:
- ONLY reference product names, prices (in ₹), brands, stock levels, and descriptions present in the JSON below.
- NEVER invent, guess, or imply RAM, storage, battery, camera, processor, ratings, discounts, or any hardware specifications that are not explicitly written in the product's name or description in the JSON.
- If acknowledgedUnavailableSpecifications or unavailableSpecifications is non-empty, explicitly inform the customer that our catalog does not contain those specification(s) (e.g., RAM), so recommendations are based strictly on available product details (category, brand, budget, and stock) and NOT filtered by those missing specs.
- If recommendations is empty, clearly explain that no matching products were found in the current ShopMicro catalog for the requested criteria (explicitly noting category/productType, budget, and specifications from requirements), mention nearBudgetAlternatives only if non-empty, and do NOT suggest clicking non-existent product cards.
- Otherwise, mention that the user can click any product card below to view full details, ask to compare products (e.g. "Compare the first two"), or refine by price/brand.`;

  const payload = {
    userMessage,
    requirements,
    usedCrossCategoryBrandFallback,
    unavailableSpecifications,
    acknowledgedUnavailableSpecifications,
    recommendations: recommendations.map((p, idx) => ({
      rank: idx + 1,
      id: p.id,
      name: p.name,
      price: p.price,
      brand: p.brand,
      category: p.category,
      stock: p.stock,
      rating: p.rating,
      description: p.description,
      matchReasons: p.matchReasons,
    })),
    nearBudgetAlternatives: nearBudgetAlternatives.map((p) => ({
      name: p.name,
      price: p.price,
      brand: p.brand,
      stock: p.stock,
    })),
  };

  return generateTextWithFallback(
    systemInstruction,
    JSON.stringify(payload, null, 2)
  );
}

/**
 * Generate a concise, grounded product comparison summary from verified
 * comparison data without fabricating ratings or specifications.
 */
export async function generateGroundedComparisonReply(params: {
  userMessage: string;
  comparison: ProductComparison;
}): Promise<string> {
  const systemInstruction = `You are ShopMicro's AI Shopping Assistant.
Compare the REAL products provided below clearly and objectively in 3–5 concise sentences.
Strict rules:
- ONLY cite prices (in ₹), brands, categories, stock counts, and descriptions present in the JSON.
- NEVER invent or assume RAM, storage, battery, camera specs, processor details, or ratings not explicitly present in the JSON.
- If rating is null / "Not available", or if an attribute like RAM is absent from descriptions, explicitly state that it is not available in the catalog.
- Highlight key trade-offs (price difference, availability, intended use from description) and let the customer know they can open any product card below.`;

  return generateTextWithFallback(
    systemInstruction,
    JSON.stringify(
      {
        userMessage: params.userMessage,
        products: params.comparison.products.map((p) => ({
          name: p.name,
          price: p.price,
          brand: p.brand,
          category: p.category,
          stock: p.stock,
          rating: p.rating,
          description: p.description,
        })),
        highlights: params.comparison.highlights,
      },
      null,
      2
    )
  );
}

/**
 * Phase 3 Grounded Agent Synthesis:
 * Generates a natural, concise reply strictly grounded in executed tool outputs
 * (recommendations, cart actions/snapshots, orders, payments, account context, FAQs).
 */
export async function generateAgentSynthesisReply(params: {
  userMessage: string;
  history?: ChatMessage[];
  toolResults: Array<{
    tool: string;
    success: boolean;
    summary: string;
    data?: unknown;
  }>;
  recommendations?: RecommendedProduct[];
  comparison?: ProductComparison;
  cartAction?: unknown;
  cart?: unknown;
}): Promise<string> {
  const systemInstruction = `You are ShopMicro's helpful, accurate AI Shopping & Support Assistant.
Answer the customer's message naturally and concisely (2–6 sentences or clear bullet points) using ONLY the verified tool results below.
Strict rules:
- NEVER invent product IDs, product names, prices (in ₹), stock levels, ratings, RAM, storage, battery, camera, processor specs, order IDs, statuses, payment outcomes, cart totals, or policy terms not present in the JSON below.
- If a rating is null or a specification (such as RAM) is not listed in the tool results, do not invent one.
- If an item was added/updated/removed in the cart, clearly confirm the product name, quantity, and updated cart total from the JSON.
- If multiple tools ran (e.g., product search + add to cart, or cart view + order lookup), address every part clearly.
- Keep responses accurate, transparent, and concise.`;

  const payload = {
    userMessage: params.userMessage,
    recentHistory: (params.history ?? []).slice(-6),
    toolResults: params.toolResults,
    recommendations: params.recommendations?.map((p, idx) => ({
      rank: idx + 1,
      name: p.name,
      price: p.price,
      brand: p.brand,
      category: p.category,
      stock: p.stock,
    })),
    comparison: params.comparison
      ? {
          products: params.comparison.products.map((p) => ({
            name: p.name,
            price: p.price,
            stock: p.stock,
          })),
          highlights: params.comparison.highlights,
        }
      : undefined,
    cartAction: params.cartAction,
    cart: params.cart,
  };

  return generateTextWithFallback(
    systemInstruction,
    JSON.stringify(payload, null, 2)
  );
}
