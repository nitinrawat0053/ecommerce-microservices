import { z } from "zod";

// ─── Extracted Product Requirements ───────────────────────────────────────────

export const intentTypeSchema = z.enum([
  "product_discovery",
  "product_comparison",
  "follow_up_refinement",
  "clarification_needed",
  "customer_support",
  "general_greeting",
]);

export type AssistantIntentType = z.infer<typeof intentTypeSchema>;

export const sortPreferenceSchema = z.enum([
  "relevance",
  "price_asc",
  "price_desc",
  "newest",
]);

export const followUpActionSchema = z.enum([
  "none",
  "cheaper",
  "more_expensive",
  "change_brand",
  "refine",
  "compare",
]);

export const productRequirementsSchema = z.object({
  intentType: intentTypeSchema.default("product_discovery"),
  category: z.string().trim().min(1).nullable().optional().default(null),
  productType: z.string().trim().min(1).nullable().optional().default(null),
  brand: z.string().trim().min(1).nullable().optional().default(null),
  minPrice: z.number().nonnegative().nullable().optional().default(null),
  maxPrice: z.number().nonnegative().nullable().optional().default(null),
  keywords: z.array(z.string().trim().min(1)).default([]),
  specifications: z.array(z.string().trim().min(1)).default([]),
  intendedUsage: z.string().trim().min(1).nullable().optional().default(null),
  inStockOnly: z.boolean().default(true),
  sortPreference: sortPreferenceSchema.default("relevance"),
  followUpAction: followUpActionSchema.default("none"),
  compareTargetIndices: z.array(z.number().int().min(1).max(20)).default([]),
  compareTargetNames: z.array(z.string().trim().min(1)).default([]),
  missingCriticalInfo: z.array(z.string().trim().min(1)).default([]),
});

export type ProductRequirements = z.infer<typeof productRequirementsSchema>;

// ─── Recommended Product Presentation ─────────────────────────────────────────

export const availabilityStatusSchema = z.enum([
  "in_stock",
  "low_stock",
  "out_of_stock",
]);

export const recommendedProductSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(""),
  imageUrl: z.string().nullable().default(null),
  price: z.number().nonnegative(),
  category: z.string().default(""),
  brand: z.string().nullable().default(null),
  stock: z.number().int().nonnegative(),
  availability: availabilityStatusSchema,
  // Never fabricated: null when Product Service does not store ratings
  rating: z.number().min(0).max(5).nullable().default(null),
  specifications: z.array(z.string()),
  productUrl: z.string().min(1),
  matchScore: z.number().optional(),
  matchReasons: z.array(z.string()).default([]),
});

export type RecommendedProduct = z.infer<typeof recommendedProductSchema>;

// ─── Product Comparison ───────────────────────────────────────────────────────

export const comparisonAttributeRowSchema = z.object({
  attribute: z.string().min(1),
  values: z.array(
    z.object({
      productId: z.string().min(1),
      productName: z.string().min(1),
      value: z.string(),
    })
  ),
});

export const productComparisonSchema = z.object({
  products: z.array(recommendedProductSchema).min(2),
  attributes: z.array(comparisonAttributeRowSchema),
  highlights: z.array(z.string()).default([]),
});

export type ProductComparison = z.infer<typeof productComparisonSchema>;

// ─── Dedicated Discovery & Compare Endpoint Schemas ───────────────────────────

export const discoverRequestSchema = z.object({
  query: z
    .string({ required_error: "Query is required" })
    .trim()
    .min(1, "Query cannot be empty")
    .max(1000, "Query must be 1 000 characters or fewer"),
  sessionId: z.string().trim().min(1).max(128).optional(),
});

export type DiscoverRequest = z.infer<typeof discoverRequestSchema>;

export const discoverResponseSchema = z.object({
  reply: z.string().min(1),
  sessionId: z.string().min(1),
  extractedRequirements: productRequirementsSchema,
  recommendations: z.array(recommendedProductSchema),
  clarifyingQuestions: z.array(z.string()).optional(),
});

export type DiscoverResponse = z.infer<typeof discoverResponseSchema>;

export const compareRequestSchema = z
  .object({
    query: z.string().trim().min(1).max(1000).optional(),
    productIds: z.array(z.string().trim().min(1)).max(4).optional(),
    productNames: z.array(z.string().trim().min(1)).max(4).optional(),
    indices: z.array(z.number().int().min(1).max(20)).max(4).optional(),
    sessionId: z.string().trim().min(1).max(128).optional(),
  })
  .refine(
    (d) =>
      Boolean(d.query) ||
      (d.productIds && d.productIds.length >= 2) ||
      (d.productNames && d.productNames.length >= 2) ||
      (d.indices && d.indices.length >= 2),
    {
      message:
        "Provide a comparison query or at least two product IDs, product names, or indices.",
    }
  );

export type CompareRequest = z.infer<typeof compareRequestSchema>;

export const compareResponseSchema = z.object({
  reply: z.string().min(1),
  sessionId: z.string().min(1),
  comparison: productComparisonSchema.optional(),
  clarifyingQuestions: z.array(z.string()).optional(),
});

export type CompareResponse = z.infer<typeof compareResponseSchema>;
