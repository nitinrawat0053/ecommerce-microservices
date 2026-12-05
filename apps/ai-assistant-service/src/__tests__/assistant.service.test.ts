import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { AddressInfo } from "net";
import { generateToken } from "@packages/jwt";
import { chatRequestSchema, chatResponseSchema, orderIdArgSchema } from "../schemas/chat.schema.js";
import type { CatalogProduct } from "../tools/product.tool.js";

const {
  mockCallLlm,
  mockGenerateDiscoveryReply,
  mockGenerateComparisonReply,
  mockGenerateAgentSynthesisReply,
  mockRedisStore,
  mockRedisGet,
  mockRedisSetex,
  mockRedisSet,
  mockRedisDel,
  mockFetchProductsFromCatalog,
  mockFetchCategories,
  mockFetchBrands,
  mockExtractProductRequirements,
} = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    mockCallLlm: vi.fn(),
    mockGenerateDiscoveryReply: vi.fn(),
    mockGenerateComparisonReply: vi.fn(),
    mockGenerateAgentSynthesisReply: vi.fn(),
    mockRedisStore: store,
    mockRedisGet: vi.fn(async (key: string) => store.get(key) ?? null),
    mockRedisSetex: vi.fn(async (key: string, _ttl: number, val: string) => {
      store.set(key, val);
      return "OK";
    }),
    mockRedisSet: vi.fn(async (key: string, val: string) => {
      store.set(key, val);
      return "OK";
    }),
    mockRedisDel: vi.fn(async (key: string) => {
      store.delete(key);
      return 1;
    }),
    mockFetchProductsFromCatalog: vi.fn(),
    mockFetchCategories: vi.fn(async () => ["electronics", "fashion", "car accessories"]),
    mockFetchBrands: vi.fn(async () => ["apple", "samsung", "hp", "redmi", "nokia"]),
    mockExtractProductRequirements: vi.fn(),
  };
});

vi.mock("../services/llm.service.js", () => ({
  callLlm: mockCallLlm,
  generateGroundedDiscoveryReply: mockGenerateDiscoveryReply,
  generateGroundedComparisonReply: mockGenerateComparisonReply,
  generateAgentSynthesisReply: mockGenerateAgentSynthesisReply,
}));

vi.mock("@packages/redis", () => ({
  redisClient: {
    get: mockRedisGet,
    setex: mockRedisSetex,
    set: mockRedisSet,
    del: mockRedisDel,
  },
}));

vi.mock("../tools/product.tool.js", async () => {
  const actual = await vi.importActual<typeof import("../tools/product.tool.js")>(
    "../tools/product.tool.js"
  );
  return {
    ...actual,
    fetchProductsFromCatalog: mockFetchProductsFromCatalog,
    fetchCategories: mockFetchCategories,
    fetchBrands: mockFetchBrands,
  };
});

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
    extractProductRequirements: mockExtractProductRequirements,
  };
});

import app from "../app.js";
import { processChat } from "../services/assistant.service.js";
import { extractRequirementsFallback } from "../services/requirement-extractor.service.js";

const LIVE_FIXTURE_CATALOG: CatalogProduct[] = [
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
    _id: "6a8f387d3aa6eabfc4f079ae",
    name: "HP laptop",
    description: "Best laptop",
    price: 45000,
    stock: 97,
    category: "electronics",
  },
];

describe("Zod schemas", () => {
  it("validates valid chat requests and trims message", () => {
    const res = chatRequestSchema.safeParse({
      message: "  Where is my order?  ",
      sessionId: "sess-1",
    });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.message).toBe("Where is my order?");
      expect(res.data.sessionId).toBe("sess-1");
    }
  });

  it("rejects empty or >1000 char messages", () => {
    expect(chatRequestSchema.safeParse({ message: "   " }).success).toBe(false);
    expect(
      chatRequestSchema.safeParse({ message: "a".repeat(1001) }).success
    ).toBe(false);
  });

  it("normalizes # prefix on orderIdArgSchema", () => {
    const res = orderIdArgSchema.safeParse({ orderId: "#A1B2C3D4" });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.orderId).toBe("A1B2C3D4");
    }
  });

  it("validates chatResponseSchema", () => {
    expect(
      chatResponseSchema.safeParse({ reply: "Hi", sessionId: "123" }).success
    ).toBe(true);
    expect(
      chatResponseSchema.safeParse({ reply: "", sessionId: "123" }).success
    ).toBe(false);
  });
});

describe("processChat — session isolation & safe fallback", () => {
  beforeEach(() => {
    mockRedisStore.clear();
    mockCallLlm.mockReset();
    mockGenerateDiscoveryReply.mockReset();
    mockGenerateComparisonReply.mockReset();
    mockGenerateAgentSynthesisReply.mockReset();
    mockFetchProductsFromCatalog.mockReset();
    mockExtractProductRequirements.mockImplementation(
      (msg, prev, cats, brands) =>
        Promise.resolve(extractRequirementsFallback(msg, prev, cats, brands))
    );
  });

  it("creates a new session when Redis session belongs to another user", async () => {
    mockRedisStore.set(
      "ai-session:victim-session",
      JSON.stringify({
        sessionId: "victim-session",
        userId: "victim-user",
        history: [{ role: "user", content: "secret order info" }],
        createdAt: 1,
        updatedAt: 1,
      })
    );
    mockCallLlm.mockResolvedValueOnce("Hello! How can I help you?");

    const result = await processChat({
      userId: "caller-user",
      message: "Hi",
      sessionId: "victim-session",
    });

    expect(result.sessionId).not.toBe("victim-session");
    expect(mockCallLlm).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "caller-user",
        history: [],
      })
    );
  });

  it("uses safe deterministic FAQ fallback if LLM fails", async () => {
    mockCallLlm.mockRejectedValueOnce(new Error("503 Service Unavailable"));

    const result = await processChat({
      userId: "user-1",
      message: "What is your return policy?",
    });

    expect(result.reply).toContain("7 days");
    expect(result.sessionId).toBeTruthy();
  });
});

