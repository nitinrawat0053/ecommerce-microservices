import { describe, it, expect, vi, beforeEach } from "vitest";
import axios from "axios";

const { mockGet } = vi.hoisted(() => ({
  mockGet: vi.fn(),
}));

vi.mock("axios", () => ({
  default: {
    create: vi.fn(() => ({
      get: mockGet,
    })),
  },
}));

import { getUserOrders, getOrderById } from "../tools/order.tool.js";
import { getOrderPayment, getUserPayments } from "../tools/payment.tool.js";
import { getUserSupportContext } from "../tools/user.tool.js";
import { buildFaqContext, FAQ_ENTRIES, lookupFaq } from "../tools/faq.tool.js";

describe("faq.tool", () => {
  it("exports at least 10 FAQ entries", () => {
    expect(FAQ_ENTRIES.length).toBeGreaterThanOrEqual(10);
  });

  it("buildFaqContext returns formatted policy text", () => {
    const ctx = buildFaqContext();
    expect(ctx).toContain("RETURN POLICY");
    expect(ctx).toContain("7 days");
  });

  it("lookupFaq filters relevant entries by keyword", () => {
    const res = lookupFaq("refund");
    expect(res.some((e) => e.topic === "refund_timeline")).toBe(true);
  });
});

describe("order.tool — authorization, short IDs & enrichment", () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it("rejects empty userId", async () => {
    const res = await getUserOrders("");
    expect(res.success).toBe(false);
  });

  it("filters out orders that do not belong to the authenticated user", async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url.includes("/api/orders")) {
        return {
          data: {
            data: [
              {
                _id: "675600000000000000000001",
                userId: "user-1",
                productId: "prod-1",
                quantity: 1,
                priceAtPurchase: 1000,
                totalAmount: 1000,
                status: "CONFIRMED",
                createdAt: "2026-11-20T00:00:00.000Z",
                updatedAt: "2026-11-20T00:00:00.000Z",
              },
              {
                _id: "675600000000000000000002",
                userId: "other-user",
                productId: "prod-2",
                quantity: 2,
                priceAtPurchase: 500,
                totalAmount: 1000,
                status: "SHIPPED",
                createdAt: "2026-11-20T00:00:00.000Z",
                updatedAt: "2026-11-20T00:00:00.000Z",
              },
            ],
          },
        };
      }
      if (url.includes("/api/products/prod-1")) {
        return { data: { data: { name: "Wireless Headphones" } } };
      }
      if (url.includes("/api/payments/order/")) {
        return {
          data: {
            data: {
              _id: "pay-1",
              orderId: "675600000000000000000001",
              userId: "user-1",
              status: "SUCCESS",
              paymentMethod: "UPI",
              amount: 1000,
              currency: "INR",
            },
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const res = await getUserOrders("user-1");
    expect(res.success).toBe(true);
    expect(res.data).toHaveLength(1);
    expect(res.data![0].id).toBe("675600000000000000000001");
    expect(res.data![0].shortId).toBe("#00000001");
    expect(res.data![0].productName).toBe("Wireless Headphones");
    expect(res.data![0].paymentStatus).toBe("SUCCESS");
    expect(res.data![0].eligibility?.canCancel).toBe(true);
  });

  it("blocks access when getOrderById returns another user's order (anti-IDOR)", async () => {
    mockGet.mockResolvedValueOnce({
      data: {
        data: {
          _id: "675600000000000000000009",
          userId: "victim-user",
          productId: "prod-9",
          quantity: 1,
          priceAtPurchase: 2000,
          totalAmount: 2000,
          status: "SHIPPED",
        },
      },
    });

    const res = await getOrderById("675600000000000000000009", "attacker-user");
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/access|not found/i);
  });

  it("resolves 8-character short order IDs shown in My Orders UI", async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/api/orders")) {
        return {
          data: {
            data: [
              {
                _id: "6756112233445566a1b2c3d4",
                userId: "user-1",
                productId: "prod-1",
                quantity: 1,
                priceAtPurchase: 1500,
                totalAmount: 1500,
                status: "SHIPPED",
                createdAt: "2026-11-24T00:00:00.000Z",
                updatedAt: "2026-11-25T00:00:00.000Z",
              },
            ],
          },
        };
      }
      if (url.includes("/api/products/")) {
        return { data: { data: { name: "Smart Watch" } } };
      }
      if (url.includes("/api/payments/order/")) {
        return { data: { data: null } };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const res = await getOrderById("#A1B2C3D4", "user-1");
    expect(res.success).toBe(true);
    expect(res.data?.id).toBe("6756112233445566a1b2c3d4");
    expect(res.data?.productName).toBe("Smart Watch");
    expect(res.data?.eligibility?.canCancel).toBe(false);
  });
});

describe("payment.tool — null safety & ownership", () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it("handles 200 OK with data: null from payment-service without crashing", async () => {
    mockGet.mockResolvedValueOnce({ data: { success: true, data: null } });

    const res = await getOrderPayment("675600000000000000000001", "user-1");
    expect(res.success).toBe(false);
    expect(res.error).toContain("No payment record found");
  });

  it("rejects payment belonging to another user", async () => {
    mockGet.mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          _id: "pay-9",
          orderId: "675600000000000000000009",
          userId: "other-user",
          status: "FAILED",
          paymentMethod: "UPI",
          amount: 500,
          currency: "INR",
        },
      },
    });

    const res = await getOrderPayment("675600000000000000000009", "user-1");
    expect(res.success).toBe(false);
    expect(res.error).toContain("access");
  });

  it("filters getUserPayments to caller userId", async () => {
    mockGet.mockResolvedValueOnce({
      data: {
        success: true,
        data: [
          {
            _id: "pay-1",
            orderId: "675600000000000000000001",
            userId: "user-1",
            status: "FAILED",
            paymentMethod: "CARD",
            amount: 999,
            currency: "INR",
            failureReason: "Bank declined",
          },
          {
            _id: "pay-2",
            orderId: "675600000000000000000002",
            userId: "user-2",
            status: "SUCCESS",
            paymentMethod: "UPI",
            amount: 1200,
            currency: "INR",
          },
        ],
      },
    });

    const res = await getUserPayments("user-1");
    expect(res.success).toBe(true);
    expect(res.data).toHaveLength(1);
    expect(res.data![0].failureReason).toBe("Bank declined");
  });
});

describe("user.tool — safe support context", () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it("returns sanitized profile and delivery addresses", async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/api/users/profile")) {
        return {
          data: {
            data: { name: "Alex", isVerified: true, password: "secret" },
          },
        };
      }
      if (url.endsWith("/api/users/addresses")) {
        return {
          data: {
            data: [
              { label: "Home", city: "Bengaluru", state: "KA", postalCode: "560001", isDefault: true },
            ],
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const res = await getUserSupportContext("user-1");
    expect(res.success).toBe(true);
    expect(res.data?.name).toBe("Alex");
    expect(res.data?.addresses).toHaveLength(1);
    expect((res.data as any).password).toBeUndefined();
  });
});

// Keep axios reference used so lint doesn't complain
void axios;
