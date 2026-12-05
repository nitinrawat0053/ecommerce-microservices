import {
  productComparisonSchema,
  recommendedProductSchema,
  type ProductComparison,
  type ProductRequirements,
  type RecommendedProduct,
} from "../schemas/product-discovery.schema.js";
import type { CatalogProduct } from "../tools/product.tool.js";

// ─── Semantic Synonyms & Accessory Guards ─────────────────────────────────────

const PRODUCT_SYNONYMS: Record<string, string[]> = {
  phone: ["phone", "smartphone", "mobile", "iphone", "galaxy", "pixel", "redmi", "readmi", "readme", "nokia", "nothing", "oneplus", "realme", "vivo", "oppo", "xiaomi", "poco", "motorola"],
  smartphone: ["smartphone", "phone", "mobile", "iphone", "galaxy", "pixel", "redmi", "readmi", "readme", "nokia", "nothing", "oneplus", "realme", "vivo", "oppo", "xiaomi", "poco", "motorola"],
  mobile: ["mobile", "phone", "smartphone", "iphone", "galaxy", "pixel", "redmi", "readmi", "readme", "nokia", "nothing", "oneplus", "realme", "vivo", "oppo", "xiaomi", "poco", "motorola"],
  laptop: ["laptop", "notebook", "macbook", "computer", "pc"],
  headphones: ["headphone", "headphones", "earphone", "earphones", "earbud", "earbuds", "wh-1000", "wireless"],
  tv: ["tv", "smart tv", "television", "4k uhd"],
  tablet: ["tablet", "ipad"],
  watch: ["watch", "analog", "smartwatch", "fastrack"],
  shoes: ["shoe", "shoes", "sneaker", "sneakers", "air max", "nike"],
  clothing: ["dress", "jeans", "t-shirt", "shirt", "denim", "apparel"],
  furniture: ["sofa", "chair", "desk", "table", "bookshelf"],
  books: ["book", "habits", "ikigai", "psychology", "deep work", "rich dad"],
  skincare: ["serum", "lotion", "lipstick", "foundation", "skincare", "niacinamide", "vitamin c"],
  kitchen: ["cooker", "cooktop", "cookware", "air fryer", "bottle", "mixer"],
  sports: ["yoga", "cricket", "badminton", "football", "resistance", "mat", "bat", "racket"],
};

const ACCESSORY_PENALTY_WORDS = ["holder", "cover", "case", "mount", "cable", "charger", "stand"];

function normalizeText(value: string | undefined): string {
  return (value ?? "").toLowerCase().trim();
}

function getBrandAliases(brand: string): string[] {
  const b = brand.toLowerCase().trim();
  if (b === "redmi" || b === "readmi" || b === "readme") {
    return ["redmi", "readmi", "readme"];
  }
  if (b === "apple" || b === "iphone" || b === "ipad") {
    return ["apple", "iphone", "ipad"];
  }
  if (b === "levi's" || b === "levis") {
    return ["levi's", "levis"];
  }
  return [b];
}

function productMatchesBrand(product: CatalogProduct, brand: string): boolean {
  const aliases = getBrandAliases(brand);
  const pBrand = normalizeText(product.brand);
  const pName = normalizeText(product.name);
  const pDesc = normalizeText(product.description);

  return aliases.some(
    (alias) =>
      pBrand === alias ||
      pBrand.includes(alias) ||
      new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(pName) ||
      new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(pDesc)
  );
}

function inferBrand(product: CatalogProduct): string | null {
  if (product.brand && product.brand.trim()) {
    return product.brand.trim();
  }
  const lowerName = product.name.toLowerCase();
  const known = ["hp", "apple", "samsung", "sony", "google", "redmi", "nokia", "nothing", "nike", "adidas", "philips", "prestige", "milton", "bosch", "fastrack", "lakme", "maybelline", "cosco", "decathlon", "lego", "portronics", "yonex", "nivea"];
  for (const b of known) {
    if (new RegExp(`\\b${b}\\b`, "i").test(lowerName)) {
      return b;
    }
  }
  if (/\biphone\b|\bipad\b/i.test(lowerName)) return "apple";
  return null;
}

function buildRealSpecifications(product: CatalogProduct): string[] {
  const specs: string[] = [];
  if (product.category) {
    specs.push(`Category: ${product.category}`);
  }
  const brand = inferBrand(product);
  if (brand) {
    specs.push(`Brand: ${brand}`);
  }
  if (product.stock > 10) {
    specs.push(`In stock (${product.stock} available)`);
  } else if (product.stock > 0) {
    specs.push(`Low stock (${product.stock} left)`);
  } else {
    specs.push("Out of stock");
  }
  if (product.description && product.description.trim()) {
    specs.push(product.description.trim());
  }
  return specs;
}

export function toRecommendedProduct(
  product: CatalogProduct,
  matchScore?: number,
  matchReasons: string[] = []
): RecommendedProduct {
  const availability =
    product.stock <= 0
      ? "out_of_stock"
      : product.stock <= 10
        ? "low_stock"
        : "in_stock";

  return recommendedProductSchema.parse({
    id: product._id,
    name: product.name,
    description: product.description,
    imageUrl: product.imageUrl ?? null,
    price: product.price,
    category: product.category,
    brand: inferBrand(product),
    stock: Math.max(0, Math.floor(product.stock)),
    availability,
    rating: product.rating ?? null, // Never fabricated
    specifications: buildRealSpecifications(product),
    productUrl: `/products/${product._id}`,
    matchScore,
    matchReasons,
  });
}

// ─── Clarification Detection ──────────────────────────────────────────────────

export function getClarifyingQuestions(req: ProductRequirements): string[] {
  if (req.intentType === "clarification_needed") {
    return [
      "What type of product or category are you looking for (e.g., phone, laptop, headphones, fashion, home & kitchen)?",
      "Do you have a budget range (for example, under ₹15,000 or ₹30,000)?",
      "Any preferred brand or intended use (e.g., gaming, work, everyday use)?",
    ];
  }

  const hasSpecificSignal = Boolean(
    req.productType ||
      req.brand ||
      req.keywords.length > 0 ||
      req.specifications.length > 0 ||
      req.intendedUsage ||
      req.maxPrice != null ||
      req.minPrice != null
  );

  // Broad category alone (e.g. "show me electronics" with no product type, brand, or budget)
  if (req.category && !hasSpecificSignal) {
    return [
      `What specific type of **${req.category}** item are you looking for?`,
      "What is your target budget range in ₹?",
      "Do you have a preferred brand or key features in mind?",
    ];
  }

  if (!req.category && !hasSpecificSignal) {
    return [
      "What product or category are you looking for?",
      "What budget range would you like to stay within?",
    ];
  }

  return [];
}