describe("HTTP integration — Phase 1 + Phase 2 (/api/assistant/*)", () => {
  let server: ReturnType<typeof app.listen>;
  let baseUrl: string;

  beforeEach(async () => {
    mockRedisStore.clear();
    mockCallLlm.mockReset();
    mockGenerateDiscoveryReply.mockReset();
    mockGenerateComparisonReply.mockReset();
    mockGenerateAgentSynthesisReply.mockReset();
    mockFetchProductsFromCatalog.mockResolvedValue({
      success: true,
      data: LIVE_FIXTURE_CATALOG,
    });
    mockExtractProductRequirements.mockImplementation(
      (msg, prev, cats, brands) =>
        Promise.resolve(extractRequirementsFallback(msg, prev, cats, brands))
    );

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

  it("returns 401 when Authorization header is missing", async () => {
    const res = await fetch(`${baseUrl}/api/assistant/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "hi" }),
    });
    expect(res.status).toBe(401);
  });

  it("returns 401 when x-user-id header tries to spoof a different user without matching JWT", async () => {
    const token = generateToken({ userId: "user-a", role: "USER" });
    const res = await fetch(`${baseUrl}/api/assistant/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "x-user-id": "user-b",
      },
      body: JSON.stringify({ message: "my orders" }),
    });
    expect(res.status).toBe(401);
  });

  it("returns 400 when request body fails Zod validation", async () => {
    const token = generateToken({ userId: "user-a", role: "USER" });
    const res = await fetch(`${baseUrl}/api/assistant/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ message: "" }),
    });
    expect(res.status).toBe(400);
  });

  it("preserves Phase 1 support chat for authenticated users", async () => {
    const token = generateToken({ userId: "user-a", role: "USER" });
    mockCallLlm.mockResolvedValueOnce("Your order #12345678 is SHIPPED.");

    const res = await fetch(`${baseUrl}/api/assistant/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "x-user-id": "user-a",
        "x-user-role": "USER",
      },
      body: JSON.stringify({ message: "Track my order" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: { reply: string; sessionId: string; intent?: string };
    };
    expect(body.success).toBe(true);
    expect(body.data.reply).toBe("Your order #12345678 is SHIPPED.");
    expect(body.data.intent).toBe("customer_support");
  });

  it("supports multi-turn Phase 2 product discovery -> cheaper follow-up -> comparison in one session", async () => {
    const token = generateToken({ userId: "user-shop", role: "USER" });
    mockGenerateDiscoveryReply.mockResolvedValue(
      "Here are the matching phones from the ShopMicro catalog."
    );
    mockGenerateComparisonReply.mockResolvedValue(
      "Nokia 16 is ₹5,000 cheaper than Redmi Note 10 pro."
    );

    // Turn 1: Discovery
    const r1 = await fetch(`${baseUrl}/api/assistant/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ message: "I want to buy phone under 30000" }),
    });
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as any;
    expect(b1.data.intent).toBe("product_discovery");
    expect(b1.data.recommendations).toHaveLength(2);
    const sessionId = b1.data.sessionId;

    // Turn 2: Follow-up "Show me cheaper options"
    const r2 = await fetch(`${baseUrl}/api/assistant/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ message: "Show me cheaper options", sessionId }),
    });
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as any;
    expect(b2.data.recommendations.length).toBeGreaterThanOrEqual(1);
    expect(b2.data.recommendations[0].name).toBe("Nokia 16");
    expect(b2.data.recommendations[0].price).toBe(10000);

    // Turn 3: Compare using explicit names
    const r3 = await fetch(`${baseUrl}/api/assistant/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        message: "Compare Nokia 16 and Redmi Note 10 pro",
        sessionId,
      }),
    });
    expect(r3.status).toBe(200);
    const b3 = (await r3.json()) as any;
    expect(b3.data.intent).toBe("product_comparison");
    expect(b3.data.comparison.products).toHaveLength(2);
  });

  it("supports dedicated /api/assistant/discover and /api/assistant/compare endpoints", async () => {
    const token = generateToken({ userId: "user-shop-2", role: "USER" });
    mockGenerateDiscoveryReply.mockResolvedValue("HP laptop matches your request.");
    mockGenerateComparisonReply.mockResolvedValue("Comparison ready.");

    const discRes = await fetch(`${baseUrl}/api/assistant/discover`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ query: "What about HP laptop?" }),
    });
    expect(discRes.status).toBe(200);
    const discBody = (await discRes.json()) as any;
    expect(discBody.data.recommendations[0].name).toBe("HP laptop");

    const cmpRes = await fetch(`${baseUrl}/api/assistant/compare`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        productIds: ["6a70782ca3cdda178a3742cf", "6a688cedb360b79985e09af6"],
      }),
    });
    expect(cmpRes.status).toBe(200);
    const cmpBody = (await cmpRes.json()) as any;
    expect(cmpBody.data.comparison.products).toHaveLength(2);
  });

  it("returns 200 UP on /health", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; service: string };
    expect(body.status).toBe("UP");
    expect(body.service).toBe("ai-assistant-service");
  });
});
