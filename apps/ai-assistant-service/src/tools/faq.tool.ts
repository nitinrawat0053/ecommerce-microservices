/**
 * Static FAQ / policy knowledge base.
 * Holds authoritative ShopMicro policies used verbatim by the assistant
 * so policy answers are never fabricated.
 */

export interface FaqEntry {
  topic: string;
  keywords: string[];
  answer: string;
}

export const FAQ_ENTRIES: FaqEntry[] = [
  {
    topic: "return_policy",
    keywords: ["return", "exchange", "damaged", "defective", "7 days", "window"],
    answer:
      "ShopMicro accepts returns within **7 days** of delivery for most items. " +
      "The product must be unused, in its original packaging, and accompanied by proof of purchase. " +
      "Electronics and perishables are non-returnable once opened.",
  },
  {
    topic: "refund_timeline",
    keywords: ["refund", "money back", "how long", "upi", "bank"],
    answer:
      "Once a return or eligible cancellation is approved, refunds are processed within **5–7 business days** " +
      "back to the original payment method. UPI refunds typically arrive within **2 business days**.",
  },
  {
    topic: "cancellation_policy",
    keywords: ["cancel", "cancellation", "stop order"],
    answer:
      "Orders can be cancelled **before they are shipped** (status = PENDING or CONFIRMED). " +
      "Once an order moves to SHIPPED or DELIVERED status it cannot be cancelled — " +
      "you must initiate a return after delivery instead. Any cancellation requires your explicit confirmation.",
  },
  {
    topic: "shipping_info",
    keywords: ["ship", "shipping", "delivery", "express", "free shipping", "days"],
    answer:
      "Standard delivery takes **3–5 business days**. Express delivery (available at checkout) " +
      "takes **1–2 business days**. Shipping is free on orders above **₹999**.",
  },
  {
    topic: "tracking",
    keywords: ["track", "tracking", "where is", "my orders", "status"],
    answer:
      "Once your order is shipped you will receive an SMS/email notification with tracking updates. " +
      "You can also view real-time order and payment status anytime in **My Orders** → select your order.",
  },
  {
    topic: "failed_payment",
    keywords: ["failed", "deducted", "debited", "stuck", "retry", "payment"],
    answer:
      "If your payment failed, the amount is usually not debited. " +
      "In rare cases where a debit occurs, it is automatically reversed within **3–5 business days**. " +
      "You can check your status in **Payments** or **My Orders** and retry payment if the order is still pending.",
  },
  {
    topic: "payment_methods",
    keywords: ["upi", "card", "credit", "debit", "net banking", "wallet", "pay"],
    answer:
      "ShopMicro supports **UPI**, **Credit/Debit Cards**, **Net Banking**, and **Wallets** (Paytm, PhonePe, etc.) via Razorpay.",
  },
  {
    topic: "cod",
    keywords: ["cod", "cash on delivery", "cash"],
    answer:
      "Cash on Delivery (COD) is **not currently available**. All orders must be prepaid online.",
  },
  {
    topic: "warranty",
    keywords: ["warranty", "guarantee", "repair"],
    answer:
      "Electronics carry the **manufacturer warranty** (typically 1 year). " +
      "ShopMicro does not currently offer an extended warranty program.",
  },
  {
    topic: "contact_support",
    keywords: ["contact", "human", "agent", "phone", "email", "support", "helpdesk"],
    answer:
      "For urgent issues or manual assistance (such as executing a confirmed cancellation/return), " +
      "contact ShopMicro support at **support@shopmicro.com** or call **1800-123-4567** (Mon–Sat, 9 AM–6 PM IST).",
  },
];

/**
 * Look up matching FAQ entries by topic name or keyword query.
 */
export function lookupFaq(topicOrQuery?: string): FaqEntry[] {
  if (!topicOrQuery || !topicOrQuery.trim()) {
    return FAQ_ENTRIES;
  }

  const q = topicOrQuery.trim().toLowerCase();
  const matches = FAQ_ENTRIES.filter(
    (entry) =>
      entry.topic.toLowerCase().includes(q) ||
      entry.keywords.some((kw) => q.includes(kw) || kw.includes(q)) ||
      entry.answer.toLowerCase().includes(q)
  );

  return matches.length > 0 ? matches : FAQ_ENTRIES;
}

/**
 * Returns all FAQ entries as a formatted string for injection into the LLM context.
 */
export function buildFaqContext(): string {
  return FAQ_ENTRIES.map(
    (e) => `**${e.topic.replace(/_/g, " ").toUpperCase()}**\n${e.answer}`
  ).join("\n\n");
}
