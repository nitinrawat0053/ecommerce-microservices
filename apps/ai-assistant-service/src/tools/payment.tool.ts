import axios from "axios";
import { config } from "@packages/config";
import type { ToolResult, PaymentSummary } from "../types/assistant.types.js";

const http = axios.create({ timeout: 5000 });

function getPaymentServiceUrl(): string {
  return (
    process.env.PAYMENT_SERVICE_URL ||
    config.PAYMENT_SERVICE_URL ||
    "http://localhost:3006"
  );
}

function getOrderServiceUrl(): string {
  return (
    process.env.ORDER_SERVICE_URL ||
    config.ORDER_SERVICE_URL ||
    "http://localhost:3004"
  );
}

function mapPayment(p: any): PaymentSummary {
  const orderId = String(p.orderId ?? "");
  return {
    id: String(p._id ?? p.id ?? ""),
    orderId,
    shortOrderId: orderId ? `#${orderId.slice(-8).toUpperCase()}` : "",
    status: String(p.status ?? "PENDING"),
    paymentMethod: String(p.paymentMethod ?? p.method ?? "UNKNOWN"),
    amount: Number(p.amount ?? 0),
    currency: String(p.currency ?? "INR"),
    failureReason: p.failureReason,
    transactionId: p.transactionId ?? p.razorpayPaymentId,
    razorpayOrderId: p.razorpayOrderId,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

/**
 * Resolve a short order ID (#A1B2C3D4) to the caller's full 24-char orderId.
 */
async function resolveUserOrderId(
  orderIdOrShort: string,
  userId: string
): Promise<string | null> {
  const clean = orderIdOrShort.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{24}$/.test(clean)) {
    return clean;
  }

  try {
    const res = await http.get(`${getOrderServiceUrl()}/api/orders`, {
      params: { page: 1, limit: 50, sortBy: "createdAt", sortOrder: "desc" },
      headers: { "x-user-id": userId },
    });
    const list: any[] = Array.isArray(res.data?.data) ? res.data.data : [];
    const match = list.find((o) => {
      const id = String(o._id ?? o.id ?? "");
      return (
        String(o.userId) === String(userId) &&
        id.toLowerCase().endsWith(clean.toLowerCase())
      );
    });
    return match ? String(match._id ?? match.id) : null;
  } catch {
    return null;
  }
}

/**
 * Fetch the payment record for a specific order (enforcing user ownership).
 */
export async function getOrderPayment(
  orderIdOrShort: string,
  userId: string
): Promise<ToolResult<PaymentSummary>> {
  if (!userId || !userId.trim()) {
    return { success: false, error: "User authentication is required." };
  }

  const resolvedOrderId = await resolveUserOrderId(orderIdOrShort, userId);
  if (!resolvedOrderId) {
    return {
      success: false,
      error: "Order not found or you do not have access to it.",
    };
  }

  try {
    const res = await http.get(
      `${getPaymentServiceUrl()}/api/payments/order/${resolvedOrderId}`,
      { headers: { "x-user-id": userId } }
    );

    const p = res.data?.data;
    // payment-service returns 200 { success: true, data: null } when not found
    if (!p) {
      return {
        success: false,
        error: "No payment record found for this order yet.",
      };
    }

    // Strict ownership verification: reject missing or mismatched userId
    if (!p.userId || String(p.userId) !== String(userId)) {
      return {
        success: false,
        error: "You do not have access to that payment.",
      };
    }

    return {
      success: true,
      data: mapPayment(p),
    };
  } catch (err: any) {
    if (err?.response?.status === 404) {
      return {
        success: false,
        error: "Payment record not found for this order.",
      };
    }
    return {
      success: false,
      error: `Could not retrieve payment: ${err?.message ?? "unknown error"}`,
    };
  }
}

/**
 * Fetch all payments for the authenticated user (strictly filtered to userId).
 */
export async function getUserPayments(
  userId: string
): Promise<ToolResult<PaymentSummary[]>> {
  if (!userId || !userId.trim()) {
    return { success: false, error: "User authentication is required." };
  }

  try {
    const res = await http.get(
      `${getPaymentServiceUrl()}/api/payments/user/${encodeURIComponent(userId)}`,
      { headers: { "x-user-id": userId } }
    );

    const rawList: any[] = Array.isArray(res.data?.data) ? res.data.data : [];
    const payments: PaymentSummary[] = rawList
      .filter((p) => p && String(p.userId) === String(userId))
      .map(mapPayment);

    return { success: true, data: payments };
  } catch (err: any) {
    return {
      success: false,
      error: `Could not retrieve payments: ${err?.message ?? "unknown error"}`,
    };
  }
}