// ─── Catalog Specification Evaluation & Availability Analysis ─────────────────

/**
 * Per-product evaluation of a single requested specification.
 * - `matched`           : product explicitly confirms the requested spec
 * - `missing`           : product does not mention this attribute at all
 * - `explicit_mismatch` : product explicitly states a conflicting value
 */
export type ProductSpecMatchStatus =
  | "matched"
  | "missing"
  | "explicit_mismatch";

export interface ProductSpecEvaluation {
  status: ProductSpecMatchStatus;
  foundValue?: string;
}

const CATEGORY_TYPE_ALIASES: Record<string, string> = {
  iphone: "phone",
  galaxy: "phone",
  pixel: "phone",
  redmi: "phone",
  nokia: "phone",
  realme: "phone",
  oneplus: "phone",
  oppo: "phone",
  vivo: "phone",
  poco: "phone",
  motorola: "phone",
  moto: "phone",
  xiaomi: "phone",
  smartphone: "phone",
  mobile: "phone",
};

function resolveCatalogSpecCategory(
  productType: string | null | undefined
): string | null {
  if (!productType) return null;
  const lower = productType.toLowerCase().trim();
  return CATEGORY_TYPE_ALIASES[lower] ?? lower;
}

function isRamSpecString(spec: string): boolean {
  const s = spec.toLowerCase().trim();
  return (
    /^(\d+(?:\.\d+)?)\s*(gb|tb|mb)\s*(?:ram|memory)$/i.test(s) ||
    /^(?:ram|memory)\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*(gb|tb|mb)$/i.test(s) ||
    /^(?:ram|memory)$/i.test(s)
  );
}

