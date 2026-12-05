import { randomUUID } from "crypto";
import axios from "axios";
import { config } from "@packages/config";
import { logger } from "@packages/logger";
import { OrderStatus } from "@packages/shared-types";
import {
  pendingConfirmationSchema,
  workflowResultSchema,
  type PendingConfirmation,
  type WorkflowResult,
} from "../schemas/agent-workflow.schema.js";
import { getOrderById } from "./order.tool.js";

const http = axios.create({ timeout: 5000 });
const CONFIRMATION_TTL_MS = 10 * 60 * 1000; // 10 minutes
const WORKFLOW_DEDUP_TTL_SECONDS = 300;
const SUPPORT_CONTACT = "support@shopmicro.com or 1800-123-4567 (Mon–Sat, 9 AM–6 PM IST)";

const fallbackWorkflowCache = new Map<string, WorkflowResult>();

function getOrderServiceUrl(): string {
  return (
    process.env.ORDER_SERVICE_URL ||
    config.ORDER_SERVICE_URL ||
    "http://localhost:3004"
  );
}

async function getRedisClient() {
  const mod = await import("@packages/redis");
  return mod.redisClient;
}

async function getDedupWorkflow(key: string): Promise<WorkflowResult | null> {
  try {
    const client = await getRedisClient();
    const raw = await client.get(key);
    if (raw) return workflowResultSchema.parse(JSON.parse(raw));
  } catch {
    const cached = fallbackWorkflowCache.get(key);
    if (cached) return cached;
  }
  return null;
}

async function saveDedupWorkflow(key: string, result: WorkflowResult): Promise<void> {
  try {
    const client = await getRedisClient();
    await client.setex(key, WORKFLOW_DEDUP_TTL_SECONDS, JSON.stringify(result));
  } catch {
    fallbackWorkflowCache.set(key, result);
  }
}

export interface PrepareWorkflowOutcome {
  ok: boolean;
  pendingConfirmation?: PendingConfirmation;
  workflowResult?: WorkflowResult;
  error?: string;
}

/**
 * Step 1 of Guided Order Cancellation:
 * Verifies user ownership and eligibility (PENDING or CONFIRMED only).
 * Never executes cancellation without explicit confirmation.
 */
export async function prepareCancelOrderWorkflow(
  userId: string,
  orderIdOrShortId: string
): Promise<PrepareWorkflowOutcome> {
  if (!userId || !userId.trim()) {
    return { ok: false, error: "User authentication is required." };
  }

  const orderRes = await getOrderById(orderIdOrShortId, userId);
  if (!orderRes.success || !orderRes.data) {
    return {
      ok: false,
      error: orderRes.error || "Order not found or you do not have access to it.",
    };
  }

  const order = orderRes.data;
  const canCancel = Boolean(order.eligibility?.canCancel);

  if (!canCancel) {
    const result = workflowResultSchema.parse({
      workflow: "cancel_order",
      status: "ineligible",
      orderId: order.id,
      shortOrderId: order.shortId,
      orderStatus: order.status,
      message:
        order.eligibility?.cancellationReason ||
        `Order ${order.shortId} cannot be cancelled in its current status (${order.status}).`,
      refundGuidance: order.eligibility?.refundGuidance,
      supportContact: SUPPORT_CONTACT,
    });
    return { ok: true, workflowResult: result };
  }

  const itemSummary = order.productName
    ? `${order.productName} (Qty: ${order.quantity})`
    : `Qty: ${order.quantity}`;
  const now = Date.now();

  const pending = pendingConfirmationSchema.parse({
    id: randomUUID(),
    action: "cancel_order",
    orderId: order.id,
    shortOrderId: order.shortId,
    productName: order.productName,
    totalAmount: order.totalAmount,
    orderStatus: order.status,
    paymentStatus: order.paymentStatus,
    summary: `Cancel order ${order.shortId} — ${itemSummary} · ₹${order.totalAmount.toLocaleString("en-IN")} (Status: ${order.status})`,
    createdAt: now,
    expiresAt: now + CONFIRMATION_TTL_MS,
  });

  const result = workflowResultSchema.parse({
    workflow: "cancel_order",
    status: "awaiting_confirmation",
    orderId: order.id,
    shortOrderId: order.shortId,
    orderStatus: order.status,
    message:
      `Order **${order.shortId}** (${itemSummary}, ₹${order.totalAmount.toLocaleString("en-IN")}) is currently **${order.status}** and eligible for cancellation. ` +
      `${order.eligibility?.refundGuidance ?? ""}\n\nPlease confirm if you want me to cancel order **${order.shortId}** now.`,
    refundGuidance: order.eligibility?.refundGuidance,
  });

  return { ok: true, pendingConfirmation: pending, workflowResult: result };
}

