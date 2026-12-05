import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { AddressInfo } from "net";
import { generateToken } from "@packages/jwt";
import type { CatalogProduct } from "../tools/product.tool.js";

const {
  mockRedisStore,
  mockRedisGet,
  mockRedisSetex,
  mockRedisSet,
  mockRedisDel,
  mockFetchProductsFromCatalog,
  mockFetchProductById,
  mockFetchCategories,
  mockFetchBrands,
  mockGetCartSummary,
  mockAddItemToCart,
  mockUpdateCartItemQuantity,
  mockRemoveItemFromCart,
  mockGetOrderById,
  mockGetUserOrders,
  mockGetOrderPayment,
  mockGetUserPayments,
  mockGetUserSupportContext,
  mockExecuteConfirmedCancelOrder,
  mockExecuteConfirmedReturnWorkflow,
  mockPrepareCancelOrderWorkflow,
  mockPrepareReturnOrderWorkflow,
  mockCallLlm,
  mockGenerateDiscoveryReply,
  mockGenerateComparisonReply,
  mockGenerateAgentSynthesisReply,
} = vi.hoisted(() => {
  const store = new Map<string, string>();
  const locks = new Set<string>();
  return {
    mockRedisStore: store,
    mockRedisGet: vi.fn(async (key: string) => store.get(key) ?? null),
    mockRedisSetex: vi.fn(async (key: string, _ttl: number, val: string) => {
      store.set(key, val);
      return "OK";
    }),
    mockRedisSet: vi.fn(
      async (key: string, val: string, _ex?: string, _ttl?: number, nx?: string) => {
        if (nx === "NX" && locks.has(key)) return null;
        locks.add(key);
        store.set(key, val);
        return "OK";
      }
    ),
    mockRedisDel: vi.fn(async (key: string) => {
      locks.delete(key);
      store.delete(key);
      return 1;
    }),
    mockFetchProductsFromCatalog: vi.fn(),
    mockFetchProductById: vi.fn(),
    mockFetchCategories: vi.fn(async () => ["electronics", "fashion"]),
    mockFetchBrands: vi.fn(async () => ["nokia", "redmi", "hp", "apple"]),
    mockGetCartSummary: vi.fn(),
    mockAddItemToCart: vi.fn(),
    mockUpdateCartItemQuantity: vi.fn(),
    mockRemoveItemFromCart: vi.fn(),
    mockGetOrderById: vi.fn(),
    mockGetUserOrders: vi.fn(),
    mockGetOrderPayment: vi.fn(),
    mockGetUserPayments: vi.fn(),
    mockGetUserSupportContext: vi.fn(),
    mockExecuteConfirmedCancelOrder: vi.fn(),
    mockExecuteConfirmedReturnWorkflow: vi.fn(),
    mockPrepareCancelOrderWorkflow: vi.fn(),
    mockPrepareReturnOrderWorkflow: vi.fn(),
    mockCallLlm: vi.fn(),
    mockGenerateDiscoveryReply: vi.fn(),
    mockGenerateComparisonReply: vi.fn(),
    mockGenerateAgentSynthesisReply: vi.fn(),
  };
});

vi.mock("@packages/redis", () => ({
  redisClient: {
    get: mockRedisGet,
    setex: mockRedisSetex,
    set: mockRedisSet,
    del: mockRedisDel,
  },
}));

vi.mock("../graph/planner.js", async () => {
  const actual = await vi.importActual<typeof import("../graph/planner.js")>(
    "../graph/planner.js"
  );
  return {
    ...actual,
    planAgentTurn: vi.fn(async (params) => actual.planAgentTurnFallback(params)),
  };
});

vi.mock("../services/requirement-extractor.service.js", async () => {
  const actual = await vi.importActual<
    typeof import("../services/requirement-extractor.service.js")
  >("../services/requirement-extractor.service.js");
  return {
    ...actual,
    extractProductRequirements: vi.fn(async (msg, prev, cats, brands) =>
      actual.extractRequirementsFallback(msg, prev, cats, brands)
    ),
  };
});

vi.mock("../services/llm.service.js", () => ({
  callLlm: mockCallLlm,
  generateGroundedDiscoveryReply: mockGenerateDiscoveryReply,
  generateGroundedComparisonReply: mockGenerateComparisonReply,
  generateAgentSynthesisReply: mockGenerateAgentSynthesisReply,
}));

vi.mock("../tools/product.tool.js", async () => {
  const actual = await vi.importActual<typeof import("../tools/product.tool.js")>(
    "../tools/product.tool.js"
  );
  return {
    ...actual,
    fetchProductsFromCatalog: mockFetchProductsFromCatalog,
    fetchProductById: mockFetchProductById,
    fetchCategories: mockFetchCategories,
    fetchBrands: mockFetchBrands,
  };
});

vi.mock("../tools/cart.tool.js", () => ({
  getCartSummary: mockGetCartSummary,
  addItemToCart: mockAddItemToCart,
  updateCartItemQuantity: mockUpdateCartItemQuantity,
  removeItemFromCart: mockRemoveItemFromCart,
}));

vi.mock("../tools/order.tool.js", () => ({
  getOrderById: mockGetOrderById,
  getUserOrders: mockGetUserOrders,
}));

vi.mock("../tools/payment.tool.js", () => ({
  getOrderPayment: mockGetOrderPayment,
  getUserPayments: mockGetUserPayments,
}));

vi.mock("../tools/user.tool.js", () => ({
  getUserSupportContext: mockGetUserSupportContext,
}));

vi.mock("../tools/workflow.tool.js", () => ({
  prepareCancelOrderWorkflow: mockPrepareCancelOrderWorkflow,
  executeConfirmedCancelOrder: mockExecuteConfirmedCancelOrder,
  prepareReturnOrderWorkflow: mockPrepareReturnOrderWorkflow,
  executeConfirmedReturnWorkflow: mockExecuteConfirmedReturnWorkflow,
}));

import app from "../app.js";
import { processChat, processDiscover } from "../services/assistant.service.js";
import { runAssistantGraph } from "../graph/assistant.graph.js";
import { planAgentTurn } from "../graph/planner.js";
import { RedisCheckpointSaver } from "../graph/redis-checkpointer.js";
import {
  extractProductRequirements,
  extractRequirementsFallback,
  mergeFollowUpRequirements,
} from "../services/requirement-extractor.service.js";
import { formatDiscoveryFallbackReply } from "../services/recommendation.service.js";

const CATALOG: CatalogProduct[] = [
  {
    _id: "6a70782ca3cdda178a3742cf",
    name: "Nokia 16",
    description: "Nokia smartphone",
    price: 10000,
    stock: 91,
    category: "electronics",
    brand: "nokia",
  },
  {
    _id: "6a688cedb360b79985e09af6",
    name: "Redmi Note 10 pro",
    description: "Redmi smartphone with AMOLED screen",
    price: 15000,
    stock: 8,
    category: "electronics",
    brand: "redmi",
  },
  {
    _id: "6a8f387d3aa6eabfc4f079ae",
    name: "HP laptop",
    description: "HP laptop for work",
    price: 45000,
    stock: 20,
    category: "electronics",
    brand: "hp",
  },
];