function toGb(num: number, unit: string): number {
  const u = unit.toLowerCase();
  if (u === "tb") return num * 1024;
  if (u === "mb") return num / 1024;
  return num;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const KNOWN_BRAND_TOKENS = new Set([
  "hp", "apple", "samsung", "sony", "google", "redmi", "readmi", "nokia",
  "nothing", "oneplus", "realme", "vivo", "oppo", "xiaomi", "poco", "motorola",
  "dell", "lenovo", "asus", "acer",
  "nike", "adidas", "levi's", "levis", "h&m", "fastrack",
  "philips", "prestige", "milton", "lakme", "maybelline", "cosco",
  "decathlon", "lego", "bosch", "portronics", "mrf", "yonex", "nivea",
]);

const SPEC_FILLER_TOKENS = new Set([
  "good", "great", "best", "nice", "decent", "long", "strong", "high",
  "better", "quality", "support", "supported", "with", "has", "have",
  "should", "must", "need", "needs", "at", "least", "minimum", "min",
  "a", "an", "the", "and", "or", "for", "of",
]);

function extractRamMentions(text: string): Array<{ gb: number; label: string }> {
  const found: Array<{ gb: number; label: string }> = [];
  const addMention = (rawNum: string, rawUnit: string) => {
    const num = parseFloat(rawNum);
    if (Number.isNaN(num)) return;
    found.push({
      gb: toGb(num, rawUnit),
      label: `${rawNum}${rawUnit.toUpperCase()} RAM`,
    });
  };

  for (const m of text.matchAll(
    /\b(\d+(?:\.\d+)?)\s*(gb|tb|mb)(?:\s*\/\s*\d+\s*(?:gb|tb))?\s*(?:ram|memory|lpddr\d*)\b/gi
  )) {
    addMention(m[1], m[2]);
  }
  for (const m of text.matchAll(
    /\b(?:ram|memory)\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*(gb|tb|mb)\b/gi
  )) {
    addMention(m[1], m[2]);
  }
  for (const m of text.matchAll(
    /\b(\d+(?:\.\d+)?)\s*(gb|tb)\s*\/\s*(?:32|64|128|256|512|1024|1|2)\s*(?:gb|tb)\b/gi
  )) {
    addMention(m[1], m[2]);
  }

  // Fallback: standalone small RAM sizes (<= 24 GB) when not labeled as storage/ROM
  if (found.length === 0) {
    for (const m of text.matchAll(
      /\b(\d+(?:\.\d+)?)\s*(gb)\b(?![\s/-]*(?:storage|rom|ssd|hdd|internal|emmc|ufs))/gi
    )) {
      const val = parseFloat(m[1]);
      if (!Number.isNaN(val) && val > 0 && val <= 24) {
        addMention(m[1], m[2]);
      }
    }
  }

  return found;
}

function extractStorageMentions(
  text: string
): Array<{ gb: number; kind?: string; label: string }> {
  const found: Array<{ gb: number; kind?: string; label: string }> = [];
  const addMention = (rawNum: string, rawUnit: string, rawKind?: string) => {
    const num = parseFloat(rawNum);
    if (Number.isNaN(num)) return;
    const kind = rawKind?.toLowerCase();
    found.push({
      gb: toGb(num, rawUnit),
      kind,
      label: `${rawNum}${rawUnit.toUpperCase()}${kind ? ` ${kind.toUpperCase()}` : ""}`,
    });
  };

  for (const m of text.matchAll(
    /\b(\d+(?:\.\d+)?)\s*(gb|tb)\s*(storage|rom|ssd|hdd|internal|emmc|ufs)\b/gi
  )) {
    addMention(m[1], m[2], m[3]);
  }
  for (const m of text.matchAll(
    /\b\d+\s*(?:gb|tb)\s*\/\s*(\d+(?:\.\d+)?)\s*(gb|tb)\b/gi
  )) {
    addMention(m[1], m[2]);
  }

  if (found.length === 0) {
    for (const m of text.matchAll(
      /\b(\d+(?:\.\d+)?)\s*(gb|tb)\b(?![\s/-]*(?:ram|memory))/gi
    )) {
      const valGb = toGb(parseFloat(m[1]), m[2]);
      if (!Number.isNaN(valGb) && valGb >= 32) {
        addMention(m[1], m[2]);
      }
    }
  }

  return found;
}

/**
 * Evaluate a single product against a requested specification, cleanly
 * distinguishing `matched`, `missing` (not specified), and `explicit_mismatch`.
 */
export function evaluateProductSpecification(
  product: CatalogProduct,
  rawSpec: string
): ProductSpecEvaluation {
  const spec = rawSpec.toLowerCase().replace(/\s+/g, " ").trim();
  if (!spec) return { status: "matched" };

  const text = normalizeText(
    `${product.name} ${product.description} ${product.brand ?? ""} ${product.category}`
  );

  // 1. RAM specification (specific e.g. "8gb ram", or bare "ram")
  const ramSpecMatch =
    spec.match(/^(\d+(?:\.\d+)?)\s*(gb|tb|mb)\s*(?:ram|memory)$/i) ||
    spec.match(/^(?:ram|memory)\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*(gb|tb|mb)$/i);
  if (ramSpecMatch || /^(?:ram|memory)$/i.test(spec)) {
    const mentions = extractRamMentions(text);
    if (mentions.length === 0) {
      return { status: "missing" };
    }
    if (!ramSpecMatch) {
      return { status: "matched", foundValue: mentions[0].label };
    }
    const targetGb = toGb(parseFloat(ramSpecMatch[1]), ramSpecMatch[2]);
    const matched = mentions.find((m) => Math.abs(m.gb - targetGb) < 0.01);
    if (matched) {
      return { status: "matched", foundValue: matched.label };
    }
    return { status: "explicit_mismatch", foundValue: mentions[0].label };
  }

  // 2. Storage specification (e.g. "128gb storage", "256gb ssd", "1tb hdd", or bare "storage")
  const storageMatch = spec.match(
    /^(\d+(?:\.\d+)?)\s*(gb|tb)\s*(storage|rom|ssd|hdd|internal)$/i
  );
  if (storageMatch || /^(?:storage|rom|ssd|hdd)$/i.test(spec)) {
    const mentions = extractStorageMentions(text);
    const reqKind = storageMatch
      ? storageMatch[3].toLowerCase()
      : spec;

    if (!storageMatch) {
      if (reqKind === "ssd" || reqKind === "hdd") {
        const opposite = reqKind === "ssd" ? "hdd" : "ssd";
        if (new RegExp(`\\b${reqKind}\\b`, "i").test(text)) {
          return { status: "matched" };
        }
        if (new RegExp(`\\b${opposite}\\b`, "i").test(text)) {
          return { status: "explicit_mismatch", foundValue: opposite.toUpperCase() };
        }
        return { status: "missing" };
      }
      return mentions.length > 0
        ? { status: "matched", foundValue: mentions[0].label }
        : { status: "missing" };
    }

    if (mentions.length === 0) {
      if ((reqKind === "ssd" || reqKind === "hdd") && new RegExp(`\\b${reqKind === "ssd" ? "hdd" : "ssd"}\\b`, "i").test(text)) {
        return { status: "explicit_mismatch" };
      }
      return { status: "missing" };
    }

    const targetGb = toGb(parseFloat(storageMatch[1]), storageMatch[2]);
    const matched = mentions.find(
      (m) =>
        Math.abs(m.gb - targetGb) < 0.01 &&
        (reqKind !== "ssd" && reqKind !== "hdd"
          ? true
          : !m.kind || m.kind === reqKind)
    );
    if (matched) {
      return { status: "matched", foundValue: matched.label };
    }
    return { status: "explicit_mismatch", foundValue: mentions[0].label };
  }

  // 3. Numeric specs with units (e.g. "5000mah", "50mp", "120hz", "67w", "6.7 inch")
  const numericSpec = spec.match(
    /^(\d+(?:\.\d+)?)\s*(gb|tb|mb|mp|mah|inch|hz|w|watts?)(?:\s+(.+))?$/i
  );
  if (numericSpec) {
    const targetNum = parseFloat(numericSpec[1]);
    const rawUnit = numericSpec[2].toLowerCase();
    const unitPattern = rawUnit === "w" || rawUnit === "watts" || rawUnit === "watt"
      ? "(?:w|watts?)"
      : escapeRegex(rawUnit);

    const foundNums = [...text.matchAll(new RegExp(`\\b(\\d+(?:\\.\\d+)?)\\s*${unitPattern}\\b`, "gi"))];
    if (foundNums.length === 0) {
      return { status: "missing" };
    }
    const matched = foundNums.find((m) => Math.abs(parseFloat(m[1]) - targetNum) < 0.01);
    if (matched) {
      return { status: "matched", foundValue: `${matched[1]}${rawUnit}` };
    }
    return {
      status: "explicit_mismatch",
      foundValue: `${foundNums[0][1]}${rawUnit}`,
    };
  }

  // 4. Network generation ("5g", "4g", "lte")
  if (spec === "5g") {
    if (/\b5g\b/i.test(text)) return { status: "matched", foundValue: "5G" };
    const non5g = text.match(/\b(4g(?:\s*lte)?|lte|3g|2g)\b/i);
    if (non5g) {
      return { status: "explicit_mismatch", foundValue: non5g[1].toUpperCase() };
    }
    return { status: "missing" };
  }
  if (spec === "4g" || spec === "lte") {
    if (/\b(4g|lte)\b/i.test(text)) return { status: "matched" };
    const non4g = text.match(/\b(3g|2g)\b/i);
    if (non4g) return { status: "explicit_mismatch", foundValue: non4g[1].toUpperCase() };
    return { status: "missing" };
  }

  // 5. Display panel technology ("amoled", "oled", "ips", "lcd")
  if (/^(amoled|oled|ips|lcd|qled)$/i.test(spec)) {
    const panels = [...text.matchAll(/\b(super\s+amoled|dynamic\s+amoled|amoled|p-?oled|oled|ips|lcd|tft|qled)\b/gi)].map((m) =>
      m[1].toLowerCase()
    );
    if (panels.length === 0) return { status: "missing" };
    const matchesPanel = panels.some((p) => {
      if (spec === "amoled") return p.includes("amoled");
      if (spec === "oled") return p.includes("oled");
      if (spec === "lcd") return p === "lcd" || p === "ips";
      return p === spec;
    });
    return matchesPanel
      ? { status: "matched", foundValue: panels[0] }
      : { status: "explicit_mismatch", foundValue: panels[0].toUpperCase() };
  }

  // 6. Display resolution ("4k", "uhd", "fhd", "1080p")
  if (spec === "4k" || spec === "uhd") {
    if (/\b(4k|uhd|2160p|ultra\s+hd)\b/i.test(text)) {
      return { status: "matched", foundValue: "4K UHD" };
    }
    const lowerRes = text.match(/\b(hd\s+ready|720p|1080p|fhd|full\s+hd)\b/i);
    if (lowerRes) {
      return { status: "explicit_mismatch", foundValue: lowerRes[1].toUpperCase() };
    }
    return { status: "missing" };
  }

  // 7. Wireless vs wired
  if (spec === "wireless") {
    if (/\bwireless\b/i.test(text)) return { status: "matched", foundValue: "Wireless" };
    if (/\bwired\b/i.test(text)) return { status: "explicit_mismatch", foundValue: "Wired" };
    return { status: "missing" };
  }
  if (spec === "wired") {
    if (/\bwired\b/i.test(text)) return { status: "matched", foundValue: "Wired" };
    if (/\bwireless\b/i.test(text)) return { status: "explicit_mismatch", foundValue: "Wireless" };
    return { status: "missing" };
  }

  // 8. SoC / Processor family ("snapdragon", "dimensity", "exynos", "bionic", "tensor")
  const SOC_NAMES = ["snapdragon", "dimensity", "exynos", "bionic", "tensor", "helio", "intel", "ryzen"];
  if (SOC_NAMES.includes(spec)) {
    if (new RegExp(`\\b${escapeRegex(spec)}\\b`, "i").test(text)) {
      return { status: "matched", foundValue: spec };
    }
    const otherSoc = SOC_NAMES.find(
      (s) => s !== spec && new RegExp(`\\b${escapeRegex(s)}\\b`, "i").test(text)
    );
    if (otherSoc) {
      return { status: "explicit_mismatch", foundValue: otherSoc };
    }
    return { status: "missing" };
  }

  // 9. General feature/keyword spec (e.g. "fast charging", "good camera", "bluetooth")
  const tokens = spec
    .split(/[^a-z0-9.+]+/i)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 2 && !SPEC_FILLER_TOKENS.has(t));

  if (tokens.length === 0) return { status: "matched" };

  // Check explicit negation ("no bluetooth", "without nfc")
  for (const tok of tokens) {
    if (new RegExp(`\\b(?:no|without|non[\\s-])${escapeRegex(tok)}\\b`, "i").test(text)) {
      return { status: "explicit_mismatch", foundValue: `without ${tok}` };
    }
  }

  const allTokensMatch = tokens.every((tok) => {
    if (tok === "display" || tok === "screen") {
      return /\b(display|screen)\b/i.test(text);
    }
    if (tok === "battery") {
      return /\b(battery|\d+\s*mah)\b/i.test(text);
    }
    if (tok === "camera") {
      return /\b(camera|\d+\s*mp)\b/i.test(text);
    }
    if (tok === "waterproof") {
      return /\b(waterproof|water[\s-]*resistant|ip6[78])\b/i.test(text);
    }
    return new RegExp(`\\b${escapeRegex(tok)}\\b`, "i").test(text);
  });

  return allTokensMatch ? { status: "matched" } : { status: "missing" };
}