/**
 * Step 2 of Guided Order Cancellation (after explicit customer confirmation):
 * Re-verifies ownership & eligibility fresh from Order Service, prevents duplicate
 * execution, and executes PUT /api/orders/:id with { status: "CANCELLED" }.
 */
export async function executeConfirmedCancelOrder(params: {
  userId: string;
  pending: PendingConfirmation;
}): Promise<WorkflowResult> {
  const { userId, pending } = params;

  if (Date.now() > pending.expiresAt) {
    return workflowResultSchema.parse({
      workflow: "cancel_order",
      status: "ineligible",
      orderId: pending.orderId,
      shortOrderId: pending.shortOrderId,
      message: `Your confirmation request for order **${pending.shortOrderId}** has expired. Please ask to cancel the order again if you still want to proceed.`,
    });
  }

  const dedupKey = `dedup:ai-workflow:${userId}:cancel:${pending.id}`;
  const cached = await getDedupWorkflow(dedupKey);
  if (cached) {
    return cached;
  }

  // Re-verify ownership and eligibility right before calling Order Service
  const freshOrderRes = await getOrderById(pending.orderId, userId);
  if (!freshOrderRes.success || !freshOrderRes.data) {
    return workflowResultSchema.parse({
      workflow: "cancel_order",
      status: "ineligible",
      orderId: pending.orderId,
      shortOrderId: pending.shortOrderId,
      message: "Order could not be verified for your account.",
    });
  }

  const freshOrder = freshOrderRes.data;
  if (!freshOrder.eligibility?.canCancel) {
    return workflowResultSchema.parse({
      workflow: "cancel_order",
      status: "ineligible",
      orderId: freshOrder.id,
      shortOrderId: freshOrder.shortId,
      orderStatus: freshOrder.status,
      message:
        freshOrder.eligibility?.cancellationReason ||
        `Order ${freshOrder.shortId} is now ${freshOrder.status} and can no longer be cancelled.`,
    });
  }

  try {
    await http.put(
      `${getOrderServiceUrl()}/api/orders/${encodeURIComponent(freshOrder.id)}`,
      { status: OrderStatus.CANCELLED },
      { headers: { "x-user-id": userId } }
    );

    const paymentPaid = freshOrder.paymentStatus === "SUCCESS";
    const refundNote = paymentPaid
      ? `Since your payment was completed (${freshOrder.paymentMethod ?? "online"}), refunds are processed within **5–7 business days** (typically **2 business days** for UPI). For refund tracking assistance, reach out to ${SUPPORT_CONTACT}.`
      : freshOrder.eligibility?.refundGuidance ?? "";

    const result = workflowResultSchema.parse({
      workflow: "cancel_order",
      status: "executed",
      orderId: freshOrder.id,
      shortOrderId: freshOrder.shortId,
      orderStatus: OrderStatus.CANCELLED,
      message: `Order **${freshOrder.shortId}** has been **cancelled**.\n\n${refundNote}`.trim(),
      refundGuidance: refundNote,
      supportContact: paymentPaid ? SUPPORT_CONTACT : undefined,
    });

    await saveDedupWorkflow(dedupKey, result);
    return result;
  } catch (err: any) {
    logger.error(`[ai-assistant] executeConfirmedCancelOrder failed: ${err?.message ?? err}`);
    return workflowResultSchema.parse({
      workflow: "cancel_order",
      status: "guided_handoff",
      orderId: freshOrder.id,
      shortOrderId: freshOrder.shortId,
      orderStatus: freshOrder.status,
      message: `I verified that order **${freshOrder.shortId}** is eligible for cancellation, but the automated update is temporarily unavailable. Please contact ${SUPPORT_CONTACT} with your order ID to complete the cancellation.`,
      supportContact: SUPPORT_CONTACT,
    });
  }
}

/**
 * Step 1 of Guided Order Return:
 * Verifies ownership and 7-day post-delivery eligibility.
 */