describe("RedisCheckpointSaver", () => {
  it("persists and reloads LangGraph thread checkpoints via Redis", async () => {
    mockRedisStore.clear();
    const saver1 = new RedisCheckpointSaver();
    const config = { configurable: { thread_id: "user-cp:sess-1", checkpoint_ns: "" } };

    await saver1.put(
      config,
      {
        v: 1,
        id: "cp-1",
        ts: new Date().toISOString(),
        channel_values: { userMessage: "Find phones", currentStepIndex: 1 },
        channel_versions: {},
        versions_seen: {},
      },
      { source: "input", step: 0, parents: {} }
    );

    const saver2 = new RedisCheckpointSaver();
    const restored = await saver2.getTuple(config);
    expect(restored?.checkpoint.id).toBe("cp-1");
    expect(restored?.checkpoint.channel_values).toEqual(
      expect.objectContaining({ userMessage: "Find phones" })
    );
    expect(restored?.parentConfig).toBeUndefined();
  });
});

describe("LangGraph Phase 3 Workflows & Reference Resolution", () => {
  beforeEach(() => {
    mockRedisStore.clear();
    vi.clearAllMocks();

    mockFetchProductsFromCatalog.mockResolvedValue({
      success: true,
      data: CATALOG,
    });
    mockFetchProductById.mockImplementation(async (id: string) => {
      const p = CATALOG.find((c) => c._id === id);
      return p ? { success: true, data: p } : { success: false, error: "Not found" };
    });
    mockGenerateDiscoveryReply.mockResolvedValue("Here are matching catalog items.");
    mockGenerateComparisonReply.mockResolvedValue("Side-by-side comparison ready.");
    mockGenerateAgentSynthesisReply.mockImplementation(async ({ cartAction, cart }) => {
      if (cartAction?.message) return cartAction.message;
      if (cart) return `Cart has ${cart.itemCount} item(s), total ₹${cart.totalAmount}.`;
      return "Done.";
    });
    mockCallLlm.mockResolvedValue("Order and FAQ support answer.");
  });

  it("handles multi-intent query: discover phones under 20000 and add cheapest to cart", async () => {
    mockAddItemToCart.mockResolvedValueOnce({
      action: "add",
      success: true,
      productId: "6a70782ca3cdda178a3742cf",
      productName: "Nokia 16",
      quantity: 1,
      message: "Added **Nokia 16** (×1) to your cart.",
      cart: {
        items: [
          {
            productId: "6a70782ca3cdda178a3742cf",
            name: "Nokia 16",
            price: 10000,
            quantity: 1,
            stock: 91,
            imageUrl: null,
            productUrl: "/products/6a70782ca3cdda178a3742cf",
            lineTotal: 10000,
          },
        ],
        itemCount: 1,
        totalAmount: 10000,
      },
    });

    const res = await processChat({
      userId: "user-1",
      message: "Find phones under 20000 and add the cheapest one to my cart",
    });

    expect(res.executedTools).toEqual(["discover_products", "add_to_cart"]);
    expect(res.recommendations).toHaveLength(2);
    expect(mockAddItemToCart).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        productId: "6a70782ca3cdda178a3742cf", // Nokia 16 (₹10,000) is cheaper than Redmi Note 10 pro (₹15,000)
        quantity: 1,
      })
    );
    expect(res.cartAction?.success).toBe(true);
    expect(res.cart?.totalAmount).toBe(10000);
  });

  it("resolves pronouns across turns: discover -> add that one -> change its quantity to 3 -> remove it", async () => {
    const t1 = await processChat({
      userId: "user-ctx",
      message: "Show me Nokia phones",
    });
    expect(t1.recommendations?.[0]?.id).toBe("6a70782ca3cdda178a3742cf");

    mockAddItemToCart.mockResolvedValueOnce({
      action: "add",
      success: true,
      productId: "6a70782ca3cdda178a3742cf",
      productName: "Nokia 16",
      quantity: 1,
      message: "Added **Nokia 16** (×1) to your cart.",
      cart: {
        items: [
          {
            productId: "6a70782ca3cdda178a3742cf",
            name: "Nokia 16",
            price: 10000,
            quantity: 1,
            stock: 91,
            imageUrl: null,
            productUrl: "/products/6a70782ca3cdda178a3742cf",
            lineTotal: 10000,
          },
        ],
        itemCount: 1,
        totalAmount: 10000,
      },
    });

    const t2 = await processChat({
      userId: "user-ctx",
      sessionId: t1.sessionId,
      message: "Add that one to my cart",
    });
    expect(mockAddItemToCart).toHaveBeenCalledWith(
      expect.objectContaining({ productId: "6a70782ca3cdda178a3742cf" })
    );
    expect(t2.cartAction?.productId).toBe("6a70782ca3cdda178a3742cf");

    mockGetCartSummary.mockResolvedValue({
      success: true,
      cart: {
        items: [
          {
            productId: "6a70782ca3cdda178a3742cf",
            name: "Nokia 16",
            price: 10000,
            quantity: 1,
            stock: 91,
            imageUrl: null,
            productUrl: "/products/6a70782ca3cdda178a3742cf",
            lineTotal: 10000,
          },
        ],
        itemCount: 1,
        totalAmount: 10000,
      },
    });
    mockUpdateCartItemQuantity.mockResolvedValueOnce({
      action: "update",
      success: true,
      productId: "6a70782ca3cdda178a3742cf",
      productName: "Nokia 16",
      quantity: 3,
      message: "Updated **Nokia 16** quantity to 3.",
      cart: {
        items: [
          {
            productId: "6a70782ca3cdda178a3742cf",
            name: "Nokia 16",
            price: 10000,
            quantity: 3,
            stock: 91,
            imageUrl: null,
            productUrl: "/products/6a70782ca3cdda178a3742cf",
            lineTotal: 30000,
          },
        ],
        itemCount: 3,
        totalAmount: 30000,
      },
    });

    const t3 = await processChat({
      userId: "user-ctx",
      sessionId: t1.sessionId,
      message: "Change its quantity to 3",
    });
    expect(mockUpdateCartItemQuantity).toHaveBeenCalledWith(
      expect.objectContaining({
        productId: "6a70782ca3cdda178a3742cf",
        quantity: 3,
      })
    );
    expect(t3.cart?.itemCount).toBe(3);

    mockRemoveItemFromCart.mockResolvedValueOnce({
      action: "remove",
      success: true,
      productId: "6a70782ca3cdda178a3742cf",
      productName: "Nokia 16",
      quantity: 0,
      message: "Removed **Nokia 16** from your cart.",
      cart: { items: [], itemCount: 0, totalAmount: 0 },
    });

    const t4 = await processChat({
      userId: "user-ctx",
      sessionId: t1.sessionId,
      message: "Remove it from my cart",
    });
    expect(mockRemoveItemFromCart).toHaveBeenCalledWith(
      expect.objectContaining({ productId: "6a70782ca3cdda178a3742cf" })
    );
    expect(t4.cart?.itemCount).toBe(0);
  });

  it("handles multi-intent cart + order lookup query", async () => {
    mockGetCartSummary.mockResolvedValueOnce({
      success: true,
      cart: { items: [], itemCount: 0, totalAmount: 0 },
    });
    mockGetUserOrders.mockResolvedValueOnce({
      success: true,
      data: [
        {
          id: "674011112222333344445555",
          shortId: "#44445555",
          status: "CONFIRMED",
          productId: "6a70782ca3cdda178a3742cf",
          productName: "Nokia 16",
          quantity: 1,
          totalAmount: 10000,
          priceAtPurchase: 10000,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
    });
    mockGenerateAgentSynthesisReply.mockResolvedValueOnce(
      "Your cart is empty and your latest order #44445555 (Nokia 16) is CONFIRMED."
    );

    const res = await processChat({
      userId: "user-multi",
      message: "Show my cart and track my latest order",
    });

    expect(res.executedTools).toEqual(["get_cart", "lookup_orders"]);
    expect(res.cart?.itemCount).toBe(0);
    expect(res.reply).toContain("#44445555");
  });

  it("enforces explicit confirmation before cancelling an order and allows decline", async () => {
    const pendingObj = {
      id: "confirm-uuid-1",
      action: "cancel_order" as const,
      orderId: "67401111222233334444aaaa",
      shortOrderId: "#4444AAAA",
      productName: "Nokia 16",
      totalAmount: 10000,
      orderStatus: "CONFIRMED",
      summary: "Cancel order #4444AAAA — Nokia 16 (Qty: 1)",
      createdAt: Date.now(),
      expiresAt: Date.now() + 600000,
    };

    mockPrepareCancelOrderWorkflow.mockResolvedValueOnce({
      ok: true,
      pendingConfirmation: pendingObj,
      workflowResult: {
        workflow: "cancel_order",
        status: "awaiting_confirmation",
        orderId: pendingObj.orderId,
        shortOrderId: pendingObj.shortOrderId,
        orderStatus: "CONFIRMED",
        message: "Please confirm cancellation of #4444AAAA.",
      },
    });

    // Step 1: Request cancellation -> MUST NOT execute yet
    const s1 = await processChat({
      userId: "user-wf",
      message: "Cancel order #4444AAAA",
    });
    expect(mockExecuteConfirmedCancelOrder).not.toHaveBeenCalled();
    expect(s1.pendingConfirmation?.orderId).toBe(pendingObj.orderId);
    expect(s1.workflowResult?.status).toBe("awaiting_confirmation");

    // Step 2a: User declines -> clears confirmation and never executes
    const s2Decline = await processChat({
      userId: "user-wf",
      sessionId: s1.sessionId,
      message: "No, keep order",
    });
    expect(mockExecuteConfirmedCancelOrder).not.toHaveBeenCalled();
    expect(s2Decline.pendingConfirmation).toBeUndefined();
    expect(s2Decline.workflowResult?.status).toBe("cancelled_by_user");

    // Step 2b: Re-prepare & confirm -> executes cancellation once
    mockPrepareCancelOrderWorkflow.mockResolvedValueOnce({
      ok: true,
      pendingConfirmation: pendingObj,
      workflowResult: {
        workflow: "cancel_order",
        status: "awaiting_confirmation",
        orderId: pendingObj.orderId,
        shortOrderId: pendingObj.shortOrderId,
        orderStatus: "CONFIRMED",
        message: "Please confirm cancellation of #4444AAAA.",
      },
    });
    const s3 = await processChat({
      userId: "user-wf",
      sessionId: s1.sessionId,
      message: "Cancel order #4444AAAA",
    });

    mockExecuteConfirmedCancelOrder.mockResolvedValueOnce({
      workflow: "cancel_order",
      status: "executed",
      orderId: pendingObj.orderId,
      shortOrderId: pendingObj.shortOrderId,
      orderStatus: "CANCELLED",
      message: "Order **#4444AAAA** has been **cancelled**.",
    });

    const s4Confirm = await processChat({
      userId: "user-wf",
      sessionId: s3.sessionId,
      message: "Yes, confirm",
    });
    expect(mockExecuteConfirmedCancelOrder).toHaveBeenCalledTimes(1);
    expect(s4Confirm.workflowResult?.status).toBe("executed");
    expect(s4Confirm.pendingConfirmation).toBeUndefined();
  });

  it("guides return requests through confirmation to safe handoff", async () => {
    const pendingReturn = {
      id: "ret-uuid-1",
      action: "return_order" as const,
      orderId: "67401111222233334444bbbb",
      shortOrderId: "#4444BBBB",
      productName: "Redmi Note 10 pro",
      totalAmount: 15000,
      orderStatus: "DELIVERED",
      summary: "Return request for order #4444BBBB",
      createdAt: Date.now(),
      expiresAt: Date.now() + 600000,
    };

    mockPrepareReturnOrderWorkflow.mockResolvedValueOnce({
      ok: true,
      pendingConfirmation: pendingReturn,
      workflowResult: {
        workflow: "return_order",
        status: "awaiting_confirmation",
        orderId: pendingReturn.orderId,
        shortOrderId: pendingReturn.shortOrderId,
        orderStatus: "DELIVERED",
        message: "Confirm return item condition.",
      },
    });

    const r1 = await processChat({
      userId: "user-ret",
      message: "Return order #4444BBBB",
    });
    expect(r1.pendingConfirmation?.action).toBe("return_order");
    expect(mockExecuteConfirmedReturnWorkflow).not.toHaveBeenCalled();

    mockExecuteConfirmedReturnWorkflow.mockResolvedValueOnce({
      workflow: "return_order",
      status: "guided_handoff",
      orderId: pendingReturn.orderId,
      shortOrderId: pendingReturn.shortOrderId,
      orderStatus: "DELIVERED",
      message: "Please contact support@shopmicro.com with order #4444BBBB.",
    });

    const r2 = await processChat({
      userId: "user-ret",
      sessionId: r1.sessionId,
      message: "Yes, confirm",
    });
    expect(mockExecuteConfirmedReturnWorkflow).toHaveBeenCalledTimes(1);
    expect(r2.workflowResult?.status).toBe("guided_handoff");
  });
});

