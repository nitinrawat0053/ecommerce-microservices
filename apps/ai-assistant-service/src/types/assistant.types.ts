import type {
  CartSnapshot,
  PendingConfirmation,
} from "../schemas/agent-workflow.schema.js";
import type {
  ProductComparison,
  ProductRequirements,
  RecommendedProduct,
} from "../schemas/product-discovery.schema.js";

// ─── Message / Session Types ──────────────────────────────────────────────────

export type MessageRole = "user" | "model";

export interface ChatMessage {
  role: MessageRole;
  content: string;
}

export interface PendingSpecFallback {
  unavailableSpecs: string[];
  explicitMismatchNotes?: string[];
  requirements: ProductRequirements;
  askedAt: number;
}

export interface DiscoverySessionContext {
  lastRequirements?: ProductRequirements;
  lastRecommendedProducts?: RecommendedProduct[];
  lastComparison?: ProductComparison;
  pendingSpecFallback?: PendingSpecFallback | null;
  ignoredSpecifications?: string[];
  updatedAt: number;
}

export interface CartSessionContext {
  lastCart?: CartSnapshot;
  lastTargetProductId?: string;
  lastTargetProductName?: string;
  updatedAt: number;
}

export interface ChatSession {
  sessionId: string;
  userId: string;
  history: ChatMessage[];
  discoveryContext?: DiscoverySessionContext;
  cartContext?: CartSessionContext;
  pendingConfirmation?: PendingConfirmation | null;
  processedActionKeys?: string[];
  createdAt: number;
  updatedAt: number;
}

// ─── Tool Result Types ────────────────────────────────────────────────────────

export interface OrderEligibility {
  canCancel: boolean;
  cancellationReason: string;
  canReturn: boolean;
  returnReason: string;
  refundGuidance: string;
  requiresExplicitConfirmation: boolean;
}

export interface OrderSummary {
  id: string;
  shortId: string;
  status: string;
  productId: string;
  productName?: string;
  quantity: number;
  totalAmount: number;
  priceAtPurchase: number;
  paymentStatus?: string;
  paymentMethod?: string;
  eligibility?: OrderEligibility;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentSummary {
  id: string;
  orderId: string;
  shortOrderId: string;
  status: string;
  paymentMethod: string;
  amount: number;
  currency: string;
  failureReason?: string;
  transactionId?: string;
  razorpayOrderId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface UserSupportContext {
  name?: string;
  isVerified: boolean;
  addresses: Array<{
    label?: string;
    city?: string;
    state?: string;
    postalCode?: string;
    country?: string;
    isDefault?: boolean;
  }>;
}

export interface ToolResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}