/** Classification of a single requested specification against catalog capabilities. */
export interface SpecClassification {
  spec: string;
  status: "available" | "missing_in_catalog" | "explicit_mismatch";
  matchedCount?: number;
  mismatchedCount?: number;
  missingCount?: number;
  totalCandidates?: number;
  mismatchDetails?: string[];
}

const RELIABLE_CATALOG_COVERAGE_THRESHOLD = 0.7;

/**
 * Classify requested specifications against catalog capabilities.
 * When `catalogScope` is provided, reliability is derived from actual catalog
 * records (Requirement 7). When omitted, falls back to Product Service schema
 * defaults (phones do not store RAM).
 */
export function classifySpecifications(
  specifications: string[],
  productType: string | null | undefined,
  catalogScope?: CatalogProduct[],
  inBudgetScope?: CatalogProduct[]
): SpecClassification[] {
  const catalogCategory = resolveCatalogSpecCategory(productType);
  const isPhone = catalogCategory === "phone";

  if (!catalogScope) {
    return specifications.map((spec) => {
      const isMissingInSchema = isPhone && isRamSpecString(spec);
      return {
        spec,
        status: isMissingInSchema ? "missing_in_catalog" : "available",
      };
    });
  }

  const totalCandidates = catalogScope.length;
  const budgetCandidates = inBudgetScope ?? catalogScope;

  return specifications.map((spec) => {
    if (totalCandidates === 0) {
      return {
        spec,
        status: isPhone && isRamSpecString(spec) ? "missing_in_catalog" : "available",
        matchedCount: 0,
        mismatchedCount: 0,
        missingCount: 0,
        totalCandidates: 0,
        mismatchDetails: [],
      };
    }

    let matchedCount = 0;
    let mismatchedCount = 0;
    let missingCount = 0;
    const mismatchDetails: string[] = [];

    for (const p of catalogScope) {
      const evalRes = evaluateProductSpecification(p, spec);
      if (evalRes.status === "matched") {
        matchedCount++;
      } else if (evalRes.status === "explicit_mismatch") {
        mismatchedCount++;
        if (evalRes.foundValue && mismatchDetails.length < 3) {
          mismatchDetails.push(`${p.name} lists ${evalRes.foundValue}`);
        }
      } else {
        missingCount++;
      }
    }

    let inBudgetMatchedCount = 0;
    for (const p of budgetCandidates) {
      if (evaluateProductSpecification(p, spec).status === "matched") {
        inBudgetMatchedCount++;
      }
    }

    const knownCount = matchedCount + mismatchedCount;
    const coverage = knownCount / totalCandidates;

    let status: SpecClassification["status"];
    if (isPhone && isRamSpecString(spec) && coverage < RELIABLE_CATALOG_COVERAGE_THRESHOLD) {
      // Business rule: phone catalog lacks reliable RAM specs — never hard-filter
      status = "missing_in_catalog";
    } else if (knownCount === 0) {
      // Zero products in this category disclose the attribute at all
      status = "missing_in_catalog";
    } else if (inBudgetMatchedCount > 0) {
      // Confirmed matches exist within scope/budget
      status = "available";
    } else if (missingCount === 0 && mismatchedCount > 0) {
      // 100% of products explicitly disclose the attribute and all conflict
      status = "explicit_mismatch";
    } else if (matchedCount > 0 && coverage >= RELIABLE_CATALOG_COVERAGE_THRESHOLD) {
      // Reliably stored in catalog; matching items just lie outside budget
      status = "available";
    } else {
      // Missing on in-budget products — never treat missing specs as negative matches
      status = "missing_in_catalog";
    }

    return {
      spec,
      status,
      matchedCount,
      mismatchedCount,
      missingCount,
      totalCandidates,
      mismatchDetails,
    };
  });
}

/**
 * Split a specification list into filterable and catalog-unavailable subsets.
 */
export function partitionSpecifications(
  specifications: string[],
  productType: string | null | undefined,
  catalogScope?: CatalogProduct[],
  inBudgetScope?: CatalogProduct[]
): {
  filterable: string[];
  unavailable: string[];
  explicitMismatch: string[];
  mismatchDetails: string[];
} {
  const classifications = classifySpecifications(
    specifications,
    productType,
    catalogScope,
    inBudgetScope
  );
  const mismatchDetails = Array.from(
    new Set(classifications.flatMap((c) => c.mismatchDetails ?? []))
  );
  return {
    filterable: classifications
      .filter((c) => c.status !== "missing_in_catalog")
      .map((c) => c.spec),
    unavailable: classifications
      .filter((c) => c.status === "missing_in_catalog")
      .map((c) => c.spec),
    explicitMismatch: classifications
      .filter((c) => c.status === "explicit_mismatch")
      .map((c) => c.spec),
    mismatchDetails,
  };
}

