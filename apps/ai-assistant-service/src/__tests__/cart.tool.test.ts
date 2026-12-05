import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  mockHttpGet,
  mockHttpPost,
  mockHttpPatch,
  mockHttpDelete,
  mockFetchProductById,
  mockRedisStore,
  mockLocks,
  mockRedisGet,
  mockRedisSetex,
  mockRedisSet,
  mockRedisDel,
} = vi.hoisted(() => {
  const store = new Map<string, string>();
  const locks = new Set<string>();
  return {
    mockHttpGet: vi.fn(),
    mockHttpPost: vi.fn(),
    mockHttpPatch: vi.fn(),
    mockHttpDelete: vi.fn(),
    mockFetchProductById: vi.fn(),
    mockRedisStore: store,
    mockLocks: locks,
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
  };
});

vi.mock("axios", () => ({
  default: {
    create: () => ({
      get: mockHttpGet,
      post: mockHttpPost,
      patch: mockHttpPatch,
      delete: mockHttpDelete,
    }),
  },
}));

vi.mock("../tools/product.tool.js", () => ({
  fetchProductById: mockFetchProductById,
}));

vi.mock("@packages/redis", () => ({
  redisClient: {
    get: mockRedisGet,
    setex: mockRedisSetex,
    set: mockRedisSet,
    del: mockRedisDel,
  },
}));

import {
  addItemToCart,
  getCartSummary,
  removeItemFromCart,
  updateCartItemQuantity,
} from "../tools/cart.tool.js";

const PHONE_ID = "6a70782ca3cdda178a3742cf";

describe("Cart Service Tool (real validation, stock & concurrency safety)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRedisStore.clear();
    mockLocks.clear();
  });

  it("rejects unauthenticated requests", async () => {
    const getRes = await getCartSummary("");
    expect(getRes.success).toBe(false);

    const addRes = await addItemToCart({ userId: "", productId: PHONE_ID, quantity: 1 });
    expect(addRes.success).toBe(false);
  });

  it("rejects malformed or untrusted productId via Zod before calling Cart Service", async () => {
    const res = await addItemToCart({
      userId: "user-1",
      productId: "fake-llm-product-id",
      quantity: 1,
    });
    expect(res.success).toBe(false);
    expect(res.message).toMatch(/24-character product ID/i);
    expect(mockFetchProductById).not.toHaveBeenCalled();
    expect(mockHttpPost).not.toHaveBeenCalled();
  });

  it("validates stock via Product Service and rejects out-of-stock or over-stock additions", async () => {
    mockFetchProductById.mockResolvedValueOnce({
      success: true,
      data: { _id: PHONE_ID, name: "Nokia 16", price: 10000, stock: 0, category: "electronics" },
    });

    const outOfStock = await addItemToCart({
      userId: "user-1",
      productId: PHONE_ID,
      quantity: 1,
    });
    expect(outOfStock.success).toBe(false);
    expect(outOfStock.message).toMatch(/out of stock/i);
    expect(mockHttpPost).not.toHaveBeenCalled();

    // User already has 2 units in cart, stock is 3, asks to add 2 more -> exceeds stock
    mockFetchProductById.mockResolvedValue({
      success: true,
      data: { _id: PHONE_ID, name: "Nokia 16", price: 10000, stock: 3, category: "electronics" },
    });
    mockHttpGet.mockResolvedValueOnce({
      data: { data: { items: [{ productId: PHONE_ID, quantity: 2 }] } },
    });

    const overStock = await addItemToCart({
      userId: "user-1",
      productId: PHONE_ID,
      quantity: 2,
    });
    expect(overStock.success).toBe(false);
    expect(overStock.message).toMatch(/already have 2/i);
    expect(mockHttpPost).not.toHaveBeenCalled();
  });

  it("treats Cart Service 404 as empty cart without error", async () => {
    mockHttpGet.mockRejectedValueOnce({ response: { status: 404 } });
    const res = await getCartSummary("user-empty");
    expect(res.success).toBe(true);
    expect(res.cart).toEqual({ items: [], itemCount: 0, totalAmount: 0 });
  });

  it("adds valid item, updates quantity, removes on quantity=0, and deduplicates retries", async () => {
    mockFetchProductById.mockResolvedValue({
      success: true,
      data: {
        _id: PHONE_ID,
        name: "Nokia 16",
        price: 10000,
        stock: 10,
        category: "electronics",
      },
    });
    mockHttpGet.mockRejectedValueOnce({ response: { status: 404 } });
    mockHttpPost.mockResolvedValueOnce({
      data: { data: { items: [{ productId: PHONE_ID, quantity: 1 }] } },
    });

    const firstAdd = await addItemToCart({
      userId: "user-1",
      productId: PHONE_ID,
      quantity: 1,
      idempotencyKey: "req-add-1",
    });
    expect(firstAdd.success).toBe(true);
    expect(firstAdd.cart?.itemCount).toBe(1);
    expect(firstAdd.cart?.totalAmount).toBe(10000);
    expect(mockHttpPost).toHaveBeenCalledTimes(1);

    // Retry with identical idempotencyKey MUST return cached deduplicated result
    const dupAdd = await addItemToCart({
      userId: "user-1",
      productId: PHONE_ID,
      quantity: 1,
      idempotencyKey: "req-add-1",
    });
    expect(dupAdd.success).toBe(true);
    expect(dupAdd.deduplicated).toBe(true);
    expect(mockHttpPost).toHaveBeenCalledTimes(1);

    // Update quantity -> validates item exists in cart & calls PATCH
    mockHttpGet.mockResolvedValueOnce({
      data: { data: { items: [{ productId: PHONE_ID, quantity: 1 }] } },
    });
    mockHttpPatch.mockResolvedValueOnce({
      data: { data: { items: [{ productId: PHONE_ID, quantity: 3 }] } },
    });
    const updated = await updateCartItemQuantity({
      userId: "user-1",
      productId: PHONE_ID,
      quantity: 3,
    });
    expect(updated.success).toBe(true);
    expect(updated.quantity).toBe(3);
    expect(updated.cart?.totalAmount).toBe(30000);

    // Update quantity=0 -> delegates cleanly to removeItemFromCart
    mockHttpGet.mockResolvedValueOnce({
      data: { data: { items: [{ productId: PHONE_ID, quantity: 3 }] } },
    });
    mockHttpDelete.mockResolvedValueOnce({
      data: { data: { items: [] } },
    });
    const removed = await updateCartItemQuantity({
      userId: "user-1",
      productId: PHONE_ID,
      quantity: 0,
    });
    expect(removed.action).toBe("remove");
    expect(removed.success).toBe(true);
    expect(removed.cart?.itemCount).toBe(0);
    expect(mockHttpDelete).toHaveBeenCalledTimes(1);
  });

  it("prevents concurrent duplicate mutations when Redis in-flight lock is held", async () => {
    mockFetchProductById.mockResolvedValue({
      success: true,
      data: { _id: PHONE_ID, name: "Nokia 16", price: 10000, stock: 10, category: "electronics" },
    });
    // Pre-acquire lock
    mockLocks.add(`lock:ai-cart:user-lock:${PHONE_ID}`);

    const res = await removeItemFromCart({
      userId: "user-lock",
      productId: PHONE_ID,
    });
    expect(res.success).toBe(false);
    expect(res.message).toMatch(/already in progress/i);
    expect(mockHttpDelete).not.toHaveBeenCalled();
  });
});
