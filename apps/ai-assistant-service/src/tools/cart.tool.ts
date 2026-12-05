import axios from "axios";
import { config } from "@packages/config";
import { logger } from "@packages/logger";
import {
  cartActionResultSchema,
  cartOperationInputSchema,
  cartSnapshotSchema,
  type CartActionResult,
  type CartLineItem,
  type CartSnapshot,
} from "../schemas/agent-workflow.schema.js";
import { fetchProductById } from "./product.tool.js";

const http = axios.create({ timeout: 5000 });
const IN_FLIGHT_LOCK_TTL_SECONDS = 5;
const DEDUP_TTL_SECONDS = 120;

// In-memory fallback dedup map when Redis is unavailable (e.g. unit tests)
const fallbackDedupCache = new Map<string, CartActionResult>();

function getCartServiceUrl(): string {
  return (
    process.env.CART_SERVICE_URL ||
    config.CART_SERVICE_URL ||
    "http://localhost:3005"
  );
}

async function getRedisClient() {
  const mod = await import("@packages/redis");
  return mod.redisClient;
}

async function acquireLock(lockKey: string): Promise<boolean> {
  try {
    const client = await getRedisClient();
    const res = await client.set(
      lockKey,
      "1",
      "EX",
      IN_FLIGHT_LOCK_TTL_SECONDS,
      "NX"
    );
    return res === "OK";
  } catch {
    return true;
  }
}

async function releaseLock(lockKey: string): Promise<void> {
  try {
    const client = await getRedisClient();
    await client.del(lockKey);
  } catch {
    // ignore cleanup error
  }
}

async function getCachedActionResult(
  dedupKey: string
): Promise<CartActionResult | null> {
  try {
    const client = await getRedisClient();
    const raw = await client.get(dedupKey);
    if (raw) {
      return cartActionResultSchema.parse(JSON.parse(raw));
    }
  } catch {
    const fallback = fallbackDedupCache.get(dedupKey);
    if (fallback) return fallback;
  }
  return null;
}

async function storeActionResult(
  dedupKey: string,
  result: CartActionResult
): Promise<void> {
  try {
    const client = await getRedisClient();
    await client.setex(dedupKey, DEDUP_TTL_SECONDS, JSON.stringify(result));
  } catch {
    fallbackDedupCache.set(dedupKey, result);
  }
}

async function enrichCartItems(rawItems: any[]): Promise<CartSnapshot> {
  const items = Array.isArray(rawItems) ? rawItems : [];
  if (items.length === 0) {
    return cartSnapshotSchema.parse({ items: [], itemCount: 0, totalAmount: 0 });
  }

  const productLookups = await Promise.all(
    items.map((item) => fetchProductById(String(item.productId)))
  );

  const enriched: CartLineItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const raw = items[i];
    const prodRes = productLookups[i];
    const p = prodRes.success ? prodRes.data : undefined;
    const qty = Math.max(1, Number(raw.quantity ?? 1));
    const price = p?.price ?? 0;

    enriched.push({
      productId: String(raw.productId),
      name: p?.name ?? `Product ${String(raw.productId).slice(-6)}`,
      price,
      quantity: qty,
      stock: p?.stock ?? 0,
      imageUrl: p?.imageUrl ?? null,
      productUrl: `/products/${String(raw.productId)}`,
      lineTotal: price * qty,
    });
  }

  const itemCount = enriched.reduce((sum, l) => sum + l.quantity, 0);
  const totalAmount = enriched.reduce((sum, l) => sum + l.lineTotal, 0);

  return cartSnapshotSchema.parse({
    items: enriched,
    itemCount,
    totalAmount,
  });
}

/**
 * Retrieve and enrich the authenticated user's cart from Cart Service.
 * Treats Cart Service 404 ("Cart not found") as an empty cart.
 */
export async function getCartSummary(
  userId: string
): Promise<{ success: boolean; cart?: CartSnapshot; error?: string }> {
  if (!userId || !userId.trim()) {
    return { success: false, error: "User authentication is required." };
  }

  try {
    const res = await http.get(`${getCartServiceUrl()}/api/cart`, {
      headers: { "x-user-id": userId },
    });

    const rawItems = res.data?.data?.items ?? [];
    const cart = await enrichCartItems(rawItems);
    return { success: true, cart };
  } catch (err: any) {
    if (err?.response?.status === 404) {
      return {
        success: true,
        cart: cartSnapshotSchema.parse({ items: [], itemCount: 0, totalAmount: 0 }),
      };
    }
    return {
      success: false,
      error: `Could not retrieve your cart: ${err?.message ?? "unknown error"}`,
    };
  }
}

/**
 * Validate productId + stock via Product Service and add item to Cart Service
 * with Redis in-flight mutex and idempotency deduplication.
 */
