import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  compareRequestSchema,
  discoverRequestSchema,
  productRequirementsSchema,
} from "../schemas/product-discovery.schema.js";
import {
  extractRequirementsFallback,
  isCustomerSupportMessage,
  mergeFollowUpRequirements,
} from "../services/requirement-extractor.service.js";
import {
  buildProductComparison,
  classifySpecifications,
  discoverAndRankProducts,
  evaluateProductSpecification,
  formatMissingSpecificationReply,
  getClarifyingQuestions,
  partitionSpecifications,
  resolveComparisonProducts,
  toRecommendedProduct,
} from "../services/recommendation.service.js";
import {
  isSpecFallbackConsent,
  isSpecFallbackDecline,
} from "../services/requirement-extractor.service.js";
import type { CatalogProduct } from "../tools/product.tool.js";
import type { DiscoverySessionContext } from "../types/assistant.types.js";

const SAMPLE_CATALOG: CatalogProduct[] = [
  {
    _id: "6a8f387d3aa6eabfc4f079ae",
    name: "HP laptop",
    description: "Best laptop",
    price: 45000,
    stock: 97,
    category: "electronics",
    imageUrl: "https://example.com/hp.jpg",
  },
  {
    _id: "6a89faac479cce548623aa01",
    name: "Car Phone Holder",
    description: "Adjustable dashboard and air vent phone holder",
    price: 699,
    stock: 79,
    category: "car accessories",
    brand: "portronics",
  },
  {
    _id: "6a70782ca3cdda178a3742cf",
    name: "Nokia 16",
    description: "Nokia flagship",
    price: 10000,
    stock: 91,
    category: "electronics",
    brand: "nokia",
  },
  {
    _id: "6a688cedb360b79985e09af6",
    name: "Redmi Note 10 pro",
    description: "Latest Readme phone",
    price: 15000,
    stock: 1,
    category: "electronics",
    brand: "redmi",
  },
  {
    _id: "6a688d1db360b79985e09af7",
    name: "iPhone 18 Pro Max",
    description: "Latest Apple phone",
    price: 35990,
    stock: 2,
    category: "electronics",
    brand: "apple",
  },
  {
    _id: "6a89faac479cce548623a9d4",
    name: "Apple iPhone 15",
    description: "Premium smartphone with advanced camera and powerful performance",
    price: 79999,
    stock: 30,
    category: "electronics",
    brand: "apple",
  },
  {
    _id: "6a89faac479cce548623a9d3",
    name: "Samsung Galaxy S24 Ultra",
    description: "Flagship Android smartphone with premium camera and display",
    price: 129999,
    stock: 25,
    category: "electronics",
    brand: "samsung",
  },
  {
    _id: "6a89faac479cce548623a9d5",
    name: "Sony WH-1000XM5 Wireless headphones",
    description: "Wireless noise cancelling over-ear headphones",
    price: 29990,
    stock: 0,
    category: "electronics",
    brand: "sony",
  },
];

describe("Phase 2 Zod schemas", () => {
  it("validates discoverRequestSchema and compareRequestSchema", () => {
    expect(discoverRequestSchema.safeParse({ query: "phone under 30000" }).success).toBe(true);
    expect(discoverRequestSchema.safeParse({ query: "" }).success).toBe(false);

    expect(compareRequestSchema.safeParse({ indices: [1, 2] }).success).toBe(true);
    expect(compareRequestSchema.safeParse({ indices: [1] }).success).toBe(false);
    expect(compareRequestSchema.safeParse({ query: "compare iPhone 15 and Galaxy S24" }).success).toBe(true);
  });

  it("applies defaults on productRequirementsSchema", () => {
    const parsed = productRequirementsSchema.parse({ intentType: "product_discovery" });
    expect(parsed.inStockOnly).toBe(true);
    expect(parsed.keywords).toEqual([]);
  });
});

