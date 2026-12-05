import { z } from "zod";

// ─── Cart Tool Schemas ────────────────────────────────────────────────────────

export const cartLineItemSchema = z.object({
  productId: z.string().min(1),
  name: z.string().min(1),
  price: z.number().nonnegative(),
  quantity: z.number().int().min(1),
  stock: z.number().int().nonnegative(),
  imageUrl: z.string().nullable().default(null),
  productUrl: z.string().min(1),
  lineTotal: z.number().nonnegative(),
});

export type CartLineItem = z.infer<typeof cartLineItemSchema>;

export const cartSnapshotSchema = z.object({
  items: z.array(cartLineItemSchema),
  itemCount: z.number().int().nonnegative(),
  totalAmount: z.number().nonnegative(),
});

export type CartSnapshot = z.infer<typeof cartSnapshotSchema>;

export const cartOperationInputSchema = z.object({
  action: z.enum(["get", "add", "update", "remove"]),
  productId: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{24}$/, "Valid 24-character product ID is required")
    .optional(),
  quantity: z.number().int().min(0).max(50).optional(),
});

export const cartActionResultSchema = z.object({
  action: z.enum(["get", "add", "update", "remove"]),
  success: z.boolean(),
  message: z.string(),
  productId: z.string().optional(),
  productName: z.string().optional(),
  quantity: z.number().int().nonnegative().optional(),
  deduplicated: z.boolean().optional(),
  cart: cartSnapshotSchema.optional(),
});

export type CartActionResult = z.infer<typeof cartActionResultSchema>;

// ─── Guided Customer Workflow Schemas ─────────────────────────────────────────

export const confirmationActionTypeSchema = z.enum([
  "cancel_order",
  "return_order",
]);

export const pendingConfirmationSchema = z.object({
  id: z.string().min(1),
  action: confirmationActionTypeSchema,
  orderId: z.string().min(1),
  shortOrderId: z.string().min(1),
  productName: z.string().optional(),
  totalAmount: z.number().nonnegative().optional(),
  orderStatus: z.string().min(1),
  paymentStatus: z.string().optional(),
  summary: z.string().min(1),
  createdAt: z.number(),
  expiresAt: z.number(),
});

export type PendingConfirmation = z.infer<typeof pendingConfirmationSchema>;

export const workflowResultSchema = z.object({
  workflow: confirmationActionTypeSchema,
  status: z.enum([
    "awaiting_confirmation",
    "executed",
    "guided_handoff",
    "cancelled_by_user",
    "ineligible",
  ]),
  orderId: z.string().min(1),
  shortOrderId: z.string().min(1),
  orderStatus: z.string().optional(),
  message: z.string().min(1),
  refundGuidance: z.string().optional(),
  supportContact: z.string().optional(),
});

export type WorkflowResult = z.infer<typeof workflowResultSchema>;

// ─── LangGraph Dynamic Tool Planning Schemas ──────────────────────────────────

export const plannedToolSchema = z.enum([
  "discover_products",
  "compare_products",
  "get_cart",
  "add_to_cart",
  "update_cart_quantity",
  "remove_from_cart",
  "lookup_orders",
  "lookup_payments",
  "lookup_account",
  "lookup_faq",
  "guided_cancel_order",
  "guided_return_order",
  "confirm_pending_action",
  "decline_pending_action",
]);

export type PlannedTool = z.infer<typeof plannedToolSchema>;

export const plannedStepSchema = z.object({
  tool: plannedToolSchema,
  query: z.string().trim().optional(),
  productRef: z.string().trim().optional(),
  productIndex: z.number().int().min(1).max(20).optional(),
  quantity: z.number().int().min(0).max(50).optional(),
  orderId: z.string().trim().optional(),
  compareIndices: z.array(z.number().int().min(1).max(20)).optional(),
  compareNames: z.array(z.string().trim()).optional(),
  topic: z.string().trim().optional(),
});

export type PlannedStep = z.infer<typeof plannedStepSchema>;

export const agentPlanSchema = z.object({
  route: z.enum(["tools", "guided_workflow", "clarify", "general_greeting"]),
  steps: z.array(plannedStepSchema).max(5).default([]),
  clarifyingQuestions: z.array(z.string()).default([]),
  reasoning: z.string().optional(),
});

export type AgentPlan = z.infer<typeof agentPlanSchema>;
