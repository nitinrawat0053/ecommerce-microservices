import { describe, it, expect } from "vitest";
import { evaluateOrderEligibility } from "../tools/eligibility.js";

describe("evaluateOrderEligibility", () => {
  const now = new Date("2026-11-26T12:00:00.000Z");

  it("marks PENDING order as cancellable with explicit confirmation required", () => {
    const res = evaluateOrderEligibility({
      status: "PENDING",
      paymentStatus: "PENDING",
      now,
    });
    expect(res.canCancel).toBe(true);
    expect(res.canReturn).toBe(false);
    expect(res.requiresExplicitConfirmation).toBe(true);
    expect(res.refundGuidance).toContain("PENDING");
  });

  it("marks CONFIRMED order as cancellable before shipping", () => {
    const res = evaluateOrderEligibility({
      status: "CONFIRMED",
      paymentStatus: "SUCCESS",
      now,
    });
    expect(res.canCancel).toBe(true);
    expect(res.canReturn).toBe(false);
    expect(res.cancellationReason).toContain("CONFIRMED");
  });

  it("marks SHIPPED order as non-cancellable and instructs return after delivery", () => {
    const res = evaluateOrderEligibility({
      status: "SHIPPED",
      paymentStatus: "SUCCESS",
      now,
    });
    expect(res.canCancel).toBe(false);
    expect(res.canReturn).toBe(false);
    expect(res.cancellationReason).toContain("SHIPPED");
  });

  it("marks DELIVERED order within 7 days as return-eligible", () => {
    const delivered3DaysAgo = new Date(
      now.getTime() - 3 * 24 * 60 * 60 * 1000
    ).toISOString();
    const res = evaluateOrderEligibility({
      status: "DELIVERED",
      updatedAt: delivered3DaysAgo,
      paymentStatus: "SUCCESS",
      now,
    });
    expect(res.canCancel).toBe(false);
    expect(res.canReturn).toBe(true);
    expect(res.returnReason).toContain("3 day(s) ago");
  });

  it("marks DELIVERED order older than 7 days as outside return window", () => {
    const delivered12DaysAgo = new Date(
      now.getTime() - 12 * 24 * 60 * 60 * 1000
    ).toISOString();
    const res = evaluateOrderEligibility({
      status: "DELIVERED",
      updatedAt: delivered12DaysAgo,
      paymentStatus: "SUCCESS",
      now,
    });
    expect(res.canCancel).toBe(false);
    expect(res.canReturn).toBe(false);
    expect(res.returnReason).toContain("outside ShopMicro's 7-day return window");
  });

  it("explains failed payment auto-reversal and already refunded state", () => {
    const failed = evaluateOrderEligibility({
      status: "CANCELLED",
      paymentStatus: "FAILED",
      now,
    });
    expect(failed.canCancel).toBe(false);
    expect(failed.refundGuidance).toContain("3–5 business days");

    const refunded = evaluateOrderEligibility({
      status: "CANCELLED",
      paymentStatus: "REFUNDED",
      now,
    });
    expect(refunded.refundGuidance).toContain("REFUNDED");
  });
});