describe("Phase 1 vs Phase 2 routing & requirement extraction fallback", () => {
  it("routes customer support queries to Phase 1", () => {
    expect(isCustomerSupportMessage("Where is my order #80CD4B85?", true)).toBe(true);
    expect(isCustomerSupportMessage("What is your refund policy?", true)).toBe(true);
    expect(isCustomerSupportMessage("Can I cancel my order?", false)).toBe(true);
    expect(isCustomerSupportMessage("I want to buy phone under 30000", false)).toBe(false);
  });

  it("extracts phone budget and productType accurately", () => {
    const req = extractRequirementsFallback("I want to buy phone under 30,000");
    expect(req.intentType).toBe("product_discovery");
    expect(req.productType).toBe("phone");
    expect(req.maxPrice).toBe(30000);
  });

  it("detects clarification_needed on vague queries", () => {
    const req = extractRequirementsFallback("Help me find the right product");
    expect(req.intentType).toBe("clarification_needed");
    expect(getClarifyingQuestions(req).length).toBeGreaterThanOrEqual(2);
  });

  it("detects comparison indices for 'Compare the first two products'", () => {
    const req = extractRequirementsFallback("Compare the first two products");
    expect(req.intentType).toBe("product_comparison");
    expect(req.compareTargetIndices).toEqual([1, 2]);
  });

  it("merges follow-up refinements with previous context", () => {
    const prevContext: DiscoverySessionContext = {
      lastRequirements: productRequirementsSchema.parse({
        intentType: "product_discovery",
        category: "electronics",
        productType: "phone",
        keywords: ["phone"],
        maxPrice: 80000,
      }),
      lastRecommendedProducts: [
        toRecommendedProduct(SAMPLE_CATALOG[4]), // 35990
        toRecommendedProduct(SAMPLE_CATALOG[5]), // 79999
      ],
      updatedAt: Date.now(),
    };

    const cheaperExtracted = extractRequirementsFallback("Show me cheaper options", prevContext);
    const mergedCheaper = mergeFollowUpRequirements(cheaperExtracted, prevContext);
    expect(mergedCheaper.productType).toBe("phone");
    expect(mergedCheaper.sortPreference).toBe("price_asc");
    expect(mergedCheaper.maxPrice).toBe(35990);

    const brandExtracted = extractRequirementsFallback("What about HP?", prevContext);
    const mergedBrand = mergeFollowUpRequirements(brandExtracted, prevContext);
    expect(mergedBrand.brand).toBe("hp");
    expect(mergedBrand.followUpAction).toBe("change_brand");
  });
});

describe("Recommendation filtering, ranking & non-fabrication", () => {
  it("finds real phones under ₹30,000 and excludes car phone holder accessory", () => {
    const req = extractRequirementsFallback("I want to buy phone under 30000");
    const res = discoverAndRankProducts(req, SAMPLE_CATALOG);

    const names = res.recommendations.map((p) => p.name);
    expect(names).toContain("Redmi Note 10 pro");
    expect(names).toContain("Nokia 16");
    expect(names).not.toContain("Car Phone Holder");
    expect(names).not.toContain("Apple iPhone 15");

    for (const item of res.recommendations) {
      expect(item.price).toBeLessThanOrEqual(30000);
      expect(item.productUrl).toBe(`/products/${item.id}`);
      // Never fabricates rating when missing in catalog
      expect(item.rating).toBeNull();
    }
  });

  it("matches HP laptop via product name even when DB brand field is undefined", () => {
    const req = productRequirementsSchema.parse({
      intentType: "product_discovery",
      productType: "laptop",
      brand: "hp",
      keywords: ["laptop"],
    });
    const res = discoverAndRankProducts(req, SAMPLE_CATALOG);
    expect(res.recommendations).toHaveLength(1);
    expect(res.recommendations[0].name).toBe("HP laptop");
    expect(res.recommendations[0].brand).toBe("hp");
  });

  it("returns nearBudgetAlternatives instead of fabricating when budget is too low", () => {
    const req = extractRequirementsFallback("laptop under 20000");
    const res = discoverAndRankProducts(req, SAMPLE_CATALOG);
    expect(res.recommendations).toHaveLength(0);
    expect(res.nearBudgetAlternatives).toHaveLength(1);
    expect(res.nearBudgetAlternatives[0].name).toBe("HP laptop");
  });

  it("excludes out-of-stock products when inStockOnly is true", () => {
    const req = extractRequirementsFallback("headphones");
    const res = discoverAndRankProducts(req, SAMPLE_CATALOG);
    expect(res.recommendations).toHaveLength(0);
  });

  it("filters multi-brand queries like 'apple or samsung' cleanly", () => {
    const req = productRequirementsSchema.parse({
      intentType: "product_discovery",
      productType: "phone",
      keywords: ["smartphone", "apple", "samsung"],
    });
    const res = discoverAndRankProducts(req, SAMPLE_CATALOG);
    const names = res.recommendations.map((p) => p.name);
    expect(names).toEqual(
      expect.arrayContaining(["Apple iPhone 15", "iPhone 18 Pro Max", "Samsung Galaxy S24 Ultra"])
    );
    expect(names).not.toContain("Nokia 16");
    expect(names).not.toContain("Redmi Note 10 pro");
  });

  it("performs cross-category brand fallback for 'What about HP?' after searching phones", () => {
    const req = productRequirementsSchema.parse({
      intentType: "product_discovery",
      category: "electronics",
      productType: "phone",
      brand: "hp",
      followUpAction: "change_brand",
    });
    const res = discoverAndRankProducts(req, SAMPLE_CATALOG);
    expect(res.usedCrossCategoryBrandFallback).toBe(true);
    expect(res.recommendations[0].name).toBe("HP laptop");
  });
});