// ─── Filtering & Ranking Engine ───────────────────────────────────────────────

export interface DiscoveryOptions {
  ignoredSpecifications?: string[];
}

export interface DiscoveryResult {
  recommendations: RecommendedProduct[];
  nearBudgetAlternatives: RecommendedProduct[];
  usedCrossCategoryBrandFallback: boolean;
  /** Specs the customer requested that the catalog does not reliably track. */
  unavailableSpecifications: string[];
  /** True when at least one requested spec is unavailable and awaits user consent. */
  needsUnavailableSpecConfirmation: boolean;
  /** Specs where the catalog reliably tracks the attribute and all items conflict. */
  explicitMismatchSpecifications: string[];
  /** Human-readable notes for products with explicit contradicting specs. */
  mismatchNotes: string[];
}

function getExpandedTerms(
  req: ProductRequirements,
  specsOverride?: string[]
): string[] {
  const rawTerms = [
    ...(req.productType ? [req.productType] : []),
    ...req.keywords,
    ...(specsOverride ?? req.specifications),
    ...(req.intendedUsage ? req.intendedUsage.split(/\s+/) : []),
  ]
    .map((t) => t.toLowerCase().trim())
    .filter((t) => t.length >= 2);

  const expanded = new Set<string>(rawTerms);
  for (const term of rawTerms) {
    for (const [key, synonyms] of Object.entries(PRODUCT_SYNONYMS)) {
      if (term === key || synonyms.includes(term)) {
        synonyms.forEach((s) => expanded.add(s));
      }
    }
  }
  return Array.from(expanded);
}

function extractRequestedBrands(req: ProductRequirements): string[] {
  const result = new Set<string>();
  if (req.brand) {
    for (const part of req.brand.split(/[,|/]|(?:\s+or\s+)/i)) {
      const cleaned = part.trim().toLowerCase();
      if (cleaned) result.add(cleaned);
    }
  } else {
    for (const kw of req.keywords) {
      const cleaned = kw.trim().toLowerCase();
      if (KNOWN_BRAND_TOKENS.has(cleaned)) {
        result.add(cleaned);
      }
    }
  }
  return Array.from(result);
}

function matchesProductScope(
  product: CatalogProduct,
  req: ProductRequirements,
  baseTerms: string[]
): boolean {
  const name = normalizeText(product.name);
  const desc = normalizeText(product.description);
  const cat = normalizeText(product.category);
  const combined = `${name} ${desc} ${normalizeText(product.brand)}`;

  if (name === "test import") return false;
  if (req.inStockOnly && product.stock <= 0) return false;

  const wantsAccessory = baseTerms.some((t) =>
    ["accessory", "accessories", "holder", "cover", "case", "car"].includes(t)
  );
  if (
    !wantsAccessory &&
    req.productType &&
    ["phone", "smartphone", "mobile", "laptop"].includes(
      req.productType.toLowerCase()
    ) &&
    ACCESSORY_PENALTY_WORDS.some((w) => name.includes(w))
  ) {
    return false;
  }

  if (baseTerms.length > 0) {
    const hasHit = baseTerms.some((term) => {
      const regex = new RegExp(`\\b${escapeRegex(term)}`, "i");
      return regex.test(combined);
    });
    if (!hasHit && req.productType) return false;
  }

  if (req.category) {
    const reqCat = req.category.toLowerCase();
    const catMatch =
      cat === reqCat || cat.includes(reqCat) || reqCat.includes(cat);
    if (!catMatch && !req.productType) return false;
  }

  return true;
}

function scoreProduct(
  product: CatalogProduct,
  req: ProductRequirements,
  expandedTerms: string[],
  requestedBrands: string[],
  filterableSpecs: string[] = req.specifications,
  nonNegativeMissingSpecs: string[] = []
): { score: number; reasons: string[]; matchedPrimaryTerm: boolean } {
  let score = 0;
  const reasons: string[] = [];

  const name = normalizeText(product.name);
  const desc = normalizeText(product.description);
  const cat = normalizeText(product.category);
  const combined = `${name} ${desc} ${normalizeText(product.brand)}`;

  // 1. Exclude irrelevant import noise if possible
  if (name === "test import") {
    score -= 30;
  }

  // 2. Brand match (supports single brand or multiple mentioned brands like "apple or samsung")
  if (requestedBrands.length > 0) {
    const matchedBrand = requestedBrands.find((b) =>
      productMatchesBrand(product, b)
    );
    if (matchedBrand) {
      score += 40;
      reasons.push(`Matches brand ${matchedBrand}`);
    } else {
      return { score: -1000, reasons: [], matchedPrimaryTerm: false };
    }
  }

  // 3. Term / product type / spec / usage matching
  let termHitsInName = 0;
  let termHitsInDesc = 0;
  for (const term of expandedTerms) {
    const regex = new RegExp(`\\b${escapeRegex(term)}`, "i");
    if (regex.test(name)) {
      termHitsInName++;
    } else if (regex.test(desc) || regex.test(combined)) {
      termHitsInDesc++;
    }
  }

  const matchedPrimaryTerm = termHitsInName > 0 || termHitsInDesc > 0;

  if (expandedTerms.length > 0 && !matchedPrimaryTerm) {
    // No keyword/type/spec overlap — only consider if same category + no productType constraint
    if (req.productType) {
      return { score: -1000, reasons: [], matchedPrimaryTerm: false };
    }
  }

  if (termHitsInName > 0) {
    score += Math.min(termHitsInName * 35, 70);
    reasons.push("Strong title match");
  }
  if (termHitsInDesc > 0) {
    score += Math.min(termHitsInDesc * 20, 40);
    reasons.push("Matches product description/specs");
  }

  // Guard against accessories masquerading as main devices (e.g. "Car Phone Holder" when searching "phone")
  const wantsAccessory = expandedTerms.some((t) =>
    ["accessory", "accessories", "holder", "cover", "case", "car"].includes(t)
  );
  if (
    !wantsAccessory &&
    req.productType &&
    ["phone", "smartphone", "mobile", "laptop"].includes(req.productType.toLowerCase()) &&
    ACCESSORY_PENALTY_WORDS.some((w) => name.includes(w))
  ) {
    return { score: -1000, reasons: [], matchedPrimaryTerm: false };
  }

  // 3b. Hard specification filtering ONLY for specs reliably available in catalog
  if (filterableSpecs.length > 0) {
    for (const spec of filterableSpecs) {
      const evalRes = evaluateProductSpecification(product, spec);
      if (evalRes.status !== "matched") {
        return { score: -1000, reasons: [], matchedPrimaryTerm: false };
      }
      score += 25;
      reasons.push(`Matches ${spec}`);
    }
  }

  // 3c. Unavailable / acknowledged specs: NEVER treat missing as negative match,
  // but DO exclude explicit contradictions (e.g. 6GB RAM when user requested 8GB RAM).
  if (nonNegativeMissingSpecs.length > 0) {
    for (const spec of nonNegativeMissingSpecs) {
      const evalRes = evaluateProductSpecification(product, spec);
      if (evalRes.status === "explicit_mismatch") {
        return { score: -1000, reasons: [], matchedPrimaryTerm: false };
      }
      if (evalRes.status === "matched") {
        score += 25;
        reasons.push(`Matches ${spec}`);
      }
    }
  }

  // 4. Category match
  if (req.category) {
    const reqCat = req.category.toLowerCase();
    if (cat === reqCat || cat.includes(reqCat) || reqCat.includes(cat)) {
      score += 20;
      reasons.push(`In ${product.category}`);
    } else if (!matchedPrimaryTerm && !req.brand) {
      return { score: -1000, reasons: [], matchedPrimaryTerm: false };
    }
  }

  // 5. Stock / Availability
  if (product.stock > 10) {
    score += 20;
    reasons.push("In stock");
  } else if (product.stock > 0) {
    score += 10;
    reasons.push(`Low stock (${product.stock} left)`);
  } else {
    if (req.inStockOnly) {
      return { score: -1000, reasons: [], matchedPrimaryTerm: false };
    }
    score -= 40;
  }

  // 6. Budget fit bonus (closer to budget ceiling gets slight relevance boost if not price_asc)
  if (req.maxPrice != null && req.maxPrice > 0 && product.price <= req.maxPrice) {
    score += 15;
    reasons.push(`Within ₹${req.maxPrice.toLocaleString("en-IN")} budget`);
  }

  return { score, reasons, matchedPrimaryTerm };
}