export async function addItemToCart(params: {
  userId: string;
  productId: string;
  quantity?: number;
  idempotencyKey?: string;
}): Promise<CartActionResult> {
  const { userId, idempotencyKey } = params;
  if (!userId || !userId.trim()) {
    return cartActionResultSchema.parse({
      action: "add",
      success: false,
      message: "User authentication is required to modify your cart.",
    });
  }

  const parsed = cartOperationInputSchema.safeParse({
    action: "add",
    productId: params.productId,
    quantity: params.quantity ?? 1,
  });
  if (!parsed.success || !parsed.data.productId) {
    return cartActionResultSchema.parse({
      action: "add",
      success: false,
      message: parsed.success
        ? "Product ID is required."
        : parsed.error.errors.map((e) => e.message).join("; "),
    });
  }

  const productId = parsed.data.productId;
  const quantity = Math.max(1, parsed.data.quantity ?? 1);
  const dedupKey = idempotencyKey
    ? `dedup:ai-cart:${userId}:add:${idempotencyKey}`
    : null;

  if (dedupKey) {
    const existing = await getCachedActionResult(dedupKey);
    if (existing) {
      return { ...existing, deduplicated: true };
    }
  }

  // Always verify real product & stock from Product Service (never trust LLM)
  const prodRes = await fetchProductById(productId);
  if (!prodRes.success || !prodRes.data) {
    return cartActionResultSchema.parse({
      action: "add",
      success: false,
      productId,
      message: "That product could not be found in the ShopMicro catalog.",
    });
  }

  const product = prodRes.data;
  if (product.stock <= 0) {
    return cartActionResultSchema.parse({
      action: "add",
      success: false,
      productId,
      productName: product.name,
      message: `**${product.name}** is currently out of stock.`,
    });
  }

  const lockKey = `lock:ai-cart:${userId}:${productId}`;
  const acquired = await acquireLock(lockKey);
  if (!acquired) {
    return cartActionResultSchema.parse({
      action: "add",
      success: false,
      productId,
      productName: product.name,
      message: `A cart update for **${product.name}** is already in progress. Please wait a moment.`,
    });
  }

  try {
    // Check existing quantity in cart so combined quantity does not exceed stock
    const currentCartRes = await getCartSummary(userId);
    const existingLine = currentCartRes.cart?.items.find(
      (i) => i.productId === productId
    );
    const currentQty = existingLine?.quantity ?? 0;

    if (currentQty + quantity > product.stock) {
      return cartActionResultSchema.parse({
        action: "add",
        success: false,
        productId,
        productName: product.name,
        message:
          currentQty > 0
            ? `Cannot add ${quantity} more of **${product.name}** — you already have ${currentQty} in your cart and only ${product.stock} are in stock.`
            : `Only ${product.stock} unit(s) of **${product.name}** are currently in stock.`,
        cart: currentCartRes.cart,
      });
    }

    const res = await http.post(
      `${getCartServiceUrl()}/api/cart`,
      { productId, quantity },
      { headers: { "x-user-id": userId } }
    );

    const updatedCart = await enrichCartItems(res.data?.data?.items ?? []);
    const result = cartActionResultSchema.parse({
      action: "add",
      success: true,
      productId,
      productName: product.name,
      quantity,
      message: `Added ${quantity} × **${product.name}** (₹${product.price.toLocaleString("en-IN")} each) to your cart.`,
      cart: updatedCart,
    });

    if (dedupKey) {
      await storeActionResult(dedupKey, result);
    }

    return result;
  } catch (err: any) {
    logger.error(`[ai-assistant] addItemToCart failed: ${err?.message ?? err}`);
    return cartActionResultSchema.parse({
      action: "add",
      success: false,
      productId,
      productName: product.name,
      message:
        err?.response?.data?.message ||
        "Could not add the item to your cart right now. Please try again.",
    });
  } finally {
    await releaseLock(lockKey);
  }
}

/**
 * Update quantity of an existing item in the user's cart (or remove if quantity === 0).
 */