describe("Product Comparison", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves first two products from previous recommendations and builds comparison table", () => {
    const prevRecs = [
      toRecommendedProduct(SAMPLE_CATALOG[2]), // Nokia 16
      toRecommendedProduct(SAMPLE_CATALOG[3]), // Redmi Note 10 pro
    ];

    const resolved = resolveComparisonProducts({
      indices: [1, 2],
      lastRecommendedProducts: prevRecs,
      catalog: SAMPLE_CATALOG,
    });

    expect(resolved).toHaveLength(2);
    const comparison = buildProductComparison(resolved);
    expect(comparison.products).toHaveLength(2);
    expect(comparison.attributes.some((a) => a.attribute === "Price")).toBe(true);
    const ratingRow = comparison.attributes.find((a) => a.attribute === "Rating");
    expect(ratingRow?.values[0].value).toBe("Not available");
    expect(comparison.highlights[0]).toContain("Nokia 16");
  });

  it("resolves products by name directly from catalog", () => {
    const resolved = resolveComparisonProducts({
      names: ["Apple iPhone 15", "Samsung Galaxy S24 Ultra"],
      catalog: SAMPLE_CATALOG,
    });
    expect(resolved).toHaveLength(2);
    expect(resolved.map((p) => p.name)).toEqual([
      "Apple iPhone 15",
      "Samsung Galaxy S24 Ultra",
    ]);
  });
});

// ─── Regression Tests: Missing / Available / Mismatch Specification Handling ──

/**
 * Phone catalog used throughout the missing-spec regression tests.
 * Critically: NO product description contains "RAM" or "memory" — this
 * mirrors the real ShopMicro catalog where RAM is NOT a stored field.
 */
const PHONE_CATALOG_NO_RAM: CatalogProduct[] = [
  {
    _id: "phone001",
    name: "Redmi Note 12",
    description: "Smooth 90Hz AMOLED display, 5000mAh battery, 5G",
    price: 14999,
    stock: 50,
    category: "electronics",
    brand: "redmi",
  },
  {
    _id: "phone002",
    name: "Samsung Galaxy A54",
    description: "50MP camera, 5000mAh battery, Exynos chipset, 5G",
    price: 28999,
    stock: 20,
    category: "electronics",
    brand: "samsung",
  },
  {
    _id: "phone003",
    name: "Apple iPhone 14",
    description: "A15 Bionic chip, 48MP camera, iOS, premium build",
    price: 69999,
    stock: 15,
    category: "electronics",
    brand: "apple",
  },
  {
    _id: "phone004",
    name: "Nokia G60",
    description: "Long battery life, clean Android experience, 5G",
    price: 22999,
    stock: 30,
    category: "electronics",
    brand: "nokia",
  },
];

