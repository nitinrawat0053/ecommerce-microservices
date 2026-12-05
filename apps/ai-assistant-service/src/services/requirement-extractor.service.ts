import { GoogleGenerativeAI, SchemaType } from "@google/generative-ai";
import { config } from "@packages/config";
import { logger } from "@packages/logger";
import {
  productRequirementsSchema,
  type ProductRequirements,
} from "../schemas/product-discovery.schema.js";
import type { DiscoverySessionContext } from "../types/assistant.types.js";

// Remember models that returned 404 for the active API key so we don't pay
// repeated 404 latency on every request.
const unavailableModels = new Set<string>();

function getExtractionModelCandidates(): string[] {
  const configured =
    process.env.GEMINI_EXTRACTION_MODEL ||
    config.GEMINI_EXTRACTION_MODEL ||
    "gemini-2.5-flash";
  const general =
    process.env.GEMINI_MODEL || config.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const defaults = [
    configured,
    general,
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
    "gemini-flash-latest",
  ];
  return Array.from(new Set(defaults)).filter(
    (m) => m && !unavailableModels.has(m)
  );
}

// ─── Phase 1 vs Phase 2 Pre-Router ────────────────────────────────────────────

/**
 * Identifies clear Phase 1 customer support messages (orders, tracking, refunds,
 * payments, cancellations, store policies) so Phase 1 behavior is preserved
 * without interference.
 */
export function isCustomerSupportMessage(
  message: string,
  hasDiscoveryContext: boolean
): boolean {
  const lower = message.toLowerCase().trim();

  // Explicit order ID or order-management phrasing
  const hasOrderId = /\b#?[0-9a-f]{24}\b/i.test(lower) || /#[0-9a-f]{6,8}\b/i.test(lower);
  const hasStrongSupportWord =
    /\b(my orders?|track(ing)?|order status|cancel(lation)?|refund|return(s| policy)?|failed payment|payment status|my payments?|invoice|transaction|debited|charge|cash on delivery|cod|shipping policy|delivery address|contact support|customer care)\b/.test(
      lower
    );

  // If user clearly asks for product shopping/comparison, let Phase 2 handle it
  const hasShoppingOrCompareSignal =
    /\b(buy|recommend|suggest|find me|looking for|compare|cheaper|budget|under\s*\d+|laptop|phone|smartphone|mobile|headphone|earphone|sneaker|shoe|watch|tv|sofa|chair|serum|lipstick|book|cooker|air fryer)\b/.test(
      lower
    );

  if (hasOrderId || (hasStrongSupportWord && !hasShoppingOrCompareSignal)) {
    return true;
  }

  // Short greetings without active shopping context go to standard assistant greeting
  if (
    !hasDiscoveryContext &&
    /^(hi+|hello+|hey+|good (morning|afternoon|evening)|thanks?|thank you)[!.\s]*$/i.test(
      lower
    )
  ) {
    return true;
  }

  return false;
}

// ─── Spec Fallback Consent Helpers ────────────────────────────────────────────

/**
 * Detect affirmative customer consent when the assistant previously asked whether
 * to continue discovery using available catalog information (e.g. "Yes", "Sure",
 * "Go ahead", "Show me recommendations using available info").
 */