function sortScoredProducts(
  items: Array<{ product: CatalogProduct; score: number; reasons: string[] }>,
  sortPreference: ProductRequirements["sortPreference"]
) {
  return [...items].sort((a, b) => {
    if (sortPreference === "price_asc") {
      if (a.product.price !== b.product.price) {
        return a.product.price - b.product.price;
      }
      return b.score - a.score;
    }
    if (sortPreference === "price_desc") {
      if (a.product.price !== b.product.price) {
        return b.product.price - a.product.price;
      }
      return b.score - a.score;
    }
    if (sortPreference === "newest") {
      const ta = a.product.createdAt ? new Date(a.product.createdAt).getTime() : 0;
      const tb = b.product.createdAt ? new Date(b.product.createdAt).getTime() : 0;
      if (tb !== ta) return tb - ta;
    }
    if (b.score !== a.score) return b.score - a.score;
    return a.product.price - b.product.price;
  });
}

/**
 * Filter and rank real catalog products against extracted requirements.
 *
 * Key invariants:
 * - Evaluates per-product specs as matched / missing / explicit_mismatch.
 * - Never treats missing specifications as negative matches.
 * - Applies hard filtering ONLY when the requested attribute is reliably
 *   available in the catalog; otherwise flags `unavailableSpecifications` and
 *   `needsUnavailableSpecConfirmation`.
 */
export function discoverAndRankProducts(
  req: ProductRequirements,
  catalog: CatalogProduct[],
  limit = 6,
  options: DiscoveryOptions = {}
): DiscoveryResult {
  const ignoredSet = new Set(
    (options.ignoredSpecifications ?? []).map((s) => s.toLowerCase().trim())
  );

  const activeSpecs: string[] = [];
  const acknowledgedSpecs: string[] = [];
  for (const s of req.specifications) {
    if (ignoredSet.has(s.toLowerCase().trim())) {
      acknowledgedSpecs.push(s);
    } else {
      activeSpecs.push(s);
    }
  }

  const baseTerms = getExpandedTerms(req, []);
  const requestedBrands = extractRequestedBrands(req);

  const scopeProducts = catalog.filter((p) =>
    matchesProductScope(p, req, baseTerms)
  );
  const inBudgetScope = scopeProducts.filter((p) => {
    if (req.minPrice != null && p.price < req.minPrice) return false;
    if (req.maxPrice != null && p.price > req.maxPrice) return false;
    if (requestedBrands.length > 0 && !requestedBrands.some((b) => productMatchesBrand(p, b))) {
      return false;
    }
    return true;
  });

  const {
    filterable: filterableSpecs,
    unavailable: unavailableSpecs,
    explicitMismatch: explicitMismatchSpecs,
    mismatchDetails: mismatchNotes,
  } = partitionSpecifications(
    activeSpecs,
    req.productType,
    scopeProducts,
    inBudgetScope
  );

  const nonNegativeMissingSpecs = [...unavailableSpecs, ...acknowledgedSpecs];

  const filterableReq: ProductRequirements = {
    ...req,
    specifications: filterableSpecs,
  };

  // Only include filterableSpecs in expanded terms so unavailable specs like
  // "8gb ram" never accidentally pollute keyword overlap checks.
  const expandedTerms = getExpandedTerms(req, filterableSpecs);

  const scoredAll = catalog
    .map((product) => ({
      product,
      ...scoreProduct(
        product,
        filterableReq,
        expandedTerms,
        requestedBrands,
        filterableSpecs,
        nonNegativeMissingSpecs
      ),
    }))
    .filter((item) => item.score > 0);

  const withinBudget = scoredAll.filter((item) => {
    if (req.minPrice != null && item.product.price < req.minPrice) return false;
    if (req.maxPrice != null && item.product.price > req.maxPrice) return false;
    return true;
  });

  const needsUnavailableSpecConfirmation = unavailableSpecs.length > 0;

  if (withinBudget.length > 0) {
    const sorted = sortScoredProducts(withinBudget, req.sortPreference);
    return {
      recommendations: sorted
        .slice(0, limit)
        .map((s) => toRecommendedProduct(s.product, s.score, s.reasons)),
      nearBudgetAlternatives: [],
      usedCrossCategoryBrandFallback: false,
      unavailableSpecifications: unavailableSpecs,
      needsUnavailableSpecConfirmation,
      explicitMismatchSpecifications: explicitMismatchSpecs,
      mismatchNotes,
    };
  }

  // If budget excluded everything, gather closest above-budget real alternatives
  if (scoredAll.length > 0 && (req.maxPrice != null || req.minPrice != null)) {
    const closest = [...scoredAll]
      .sort((a, b) => a.product.price - b.product.price)
      .slice(0, Math.min(3, limit));
    return {
      recommendations: [],
      nearBudgetAlternatives: closest.map((s) =>
        toRecommendedProduct(s.product, s.score, s.reasons)
      ),
      usedCrossCategoryBrandFallback: false,
      unavailableSpecifications: unavailableSpecs,
      needsUnavailableSpecConfirmation,
      explicitMismatchSpecifications: explicitMismatchSpecs,
      mismatchNotes,
    };
  }

  // Cross-category brand fallback (e.g., user searched phones, then asked "What about HP?")
  if (req.brand && filterableSpecs.length === 0) {
    const brandMatches = catalog
      .filter((p) => productMatchesBrand(p, req.brand!) && (!req.inStockOnly || p.stock > 0))
      .map((product) => ({
        product,
        score: 40 + (product.stock > 0 ? 15 : 0),
        reasons: [`Brand: ${req.brand}`],
      }));

    if (brandMatches.length > 0) {
      const sorted = sortScoredProducts(brandMatches, req.sortPreference);
      return {
        recommendations: sorted
          .slice(0, limit)
          .map((s) => toRecommendedProduct(s.product, s.score, s.reasons)),
        nearBudgetAlternatives: [],
        usedCrossCategoryBrandFallback: true,
        unavailableSpecifications: unavailableSpecs,
        needsUnavailableSpecConfirmation,
        explicitMismatchSpecifications: explicitMismatchSpecs,
        mismatchNotes,
      };
    }
  }

  return {
    recommendations: [],
    nearBudgetAlternatives: [],
    usedCrossCategoryBrandFallback: false,
    unavailableSpecifications: unavailableSpecs,
    needsUnavailableSpecConfirmation,
    explicitMismatchSpecifications: explicitMismatchSpecs,
    mismatchNotes,
  };
}