describe("Specification availability classification", () => {
  it("classifies RAM spec as missing_in_catalog for phone productType", () => {
    const results = classifySpecifications(["8gb ram", "5g"], "phone");
    const ramEntry = results.find((r) => r.spec === "8gb ram");
    const fiveGEntry = results.find((r) => r.spec === "5g");
    expect(ramEntry?.status).toBe("missing_in_catalog");
    expect(fiveGEntry?.status).toBe("available");
  });

  it("classifies RAM spec as missing_in_catalog for smartphone and mobile aliases", () => {
    for (const type of ["smartphone", "mobile"]) {
      const [ram] = classifySpecifications(["6gb ram"], type);
      expect(ram.status).toBe("missing_in_catalog");
    }
  });

  it("classifies RAM spec as available (not phone category) for laptop productType", () => {
    // Laptops may have RAM in descriptions; not in the missing registry
    const [ram] = classifySpecifications(["8gb ram"], "laptop");
    expect(ram.status).toBe("available");
  });

  it("partitionSpecifications correctly splits filterable and unavailable specs", () => {
    const { filterable, unavailable } = partitionSpecifications(
      ["8gb ram", "5g", "5000mah battery"],
      "phone"
    );
    expect(unavailable).toContain("8gb ram");
    expect(filterable).not.toContain("8gb ram");
    expect(filterable).toContain("5g");
    expect(filterable).toContain("5000mah battery");
  });

  it("treats null/undefined productType as no missing specs (safe default)", () => {
    const { filterable, unavailable } = partitionSpecifications(
      ["8gb ram"],
      null
    );
    // With no productType, we cannot determine category, so the spec is treated
    // as available (the caller must handle this conservatively)
    expect(unavailable).toHaveLength(0);
    expect(filterable).toContain("8gb ram");
  });
});

describe("Missing RAM specification — never hard-filter on unavailable specs", () => {
  it("does NOT exclude phones when customer requests 8GB RAM (RAM not in catalog)", () => {
    const req = productRequirementsSchema.parse({
      intentType: "product_discovery",
      category: "electronics",
      productType: "phone",
      specifications: ["8gb ram"],
    });
    const result = discoverAndRankProducts(req, PHONE_CATALOG_NO_RAM);

    // Must NOT return zero results — RAM is unavailable so cannot hard-filter
    expect(result.recommendations.length).toBeGreaterThan(0);
    // The unavailable specs must be reported
    expect(result.unavailableSpecifications).toContain("8gb ram");
  });

  it("reports unavailableSpecifications correctly when RAM is requested for phones", () => {
    const req = productRequirementsSchema.parse({
      intentType: "product_discovery",
      category: "electronics",
      productType: "phone",
      specifications: ["8gb ram", "5g"],
      maxPrice: 30000,
    });
    const result = discoverAndRankProducts(req, PHONE_CATALOG_NO_RAM);

    expect(result.unavailableSpecifications).toEqual(
      expect.arrayContaining(["8gb ram"])
    );
    // 5G is filterable — products without 5G in description should not appear
    // (Redmi and Samsung and Nokia descriptions mention 5G)
    const names = result.recommendations.map((p) => p.name);
    // iPhone 14 is over budget (69999 > 30000) so won't appear
    expect(names).not.toContain("Apple iPhone 14");
  });

  it("still applies 5G as a hard filter even when RAM is unavailable", () => {
    const req = productRequirementsSchema.parse({
      intentType: "product_discovery",
      category: "electronics",
      productType: "phone",
      specifications: ["8gb ram", "5g"],
    });

    // Add a phone without 5G to the catalog
    const catalogWithNon5G: CatalogProduct[] = [
      ...PHONE_CATALOG_NO_RAM,
      {
        _id: "phone005",
        name: "Budget Phone LTE",
        description: "Basic 4G LTE phone, great for calls",
        price: 8999,
        stock: 100,
        category: "electronics",
        brand: "nokia",
      },
    ];

    const result = discoverAndRankProducts(req, catalogWithNon5G);
    const names = result.recommendations.map((p) => p.name);
    // The non-5G phone must be excluded (5G is a filterable spec)
    expect(names).not.toContain("Budget Phone LTE");
    // RAM (unavailable) must NOT have excluded the actual 5G phones
    expect(result.unavailableSpecifications).toContain("8gb ram");
    expect(result.recommendations.length).toBeGreaterThan(0);
  });

  it("returns empty unavailableSpecifications when no RAM was requested", () => {
    const req = productRequirementsSchema.parse({
      intentType: "product_discovery",
      productType: "phone",
      specifications: ["5g"],
    });
    const result = discoverAndRankProducts(req, PHONE_CATALOG_NO_RAM);
    expect(result.unavailableSpecifications).toHaveLength(0);
  });
});