export function isSpecFallbackConsent(message: string): boolean {
  const lower = message.toLowerCase().trim();
  if (/^(no|nope|nah|don'?t|never ?mind|cancel|skip|stop)\b/i.test(lower)) {
    return false;
  }
  return (
    /^(yes|yeah|yep|yup|sure|ok|okay|please|go ahead|continue|proceed|show me|do it|sounds good|alright|fine|agree|definitely|of course|absolutely)\b/i.test(
      lower
    ) ||
    /\b(yes,?\s*(?:please|sure|go ahead|show|continue)|use available|available (?:info|information|details|specs|options)|recommend (?:with|using) available|show (?:me )?(?:them|options|recommendations|phones|products))\b/i.test(
      lower
    )
  );
}

/**
 * Detect negative response when asked whether to continue discovery using
 * available catalog information.
 */
export function isSpecFallbackDecline(message: string): boolean {
  const lower = message.toLowerCase().trim();
  return /^(no|nope|nah|no thanks|not really|never ?mind|cancel|skip|stop)\b/i.test(
    lower
  );
}

// ─── Follow-up context merging ────────────────────────────────────────────────

function mergeSpecifications(
  previousSpecs: string[],
  newSpecs: string[]
): string[] {
  if (newSpecs.length === 0) return previousSpecs;

  const isRamSpec = (s: string) =>
    /\b\d+\s*(?:gb|tb|mb)\s*(?:ram|memory)\b/i.test(s) || /^(?:ram|memory)$/i.test(s.trim());
  const isStorageSpec = (s: string) =>
    /\b\d+\s*(?:gb|tb)\s*(?:storage|rom|ssd|hdd)\b/i.test(s) || /^(?:storage|rom)$/i.test(s.trim());

  const hasNewRam = newSpecs.some(isRamSpec);
  const hasNewStorage = newSpecs.some(isStorageSpec);

  const filteredPrev = previousSpecs.filter((s) => {
    if (hasNewRam && isRamSpec(s)) return false;
    if (hasNewStorage && isStorageSpec(s)) return false;
    return true;
  });

  const seen = new Set<string>();
  const result: string[] = [];
  for (const spec of [...filteredPrev, ...newSpecs]) {
    const cleaned = spec.trim();
    const key = cleaned.toLowerCase();
    if (cleaned && !seen.has(key)) {
      seen.add(key);
      result.push(cleaned);
    }
  }
  return result;
}

/**
 * Merge newly extracted requirements with previous discovery context for
 * conversational follow-ups ("Show me cheaper options", "What about HP?",
 * "It should have 8GB RAM", or consent to a pending unavailable-spec prompt).
 */
export function mergeFollowUpRequirements(
  extracted: ProductRequirements,
  previous?: DiscoverySessionContext
): ProductRequirements {
  const prevReq = previous?.pendingSpecFallback?.requirements ?? previous?.lastRequirements;
  const prevProducts = previous?.lastRecommendedProducts ?? [];

  // Comparison intent preserves lastRecommendedProducts context; no merging needed
  if (extracted.intentType === "product_comparison") {
    return extracted;
  }

  if (!prevReq) {
    return extracted;
  }

  const hasRefinementSignal = Boolean(
    extracted.specifications.length > 0 ||
      extracted.intendedUsage ||
      extracted.minPrice != null ||
      extracted.maxPrice != null ||
      extracted.brand ||
      extracted.keywords.length > 0
  );

  // Merge when explicitly marked as a follow-up, when pendingSpecFallback consent is active,
  // OR when a prior search exists and the turn refines constraints without changing category.
  const isFollowUp =
    extracted.intentType === "follow_up_refinement" ||
    extracted.followUpAction !== "none" ||
    (extracted.intentType === "product_discovery" &&
      !extracted.category &&
      !extracted.productType &&
      (hasRefinementSignal || Boolean(previous?.pendingSpecFallback)));

  if (!isFollowUp) {
    return extracted;
  }

  // Inherit prior product scope when user omits it in a follow-up
  const merged: ProductRequirements = {
    ...extracted,
    intentType: "product_discovery",
    category: extracted.category ?? prevReq.category ?? null,
    productType: extracted.productType ?? prevReq.productType ?? null,
    intendedUsage: extracted.intendedUsage ?? prevReq.intendedUsage ?? null,
    keywords:
      extracted.keywords.length > 0 ? extracted.keywords : prevReq.keywords,
    specifications: mergeSpecifications(
      prevReq.specifications,
      extracted.specifications
    ),
    minPrice: extracted.minPrice ?? prevReq.minPrice ?? null,
    maxPrice: extracted.maxPrice ?? prevReq.maxPrice ?? null,
    brand: extracted.brand ?? prevReq.brand ?? null,
    sortPreference:
      extracted.sortPreference !== "relevance"
        ? extracted.sortPreference
        : prevReq.sortPreference,
  };

  if (extracted.followUpAction === "cheaper") {
    merged.sortPreference = "price_asc";
    if (extracted.maxPrice == null && prevProducts.length > 0) {
      const prices = prevProducts.map((p) => p.price).sort((a, b) => a - b);
      // Aim strictly below the highest shown option (or lowest if multiple)
      const upperShown = prices[prices.length - 1];
      const lowerShown = prices[0];
      merged.maxPrice =
        prices.length > 1 && lowerShown < upperShown
          ? Math.max(0, lowerShown)
          : Math.max(0, upperShown - 1);
    }
  } else if (extracted.followUpAction === "more_expensive") {
    merged.sortPreference = "price_desc";
    if (extracted.minPrice == null && prevProducts.length > 0) {
      const minShown = Math.min(...prevProducts.map((p) => p.price));
      merged.minPrice = minShown + 1;
      merged.maxPrice = null;
    }
  } else if (extracted.followUpAction === "change_brand") {
    // Explicit brand switch (e.g. "What about HP?") overrides previous brand
    merged.brand = extracted.brand ?? null;
  }

  return productRequirementsSchema.parse(merged);
}

// ─── Deterministic Fallback Extractor ─────────────────────────────────────────

const PRODUCT_TYPE_WORDS: Array<{ pattern: RegExp; type: string; category?: string }> = [
  { pattern: /\b(phones?|smartphones?|mobiles?|iphones?|galaxy|pixel|redmi|nokia|nothing|oneplus|realme|vivo|oppo|xiaomi|poco|motorola|moto)\b/i, type: "phone", category: "electronics" },
  { pattern: /\b(laptops?|notebooks?|macbooks?|computers?)\b/i, type: "laptop", category: "electronics" },
  { pattern: /\b(headphones?|earphones?|earbuds?|headsets?|audio)\b/i, type: "headphones", category: "electronics" },
  { pattern: /\b(tvs?|televisions?|smart tv)\b/i, type: "tv", category: "electronics" },
  { pattern: /\b(tablets?|ipads?)\b/i, type: "tablet", category: "electronics" },
  { pattern: /\b(watch(?:es)?|smartwatch(?:es)?)\b/i, type: "watch", category: "fashion" },
  { pattern: /\b(sneakers?|shoes?|footwear)\b/i, type: "shoes", category: "fashion" },
  { pattern: /\b(jeans|dress(?:es)?|t-?shirts?|shirts?|clothes?|apparel)\b/i, type: "clothing", category: "fashion" },
  { pattern: /\b(sofas?|chairs?|desks?|tables?|bookshel(?:f|ves))\b/i, type: "furniture", category: "furniture" },
  { pattern: /\b(books?|novels?|reading)\b/i, type: "books", category: "books" },
  { pattern: /\b(serums?|lipsticks?|foundations?|lotions?|skincare|makeup)\b/i, type: "skincare", category: "beauty" },
  { pattern: /\b(cookers?|cooktops?|cookware|air fryers?|bottles?|kitchen)\b/i, type: "kitchen", category: "home & kitchen" },
  { pattern: /\b(yoga|cricket|badminton|football|fitness|workout|gym)\b/i, type: "sports", category: "sports" },
  { pattern: /\b(car|tyres?|inflators?|vacuums?)\b/i, type: "car accessories", category: "car accessories" },
  { pattern: /\b(dog|cat|pet)\b/i, type: "pet supplies", category: "pet supplies" },
  { pattern: /\b(strollers?|diapers?|lego|toys?|baby|kids)\b/i, type: "kids & baby", category: "kids & baby" },
];

const EXTRA_BRANDS = [
  "hp", "apple", "samsung", "sony", "google", "redmi", "readmi", "nokia",
  "nothing", "oneplus", "realme", "vivo", "oppo", "xiaomi", "poco", "motorola",
  "dell", "lenovo", "asus", "acer",
  "nike", "adidas", "levi's", "levis", "h&m", "fastrack",
  "philips", "prestige", "milton", "lakme", "maybelline", "cosco",
  "decathlon", "lego", "bosch", "portronics", "mrf", "yonex", "nivea",
];

function parseBudgetNumber(raw: string): number {
  const cleaned = raw.replace(/,/g, "").trim().toLowerCase();
  if (cleaned.endsWith("k")) {
    return Math.round(parseFloat(cleaned.slice(0, -1)) * 1000);
  }
  return Math.round(parseFloat(cleaned));
}

function detectBrandsInText(message: string, knownBrands: string[] = []): string[] {
  const lower = message.toLowerCase();
  if (/\b(not|except|excluding|without)\b/i.test(lower)) {
    return [];
  }
  const allBrands = Array.from(new Set([...knownBrands, ...EXTRA_BRANDS]));
  const found: string[] = [];
  for (const b of allBrands) {
    const escaped = b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escaped}\\b`, "i").test(lower)) {
      const normalized = b === "readmi" ? "redmi" : b === "levis" ? "levi's" : b;
      if (!found.includes(normalized)) found.push(normalized);
    }
  }
  return found;
}

const USAGE_PATTERNS: Array<{ pattern: RegExp; usage: string }> = [
  { pattern: /\b(?:for\s+)?(gaming|gamers?)\b/i, usage: "gaming" },
  { pattern: /\b(?:for\s+)?(photography|camera|vlogging|photos?|videos?)\b/i, usage: "photography" },
  { pattern: /\b(?:for\s+)?(office|work|business|productivity)\b/i, usage: "work" },
  { pattern: /\b(?:for\s+)?(students?|studying|college|school)\b/i, usage: "study" },
  { pattern: /\b(?:for\s+)?(coding|programming|development|developer)\b/i, usage: "programming" },
  { pattern: /\b(?:for\s+)?(travel|travelling|traveling)\b/i, usage: "travel" },
];

function extractSpecificationsFromText(lower: string): string[] {
  const specs: string[] = [];

  // 1. Numeric specs with units (e.g. "8GB RAM", "8GB of RAM", "128GB storage", "5000mAh battery", "50MP camera", "120Hz")
  const numericMatches = [
    ...lower.matchAll(
      /\b(\d+(?:\.\d+)?)\s*(gb|tb|mb|mp|mah|inch|hz|w|watts?)(?:\s+(?:of\s+)?(ram|memory|storage|rom|ssd|hdd|battery|camera|display|screen|charging))?\b/gi
    ),
  ];
  for (const m of numericMatches) {
    const num = m[1];
    const unit = m[2].toLowerCase();
    const qualifier = m[3]?.toLowerCase();
    const formatted = qualifier ? `${num}${unit} ${qualifier}` : `${num}${unit}`;
    specs.push(formatted);
  }

  // 2. Explicit named hardware/connectivity/feature specifications (no conversational filler)
  const featureMatches = [
    ...lower.matchAll(
      /\b(amoled|oled|ips|lcd|5g|4g|lte|wifi|bluetooth|nfc|fingerprint|face unlock|waterproof|water resistant|ip68|ip67|dual sim|fast charging|wireless charging|wireless|wired|ssd|hdd|touchscreen|backlit|4k|uhd|fhd|1080p|hdr|anc|noise cancelling)\b/gi
    ),
  ];
  for (const m of featureMatches) {
    specs.push(m[1].toLowerCase());
  }

  // 3. Broad component / attribute mentions ("good RAM", "internal storage", "good camera", "long battery")
  // only when not already covered by a numeric spec
  const componentMatches = [
    ...lower.matchAll(
      /\b(ram|storage|rom|camera|battery|processor|cpu|gpu|snapdragon|dimensity)\b/gi
    ),
  ];
  for (const m of componentMatches) {
    const comp = m[1].toLowerCase();
    const alreadyCovered = specs.some(
      (s) =>
        s.includes(comp) ||
        (comp === "ram" && /\b(?:ram|memory)\b/i.test(s)) ||
        ((comp === "storage" || comp === "rom") &&
          /\b(?:storage|rom|ssd|hdd)\b/i.test(s)) ||
        (comp === "camera" && /\bmp\b/.test(s)) ||
        (comp === "battery" && /\bmah\b/.test(s))
    );
    if (!alreadyCovered) {
      specs.push(comp);
    }
  }

  return Array.from(new Set(specs));
}

export function extractRequirementsFallback(
  message: string,
  previous?: DiscoverySessionContext,
  knownCategories: string[] = [],
  knownBrands: string[] = []
): ProductRequirements {
  const lower = message.toLowerCase().trim();

  if (isCustomerSupportMessage(message, Boolean(previous?.lastRequirements))) {
    return productRequirementsSchema.parse({
      intentType: "customer_support",
    });
  }

  // Comparison detection
  const isCompare = /\b(compare|comparison|vs\.?|versus|difference between)\b/i.test(
    lower
  );
  if (isCompare) {
    const indices: number[] = [];
    if (/\bfirst\s+two\b|\btop\s+two\b/i.test(lower)) indices.push(1, 2);
    if (/\bfirst\s+three\b|\btop\s+three\b/i.test(lower)) indices.push(1, 2, 3);
    const numMatches = [...lower.matchAll(/(?:#|\boption\s*|\bproduct\s*)(\d+)\b/g)];
    for (const m of numMatches) {
      const idx = parseInt(m[1], 10);
      if (idx >= 1 && idx <= 10 && !indices.includes(idx)) indices.push(idx);
    }
    if (indices.length === 0) {
      const pairMatch = lower.match(/\b([1-5])\s*(?:and|&|,|vs)\s*([1-5])\b/);
      if (pairMatch) {
        indices.push(parseInt(pairMatch[1], 10), parseInt(pairMatch[2], 10));
      }
    }

    const compareTargetNames: string[] = [];
    const vsParts = message
      .replace(/^(please\s+)?compare\s+/i, "")
      .split(/\s+(?:vs\.?|versus|and|with)\s+/i)
      .map((s) => s.trim())
      .filter((s) => s.length > 2 && !/^(the|first|two|three|products?|options?|them)$/i.test(s));
    if (indices.length === 0 && vsParts.length >= 2) {
      compareTargetNames.push(...vsParts.slice(0, 4));
    }

    return productRequirementsSchema.parse({
      intentType: "product_comparison",
      followUpAction: "compare",
      compareTargetIndices: indices,
      compareTargetNames,
    });
  }

  // Price parsing
  let minPrice: number | null = null;
  let maxPrice: number | null = null;
  const betweenMatch = lower.match(
    /(?:between|from)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*k?)\s*(?:to|and|-)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*k?)/i
  );
  if (betweenMatch) {
    minPrice = parseBudgetNumber(betweenMatch[1]);
    maxPrice = parseBudgetNumber(betweenMatch[2]);
  } else {
    const underMatch = lower.match(
      /(?:under|below|less than|max|budget(?: of| is)?|upto|up to|within)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*k?)/i
    );
    if (underMatch) {
      maxPrice = parseBudgetNumber(underMatch[1]);
    }
    const aboveMatch = lower.match(
      /(?:above|over|more than|min|at least|starting)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*k?)/i
    );
    if (aboveMatch) {
      minPrice = parseBudgetNumber(aboveMatch[1]);
    }
  }

  // Brand detection
  const matchedBrands = detectBrandsInText(message, knownBrands);
  const brand: string | null =
    matchedBrands.length > 0 ? matchedBrands.join(", ") : null;

  // Category & productType detection
  let category: string | null = null;
  let productType: string | null = null;
  const keywords: string[] = [];

  for (const entry of PRODUCT_TYPE_WORDS) {
    const m = lower.match(entry.pattern);
    if (m) {
      productType = entry.type;
      category = entry.category ?? null;
      keywords.push(m[0].toLowerCase());
      break;
    }
  }

  if (!category) {
    for (const c of knownCategories) {
      if (lower.includes(c.toLowerCase())) {
        category = c.toLowerCase();
        break;
      }
    }
  }

  // Intended usage detection
  let intendedUsage: string | null = null;
  for (const u of USAGE_PATTERNS) {
    if (u.pattern.test(lower)) {
      intendedUsage = u.usage;
      break;
    }
  }

  const isCheaperFollowUp = /\b(cheaper|less expensive|lower price|budget friendly|more affordable)\b/i.test(
    lower
  );
  const isMoreExpensiveFollowUp = /\b(expensive|premium|higher end|costlier)\b/i.test(
    lower
  );
  const isBrandFollowUp =
    Boolean(brand) &&
    Boolean(previous?.lastRequirements) &&
    !productType &&
    (/\b(what about|how about|any|show|from|only|try|check)\b/i.test(lower) ||
      lower.split(/\s+/).length <= 3);

  const allSpecs = extractSpecificationsFromText(lower);

  const hasPriorContext = Boolean(
    previous?.pendingSpecFallback?.requirements ?? previous?.lastRequirements
  );
  const isConsentReply =
    Boolean(previous?.pendingSpecFallback) && isSpecFallbackConsent(message);

  // Detect "which one / recommend" follow-ups in an active discovery session
  const isRecommendationFollowUp =
    hasPriorContext &&
    /\b(which one|which should|which is better|which would you|which do you|recommend|best one|top pick|go with|pick one|suggest one)\b/i.test(
      lower
    ) &&
    !/\bhelp me find\b/i.test(lower) &&
    !productType;

  // Contextual refinement: user adds specs, budget, or intended usage without
  // re-stating the product type or category.
  const isContextualRefinement =
    hasPriorContext &&
    !productType &&
    !category &&
    (isConsentReply ||
      allSpecs.length > 0 ||
      intendedUsage !== null ||
      maxPrice != null ||
      minPrice != null);

  const followUpAction = isCheaperFollowUp
    ? "cheaper"
    : isMoreExpensiveFollowUp
      ? "more_expensive"
      : isBrandFollowUp
        ? "change_brand"
        : isContextualRefinement || isRecommendationFollowUp
          ? "refine"
          : "none";

  const isFollowUp = followUpAction !== "none";

  const isVaguePrompt =
    !isFollowUp &&
    !category &&
    !productType &&
    !brand &&
    maxPrice == null &&
    minPrice == null &&
    keywords.length === 0 &&
    intendedUsage === null;

  return productRequirementsSchema.parse({
    intentType: isVaguePrompt
      ? "clarification_needed"
      : isFollowUp
        ? "follow_up_refinement"
        : "product_discovery",
    category,
    productType,
    brand,
    minPrice,
    maxPrice,
    keywords,
    specifications: allSpecs,
    intendedUsage,
    inStockOnly: !/\b(out of stock|all stock|even unavailable)\b/i.test(lower),
    sortPreference: isCheaperFollowUp ? "price_asc" : "relevance",
    followUpAction,
    missingCriticalInfo: isVaguePrompt ? ["category", "budget"] : [],
  });
}

// ─── Gemini Structured Requirement Extractor ──────────────────────────────────

const EXTRACTION_RESPONSE_SCHEMA = {
  type: SchemaType.OBJECT,
  properties: {
    intentType: {
      type: SchemaType.STRING,
      description:
        "One of: product_discovery, product_comparison, follow_up_refinement, clarification_needed, customer_support, general_greeting",
    },
    category: { type: SchemaType.STRING, nullable: true },
    productType: { type: SchemaType.STRING, nullable: true },
    brand: { type: SchemaType.STRING, nullable: true },
    minPrice: { type: SchemaType.NUMBER, nullable: true },
    maxPrice: { type: SchemaType.NUMBER, nullable: true },
    keywords: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.STRING },
    },
    specifications: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.STRING },
    },
    intendedUsage: { type: SchemaType.STRING, nullable: true },
    inStockOnly: { type: SchemaType.BOOLEAN },
    sortPreference: {
      type: SchemaType.STRING,
      description: "One of: relevance, price_asc, price_desc, newest",
    },
    followUpAction: {
      type: SchemaType.STRING,
      description:
        "One of: none, cheaper, more_expensive, change_brand, refine, compare",
    },
    compareTargetIndices: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.NUMBER },
    },
    compareTargetNames: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.STRING },
    },
    missingCriticalInfo: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.STRING },
    },
  },
  required: ["intentType"],
};

function buildExtractionPrompt(
  message: string,
  previous?: DiscoverySessionContext,
  knownCategories: string[] = [],
  knownBrands: string[] = []
): string {
  const prevReq =
    previous?.pendingSpecFallback?.requirements ?? previous?.lastRequirements;
  const pendingSection = previous?.pendingSpecFallback
    ? `\nPending unavailable-specification confirmation: The assistant previously explained that ${JSON.stringify(
        previous.pendingSpecFallback.unavailableSpecs
      )} is not stored in the catalog and asked if the customer wants recommendations using available product information.`
    : "";
  const prevSection = prevReq
    ? `Previous extracted requirements: ${JSON.stringify(prevReq)}${pendingSection}
Previously shown products (1-based index):
${(previous?.lastRecommendedProducts ?? [])
  .map((p, idx) => `${idx + 1}. ${p.name} (id=${p.id}, brand=${p.brand ?? "n/a"}, price=₹${p.price}, category=${p.category})`)
  .join("\n")}`
    : "No previous product discovery context in this session.";

  return `Extract structured shopping requirements from the customer's message for ShopMicro.

Known catalog categories: ${knownCategories.join(", ") || "electronics, fashion, home & kitchen, beauty, sports, books, furniture, kids & baby, pet supplies, car accessories, auto"}
Known catalog brands: ${knownBrands.join(", ") || "apple, samsung, sony, google, redmi, nokia, nothing, hp, nike, adidas, philips, prestige, bosch"}

${prevSection}

Classification rules:
- Use "customer_support" if the user is asking about orders, order tracking, order cancellation, returns, refunds, payment status, failed payments, or store policies.
- Use "product_comparison" if the user wants to compare products (extract 1-based indices in compareTargetIndices for phrases like "first two", "1 and 3", or product names in compareTargetNames).
- Use "follow_up_refinement" if the user is refining a previous recommendation (e.g., "Show me cheaper options" -> followUpAction="cheaper"; "What about HP?" -> followUpAction="change_brand", brand="hp"; "Under 20000" -> followUpAction="refine", maxPrice=20000; "It should have 8GB RAM" -> followUpAction="refine", specifications=["8gb ram"]; "Must have 5G" -> followUpAction="refine", specifications=["5g"]; or agreeing to pending unavailable-spec prompt like "Yes" / "Sure, show me" -> followUpAction="refine"). Use this whenever prior context exists and the user adds a constraint (spec, feature, connectivity) or agrees to continue without changing the product category.
- Use "clarification_needed" ONLY if the user wants product help with almost no actionable criteria AND there is no prior session context to inherit from (e.g., "Help me find the right product", "Suggest something good") — list missing items like ["category", "budget"] in missingCriticalInfo.
- Use "product_discovery" when the user gives a product type, category, brand, usage, or budget.
- Extract requested specifications accurately into "specifications" (including "ram", "8gb ram", "storage", "5g", etc.) and NEVER invent specifications the customer did not request or assume specifications not in the catalog.
- Budget numbers are in INR (e.g. "30k" -> 30000). Never invent constraints the user did not express.

Customer message: ${JSON.stringify(message)}`;
}

/**
 * Extract structured product requirements using Gemini (configured with
 * GEMINI_EXTRACTION_MODEL / gemini-2.5-flash and automatic fallback models),
 * validated strictly with Zod.
 */
export async function extractProductRequirements(
  message: string,
  previous?: DiscoverySessionContext,
  knownCategories: string[] = [],
  knownBrands: string[] = []
): Promise<ProductRequirements> {
  if (
    isCustomerSupportMessage(
      message,
      Boolean(previous?.lastRequirements || previous?.pendingSpecFallback)
    )
  ) {
    return productRequirementsSchema.parse({
      intentType: "customer_support",
    });
  }

  const key = process.env.GEMINI_API_KEY || config.GEMINI_API_KEY;
  if (!key) {
    return extractRequirementsFallback(
      message,
      previous,
      knownCategories,
      knownBrands
    );
  }

  const genAI = new GoogleGenerativeAI(key);
  const prompt = buildExtractionPrompt(
    message,
    previous,
    knownCategories,
    knownBrands
  );

  for (const modelName of getExtractionModelCandidates().slice(0, 2)) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: 400,
          responseMimeType: "application/json",
          responseSchema: EXTRACTION_RESPONSE_SCHEMA as any,
        },
      });

      const res = await Promise.race([
        model.generateContent(prompt),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`${modelName} timed out after 5s`)), 5000)
        ),
      ]);
      const rawJson = res.response.text();
      const parsedJson = JSON.parse(rawJson);
      const validated = productRequirementsSchema.safeParse(parsedJson);

      if (validated.success) {
        let result = validated.data;
        if (
          result.intentType === "product_comparison" &&
          !/\b(compare|comparison|vs\.?|versus|difference)\b/i.test(message)
        ) {
          result.intentType = "product_discovery";
        }

        // Guard against the LLM discarding session context on a contextual follow-up
        // (e.g. classifying "It should have 8GB RAM." or "Yes" consent as clarification_needed).
        if (
          (previous?.lastRequirements || previous?.pendingSpecFallback) &&
          result.intentType !== "customer_support" &&
          result.intentType !== "general_greeting" &&
          result.intentType !== "product_comparison"
        ) {
          const fallback = extractRequirementsFallback(
            message,
            previous,
            knownCategories,
            knownBrands
          );
          if (
            result.intentType === "clarification_needed" &&
            fallback.intentType === "follow_up_refinement"
          ) {
            result = {
              ...fallback,
              specifications:
                result.specifications.length > 0
                  ? result.specifications
                  : fallback.specifications,
              intendedUsage: result.intendedUsage ?? fallback.intendedUsage,
              minPrice: result.minPrice ?? fallback.minPrice,
              maxPrice: result.maxPrice ?? fallback.maxPrice,
              brand: result.brand ?? fallback.brand,
            };
          } else if (
            result.specifications.length === 0 &&
            fallback.specifications.length > 0
          ) {
            result.specifications = fallback.specifications;
          }
        }

        if (
          !result.brand &&
          (result.intentType === "product_discovery" ||
            result.intentType === "follow_up_refinement")
        ) {
          const detected = detectBrandsInText(message, knownBrands);
          if (detected.length > 0) {
            result.brand = detected.join(", ");
          }
        }
        if (!/\b(out of stock|all stock|even unavailable)\b/i.test(message)) {
          result.inStockOnly = true;
        }
        return result;
      }

      logger.error(
        `[ai-assistant] Zod rejected extracted requirements from ${modelName}: ${validated.error.message}`
      );
    } catch (err: any) {
      const msg = String(err?.message ?? "");
      if (err?.status === 404 || msg.includes("404") || msg.toLowerCase().includes("not found")) {
        unavailableModels.add(modelName);
      }
      logger.error(
        `[ai-assistant] Extraction model ${modelName} failed: ${msg}`
      );
    }
  }

  return extractRequirementsFallback(
    message,
    previous,
    knownCategories,
    knownBrands
  );
}