// ─── Product Comparison Builder ───────────────────────────────────────────────

/**
 * Resolve products to compare from explicit IDs, ordinal indices against
 * lastRecommendedProducts, or product names against context + catalog.
 */
export function resolveComparisonProducts(params: {
  indices?: number[];
  names?: string[];
  productIds?: string[];
  lastRecommendedProducts?: RecommendedProduct[];
  catalog: CatalogProduct[];
}): RecommendedProduct[] {
  const selected: RecommendedProduct[] = [];
  const seenIds = new Set<string>();
  const addUnique = (p: RecommendedProduct | undefined) => {
    if (p && !seenIds.has(p.id)) {
      seenIds.add(p.id);
      selected.push(p);
    }
  };

  const prev = params.lastRecommendedProducts ?? [];

  // 1. Explicit product IDs
  if (params.productIds?.length) {
    for (const id of params.productIds) {
      const fromPrev = prev.find((p) => p.id === id);
      if (fromPrev) {
        addUnique(fromPrev);
        continue;
      }
      const fromCatalog = params.catalog.find((p) => p._id === id);
      if (fromCatalog) {
        addUnique(toRecommendedProduct(fromCatalog));
      }
    }
  }

  // 2. Ordinal indices (e.g. "first two products" -> [1, 2])
  if (params.indices?.length && prev.length > 0) {
    for (const idx of params.indices) {
      if (idx >= 1 && idx <= prev.length) {
        addUnique(prev[idx - 1]);
      }
    }
  }

  // 3. Explicit product names
  if (params.names?.length) {
    for (const rawName of params.names) {
      const target = rawName.toLowerCase().trim();
      const fromPrev = prev.find((p) => p.name.toLowerCase().includes(target));
      if (fromPrev) {
        addUnique(fromPrev);
        continue;
      }
      const fromCatalog = params.catalog.find(
        (p) =>
          p.name.toLowerCase().includes(target) ||
          target.includes(p.name.toLowerCase())
      );
      if (fromCatalog) {
        addUnique(toRecommendedProduct(fromCatalog));
      }
    }
  }

  return selected.slice(0, 4);
}

export function formatDiscoveryFallbackReply(params: {
  requirements: ProductRequirements;
  recommendations: RecommendedProduct[];
  nearBudgetAlternatives: RecommendedProduct[];
  usedCrossCategoryBrandFallback: boolean;
  includeCardHint?: boolean;
  acknowledgedUnavailableSpecifications?: string[];
}): string {
  const {
    requirements,
    recommendations,
    nearBudgetAlternatives,
    usedCrossCategoryBrandFallback,
    includeCardHint = false,
    acknowledgedUnavailableSpecifications = [],
  } = params;

  const missingNotePrefix =
    acknowledgedUnavailableSpecifications.length > 0
      ? `Note: Our catalog doesn't include **${acknowledgedUnavailableSpecifications.join(
          ", "
        )}** specifications, so these options are matched using available catalog details.\n\n`
      : "";

  if (recommendations.length > 0) {
    const intro = usedCrossCategoryBrandFallback
      ? `I didn't find **${requirements.brand}** matching your earlier item type, so here are available **${requirements.brand}** products from the ShopMicro catalog:`
      : `Here are the top matching products from our catalog (${recommendations.length} found):`;

    const lines = recommendations.map(
      (p, i) =>
        `${i + 1}. **${p.name}** — **₹${p.price.toLocaleString("en-IN")}** (${
          p.stock > 0 ? `${p.stock} in stock` : "Out of stock"
        })`
    );
    const actionHint = includeCardHint
      ? "You can click any product card below, ask me to **compare** options, **add** one to your cart, or refine by price or brand."
      : "You can ask me to **compare** options, **add** one to your cart, or refine by price or brand.";
    return `${missingNotePrefix}${intro}\n${lines.join("\n")}\n\n${actionHint}`;
  }

  const criteriaParts: string[] = [];
  if (requirements.brand) criteriaParts.push(`brand **${requirements.brand}**`);
  if (requirements.productType) {
    criteriaParts.push(`**${requirements.productType}**`);
  } else if (requirements.category) {
    criteriaParts.push(`**${requirements.category}**`);
  }
  if (requirements.maxPrice != null) {
    criteriaParts.push(`under **₹${requirements.maxPrice.toLocaleString("en-IN")}**`);
  } else if (requirements.minPrice != null) {
    criteriaParts.push(`above **₹${requirements.minPrice.toLocaleString("en-IN")}**`);
  }
  if (requirements.specifications.length > 0) {
    criteriaParts.push(`with **${requirements.specifications.join(", ")}**`);
  }
  if (requirements.intendedUsage) {
    criteriaParts.push(`for **${requirements.intendedUsage}**`);
  }
  const criteriaSummary =
    criteriaParts.length > 0 ? criteriaParts.join(" ") : "those exact criteria";

  if (nearBudgetAlternatives.length > 0) {
    const lines = nearBudgetAlternatives.map(
      (p) =>
        `• **${p.name}** — **₹${p.price.toLocaleString("en-IN")}** (${p.stock} in stock)`
    );
    return (
      `${missingNotePrefix}I couldn't find any matching products (${criteriaSummary}) in our current catalog.\n` +
      `Here are the closest real options available:\n${lines.join("\n")}\n\n` +
      `Would you like me to widen the budget or look at another brand/category?`
    );
  }

  return (
    `${missingNotePrefix}I couldn't find any products in the ShopMicro catalog matching ${criteriaSummary}. ` +
    `Could you try relaxing a specification, widening the budget, or browsing another brand or category?`
  );
}