export async function prepareReturnOrderWorkflow(
  userId: string,
  orderIdOrShortId: string
): Promise<PrepareWorkflowOutcome> {
  if (!userId || !userId.trim()) {
    return { ok: false, error: "User authentication is required." };
  }

  const orderRes = await getOrderById(orderIdOrShortId, userId);
  if (!orderRes.success || !orderRes.data) {
    return {
      ok: false,
      error: orderRes.error || "Order not found or you do not have access to it.",
    };
  }

  const order = orderRes.data;
  const canReturn = Boolean(order.eligibility?.canReturn);

  if (!canReturn) {
    const result = workflowResultSchema.parse({
      workflow: "return_order",
      status: "ineligible",
      orderId: order.id,
      shortOrderId: order.shortId,
      orderStatus: order.status,
      message:
        order.eligibility?.returnReason ||
        `Order ${order.shortId} is not eligible for return in its current status (${order.status}).`,
      refundGuidance: order.eligibility?.refundGuidance,
      supportContact: SUPPORT_CONTACT,
    });
    return { ok: true, workflowResult: result };
  }

  const itemSummary = order.productName
    ? `${order.productName} (Qty: ${order.quantity})`
    : `Qty: ${order.quantity}`;
  const now = Date.now();

  const pending = pendingConfirmationSchema.parse({
    id: randomUUID(),
    action: "return_order",
    orderId: order.id,
    shortOrderId: order.shortId,
    productName: order.productName,
    totalAmount: order.totalAmount,
    orderStatus: order.status,
    paymentStatus: order.paymentStatus,
    summary: `Return request for order ${order.shortId} — ${itemSummary} · ₹${order.totalAmount.toLocaleString("en-IN")}`,
    createdAt: now,
    expiresAt: now + CONFIRMATION_TTL_MS,
  });

  const result = workflowResultSchema.parse({
    workflow: "return_order",
    status: "awaiting_confirmation",
    orderId: order.id,
    shortOrderId: order.shortId,
    orderStatus: order.status,
    message:
      `Order **${order.shortId}** (${itemSummary}) is eligible for return. ${order.eligibility?.returnReason}\n\n` +
      `Please confirm that the item is unused and in its original packaging so I can prepare your return instructions.`,
    refundGuidance: order.eligibility?.refundGuidance,
  });

  return { ok: true, pendingConfirmation: pending, workflowResult: result };
}

/**
 * Step 2 of Guided Order Return (after explicit customer confirmation):
 * Because Order/Payment microservices do not yet expose a self-serve return/refund
 * mutation API, provides a verified guided handoff without fabricating IDs.
 */
export async function executeConfirmedReturnWorkflow(params: {
  userId: string;
  pending: PendingConfirmation;
}): Promise<WorkflowResult> {
  const { userId, pending } = params;

  if (Date.now() > pending.expiresAt) {
    return workflowResultSchema.parse({
      workflow: "return_order",
      status: "ineligible",
      orderId: pending.orderId,
      shortOrderId: pending.shortOrderId,
      message: `Your return confirmation for order **${pending.shortOrderId}** has expired. Please start the return request again.`,
    });
  }

  const freshOrderRes = await getOrderById(pending.orderId, userId);
  if (!freshOrderRes.success || !freshOrderRes.data) {
    return workflowResultSchema.parse({
      workflow: "return_order",
      status: "ineligible",
      orderId: pending.orderId,
      shortOrderId: pending.shortOrderId,
      message: "Order could not be verified for your account.",
    });
  }

  const freshOrder = freshOrderRes.data;
  if (!freshOrder.eligibility?.canReturn) {
    return workflowResultSchema.parse({
      workflow: "return_order",
      status: "ineligible",
      orderId: freshOrder.id,
      shortOrderId: freshOrder.shortId,
      orderStatus: freshOrder.status,
      message:
        freshOrder.eligibility?.returnReason ||
        `Order ${freshOrder.shortId} is no longer eligible for return.`,
    });
  }

  const refundInfo =
    freshOrder.eligibility?.refundGuidance ||
    "Once approved, refunds are processed within 5–7 business days (2 business days for UPI).";

  return workflowResultSchema.parse({
    workflow: "return_order",
    status: "guided_handoff",
    orderId: freshOrder.id,
    shortOrderId: freshOrder.shortId,
    orderStatus: freshOrder.status,
    message:
      `Your return eligibility for order **${freshOrder.shortId}** is confirmed.\n\n` +
      `Self-serve return pickup scheduling isn't automated yet — please contact ShopMicro Support at **${SUPPORT_CONTACT}** with order ID **${freshOrder.shortId}** (full ID: \`${freshOrder.id}\`) to arrange pickup.\n\n` +
      `**Refund Policy:** ${refundInfo}`,
    refundGuidance: refundInfo,
    supportContact: SUPPORT_CONTACT,
  });
}
