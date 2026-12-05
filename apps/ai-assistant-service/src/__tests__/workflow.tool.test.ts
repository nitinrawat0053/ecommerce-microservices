import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  mockHttpPut,
  mockGetOrderById,
  mockRedisStore,
  mockRedisGet,
  mockRedisSetex,
} = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    mockHttpPut: vi.fn(),
    mockGetOrderById: vi.fn(),
    mockRedisStore: store,
    mockRedisGet: vi.fn(async (key: string) => store.get(key) ?? null),
    mockRedisSetex: vi.fn(async (key: string, _ttl: number, val: string) => {
      store.set(key, val);
      return "OK";
    }),
  };
});

vi.mock("axios", () => ({
  default: {
    create: () => ({
      put: mockHttpPut,
    }),
  },
}));

vi.mock("../tools/order.tool.js", () => ({
  getOrderById: mockGetOrderById,
}));

vi.mock("@packages/redis", () => ({
  redisClient: {
    get: mockRedisGet,
    setex: mockRedisSetex,
  },
}));

import {
  executeConfirmedCancelOrder,
  executeConfirmedReturnWorkflow,
  prepareCancelOrderWorkflow,
  prepareReturnOrderWorkflow,
} from "../tools/workflow.tool.js";

const ORDER_ID = "674011112222333344445555";

describe("Guided Cancellation & Return Workflows (security & confirmation enforcement)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRedisStore.clear();
  });

  it("prepares pending confirmation for eligible CONFIRMED order without calling Order Service PUT", async () => {
    mockGetOrderById.mockResolvedValueOnce({
      success: true,
      data: {
        id: ORDER_ID,
        shortId: "#44445555",
        status: "CONFIRMED",
        productId: "p1",
        productName: "Nokia 16",
        quantity: 1,
        totalAmount: 10000,
        priceAtPurchase: 10000,
        paymentStatus: "SUCCESS",
        paymentMethod: "UPI",
        eligibility: {
          canCancel: true,
          cancellationReason: "Order can be cancelled before shipping.",
          canReturn: false,
          returnReason: "Cannot return before delivery.",
          refundGuidance: "UPI refunds arrive in 2 business days.",
          requiresExplicitConfirmation: true,
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });

    const prep = await prepareCancelOrderWorkflow("user-1", "#44445555");
    expect(prep.ok).toBe(true);
    expect(prep.pendingConfirmation?.orderId).toBe(ORDER_ID);
    expect(prep.workflowResult?.status).toBe("awaiting_confirmation");
    expect(mockHttpPut).not.toHaveBeenCalled();

    // Execute after confirmation -> re-verifies ownership & calls PUT /api/orders/:id once
    mockGetOrderById.mockResolvedValueOnce({
      success: true,
      data: {
        id: ORDER_ID,
        shortId: "#44445555",
        status: "CONFIRMED",
        productId: "p1",
        productName: "Nokia 16",
        quantity: 1,
        totalAmount: 10000,
        priceAtPurchase: 10000,
        paymentStatus: "SUCCESS",
        paymentMethod: "UPI",
        eligibility: {
          canCancel: true,
          cancellationReason: "Order can be cancelled before shipping.",
          canReturn: false,
          returnReason: "Cannot return before delivery.",
          refundGuidance: "UPI refunds arrive in 2 business days.",
          requiresExplicitConfirmation: true,
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
    mockHttpPut.mockResolvedValueOnce({ data: { success: true } });

    const exec = await executeConfirmedCancelOrder({
      userId: "user-1",
      pending: prep.pendingConfirmation!,
    });
    expect(exec.status).toBe("executed");
    expect(exec.orderStatus).toBe("CANCELLED");
    expect(mockHttpPut).toHaveBeenCalledTimes(1);
    expect(mockHttpPut).toHaveBeenCalledWith(
      expect.stringContaining(`/api/orders/${ORDER_ID}`),
      { status: "CANCELLED" },
      { headers: { "x-user-id": "user-1" } }
    );

    // Replay protection: repeating executeConfirmedCancelOrder with same pending.id returns deduped result without calling PUT again
    const replay = await executeConfirmedCancelOrder({
      userId: "user-1",
      pending: prep.pendingConfirmation!,
    });
    expect(replay.status).toBe("executed");
    expect(mockHttpPut).toHaveBeenCalledTimes(1);
  });

  it("blocks cancellation preparation for SHIPPED orders", async () => {
    mockGetOrderById.mockResolvedValueOnce({
      success: true,
      data: {
        id: ORDER_ID,
        shortId: "#44445555",
        status: "SHIPPED",
        productId: "p1",
        productName: "Nokia 16",
        quantity: 1,
        totalAmount: 10000,
        priceAtPurchase: 10000,
        eligibility: {
          canCancel: false,
          cancellationReason: "Order #44445555 is SHIPPED and cannot be cancelled.",
          canReturn: false,
          returnReason: "Wait until delivery.",
          refundGuidance: "Refund policy applies.",
          requiresExplicitConfirmation: true,
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });

    const prep = await prepareCancelOrderWorkflow("user-1", ORDER_ID);
    expect(prep.ok).toBe(true);
    expect(prep.pendingConfirmation).toBeUndefined();
    expect(prep.workflowResult?.status).toBe("ineligible");
    expect(mockHttpPut).not.toHaveBeenCalled();
  });

  it("prepares and completes guided return handoff without fabricating pickup IDs", async () => {
    mockGetOrderById.mockResolvedValue({
      success: true,
      data: {
        id: ORDER_ID,
        shortId: "#44445555",
        status: "DELIVERED",
        productId: "p1",
        productName: "Nokia 16",
        quantity: 1,
        totalAmount: 10000,
        priceAtPurchase: 10000,
        eligibility: {
          canCancel: false,
          cancellationReason: "Already delivered.",
          canReturn: true,
          returnReason: "Delivered 2 days ago (within 7-day return window).",
          refundGuidance: "Refunds processed in 5–7 business days.",
          requiresExplicitConfirmation: true,
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });

    const prep = await prepareReturnOrderWorkflow("user-1", ORDER_ID);
    expect(prep.ok).toBe(true);
    expect(prep.pendingConfirmation?.action).toBe("return_order");

    const handoff = await executeConfirmedReturnWorkflow({
      userId: "user-1",
      pending: prep.pendingConfirmation!,
    });
    expect(handoff.status).toBe("guided_handoff");
    expect(handoff.supportContact).toContain("support@shopmicro.com");
  });
});