describe("Available specification filtering (explicit match)", () => {
  it("correctly filters phones by 5G (a spec present in descriptions)", () => {
    // Only Redmi, Samsung, and Nokia list 5G; iPhone 14 does not mention 5G
    const req = productRequirementsSchema.parse({
      intentType: "product_discovery",
      productType: "phone",
      specifications: ["5g"],
    });
    const result = discoverAndRankProducts(req, PHONE_CATALOG_NO_RAM);
    const names = result.recommendations.map((p) => p.name);

    expect(names).not.toContain("Apple iPhone 14");
    expect(result.unavailableSpecifications).toHaveLength(0);
  });

  it("correctly filters phones by 5000mah battery (spec mentioned in description)", () => {
    const req = productRequirementsSchema.parse({
      intentType: "product_discovery",
      productType: "phone",
      specifications: ["5000mah battery"],
    });
    const result = discoverAndRankProducts(req, PHONE_CATALOG_NO_RAM);
    const names = result.recommendations.map((p) => p.name);

    // Only Redmi and Samsung mention 5000mAh
    expect(names).toContain("Redmi Note 12");
    expect(names).toContain("Samsung Galaxy A54");
    expect(names).not.toContain("Nokia G60");
    expect(names).not.toContain("Apple iPhone 14");
  });
});

describe("Explicit specification mismatch (catalog has the spec, product doesn't match)", () => {
  it("excludes a phone that explicitly mentions a conflicting spec value", () => {
    // Add a phone that lists 4G explicitly (conflicts with 5G filter)
    const catalogWith4G: CatalogProduct[] = [
      {
        _id: "phone4g",
        name: "Classic 4G Phone",
        description: "Reliable 4G network phone with long battery life",
        price: 7999,
        stock: 80,
        category: "electronics",
        brand: "nokia",
      },
      ...PHONE_CATALOG_NO_RAM,
    ];

    const req = productRequirementsSchema.parse({
      intentType: "product_discovery",
      productType: "phone",
      specifications: ["5g"],
    });
    const result = discoverAndRankProducts(req, catalogWith4G);
    const names = result.recommendations.map((p) => p.name);
    // The 4G phone is an explicit mismatch — no 5G mentioned, so it must be excluded
    expect(names).not.toContain("Classic 4G Phone");
    expect(result.unavailableSpecifications).toHaveLength(0);
  });
});

describe("Missing spec reply builder", () => {
  it("returns an explanation + question when no results and customer hasn't agreed", () => {
    const reply = formatMissingSpecificationReply({
      unavailableSpecs: ["8gb ram"],
      productType: "phone",
      hasRecommendations: false,
      hasAgreedToProceed: false,
    });
    expect(reply).toMatch(/not stored/i);
    expect(reply).toMatch(/would you like/i);
    expect(reply).toMatch(/8gb ram/i);
  });

  it("returns an explanation WITHOUT a question when results are available", () => {
    const reply = formatMissingSpecificationReply({
      unavailableSpecs: ["8gb ram"],
      productType: "phone",
      hasRecommendations: true,
      hasAgreedToProceed: false,
    });
    expect(reply).toMatch(/not stored/i);
    // Should not ask the question again since results are shown
    expect(reply).not.toMatch(/would you like/i);
  });

  it("omits the question when customer has already agreed to proceed", () => {
    const reply = formatMissingSpecificationReply({
      unavailableSpecs: ["6gb ram"],
      productType: "phone",
      hasRecommendations: false,
      hasAgreedToProceed: true,
    });
    expect(reply).toMatch(/not stored/i);
    expect(reply).not.toMatch(/would you like/i);
  });

  it("includes a note in the available product information message", () => {
    const reply = formatMissingSpecificationReply({
      unavailableSpecs: ["8gb ram"],
      productType: "phone",
      hasRecommendations: true,
    });
    // When results are shown, should state what filters were actually used
    expect(reply).toMatch(/category|budget|brand/i);
    expect(reply).toMatch(/not stored/i);
    // Should NOT ask a question since results are present
    expect(reply).not.toMatch(/would you like/i);
  });
});

