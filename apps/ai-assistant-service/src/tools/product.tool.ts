import axios from "axios";
import { config } from "@packages/config";
import type { ToolResult } from "../types/assistant.types.js";

const http = axios.create({ timeout: 5000 });

export interface CatalogProduct {
  _id: string;
  name: string;
  description: string;
  price: number;
  stock: number;
  category: string;
  brand?: string;
  imageUrl?: string;
  rating?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface ProductQueryParams {
  category?: string;
  search?: string;
  minPrice?: number;
  maxPrice?: number;
  sort?: "price" | "name" | "stock" | "createdAt";
  order?: "asc" | "desc";
  limit?: number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const CACHE_TTL_MS = 30 * 1000; // 30s short read-through cache to protect product-service rate limits
const METADATA_TTL_MS = 60 * 1000;

let catalogCache: CacheEntry<CatalogProduct[]> | null = null;
let categoriesCache: CacheEntry<string[]> | null = null;
let brandsCache: CacheEntry<string[]> | null = null;

export function clearProductToolCache(): void {
  catalogCache = null;
  categoriesCache = null;
  brandsCache = null;
}

function getProductServiceUrl(): string {
  return (
    process.env.PRODUCT_SERVICE_URL ||
    config.PRODUCT_SERVICE_URL ||
    "http://localhost:3003"
  );
}

function normalizeCatalogProduct(raw: any): CatalogProduct | null {
  if (!raw || (!raw._id && !raw.id) || !raw.name) return null;
  return {
    _id: String(raw._id ?? raw.id),
    name: String(raw.name),
    description: String(raw.description ?? ""),
    price: Number(raw.price ?? 0),
    stock: Number(raw.stock ?? 0),
    category: String(raw.category ?? "").trim().toLowerCase(),
    brand:
      typeof raw.brand === "string" && raw.brand.trim()
        ? raw.brand.trim().toLowerCase()
        : undefined,
    imageUrl:
      typeof raw.imageUrl === "string" && raw.imageUrl.trim()
        ? raw.imageUrl.trim()
        : undefined,
    rating:
      typeof raw.rating === "number" && !Number.isNaN(raw.rating)
        ? raw.rating
        : undefined,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

/**
 * Fetch products from Product Service via HTTP API.
 * Uses pagination (up to 3 pages / 300 items) when fetching broad catalog slices
 * so brand/description matching never misses items.
 */
export async function fetchProductsFromCatalog(
  params: ProductQueryParams = {}
): Promise<ToolResult<CatalogProduct[]>> {
  const isUnfiltered =
    !params.category &&
    !params.search &&
    params.minPrice === undefined &&
    params.maxPrice === undefined &&
    !params.sort;

  if (isUnfiltered && catalogCache && catalogCache.expiresAt > Date.now()) {
    return { success: true, data: catalogCache.value };
  }

  const baseUrl = getProductServiceUrl();
  const limit = Math.min(Math.max(params.limit ?? 100, 1), 100);

  try {
    const query: Record<string, string | number> = {
      page: 1,
      limit,
    };
    if (params.category) query.category = params.category.toLowerCase();
    if (params.search) query.search = params.search;
    if (params.minPrice !== undefined) query.minPrice = params.minPrice;
    if (params.maxPrice !== undefined) query.maxPrice = params.maxPrice;
    if (params.sort) query.sort = params.sort;
    if (params.order) query.order = params.order;

    const firstRes = await http.get(`${baseUrl}/api/products`, {
      params: query,
    });

    const firstBatch: any[] = Array.isArray(firstRes.data?.data)
      ? firstRes.data.data
      : [];
    const totalPages = Math.min(
      Number(firstRes.data?.pagination?.totalPages ?? 1),
      3
    );

    let allRaw = [...firstBatch];

    if (totalPages > 1) {
      const remaining = await Promise.all(
        Array.from({ length: totalPages - 1 }, (_, i) =>
          http.get(`${baseUrl}/api/products`, {
            params: { ...query, page: i + 2 },
          })
        )
      );
      for (const pageRes of remaining) {
        if (Array.isArray(pageRes.data?.data)) {
          allRaw = allRaw.concat(pageRes.data.data);
        }
      }
    }

    const products = allRaw
      .map(normalizeCatalogProduct)
      .filter((p): p is CatalogProduct => p !== null);

    if (isUnfiltered) {
      catalogCache = {
        value: products,
        expiresAt: Date.now() + CACHE_TTL_MS,
      };
    }

    return { success: true, data: products };
  } catch (err: any) {
    return {
      success: false,
      error: `Could not retrieve products from catalog: ${err?.message ?? "unknown error"}`,
    };
  }
}

/**
 * Fetch a single real product by ID from Product Service.
 */
export async function fetchProductById(
  productId: string
): Promise<ToolResult<CatalogProduct>> {
  if (!productId || !productId.trim()) {
    return { success: false, error: "Product ID is required." };
  }

  try {
    const res = await http.get(
      `${getProductServiceUrl()}/api/products/${encodeURIComponent(productId.trim())}`
    );
    const normalized = normalizeCatalogProduct(res.data?.data);
    if (!normalized) {
      return { success: false, error: "Product not found." };
    }
    return { success: true, data: normalized };
  } catch (err: any) {
    if (err?.response?.status === 404) {
      return { success: false, error: "Product not found." };
    }
    return {
      success: false,
      error: `Could not retrieve product: ${err?.message ?? "unknown error"}`,
    };
  }
}

/**
 * Fetch available categories from Product Service.
 */
export async function fetchCategories(): Promise<string[]> {
  if (categoriesCache && categoriesCache.expiresAt > Date.now()) {
    return categoriesCache.value;
  }

  try {
    const res = await http.get(`${getProductServiceUrl()}/api/categories`);
    const list: string[] = (Array.isArray(res.data?.data) ? res.data.data : [])
      .map((c: any) => String(c?.name ?? "").trim().toLowerCase())
      .filter(Boolean);
    categoriesCache = { value: list, expiresAt: Date.now() + METADATA_TTL_MS };
    return list;
  } catch {
    return [];
  }
}

/**
 * Fetch available brands from Product Service.
 */
export async function fetchBrands(): Promise<string[]> {
  if (brandsCache && brandsCache.expiresAt > Date.now()) {
    return brandsCache.value;
  }

  try {
    const res = await http.get(`${getProductServiceUrl()}/api/brands`);
    const list: string[] = (Array.isArray(res.data?.data) ? res.data.data : [])
      .map((b: any) => String(b?.name ?? "").trim().toLowerCase())
      .filter(Boolean);
    brandsCache = { value: list, expiresAt: Date.now() + METADATA_TTL_MS };
    return list;
  } catch {
    return [];
  }
}