describe("HTTP /api/assistant/chat actionId idempotency", () => {
  let server: ReturnType<typeof app.listen>;
  let baseUrl: string;

  beforeEach(async () => {
    mockRedisStore.clear();
    vi.clearAllMocks();
    mockFetchProductsFromCatalog.mockResolvedValue({ success: true, data: CATALOG });
    mockGenerateAgentSynthesisReply.mockResolvedValue("Added Nokia 16 to your cart.");

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("deduplicates repeated POST /api/assistant/chat requests with the same actionId", async () => {
    const token = generateToken({ userId: "user-idem", role: "USER" });
    mockAddItemToCart.mockResolvedValue({
      action: "add",
      success: true,
      productId: "6a70782ca3cdda178a3742cf",
      productName: "Nokia 16",
      quantity: 1,
      message: "Added **Nokia 16** (×1) to your cart.",
      cart: {
        items: [
          {
            productId: "6a70782ca3cdda178a3742cf",
            name: "Nokia 16",
            price: 10000,
            quantity: 1,
            stock: 91,
            imageUrl: null,
            productUrl: "/products/6a70782ca3cdda178a3742cf",
            lineTotal: 10000,
          },
        ],
        itemCount: 1,
        totalAmount: 10000,
      },
    });

    const r1 = await fetch(`${baseUrl}/api/assistant/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        message: "Add Nokia 16 to my cart",
        actionId: "btn-add-nokia-001",
      }),
    });
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as any;
    const sessionId = b1.data.sessionId;

    // Exact retry with same sessionId & actionId must NOT re-execute addItemToCart
    const r2 = await fetch(`${baseUrl}/api/assistant/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        message: "Add Nokia 16 to my cart",
        sessionId,
        actionId: "btn-add-nokia-001",
      }),
    });
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as any;

    expect(mockAddItemToCart).toHaveBeenCalledTimes(1);
    expect(b2.data.cartAction.productId).toBe("6a70782ca3cdda178a3742cf");
  });
});