describe("Follow-up conversation after missing spec notification", () => {
  it("merges original category and budget into follow-up 'yes' response context", () => {
    // Simulate: user asked for phone with 8GB RAM, was told RAM unavailable,
    // then follows up. The follow-up should preserve the original phone + budget
    // context via mergeFollowUpRequirements when it detects a refinement signal.
    const prevContext: DiscoverySessionContext = {
      lastRequirements: productRequirementsSchema.parse({
        intentType: "product_discovery",
        category: "electronics",
        productType: "phone",
        specifications: ["8gb ram"],
        maxPrice: 30000,
      }),
      lastRecommendedProducts: [],
      updatedAt: Date.now(),
    };

    // Simulate a follow-up refinement (what the graph does when consent is given:
    // it re-runs discovery with the existing requirements, which triggers follow_up_refinement)
    const followUpExtracted = productRequirementsSchema.parse({
      intentType: "follow_up_refinement",
      followUpAction: "refine",
      specifications: ["8gb ram"],
    });
    const merged = mergeFollowUpRequirements(followUpExtracted, prevContext);

    // After merging, the category and budget must be preserved
    expect(merged.category).toBe("electronics");
    expect(merged.productType).toBe("phone");
    expect(merged.maxPrice).toBe(30000);
  });

  it("preserves previous product references in discoveryContext after missing-spec notice", () => {
    // After the missing-spec notice, the context should still hold the
    // extracted requirements so the next turn can use them.
    const prevContext: DiscoverySessionContext = {
      lastRequirements: productRequirementsSchema.parse({
        intentType: "product_discovery",
        category: "electronics",
        productType: "phone",
        specifications: ["8gb ram"],
        maxPrice: 25000,
        brand: "samsung",
      }),
      lastRecommendedProducts: [],
      updatedAt: Date.now(),
    };

    // Simulate the graph re-running discovery with the original requirements
    // (what happens when the user agrees to proceed)
    const followUpExtracted = productRequirementsSchema.parse({
      intentType: "follow_up_refinement",
      followUpAction: "refine",
      specifications: ["8gb ram"],
    });
    const merged = mergeFollowUpRequirements(followUpExtracted, prevContext);

    expect(merged.brand).toBe("samsung");
    expect(merged.maxPrice).toBe(25000);
  });

  it("returns phone recommendations without RAM filter after customer agrees to proceed", () => {
    // Simulate the state after the customer has agreed to proceed:
    // the requirements still have "8gb ram" in specifications but discoverAndRankProducts
    // must NOT filter on it (since RAM is unavailable for phones).
    const req = productRequirementsSchema.parse({
      intentType: "product_discovery",
      category: "electronics",
      productType: "phone",
      specifications: ["8gb ram"],
      maxPrice: 30000,
    });

    const result = discoverAndRankProducts(req, PHONE_CATALOG_NO_RAM, 6, {
      ignoredSpecifications: ["8gb ram"],
    });

    // Must find phones (RAM not used as hard filter) and no longer ask confirmation
    expect(result.recommendations.length).toBeGreaterThan(0);
    expect(result.needsUnavailableSpecConfirmation).toBe(false);
    // All results must be within budget
    for (const p of result.recommendations) {
      expect(p.price).toBeLessThanOrEqual(30000);
    }
  });
});