/**
 * Build a structured comparison table and factual highlights for 2–4 products.
 */
export function buildProductComparison(
  products: RecommendedProduct[]
): ProductComparison {
  const attributes = [
    {
      attribute: "Price",
      values: products.map((p) => ({
        productId: p.id,
        productName: p.name,
        value: `₹${p.price.toLocaleString("en-IN")}`,
      })),
    },
    {
      attribute: "Brand",
      values: products.map((p) => ({
        productId: p.id,
        productName: p.name,
        value: p.brand ? p.brand.toUpperCase() : "Not specified",
      })),
    },
    {
      attribute: "Category",
      values: products.map((p) => ({
        productId: p.id,
        productName: p.name,
        value: p.category || "Not specified",
      })),
    },
    {
      attribute: "Availability",
      values: products.map((p) => ({
        productId: p.id,
        productName: p.name,
        value:
          p.stock > 10
            ? `In stock (${p.stock})`
            : p.stock > 0
              ? `Low stock (${p.stock} left)`
              : "Out of stock",
      })),
    },
    {
      attribute: "Rating",
      values: products.map((p) => ({
        productId: p.id,
        productName: p.name,
        value: p.rating !== null ? `${p.rating.toFixed(1)} / 5` : "Not available",
      })),
    },
    {
      attribute: "Key Details",
      values: products.map((p) => ({
        productId: p.id,
        productName: p.name,
        value: p.description || "No additional details",
      })),
    },
  ];

  const highlights: string[] = [];
  const sortedByPrice = [...products].sort((a, b) => a.price - b.price);
  const cheapest = sortedByPrice[0];
  const priciest = sortedByPrice[sortedByPrice.length - 1];
  if (cheapest && priciest && cheapest.id !== priciest.id && cheapest.price < priciest.price) {
    highlights.push(
      `Most affordable: **${cheapest.name}** at **₹${cheapest.price.toLocaleString("en-IN")}** (₹${(priciest.price - cheapest.price).toLocaleString("en-IN")} less than ${priciest.name}).`
    );
  }

  const mostStocked = [...products].sort((a, b) => b.stock - a.stock)[0];
  if (mostStocked && mostStocked.stock > 0) {
    highlights.push(
      `Best availability: **${mostStocked.name}** (${mostStocked.stock} unit${mostStocked.stock === 1 ? "" : "s"} in stock).`
    );
  }

  return productComparisonSchema.parse({
    products,
    attributes,
    highlights,
  });
}

// ─── Missing Specification Reply Builder ──────────────────────────────────────

/**
 * Build a transparent, customer-friendly reply when the customer requests
 * a specification (e.g. RAM) that is not stored in the ShopMicro catalog.
 *
 * Rules enforced here:
 * 1. Never fabricate spec values.
 * 2. Explicitly state that the catalog doesn't contain that specification.
 * 3. Ask whether the customer wants recommendations using available product info.
 * 4. If the customer already agreed (`hasAgreedToProceed`), skip the question.
 */
export function formatMissingSpecificationReply(params: {
  unavailableSpecs: string[];
  productType?: string | null;
  requirements?: ProductRequirements;
  mismatchNotes?: string[];
  hasRecommendations?: boolean;
  hasAgreedToProceed?: boolean;
}): string {
  const {
    unavailableSpecs,
    productType,
    requirements,
    mismatchNotes = [],
    hasRecommendations = false,
    hasAgreedToProceed = false,
  } = params;

  const specList = unavailableSpecs
    .map((s) => `**${s}**`)
    .join(unavailableSpecs.length > 1 ? " and " : "");

  const productLabel = productType
    ? `our ${productType} catalog`
    : "our product catalog";

  const explanation =
    `I'd like to be upfront: ${specList} ${unavailableSpecs.length > 1 ? "are" : "is"} not ` +
    `stored in ${productLabel} — our listings don't include that specification, ` +
    `so I can't use it to filter results or confirm it for any product.`;

  const mismatchSentence =
    mismatchNotes.length > 0
      ? ` (Note: ${mismatchNotes.join("; ")}, which does not match your requirement.)`
      : "";

  if (hasAgreedToProceed || hasRecommendations) {
    return (
      explanation +
      mismatchSentence +
      ` I've shown the best matches based on your category, budget, and brand preferences instead.`
    );
  }

  const preservedParts: string[] = [];
  if (requirements?.brand) preservedParts.push(`brand **${requirements.brand}**`);
  if (requirements?.productType) {
    preservedParts.push(`**${requirements.productType}**`);
  } else if (requirements?.category) {
    preservedParts.push(`**${requirements.category}**`);
  }
  if (requirements?.maxPrice != null) {
    preservedParts.push(`under **₹${requirements.maxPrice.toLocaleString("en-IN")}**`);
  } else if (requirements?.minPrice != null) {
    preservedParts.push(`above **₹${requirements.minPrice.toLocaleString("en-IN")}**`);
  }
  const supportedSpecs = (requirements?.specifications ?? []).filter(
    (s) => !unavailableSpecs.some((u) => u.toLowerCase() === s.toLowerCase())
  );
  if (supportedSpecs.length > 0) {
    preservedParts.push(`with **${supportedSpecs.join(", ")}**`);
  }

  const criteriaTarget =
    preservedParts.length > 0
      ? preservedParts.join(" ")
      : productType
        ? `**${productType}** options`
        : "products";

  return (
    explanation +
    mismatchSentence +
    `\n\nWould you like me to recommend ${criteriaTarget} using the available product information ` +
    `(category, brand, price, and stock)? Just reply **yes** and I'll show you the best options.`
  );
}
