import { z } from "zod";
import {
  cartActionResultSchema,
  cartSnapshotSchema,
  pendingConfirmationSchema,
  workflowResultSchema,
} from "./agent-workflow.schema.js";
import {
  intentTypeSchema,
  productComparisonSchema,
  productRequirementsSchema,
  recommendedProductSchema,
} from "./product-discovery.schema.js";

// ─── Request ──────────────────────────────────────────────────────────────────

export const chatRequestSchema = z.object({
  message: z
    .string({ required_error: "Message is required" })
    .trim()
    .min(1, "Message cannot be empty")
    .max(1000, "Message must be 1 000 characters or fewer"),
  sessionId: z.string().trim().min(1).max(128).optional(),
  actionId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[\w\-:]+$/, "Invalid actionId format")
    .optional(),
});

export type ChatRequest = z.infer<typeof chatRequestSchema>;

// ─── Response ─────────────────────────────────────────────────────────────────

export const chatResponseSchema = z.object({
  reply: z.string().min(1),
  sessionId: z.string().min(1),
  intent: intentTypeSchema.optional(),
  extractedRequirements: productRequirementsSchema.optional(),
  recommendations: z.array(recommendedProductSchema).optional(),
  comparison: productComparisonSchema.optional(),
  clarifyingQuestions: z.array(z.string()).optional(),
  cart: cartSnapshotSchema.optional(),
  cartAction: cartActionResultSchema.optional(),
  pendingConfirmation: pendingConfirmationSchema.nullable().optional(),
  workflowResult: workflowResultSchema.optional(),
  executedTools: z.array(z.string()).optional(),
});

export type ChatResponse = z.infer<typeof chatResponseSchema>;

// ─── Tool Argument Schemas ────────────────────────────────────────────────────

export const recentOrdersArgsSchema = z.object({
  limit: z.number().int().min(1).max(20).optional().default(5),
});

export const orderIdArgSchema = z.object({
  orderId: z
    .string()
    .trim()
    .transform((v) => v.replace(/^#/, ""))
    .refine(
      (v) => /^[0-9a-fA-F]{6,24}$/.test(v),
      "Order ID must be a 6–24 character hexadecimal ID or 8-character short ID"
    ),
});

export const faqLookupArgsSchema = z.object({
  topic: z.string().trim().max(100).optional(),
});