describe("3-way per-product specification evaluation & edge cases", () => {
  it("distinguishes matched, missing, and explicit_mismatch for RAM, storage, 5G, battery, and display", () => {
    const missingPhone: CatalogProduct = {
      _id: "p1",
      name: "Nokia 16",
      description: "Nokia flagship",
      price: 10000,
      stock: 10,
      category: "electronics",
      brand: "nokia",
    };
    const explicit6Gb4gPhone: CatalogProduct = {
      _id: "p2",
      name: "Budget Phone",
      description: "Smartphone with 6GB RAM, 64GB storage, 4000mAh battery, 4G LTE, IPS display",
      price: 12000,
      stock: 10,
      category: "electronics",
    };
    const matchedPhone: CatalogProduct = {
      _id: "p3",
      name: "Flagship 5G",
      description: "8GB RAM, 128GB storage, 5000mAh battery, AMOLED display, 5G",
      price: 25000,
      stock: 10,
      category: "electronics",
    };

    expect(evaluateProductSpecification(missingPhone, "8gb ram").status).toBe("missing");
    expect(evaluateProductSpecification(explicit6Gb4gPhone, "8gb ram").status).toBe("explicit_mismatch");
    expect(evaluateProductSpecification(matchedPhone, "8gb ram").status).toBe("matched");

    expect(evaluateProductSpecification(missingPhone, "128gb storage").status).toBe("missing");
    expect(evaluateProductSpecification(explicit6Gb4gPhone, "128gb storage").status).toBe("explicit_mismatch");
    expect(evaluateProductSpecification(matchedPhone, "128gb storage").status).toBe("matched");

    expect(evaluateProductSpecification(missingPhone, "5g").status).toBe("missing");
    expect(evaluateProductSpecification(explicit6Gb4gPhone, "5g").status).toBe("explicit_mismatch");
    expect(evaluateProductSpecification(matchedPhone, "5g").status).toBe("matched");

    expect(evaluateProductSpecification(missingPhone, "5000mah").status).toBe("missing");
    expect(evaluateProductSpecification(explicit6Gb4gPhone, "5000mah").status).toBe("explicit_mismatch");
    expect(evaluateProductSpecification(matchedPhone, "5000mah").status).toBe("matched");

    expect(evaluateProductSpecification(missingPhone, "amoled").status).toBe("missing");
    expect(evaluateProductSpecification(explicit6Gb4gPhone, "amoled").status).toBe("explicit_mismatch");
    expect(evaluateProductSpecification(matchedPhone, "amoled").status).toBe("matched");
  });

  it("never hard-filters phone RAM when coverage across phone catalog is sparse (< 70%)", () => {
    const sparseCatalog: CatalogProduct[] = [
      ...PHONE_CATALOG_NO_RAM,
      {
        _id: "phone-sparse",
        name: "Stray RAM Phone",
        description: "Phone with 8GB RAM",
        price: 20000,
        stock: 5,
        category: "electronics",
      },
    ];
    const req = productRequirementsSchema.parse({
      intentType: "product_discovery",
      productType: "phone",
      specifications: ["8gb ram"],
    });
    const res = discoverAndRankProducts(req, sparseCatalog);
    expect(res.needsUnavailableSpecConfirmation).toBe(true);
    expect(res.unavailableSpecifications).toContain("8gb ram");
    expect(res.recommendations.length).toBeGreaterThan(1);
  });

  it("returns explicitMismatchSpecifications and zero results when 100% of catalog explicitly conflicts", () => {
    const conflictingCatalog: CatalogProduct[] = [
      {
        _id: "c1",
        name: "Phone A",
        description: "Smartphone with 4GB RAM",
        price: 9000,
        stock: 5,
        category: "electronics",
      },
      {
        _id: "c2",
        name: "Phone B",
        description: "Smartphone with 6GB RAM",
        price: 19000,
        stock: 5,
        category: "electronics",
      },
    ];
    const req = productRequirementsSchema.parse({
      intentType: "product_discovery",
      productType: "phone",
      specifications: ["8gb ram"],
    });
    const res = discoverAndRankProducts(req, conflictingCatalog);
    expect(res.needsUnavailableSpecConfirmation).toBe(false);
    expect(res.explicitMismatchSpecifications).toContain("8gb ram");
    expect(res.recommendations).toEqual([]);
  });

  it("extracts bare 'ram' and '8GB of RAM' and handles consent helpers + pendingSpecFallback merge", () => {
    const bareRam = extractRequirementsFallback("Show me phones with good RAM under 30000");
    expect(bareRam.specifications).toContain("ram");

    const ofRam = extractRequirementsFallback("Phone with 8GB of RAM");
    expect(ofRam.specifications).toContain("8gb ram");

    expect(isSpecFallbackConsent("Yes")).toBe(true);
    expect(isSpecFallbackConsent("Sure, show me recommendations")).toBe(true);
    expect(isSpecFallbackConsent("No thanks")).toBe(false);
    expect(isSpecFallbackDecline("No thanks")).toBe(true);

    const prevCtx: DiscoverySessionContext = {
      lastRequirements: productRequirementsSchema.parse({
        intentType: "product_discovery",
        category: "electronics",
        productType: "phone",
        maxPrice: 30000,
        specifications: ["8gb ram"],
      }),
      pendingSpecFallback: {
        unavailableSpecs: ["8gb ram"],
        requirements: productRequirementsSchema.parse({
          intentType: "product_discovery",
          category: "electronics",
          productType: "phone",
          maxPrice: 30000,
          specifications: ["8gb ram"],
        }),
        askedAt: Date.now(),
      },
      updatedAt: Date.now(),
    };

    const consentExtracted = extractRequirementsFallback("Yes", prevCtx);
    expect(consentExtracted.intentType).toBe("follow_up_refinement");
    const merged = mergeFollowUpRequirements(consentExtracted, prevCtx);
    expect(merged.category).toBe("electronics");
    expect(merged.productType).toBe("phone");
    expect(merged.maxPrice).toBe(30000);
  });
});