export async function updateCartItemQuantity(params: {
  userId: string;
  productId: string;
  quantity: number;
  idempotencyKey?: string;
}): Promise<CartActionResult> {
  const { userId, idempotencyKey } = params;
  if (!userId || !userId.trim()) {
    return cartActionResultSchema.parse({
      action: "update",
      success: false,
      message: "User authentication is required to update your cart.",
    });
  }

  const parsed = cartOperationInputSchema.safeParse({
    action: "update",
    productId: params.productId,
    quantity: params.quantity,
  });
  if (!parsed.success || !parsed.data.productId || parsed.data.quantity === undefined) {
    return cartActionResultSchema.parse({
      action: "update",
      success: false,
      message: parsed.success
        ? "Product ID and quantity are required."
        : parsed.error.errors.map((e) => e.message).join("; "),
    });
  }

  const productId = parsed.data.productId;
  const quantity = parsed.data.quantity;

  if (quantity === 0) {
    return removeItemFromCart({ userId, productId, idempotencyKey });
  }

  const dedupKey = idempotencyKey
    ? `dedup:ai-cart:${userId}:update:${idempotencyKey}`
    : null;
  if (dedupKey) {
    const existing = await getCachedActionResult(dedupKey);
    if (existing) {
      return { ...existing, deduplicated: true };
    }
  }

  const prodRes = await fetchProductById(productId);
  if (!prodRes.success || !prodRes.data) {
    return cartActionResultSchema.parse({
      action: "update",
      success: false,
      productId,
      message: "That product could not be found in the ShopMicro catalog.",
    });
  }
  const product = prodRes.data;

  if (quantity > product.stock) {
    return cartActionResultSchema.parse({
      action: "update",
      success: false,
      productId,
      productName: product.name,
      message: `Cannot set quantity to ${quantity} — only ${product.stock} unit(s) of **${product.name}** are in stock.`,
    });
  }

  const lockKey = `lock:ai-cart:${userId}:${productId}`;
  const acquired = await acquireLock(lockKey);
  if (!acquired) {
    return cartActionResultSchema.parse({
      action: "update",
      success: false,
      productId,
      productName: product.name,
      message: `A cart update for **${product.name}** is already in progress.`,
    });
  }

  try {
    const currentCartRes = await getCartSummary(userId);
    const existsInCart = currentCartRes.cart?.items.some(
      (i) => i.productId === productId
    );
    if (!existsInCart) {
      return cartActionResultSchema.parse({
        action: "update",
        success: false,
        productId,
        productName: product.name,
        message: `**${product.name}** is not currently in your cart. Would you like me to add it instead?`,
        cart: currentCartRes.cart,
      });
    }

    const res = await http.patch(
      `${getCartServiceUrl()}/api/cart/${encodeURIComponent(productId)}`,
      { quantity },
      { headers: { "x-user-id": userId } }
    );

    const updatedCart = await enrichCartItems(res.data?.data?.items ?? []);
    const result = cartActionResultSchema.parse({
      action: "update",
      success: true,
      productId,
      productName: product.name,
      quantity,
      message: `Updated **${product.name}** quantity to ${quantity} in your cart.`,
      cart: updatedCart,
    });

    if (dedupKey) {
      await storeActionResult(dedupKey, result);
    }

    return result;
  } catch (err: any) {
    logger.error(`[ai-assistant] updateCartItemQuantity failed: ${err?.message ?? err}`);
    return cartActionResultSchema.parse({
      action: "update",
      success: false,
      productId,
      productName: product.name,
      message:
        err?.response?.data?.message ||
        "Could not update cart item quantity right now. Please try again.",
    });
  } finally {
    await releaseLock(lockKey);
  }
}

/**
 * Remove a product from the authenticated user's cart.
 */
export async function removeItemFromCart(params: {
  userId: string;
  productId: string;
  idempotencyKey?: string;
}): Promise<CartActionResult> {
  const { userId, idempotencyKey } = params;
  if (!userId || !userId.trim()) {
    return cartActionResultSchema.parse({
      action: "remove",
      success: false,
      message: "User authentication is required to modify your cart.",
    });
  }

  const parsed = cartOperationInputSchema.safeParse({
    action: "remove",
    productId: params.productId,
  });
  if (!parsed.success || !parsed.data.productId) {
    return cartActionResultSchema.parse({
      action: "remove",
      success: false,
      message: parsed.success
        ? "Product ID is required."
        : parsed.error.errors.map((e) => e.message).join("; "),
    });
  }

  const productId = parsed.data.productId;
  const dedupKey = idempotencyKey
    ? `dedup:ai-cart:${userId}:remove:${idempotencyKey}`
    : null;
  if (dedupKey) {
    const existing = await getCachedActionResult(dedupKey);
    if (existing) {
      return { ...existing, deduplicated: true };
    }
  }

  const lockKey = `lock:ai-cart:${userId}:${productId}`;
  const acquired = await acquireLock(lockKey);
  if (!acquired) {
    return cartActionResultSchema.parse({
      action: "remove",
      success: false,
      productId,
      message: "A cart update for that item is already in progress.",
    });
  }

  try {
    const currentCartRes = await getCartSummary(userId);
    const existingLine = currentCartRes.cart?.items.find(
      (i) => i.productId === productId
    );
    if (!existingLine) {
      return cartActionResultSchema.parse({
        action: "remove",
        success: false,
        productId,
        message: "That item is not currently in your cart.",
        cart: currentCartRes.cart,
      });
    }

    const res = await http.delete(
      `${getCartServiceUrl()}/api/cart/${encodeURIComponent(productId)}`,
      { headers: { "x-user-id": userId } }
    );

    const updatedCart = await enrichCartItems(res.data?.data?.items ?? []);
    const result = cartActionResultSchema.parse({
      action: "remove",
      success: true,
      productId,
      productName: existingLine.name,
      quantity: 0,
      message: `Removed **${existingLine.name}** from your cart.`,
      cart: updatedCart,
    });

    if (dedupKey) {
      await storeActionResult(dedupKey, result);
    }

    return result;
  } catch (err: any) {
    logger.error(`[ai-assistant] removeItemFromCart failed: ${err?.message ?? err}`);
    return cartActionResultSchema.parse({
      action: "remove",
      success: false,
      productId,
      message:
        err?.response?.data?.message ||
        "Could not remove the item from your cart right now. Please try again.",
    });
  } finally {
    await releaseLock(lockKey);
  }
}