// ─── Phase 3 regression: spec/attribute follow-up context bug ─────────────────

/**
 * REGRESSION TEST – Phase 3 Bug: Spec-only follow-up loses prior context.
 *
 * Reproduction:
 *   Turn 1: "Show me phones under ₹60,000" -> assistant displays recommendations.
 *   Turn 2: "It should have 8GB RAM"        -> BEFORE fix: asks for category/budget again.
 *                                              AFTER fix:  searches with merged context.
 *
 * Also covers subsequent context-preserving turns:
 *   "Show cheaper options", "Compare the first two", "Which one would you recommend?"
 */
describe("Phase 3 regression: spec follow-up preserves category and budget context", () => {
  // Extended catalog that includes phones with/without 8GB RAM mentions
  const PHONE_CATALOG: CatalogProduct[] = [
    {
      _id: "aaa000000000000000000001",
      name: "Nokia G60 5G",
      description: "Nokia smartphone with 8GB RAM, 5G support, 128GB storage",
      price: 25000,
      stock: 15,
      category: "electronics",
      brand: "nokia",
    },
    {
      _id: "aaa000000000000000000002",
      name: "Redmi Note 13 Pro",
      description: "Redmi smartphone with 8GB RAM and AMOLED display",
      price: 28000,
      stock: 20,
      category: "electronics",
      brand: "redmi",
    },
    {
      _id: "aaa000000000000000000003",
      name: "Samsung Galaxy A55",
      description: "Samsung mid-range smartphone with 6GB RAM",
      price: 38000,
      stock: 10,
      category: "electronics",
      brand: "samsung",
    },
    {
      _id: "aaa000000000000000000004",
      name: "OnePlus Nord CE4",
      description: "OnePlus smartphone with 8GB RAM and fast charging",
      price: 24000,
      stock: 12,
      category: "electronics",
      brand: "oneplus",
    },
    {
      _id: "aaa000000000000000000005",
      name: "iPhone SE 3rd Gen",
      description: "Apple compact iPhone with 4GB RAM",
      price: 49000,
      stock: 8,
      category: "electronics",
      brand: "apple",
    },
  ];

  beforeEach(() => {
    mockRedisStore.clear();
    vi.clearAllMocks();
    mockFetchProductsFromCatalog.mockResolvedValue({
      success: true,
      data: PHONE_CATALOG,
    });
    mockFetchCategories.mockResolvedValue(["electronics", "fashion"]);
    mockFetchBrands.mockResolvedValue([
      "nokia", "redmi", "samsung", "apple", "oneplus",
    ]);
    mockGenerateDiscoveryReply.mockImplementation(async ({ recommendations }: { recommendations?: any[] }) => {
      if (!recommendations || recommendations.length === 0) {
        return "No matching products found.";
      }
      return `Here are ${recommendations.length} phone(s): ${recommendations.map((r: any) => r.name).join(", ")}.`;
    });
    mockGenerateAgentSynthesisReply.mockImplementation(async ({ recommendations }: { recommendations?: any[] }) => {
      if (!recommendations || recommendations.length === 0) {
        return "No matching products found.";
      }
      return `Here are ${recommendations.length} phone(s): ${recommendations.map((r: any) => r.name).join(", ")}.`;
    });
    mockGenerateComparisonReply.mockResolvedValue("Side-by-side comparison ready.");
  });

  it("Turn 1: discovers phones under 60000 with product recommendations", async () => {
    const t1 = await processChat({
      userId: "reg-user-1",
      message: "Show me phones under 60000",
    });

    // Must find phone recommendations (not ask for clarification)
    expect(t1.intent).not.toBe("clarification_needed");
    expect(t1.clarifyingQuestions).toBeUndefined();
    expect(t1.recommendations).toBeDefined();
    expect(t1.recommendations!.length).toBeGreaterThan(0);

    // All returned products should be phones (electronics category)
    for (const rec of t1.recommendations!) {
      expect(rec.category).toBe("electronics");
      expect(rec.price).toBeLessThanOrEqual(60000);
    }

    // Session and discoveryContext must be persisted for the next turn
    expect(t1.sessionId).toBeTruthy();
    expect(t1.extractedRequirements?.maxPrice).toBe(60000);
  });

  it("Turn 2: 'It should have 8GB RAM.' inherits phones + ₹60,000 budget, searches catalog again, and displays ONLY 8GB RAM phones", async () => {
    // Turn 1
    const t1 = await processChat({
      userId: "reg-user-bug",
      message: "Show me phones under ₹60,000",
    });
    expect(t1.recommendations!.length).toBe(5);
    expect(mockFetchProductsFromCatalog).toHaveBeenCalledTimes(1);

    // Turn 2 — exact reproduction of the bug turn
    const t2 = await processChat({
      userId: "reg-user-bug",
      sessionId: t1.sessionId,
      message: "It should have 8GB RAM.",
    });

    // Must search the Product Service catalog again
    expect(mockFetchProductsFromCatalog).toHaveBeenCalledTimes(2);

    // Must NOT ask the user to re-specify category, budget, or intended use
    expect(t2.intent).not.toBe("clarification_needed");
    expect(t2.clarifyingQuestions).toBeUndefined();
    expect(t2.reply).not.toMatch(
      /what (product|category|type)|what.*budget|specify.*budget|specify.*category|intended use|tell me.*category|tell me.*budget/i
    );

    // Must have executed discover_products and returned ONLY matching 8GB RAM phones
    expect(t2.executedTools).toContain("discover_products");
    expect(t2.recommendations).toBeDefined();
    const names = t2.recommendations!.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining(["Nokia G60 5G", "Redmi Note 13 Pro", "OnePlus Nord CE4"])
    );
    expect(names).not.toContain("Samsung Galaxy A55"); // 6GB RAM must be excluded
    expect(names).not.toContain("iPhone SE 3rd Gen"); // 4GB RAM must be excluded
    expect(t2.recommendations).toHaveLength(3);

    // Category, productType, and ₹60,000 maxPrice must be preserved from previous turn
    expect(t2.extractedRequirements?.category).toBe("electronics");
    expect(t2.extractedRequirements?.productType).toBe("phone");
    expect(t2.extractedRequirements?.maxPrice).toBe(60000);

    // Only clean 8GB RAM spec (no conversational filler like "it should")
    expect(t2.extractedRequirements?.specifications).toEqual(["8gb ram"]);

    // All returned phones must respect the ₹60,000 budget
    for (const rec of t2.recommendations!) {
      expect(rec.price).toBeLessThanOrEqual(60000);
    }
  });

  it("Turn 2 (mixed missing + explicit mismatch): never treats missing RAM as negative match, explains catalog gap, asks consent, and excludes explicit 6GB RAM mismatch when proceeding", async () => {
    const NO_8GB_CATALOG: CatalogProduct[] = [
      {
        _id: "bbb000000000000000000001",
        name: "Nokia 16",
        description: "Nokia flagship",
        price: 10000,
        stock: 91,
        category: "electronics",
        brand: "nokia",
      },
      {
        _id: "bbb000000000000000000002",
        name: "Samsung Galaxy A55",
        description: "Samsung smartphone with 6GB RAM",
        price: 38000,
        stock: 10,
        category: "electronics",
        brand: "samsung",
      },
    ];
    mockFetchProductsFromCatalog.mockResolvedValue({
      success: true,
      data: NO_8GB_CATALOG,
    });
    mockGenerateDiscoveryReply.mockReset();
    mockGenerateDiscoveryReply
      .mockResolvedValueOnce("Here are 2 phones under ₹60,000.")
      .mockRejectedValueOnce(new Error("fallback test"));

    const t1 = await processChat({
      userId: "reg-user-nomatch",
      message: "Show me phones under ₹60,000",
    });
    expect(t1.recommendations).toHaveLength(2);

    const t2 = await processChat({
      userId: "reg-user-nomatch",
      sessionId: t1.sessionId,
      message: "It should have 8GB RAM.",
    });

    // Must explain RAM isn't stored across listings (while noting Samsung's 6GB RAM mismatch)
    // and ask whether customer wants recommendations using available info.
    expect(t2.executedTools).toContain("discover_products");
    expect(t2.extractedRequirements?.productType).toBe("phone");
    expect(t2.extractedRequirements?.maxPrice).toBe(60000);
    expect(t2.extractedRequirements?.specifications).toEqual(["8gb ram"]);
    expect(t2.recommendations).toEqual([]);
    expect(t2.reply).toMatch(/8gb ram/i);
    expect(t2.reply).toMatch(/not\s+stored|don't include/i);
    expect(t2.reply).toMatch(/Samsung Galaxy A55 lists 6GB RAM/i);
    expect(t2.reply).toMatch(/would you like/i);

    // Turn 3: Customer agrees -> continues discovery preserving phone + ₹60,000,
    // keeping Nokia 16 (missing RAM is never negative) and excluding Samsung (6GB explicit mismatch)
    const t3 = await processChat({
      userId: "reg-user-nomatch",
      sessionId: t1.sessionId,
      message: "Yes, show me recommendations",
    });
    expect(t3.recommendations).toHaveLength(1);
    expect(t3.recommendations![0].name).toBe("Nokia 16");
    expect(t3.reply).toMatch(/8gb ram/i);
  });

  it("Turn 2 (100% explicit mismatches): returns zero matches when all phones reliably disclose conflicting RAM", async () => {
    const ALL_MISMATCH_CATALOG: CatalogProduct[] = [
      {
        _id: "bbb000000000000000000011",
        name: "Nokia C32",
        description: "Nokia smartphone with 4GB RAM",
        price: 10000,
        stock: 91,
        category: "electronics",
        brand: "nokia",
      },
      {
        _id: "bbb000000000000000000012",
        name: "Samsung Galaxy A55",
        description: "Samsung smartphone with 6GB RAM",
        price: 38000,
        stock: 10,
        category: "electronics",
        brand: "samsung",
      },
    ];
    mockFetchProductsFromCatalog.mockResolvedValue({
      success: true,
      data: ALL_MISMATCH_CATALOG,
    });
    mockGenerateDiscoveryReply.mockReset();
    mockGenerateDiscoveryReply
      .mockResolvedValueOnce("Here are 2 phones under ₹60,000.")
      .mockRejectedValueOnce(new Error("fallback test"));

    const t1 = await processChat({
      userId: "reg-user-allmismatch",
      message: "Show me phones under ₹60,000",
    });
    expect(t1.recommendations).toHaveLength(2);

    const t2 = await processChat({
      userId: "reg-user-allmismatch",
      sessionId: t1.sessionId,
      message: "It should have 8GB RAM.",
    });

    expect(t2.intent).not.toBe("clarification_needed");
    expect(t2.clarifyingQuestions).toBeUndefined();
    expect(t2.executedTools).toContain("discover_products");
    expect(t2.recommendations).toEqual([]);
    expect(t2.reply).toMatch(/couldn't find/i);
    expect(t2.reply).toMatch(/phone/i);
    expect(t2.reply).toMatch(/60,000/);
    expect(t2.reply).toMatch(/8gb ram/i);
  });

  it("retains full context across a continuous 5-turn conversation: phones -> 8GB RAM -> Compare first two -> Which recommend -> Show cheaper options", async () => {
    const t1 = await processChat({
      userId: "reg-user-seq",
      message: "Show me phones under ₹60,000",
    });
    expect(t1.recommendations).toHaveLength(5);

    const t2 = await processChat({
      userId: "reg-user-seq",
      sessionId: t1.sessionId,
      message: "It should have 8GB RAM.",
    });
    expect(t2.recommendations).toHaveLength(3);
    expect(t2.extractedRequirements?.maxPrice).toBe(60000);
    expect(t2.extractedRequirements?.specifications).toEqual(["8gb ram"]);

    const t3 = await processChat({
      userId: "reg-user-seq",
      sessionId: t1.sessionId,
      message: "Compare the first two",
    });
    expect(t3.executedTools).toContain("compare_products");
    expect(t3.comparison).toBeDefined();
    expect(t3.comparison!.products).toHaveLength(2);
    for (const p of t3.comparison!.products) {
      expect(p.description.toLowerCase()).toContain("8gb ram");
    }

    const t4 = await processChat({
      userId: "reg-user-seq",
      sessionId: t1.sessionId,
      message: "Which one would you recommend?",
    });
    expect(t4.intent).not.toBe("clarification_needed");
    expect(t4.clarifyingQuestions).toBeUndefined();
    expect(t4.extractedRequirements?.category).toBe("electronics");
    expect(t4.extractedRequirements?.productType).toBe("phone");
    expect(t4.extractedRequirements?.maxPrice).toBe(60000);
    expect(t4.extractedRequirements?.specifications).toEqual(["8gb ram"]);
    expect(t4.recommendations!.length).toBeGreaterThan(0);

    const t5 = await processChat({
      userId: "reg-user-seq",
      sessionId: t1.sessionId,
      message: "Show cheaper options",
    });
    expect(t5.intent).not.toBe("clarification_needed");
    expect(t5.clarifyingQuestions).toBeUndefined();
    expect(t5.extractedRequirements?.category).toBe("electronics");
    expect(t5.extractedRequirements?.productType).toBe("phone");
    expect(t5.extractedRequirements?.specifications).toEqual(["8gb ram"]);
    expect(t5.extractedRequirements?.sortPreference).toBe("price_asc");
    expect(t5.recommendations!.length).toBeGreaterThan(0);
    expect(t5.recommendations![0].name).toBe("OnePlus Nord CE4");
  });

  it("preserves LangGraph Redis checkpoint state when runAssistantGraph is invoked across turns without passing discoveryContext", async () => {
    const out1 = await runAssistantGraph({
      userId: "reg-lg-user",
      sessionId: "reg-lg-session",
      userMessage: "Show me phones under ₹60,000",
      history: [],
    });
    expect(out1.recommendations).toHaveLength(5);

    // Invoke Turn 2 omitting discoveryContext — reducer + RedisCheckpointSaver must restore it
    const out2 = await runAssistantGraph({
      userId: "reg-lg-user",
      sessionId: "reg-lg-session",
      userMessage: "It should have 8GB RAM.",
      history: [],
    });
    expect(out2.intent).not.toBe("clarification_needed");
    expect(out2.clarifyingQuestions).toBeUndefined();
    expect(out2.extractedRequirements?.productType).toBe("phone");
    expect(out2.extractedRequirements?.maxPrice).toBe(60000);
    expect(out2.extractedRequirements?.specifications).toEqual(["8gb ram"]);
    expect(out2.recommendations).toHaveLength(3);
  });

  it("rescues context if LLM planner or requirement extractor mistakenly classifies 'It should have 8GB RAM.' as clarification", async () => {
    const t1 = await processChat({
      userId: "reg-rescue-user",
      message: "Show me phones under ₹60,000",
    });
    expect(t1.recommendations).toHaveLength(5);

    // Simulate LLM planner wrongly returning route="clarify" and extractor returning clarification_needed
    vi.mocked(planAgentTurn).mockResolvedValueOnce({
      route: "clarify",
      steps: [],
      clarifyingQuestions: ["What product category are you looking for?"],
    });
    vi.mocked(extractProductRequirements).mockResolvedValueOnce({
      intentType: "clarification_needed",
      category: null,
      productType: null,
      brand: null,
      minPrice: null,
      maxPrice: null,
      keywords: [],
      specifications: [],
      intendedUsage: null,
      inStockOnly: true,
      sortPreference: "relevance",
      followUpAction: "none",
      compareTargetIndices: [],
      compareTargetNames: [],
      missingCriticalInfo: ["category", "budget"],
    });

    const t2 = await processChat({
      userId: "reg-rescue-user",
      sessionId: t1.sessionId,
      message: "It should have 8GB RAM.",
    });

    expect(t2.intent).not.toBe("clarification_needed");
    expect(t2.clarifyingQuestions).toBeUndefined();
    expect(t2.extractedRequirements?.productType).toBe("phone");
    expect(t2.extractedRequirements?.maxPrice).toBe(60000);
    expect(t2.extractedRequirements?.specifications).toEqual(["8gb ram"]);
    expect(t2.recommendations).toHaveLength(3);
  });

  it("Turn 3: 'Show cheaper options' still retains phones + 8GB RAM context", async () => {
    const t1 = await processChat({
      userId: "reg-user-cheaper",
      message: "Show me phones under 60000",
    });

    const t2 = await processChat({
      userId: "reg-user-cheaper",
      sessionId: t1.sessionId,
      message: "It should have 8GB RAM",
    });

    expect(t2.intent).not.toBe("clarification_needed");

    const t3 = await processChat({
      userId: "reg-user-cheaper",
      sessionId: t1.sessionId,
      message: "Show cheaper options",
    });

    expect(t3.intent).not.toBe("clarification_needed");
    expect(t3.clarifyingQuestions).toBeUndefined();
    expect(t3.executedTools).toContain("discover_products");
    expect(t3.extractedRequirements?.category).toBe("electronics");

    // "Cheaper" means sort ascending; max price should be tightened
    expect(t3.extractedRequirements?.sortPreference).toBe("price_asc");
  });

  it("Turn 4: 'Compare the first two' retains phone context from previous recommendations", async () => {
    const t1 = await processChat({
      userId: "reg-user-compare",
      message: "Show me phones under 60000",
    });

    const t2 = await processChat({
      userId: "reg-user-compare",
      sessionId: t1.sessionId,
      message: "It should have 8GB RAM",
    });

    // Need at least 2 recommendations to compare
    expect(t2.recommendations!.length).toBeGreaterThanOrEqual(2);

    const t3 = await processChat({
      userId: "reg-user-compare",
      sessionId: t1.sessionId,
      message: "Compare the first two",
    });

    expect(t3.executedTools).toContain("compare_products");
    // comparison must reference the phones from the previous turn
    expect(t3.comparison).toBeDefined();
    expect(t3.comparison!.products.length).toBe(2);
    // Should NOT be asking for clarification
    expect(t3.intent).not.toBe("clarification_needed");
  });

  it("Turn 5: 'Which one would you recommend?' retains context without asking for category", async () => {
    const t1 = await processChat({
      userId: "reg-user-recommend",
      message: "Show me phones under 60000",
    });

    const t2 = await processChat({
      userId: "reg-user-recommend",
      sessionId: t1.sessionId,
      message: "It should have 8GB RAM",
    });

    expect(t2.recommendations!.length).toBeGreaterThan(0);

    const t3 = await processChat({
      userId: "reg-user-recommend",
      sessionId: t1.sessionId,
      message: "Which one would you recommend?",
    });

    // Should NOT clarify; should use existing context to give a recommendation
    expect(t3.clarifyingQuestions).toBeUndefined();
    expect(t3.reply).not.toMatch(
      /what (product|category|type)|what.*budget|specify.*budget/i
    );
    // No re-ask for category or budget
    expect(t3.intent).not.toBe("clarification_needed");
  });

  it("unit: extractRequirementsFallback classifies '8GB RAM' follow-up as follow_up_refinement", () => {
    const previous = {
      lastRequirements: {
        intentType: "product_discovery" as const,
        category: "electronics",
        productType: "phone",
        brand: null,
        minPrice: null,
        maxPrice: 60000,
        keywords: ["phone"],
        specifications: [],
        intendedUsage: null,
        inStockOnly: true,
        sortPreference: "relevance" as const,
        followUpAction: "none" as const,
        compareTargetIndices: [],
        compareTargetNames: [],
        missingCriticalInfo: [],
      },
      lastRecommendedProducts: [],
      updatedAt: Date.now(),
    };

    const result = extractRequirementsFallback(
      "It should have 8GB RAM",
      previous,
      ["electronics"],
      ["nokia", "redmi", "samsung"]
    );

    // Must be treated as a refinement, NOT clarification_needed
    expect(result.intentType).toBe("follow_up_refinement");
    expect(result.followUpAction).toBe("refine");
    expect(result.specifications).toEqual(["8gb ram"]);
  });

  it("unit: mergeFollowUpRequirements inherits category, maxPrice, and merges specs", () => {
    const previous = {
      lastRequirements: {
        intentType: "product_discovery" as const,
        category: "electronics",
        productType: "phone",
        brand: null,
        minPrice: null,
        maxPrice: 60000,
        keywords: ["phone"],
        specifications: [],
        intendedUsage: null,
        inStockOnly: true,
        sortPreference: "relevance" as const,
        followUpAction: "none" as const,
        compareTargetIndices: [],
        compareTargetNames: [],
        missingCriticalInfo: [],
      },
      lastRecommendedProducts: [],
      updatedAt: Date.now(),
    };

    const extracted = extractRequirementsFallback(
      "It should have 8GB RAM",
      previous,
      ["electronics"],
      ["nokia"]
    );

    const merged = mergeFollowUpRequirements(extracted, previous);

    // Category and budget inherited from previous turn
    expect(merged.category).toBe("electronics");
    expect(merged.productType).toBe("phone");
    expect(merged.maxPrice).toBe(60000);

    // Spec from follow-up message must be present
    const specsLower = merged.specifications.join(" ").toLowerCase();
    expect(specsLower).toMatch(/8gb|ram/);

    // Intent normalised to product_discovery for search
    expect(merged.intentType).toBe("product_discovery");
  });

  it("unit: extractRequirementsFallback with no prior context treats '8GB RAM' as clarification_needed", () => {
    // Without prior context, "It should have 8GB RAM" is ambiguous (what product?)
    const result = extractRequirementsFallback(
      "It should have 8GB RAM",
      undefined,  // no previous context
      ["electronics"],
      ["nokia"]
    );

    // Without context, we cannot know what product they want
    expect(result.intentType).toBe("clarification_needed");
  });

  it("does not hijack cart add ('Add the second option to my cart') after phone recommendations", async () => {
    const t1 = await processChat({
      userId: "reg-cart-option",
      message: "Show me phones under ₹60,000",
    });
    expect(t1.recommendations!.length).toBeGreaterThanOrEqual(2);

    const second = t1.recommendations![1];
    mockAddItemToCart.mockResolvedValueOnce({
      action: "add",
      success: true,
      productId: second.id,
      productName: second.name,
      quantity: 1,
      message: `Added **${second.name}** (×1) to your cart.`,
      cart: {
        items: [
          {
            productId: second.id,
            name: second.name,
            price: second.price,
            quantity: 1,
            stock: second.stock,
            imageUrl: null,
            productUrl: second.productUrl,
            lineTotal: second.price,
          },
        ],
        itemCount: 1,
        totalAmount: second.price,
      },
    });

    const t2 = await processChat({
      userId: "reg-cart-option",
      sessionId: t1.sessionId,
      message: "Add the second option to my cart",
    });

    expect(t2.executedTools).toEqual(["add_to_cart"]);
    expect(mockAddItemToCart).toHaveBeenCalledWith(
      expect.objectContaining({ productId: second.id })
    );
  });
});

// ─── Real ShopMicro Catalog Regression: Missing RAM & Follow-Up Consent Flow ──

describe("Regression: Real ShopMicro phone catalog (no RAM specs) & consent follow-up", () => {
  const REAL_SHOPMICRO_CATALOG: CatalogProduct[] = [
    {
      _id: "6a8f387d3aa6eabfc4f079ae",
      name: "HP laptop",
      description: "Best laptop",
      price: 45000,
      stock: 97,
      category: "electronics",
    },
    {
      _id: "6a89faac479cce548623aa01",
      name: "Car Phone Holder",
      description: "Adjustable dashboard and air vent phone holder",
      price: 699,
      stock: 79,
      category: "car accessories",
      brand: "portronics",
    },
    {
      _id: "6a70782ca3cdda178a3742cf",
      name: "Nokia 16",
      description: "Nokia flagship",
      price: 10000,
      stock: 91,
      category: "electronics",
      brand: "nokia",
    },
    {
      _id: "6a688cedb360b79985e09af6",
      name: "Redmi Note 10 pro",
      description: "Latest Readme phone",
      price: 15000,
      stock: 1,
      category: "electronics",
      brand: "redmi",
    },
    {
      _id: "6a688d1db360b79985e09af7",
      name: "iPhone 18 Pro Max",
      description: "Latest Apple phone",
      price: 35990,
      stock: 2,
      category: "electronics",
      brand: "apple",
    },
    {
      _id: "6a688d3fb360b79985e09af8",
      name: "Nothing (4a) Pro 5G",
      description: "Latest Nothing phone",
      price: 59999,
      stock: 8266,
      category: "electronics",
      brand: "nothing",
    },
    {
      _id: "6a685736701a4c5d47ffc933",
      name: "Google pixel 10 Pro",
      description: "Latest Google phone",
      price: 60000,
      stock: 6,
      category: "electronics",
      brand: "google",
    },
    {
      _id: "6a89faac479cce548623a9d4",
      name: "Apple iPhone 15",
      description: "Premium smartphone with advanced camera and powerful performance",
      price: 79999,
      stock: 30,
      category: "electronics",
      brand: "apple",
    },
    {
      _id: "6a89faac479cce548623a9d3",
      name: "Samsung Galaxy S24 Ultra",
      description: "Flagship Android smartphone with premium camera and display",
      price: 129999,
      stock: 25,
      category: "electronics",
      brand: "samsung",
    },
  ];

  beforeEach(() => {
    mockRedisStore.clear();
    vi.clearAllMocks();
    mockFetchProductsFromCatalog.mockResolvedValue({
      success: true,
      data: REAL_SHOPMICRO_CATALOG,
    });
    mockFetchCategories.mockResolvedValue(["electronics", "car accessories"]);
    mockFetchBrands.mockResolvedValue([
      "nokia", "redmi", "apple", "nothing", "google", "samsung", "hp", "portronics",
    ]);
    mockGenerateDiscoveryReply.mockImplementation(
      async ({
        recommendations,
        acknowledgedUnavailableSpecifications,
      }: {
        recommendations?: any[];
        acknowledgedUnavailableSpecifications?: string[];
      }) => {
        if (!recommendations || recommendations.length === 0) {
          return "No matching products found.";
        }
        const prefix =
          acknowledgedUnavailableSpecifications &&
          acknowledgedUnavailableSpecifications.length > 0
            ? `Our catalog doesn't list ${acknowledgedUnavailableSpecifications.join(", ")}, so here are matches based on available product info: `
            : "Here are matching phones: ";
        return `${prefix}${recommendations.map((r: any) => r.name).join(", ")}.`;
      }
    );
    mockGenerateComparisonReply.mockResolvedValue(
      "Comparison based strictly on available catalog fields."
    );
  });

  it("explains missing RAM, asks consent, continues with preserved category/budget on 'Yes', and keeps memory across cheaper/compare turns", async () => {
    // Turn 1: Initial discovery
    const t1 = await processChat({
      userId: "real-user-1",
      message: "Show me phones under ₹60,000",
    });
    expect(t1.recommendations).toHaveLength(5);

    // Turn 2: Request unavailable RAM spec -> must explain, ask consent, NOT fabricate or hard-filter
    const t2 = await processChat({
      userId: "real-user-1",
      sessionId: t1.sessionId,
      message: "It should have 8GB RAM.",
    });
    expect(t2.recommendations).toEqual([]);
    expect(t2.reply).toMatch(/8gb ram/i);
    expect(t2.reply).toMatch(/not stored|don't include/i);
    expect(t2.reply).toMatch(/would you like/i);
    expect(t2.reply).toMatch(/available product information/i);

    // Turn 3: Customer agrees ("Yes") -> continues discovery preserving phone + ₹60,000 budget
    const t3 = await processChat({
      userId: "real-user-1",
      sessionId: t1.sessionId,
      message: "Yes",
    });
    expect(t3.intent).toBe("product_discovery");
    expect(t3.extractedRequirements?.category).toBe("electronics");
    expect(t3.extractedRequirements?.productType).toBe("phone");
    expect(t3.extractedRequirements?.maxPrice).toBe(60000);
    expect(t3.recommendations).toHaveLength(5);
    expect(mockGenerateDiscoveryReply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        acknowledgedUnavailableSpecifications: ["8gb ram"],
      })
    );
    for (const p of t3.recommendations!) {
      expect(p.price).toBeLessThanOrEqual(60000);
      expect(p.rating).toBeNull();
      expect(p.specifications.join(" ")).not.toMatch(/\bram\b/i);
    }

    // Turn 4: Compare first two works seamlessly with real fields only
    const t4 = await processChat({
      userId: "real-user-1",
      sessionId: t1.sessionId,
      message: "Compare the first two",
    });
    expect(t4.executedTools).toContain("compare_products");
    expect(t4.comparison?.products).toHaveLength(2);
    const ratingRow = t4.comparison!.attributes.find((a) => a.attribute === "Rating");
    expect(ratingRow?.values[0].value).toBe("Not available");

    // Turn 5: Follow-up "Show cheaper options" does NOT re-ask about RAM
    const t5 = await processChat({
      userId: "real-user-1",
      sessionId: t1.sessionId,
      message: "Show cheaper options",
    });
    expect(t5.intent).not.toBe("clarification_needed");
    expect(t5.extractedRequirements?.sortPreference).toBe("price_asc");
    expect(t5.recommendations!.length).toBeGreaterThan(0);
    expect(t5.recommendations![0].name).toBe("Nokia 16");
  });

  it("preserves supported specs (e.g. 5G) along with category and budget after customer agrees to skip unavailable RAM", async () => {
    const t1 = await processChat({
      userId: "real-user-5g-ram",
      message: "Find me a 5G phone under ₹60,000 with 8GB RAM",
    });
    expect(t1.recommendations).toEqual([]);
    expect(t1.reply).toMatch(/8gb ram/i);
    expect(t1.reply).toMatch(/5g/i);
    expect(t1.reply).toMatch(/would you like/i);

    const t2 = await processChat({
      userId: "real-user-5g-ram",
      sessionId: t1.sessionId,
      message: "Sure, go ahead",
    });
    expect(t2.recommendations).toHaveLength(1);
    expect(t2.recommendations![0].name).toBe("Nothing (4a) Pro 5G");
    expect(t2.recommendations![0].price).toBeLessThanOrEqual(60000);
  });

  it("allows direct available-spec discovery ('5G phone under 60000') without extra confirmation prompt", async () => {
    const t1 = await processChat({
      userId: "real-user-5g-only",
      message: "Show me 5G phones under ₹60,000",
    });
    expect(t1.intent).toBe("product_discovery");
    expect(t1.recommendations).toHaveLength(1);
    expect(t1.recommendations![0].name).toBe("Nothing (4a) Pro 5G");
  });

  it("preserves Turn 1 product references if customer declines or compares instead of consenting", async () => {
    const t1 = await processChat({
      userId: "real-user-ref",
      message: "Show me phones under ₹60,000",
    });
    expect(t1.recommendations!.length).toBeGreaterThanOrEqual(2);

    // Turn 2 asks unavailable 8GB RAM
    const t2 = await processChat({
      userId: "real-user-ref",
      sessionId: t1.sessionId,
      message: "It should have 8GB RAM",
    });
    expect(t2.recommendations).toEqual([]);

    // Turn 3 compares the first two products from Turn 1 -> references were preserved!
    const t3 = await processChat({
      userId: "real-user-ref",
      sessionId: t1.sessionId,
      message: "Compare the first two",
    });
    expect(t3.executedTools).toContain("compare_products");
    expect(t3.comparison?.products).toHaveLength(2);
    expect(t3.comparison!.products[0].id).toBe(t1.recommendations![0].id);
  });

  it("handles customer declining ('No thanks') politely without dumping unfiltered products", async () => {
    const t1 = await processChat({
      userId: "real-user-decline",
      message: "Find me a phone under ₹30,000 with 8GB RAM",
    });
    expect(t1.reply).toMatch(/would you like/i);

    const t2 = await processChat({
      userId: "real-user-decline",
      sessionId: t1.sessionId,
      message: "No thanks",
    });
    expect(t2.recommendations).toEqual([]);
    expect(t2.reply).toMatch(/understood/i);
  });

  it("supports missing-RAM explanation and follow-up consent on dedicated processDiscover endpoint", async () => {
    const d1 = await processDiscover({
      userId: "real-discover-user",
      query: "Phone under 30000 with 8GB RAM",
    });
    expect(d1.recommendations).toEqual([]);
    expect(d1.reply).toMatch(/8gb ram/i);
    expect(d1.reply).toMatch(/would you like/i);

    const d2 = await processDiscover({
      userId: "real-discover-user",
      sessionId: d1.sessionId,
      query: "Yes, show me recommendations",
    });
    expect(d2.recommendations.length).toBe(2);
    const names = d2.recommendations.map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(["Nokia 16", "Redmi Note 10 pro"]));
  });

  it("deterministic fallback reply includes missing-RAM disclaimer and never invents RAM values", async () => {
    mockGenerateDiscoveryReply.mockRejectedValue(new Error("Gemini unavailable"));

    const t1 = await processChat({
      userId: "real-fallback-user",
      message: "Find me a phone under ₹20,000 with 8GB RAM",
    });
    expect(t1.reply).toMatch(/would you like/i);

    const t2 = await processChat({
      userId: "real-fallback-user",
      sessionId: t1.sessionId,
      message: "Yes",
    });
    expect(t2.recommendations).toHaveLength(2);
    expect(t2.reply).toMatch(/8gb ram/i);
    expect(t2.reply).toMatch(/doesn't include/i);
    expect(t2.reply).toContain("Nokia 16");
    expect(t2.reply).toContain("Redmi Note 10 pro");
  });
});
