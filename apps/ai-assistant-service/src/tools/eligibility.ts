import { OrderStatus, PaymentStatus } from "@packages/shared-types";
import type { OrderEligibility } from "../types/assistant.types.js";

const RETURN_WINDOW_DAYS = 7;
const MS_PER_DAY = 1000 * 60 * 60 * 24;

/**
 * Computes deterministic cancellation, return, and refund eligibility
 * from real order status, timestamps, and payment status.
 */
export function evaluateOrderEligibility(params: {
  status: string;
  updatedAt?: string;
  createdAt?: string;
  paymentStatus?: string;
  now?: Date;
}): OrderEligibility {
  const status = (params.status || "").toUpperCase();
  const paymentStatus = params.paymentStatus?.toUpperCase();
  const now = params.now ?? new Date();

  let refundGuidance =
    "Refunds are processed within 5–7 business days to your original payment method (typically within 2 business days for UPI).";

  if (paymentStatus === PaymentStatus.REFUNDED) {
    refundGuidance =
      "Payment for this order has already been marked as REFUNDED. Allow 5–7 business days (2 business days for UPI) for it to reflect in your account.";
  } else if (paymentStatus === PaymentStatus.FAILED) {
    refundGuidance =
      "Payment for this order failed. Normally no amount is debited; if debited, banks automatically reverse it within 3–5 business days.";
  } else if (paymentStatus === PaymentStatus.PENDING) {
    refundGuidance =
      "Payment is currently PENDING (unpaid), so no refund is needed if cancelled.";
  }

  if (status === OrderStatus.PENDING || status === OrderStatus.CONFIRMED) {
    return {
      canCancel: true,
      cancellationReason: `Order is currently ${status} (not yet shipped), so it is eligible for cancellation.`,
      canReturn: false,
      returnReason:
        "Returns only apply after an order has been delivered. Since this order has not shipped yet, you can request cancellation instead.",
      refundGuidance,
      requiresExplicitConfirmation: true,
    };
  }

  if (status === OrderStatus.SHIPPED) {
    return {
      canCancel: false,
      cancellationReason:
        "Order has already been SHIPPED and cannot be cancelled. You may request a return within 7 days after delivery.",
      canReturn: false,
      returnReason:
        "Order is currently in transit (SHIPPED). Return eligibility begins once it is delivered.",
      refundGuidance,
      requiresExplicitConfirmation: true,
    };
  }

  if (status === OrderStatus.DELIVERED) {
    const referenceDateStr = params.updatedAt || params.createdAt;
    const referenceDate = referenceDateStr ? new Date(referenceDateStr) : null;

    if (!referenceDate || Number.isNaN(referenceDate.getTime())) {
      return {
        canCancel: false,
        cancellationReason:
          "Order has already been DELIVERED and cannot be cancelled.",
        canReturn: false,
        returnReason:
          "Delivery date could not be verified. ShopMicro accepts returns within 7 days of delivery for unused items in original packaging.",
        refundGuidance,
        requiresExplicitConfirmation: true,
      };
    }

    const daysSinceDelivery = Math.max(
      0,
      Math.floor((now.getTime() - referenceDate.getTime()) / MS_PER_DAY)
    );
    const withinWindow = daysSinceDelivery <= RETURN_WINDOW_DAYS;

    return {
      canCancel: false,
      cancellationReason:
        "Order has already been DELIVERED and cannot be cancelled.",
      canReturn: withinWindow,
      returnReason: withinWindow
        ? `Order was delivered ${daysSinceDelivery} day(s) ago, which is within the 7-day return window (subject to unused condition & original packaging; opened electronics/perishables are non-returnable).`
        : `Order was delivered ${daysSinceDelivery} day(s) ago, which is outside ShopMicro's 7-day return window.`,
      refundGuidance,
      requiresExplicitConfirmation: true,
    };
  }

  if (status === OrderStatus.CANCELLED) {
    return {
      canCancel: false,
      cancellationReason: "This order is already CANCELLED.",
      canReturn: false,
      returnReason: "Cancelled orders cannot be returned.",
      refundGuidance,
      requiresExplicitConfirmation: false,
    };
  }

  return {
    canCancel: false,
    cancellationReason: `Cancellation eligibility cannot be determined for status "${status}".`,
    canReturn: false,
    returnReason: `Return eligibility cannot be determined for status "${status}".`,
    refundGuidance,
    requiresExplicitConfirmation: true,
  };
}
