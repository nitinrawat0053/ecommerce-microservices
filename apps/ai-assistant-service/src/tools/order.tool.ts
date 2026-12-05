import axios from "axios";
import { config } from "@packages/config";
import { evaluateOrderEligibility } from "./eligibility.js";
import { getOrderPayment } from "./payment.tool.js";
import type { ToolResult, OrderSummary } from "../types/assistant.types.js";

const http = axios.create({ timeout: 5000 });

function getOrderServiceUrl(): string {
  return (
    process.env.ORDER_SERVICE_URL ||
    config.ORDER_SERVICE_URL ||
    "http://localhost:3004"
  );
}

function getProductServiceUrl(): string {
  return (
    process.env.PRODUCT_SERVICE_URL ||
    config.PRODUCT_SERVICE_URL ||
    "http://localhost:3003"
  );
}

async function fetchProductName(productId: string): Promise<string | undefined> {
  if (!productId) return undefined;
  try {
    const res = await http.get(
      `${getProductServiceUrl()}/api/products/${encodeURIComponent(productId)}`,
      { timeout: 3000 }
    );
    return res.data?.data?.name;
  } catch {
    return undefined;
  }
}

async function enrichOrder(o: any, userId: string): Promise<OrderSummary> {
  const id = String(o._id ?? o.id ?? "");
  const productId =
    typeof o.productId === "object" && o.productId !== null
      ? String(o.productId._id ?? o.productId.id ?? "")
      : String(o.productId ?? "");
  const inlineProductName =
    typeof o.productId === "object" && o.productId !== null
      ? o.productId.name
      : undefined;

  const [productNameResult, paymentResult] = await Promise.allSettled([
    inlineProductName ? Promise.resolve(inlineProductName) : fetchProductName(productId),
    id ? getOrderPayment(id, userId) : Promise.resolve({ success: false } as const),
  ]);

  const productName =
    productNameResult.status === "fulfilled" ? productNameResult.value : undefined;
  const payment =
    paymentResult.status === "fulfilled" && paymentResult.value.success
      ? paymentResult.value.data
      : undefined;

  return {
    id,
    shortId: id ? `#${id.slice(-8).toUpperCase()}` : "",
    status: String(o.status ?? "PENDING"),
    productId,
    productName,
    quantity: Number(o.quantity ?? 1),
    totalAmount: Number(o.totalAmount ?? 0),
    priceAtPurchase: Number(o.priceAtPurchase ?? 0),
    paymentStatus: payment?.status,
    paymentMethod: payment?.paymentMethod,
    eligibility: evaluateOrderEligibility({
      status: String(o.status ?? "PENDING"),
      createdAt: o.createdAt,
      updatedAt: o.updatedAt,
      paymentStatus: payment?.status,
    }),
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
  };
}

/**
 * Fetch recent orders belonging strictly to the authenticated user.
 * Enriches orders with product names, payment status, and eligibility.
 */
export async function getUserOrders(
  userId: string,
  page = 1,
  limit = 5
): Promise<ToolResult<OrderSummary[]>> {
  if (!userId || !userId.trim()) {
    return { success: false, error: "User authentication is required." };
  }

  try {
    const res = await http.get(`${getOrderServiceUrl()}/api/orders`, {
      params: { page, limit, sortBy: "createdAt", sortOrder: "desc" },
      headers: { "x-user-id": userId },
    });

    const rawOrders: any[] = Array.isArray(res.data?.data) ? res.data.data : [];
    // Defense-in-depth: strictly filter to orders owned by this userId
    const ownedOrders = rawOrders.filter(
      (o) => o && String(o.userId) === String(userId)
    );

    const orders = await Promise.all(
      ownedOrders.map((o) => enrichOrder(o, userId))
    );

    return { success: true, data: orders };
  } catch (err: any) {
    return {
      success: false,
      error: `Could not retrieve orders: ${err?.message ?? "unknown error"}`,
    };
  }
}

/**
 * Fetch a single order by full 24-character ID or 6–8 character short UI ID (#XXXXXXXX).
 * Enforces strict user-level ownership.
 */
export async function getOrderById(
  orderIdOrShort: string,
  userId: string
): Promise<ToolResult<OrderSummary>> {
  if (!userId || !userId.trim()) {
    return { success: false, error: "User authentication is required." };
  }

  const clean = orderIdOrShort.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6,24}$/.test(clean)) {
    return {
      success: false,
      error:
        "Please provide a valid order ID (either the 8-character ID shown in My Orders or the full 24-character ID).",
    };
  }

  // Short ID lookup (UI displays last 8 hex chars like #A1B2C3D4)
  if (clean.length < 24) {
    try {
      const res = await http.get(`${getOrderServiceUrl()}/api/orders`, {
        params: { page: 1, limit: 50, sortBy: "createdAt", sortOrder: "desc" },
        headers: { "x-user-id": userId },
      });
      const rawOrders: any[] = Array.isArray(res.data?.data) ? res.data.data : [];
      const matches = rawOrders.filter((o) => {
        const id = String(o?._id ?? o?.id ?? "");
        return (
          String(o?.userId) === String(userId) &&
          id.toLowerCase().endsWith(clean.toLowerCase())
        );
      });

      if (matches.length === 0) {
        return { success: false, error: "Order not found." };
      }
      if (matches.length > 1) {
        return {
          success: false,
          error:
            "Multiple orders match that short ID. Please provide the full 24-character order ID.",
        };
      }

      const enriched = await enrichOrder(matches[0], userId);
      return { success: true, data: enriched };
    } catch (err: any) {
      return {
        success: false,
        error: `Could not retrieve order: ${err?.message ?? "unknown error"}`,
      };
    }
  }

  // Full 24-char ObjectId lookup
  try {
    const res = await http.get(
      `${getOrderServiceUrl()}/api/orders/${encodeURIComponent(clean)}`,
      { headers: { "x-user-id": userId } }
    );

    const o = res.data?.data;
    // Strict ownership enforcement: reject if order is missing or owned by another user
    if (!o || !o.userId || String(o.userId) !== String(userId)) {
      return {
        success: false,
        error: "Order not found or you do not have access to that order.",
      };
    }

    const enriched = await enrichOrder(o, userId);
    return { success: true, data: enriched };
  } catch (err: any) {
    if (err?.response?.status === 404) {
      return { success: false, error: "Order not found." };
    }
    return {
      success: false,
      error: `Could not retrieve order: ${err?.message ?? "unknown error"}`,
    };
  }
}
