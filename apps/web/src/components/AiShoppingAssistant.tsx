import { useState, useRef, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { cn } from '@/lib/utils';
import {
  X, Minus, Maximize2, Minimize2, Send, Search, Scale, PackageSearch, Tag, Plus, ChevronRight, Package, ExternalLink, Star, ShoppingCart, CheckCircle2, AlertTriangle, ShieldCheck,
} from 'lucide-react';
import api from '@/api/client';
import { useCart } from '@/context/CartContext';

// ─── Types ───────────────────────────────────────────────────────────────────

type Role = 'assistant' | 'user';

interface RecommendedProduct {
  id: string;
  name: string;
  description?: string;
  imageUrl?: string | null;
  price: number;
  category?: string;
  brand?: string | null;
  stock: number;
  availability: 'in_stock' | 'low_stock' | 'out_of_stock';
  rating?: number | null;
  specifications?: string[];
  productUrl: string;
  matchReasons?: string[];
}

interface ComparisonAttributeRow {
  attribute: string;
  values: Array<{
    productId: string;
    productName: string;
    value: string;
  }>;
}

interface ProductComparison {
  products: RecommendedProduct[];
  attributes: ComparisonAttributeRow[];
  highlights?: string[];
}

interface CartLineItem {
  productId: string;
  name: string;
  price: number;
  quantity: number;
  stock: number;
  imageUrl?: string | null;
  productUrl: string;
  lineTotal: number;
}

interface CartSnapshot {
  items: CartLineItem[];
  itemCount: number;
  totalAmount: number;
}

interface CartActionResult {
  action: 'get' | 'add' | 'update' | 'remove';
  success: boolean;
  message: string;
  productId?: string;
  productName?: string;
  quantity?: number;
  deduplicated?: boolean;
  cart?: CartSnapshot;
}

interface PendingConfirmation {
  id: string;
  action: 'cancel_order' | 'return_order';
  orderId: string;
  shortOrderId: string;
  productName?: string;
  totalAmount?: number;
  orderStatus: string;
  paymentStatus?: string;
  summary: string;
  createdAt: number;
  expiresAt: number;
}

interface WorkflowResult {
  workflow: 'cancel_order' | 'return_order';
  status: 'awaiting_confirmation' | 'executed' | 'guided_handoff' | 'cancelled_by_user' | 'ineligible';
  orderId: string;
  shortOrderId: string;
  orderStatus?: string;
  message: string;
  refundGuidance?: string;
  supportContact?: string;
}

interface Message {
  id: string;
  role: Role;
  text: string;
  ts: Date;
  recommendations?: RecommendedProduct[];
  comparison?: ProductComparison;
  cart?: CartSnapshot;
  cartAction?: CartActionResult;
  pendingConfirmation?: PendingConfirmation | null;
  workflowResult?: WorkflowResult;
}

interface QuickAction {
  icon: React.ReactNode;
  label: string;
  desc: string;
  prompt: string;
  color: string;
  iconBg: string;
}

interface AssistantReplyResult {
  reply: string;
  recommendations?: RecommendedProduct[];
  comparison?: ProductComparison;
  cart?: CartSnapshot;
  cartAction?: CartActionResult;
  pendingConfirmation?: PendingConfirmation | null;
  workflowResult?: WorkflowResult;
}

// ─── Backend chat helper ──────────────────────────────────────────────────────

/**
 * Call the AI Assistant backend.
 * Returns the assistant reply plus any structured recommendations, comparisons,
 * cart snapshots, or workflow confirmations, or falls back to a safe error message.
 */
async function fetchAiReply(
  message: string,
  sessionId: string | undefined,
  onNewSession: (id: string) => void,
  actionId?: string,
): Promise<AssistantReplyResult> {
  try {
    const isLoggedIn = Boolean(localStorage.getItem('accessToken'));
    if (!isLoggedIn) {
      return {
        reply: "Please **log in** to chat with the AI Support Assistant and get help with your orders, payments, returns, and personalized shopping recommendations.",
      };
    }

    const res = await api.post<{
      success: boolean;
      data: {
        reply: string;
        sessionId: string;
        recommendations?: RecommendedProduct[];
        comparison?: ProductComparison;
        cart?: CartSnapshot;
        cartAction?: CartActionResult;
        pendingConfirmation?: PendingConfirmation | null;
        workflowResult?: WorkflowResult;
      };
    }>('/assistant/chat', { message, sessionId, actionId }, { timeout: 32000 });

    if (res.data?.data?.sessionId) {
      onNewSession(res.data.data.sessionId);
    }
    return {
      reply: res.data?.data?.reply ?? "Sorry, I didn't get a response. Please try again.",
      recommendations: res.data?.data?.recommendations,
      comparison: res.data?.data?.comparison,
      cart: res.data?.data?.cart,
      cartAction: res.data?.data?.cartAction,
      pendingConfirmation: res.data?.data?.pendingConfirmation,
      workflowResult: res.data?.data?.workflowResult,
    };
  } catch (err: any) {
    const status: number = err?.response?.status ?? 0;
    if (status === 400 && err?.response?.data?.message) {
      return { reply: err.response.data.message };
    }
    if (status === 401) {
      return { reply: "Your session has expired. Please **log in again** to continue." };
    }
    if (status === 429) {
      return { reply: "You're sending messages too quickly. Please wait a moment and try again." };
    }
    if (status === 504) {
      return { reply: "The AI assistant is taking longer than usual. Please try again in a few seconds." };
    }
    // Service down / network error
    return {
      reply: "I'm having trouble connecting right now. Please try again shortly, or visit **My Orders** directly for order updates.",
    };
  }
}

const QUICK_ACTIONS: QuickAction[] = [
  {
    icon: <Search size={18} />,
    label: 'Find the right product',
    desc: "Tell me what you need, I'll recommend the best options",
    prompt: "Help me find the right product",
    color: 'text-blue-600',
    iconBg: 'bg-blue-50 dark:bg-blue-500/15',
  },
  {
    icon: <Scale size={18} />,
    label: 'Compare products',
    desc: 'Compare features, price and value',
    prompt: "I'd like to compare some products",
    color: 'text-indigo-600',
    iconBg: 'bg-indigo-50 dark:bg-indigo-500/15',
  },
  {
    icon: <PackageSearch size={18} />,
    label: 'Track my order',
    desc: 'Check order status, return or cancellation',
    prompt: 'I want to track or manage my order',
    color: 'text-orange-500',
    iconBg: 'bg-orange-50 dark:bg-orange-500/15',
  },
  {
    icon: <Tag size={18} />,
    label: 'Get personalized deals',
    desc: 'Deals based on your interests and browsing',
    prompt: 'Show me personalized deals for me',
    color: 'text-purple-600',
    iconBg: 'bg-purple-50 dark:bg-purple-500/15',
  },
];

const WELCOME_MESSAGE: Message = {
  id: 'welcome',
  role: 'assistant',
  text: "Hi! I'm your AI Shopping Assistant 👋\nFind products, compare options, track orders, and get personalized recommendations.",
  ts: new Date(),
};

// ─── Floating Robot Button ────────────────────────────────────────────────────

interface FloatingRobotProps {
  onClick: () => void;
}

function FloatingRobot({ onClick }: FloatingRobotProps) {
  return (
    <>
      <style>{`
        @keyframes ai-float {
          0%, 100% { transform: translateY(0px) rotate(0deg); }
          25%       { transform: translateY(-6px) rotate(-1.5deg); }
          75%       { transform: translateY(-3px) rotate(1deg); }
        }
        @keyframes ai-pulse-ring {
          0%   { transform: scale(1);   opacity: 0.7; }
          100% { transform: scale(1.65); opacity: 0; }
        }
        @keyframes ai-glow {
          0%, 100% { box-shadow: 0 0 20px 5px rgba(99,102,241,0.35), 0 6px 28px rgba(59,130,246,0.25), 0 2px 12px rgba(255,255,255,0.8); }
          50%       { box-shadow: 0 0 32px 9px rgba(99,102,241,0.55), 0 10px 36px rgba(59,130,246,0.4),  0 2px 16px rgba(255,255,255,0.9); }
        }
        @keyframes ai-badge-pop {
          0%, 100% { transform: scale(1); }
          50%       { transform: scale(1.2); }
        }
        .ai-robot-float   { animation: ai-float 3.5s ease-in-out infinite; }
        .ai-robot-glow    { animation: ai-glow  2.5s ease-in-out infinite; }
        .ai-pulse-ring    { animation: ai-pulse-ring 2s ease-out infinite; }
        .ai-badge-pop     { animation: ai-badge-pop 2s ease-in-out infinite; }
        .ai-widget-enter  {
          animation: ai-widget-in 0.3s cubic-bezier(0.34,1.56,0.64,1) forwards;
        }
        @keyframes ai-widget-in {
          from { opacity:0; transform: scale(0.85) translateY(20px); transform-origin: bottom right; }
          to   { opacity:1; transform: scale(1)    translateY(0);    transform-origin: bottom right; }
        }
        .ai-widget-exit {
          animation: ai-widget-out 0.2s ease-in forwards;
        }
        @keyframes ai-widget-out {
          from { opacity:1; transform: scale(1)    translateY(0);    transform-origin: bottom right; }
          to   { opacity:0; transform: scale(0.85) translateY(20px); transform-origin: bottom right; }
        }
        .ai-msg-enter {
          animation: ai-msg-in 0.25s ease-out forwards;
        }
        @keyframes ai-msg-in {
          from { opacity:0; transform: translateY(8px); }
          to   { opacity:1; transform: translateY(0); }
        }
        .ai-typing span {
          display: inline-block;
          width: 7px; height: 7px;
          border-radius: 50%;
          background: #93c5fd;
          margin: 0 1.5px;
          animation: ai-typing-dot 1.2s ease-in-out infinite;
        }
        .ai-typing span:nth-child(2) { animation-delay: 0.2s; }
        .ai-typing span:nth-child(3) { animation-delay: 0.4s; }
        @keyframes ai-typing-dot {
          0%, 60%, 100% { transform: translateY(0);    opacity: 0.4; }
          30%            { transform: translateY(-5px); opacity: 1;   }
        }
      `}</style>

      <button
        onClick={onClick}
        aria-label="Open AI Shopping Assistant"
        className="ai-robot-glow relative flex items-center justify-center w-[80px] h-[80px] rounded-full bg-white cursor-pointer border-[3px] border-indigo-200 hover:scale-105 transition-transform duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 shadow-2xl"
      >
        {/* Pulse rings */}
        <span className="ai-pulse-ring absolute inset-0 rounded-full border-2 border-indigo-400/60 pointer-events-none" />
        <span
          className="ai-pulse-ring absolute inset-0 rounded-full border-2 border-purple-400/40 pointer-events-none"
          style={{ animationDelay: '0.7s' }}
        />

        {/* Exact photo logo — fills the circle cleanly */}
        <div className="w-full h-full rounded-full overflow-hidden">
          <img
            src="/ai-chatbot.jpg"
            alt="AI Shopping Assistant"
            className="w-full h-full object-cover"
            draggable={false}
          />
        </div>

        {/* Online badge */}
        <span className="ai-badge-pop absolute -top-1 -right-1 flex h-5 w-5 items-center justify-center rounded-full bg-emerald-500 border-2 border-white shadow-lg z-10" aria-label="Online">
          <span className="block h-2 w-2 rounded-full bg-white" />
        </span>
      </button>
    </>
  );
}

// ─── Chat Widget ──────────────────────────────────────────────────────────────

interface ChatWidgetProps {
  onMinimize: () => void;
  onClose: () => void;
  visible: boolean;
}

function ChatWidget({ onMinimize, onClose, visible }: ChatWidgetProps) {
  const { refresh: refreshCart } = useCart();
  const [messages, setMessages] = useState<Message[]>([WELCOME_MESSAGE]);
  const [input, setInput] = useState('');
  const [typing, setTyping] = useState(false);
  const [exiting, setExiting] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);
  // sessionId persists the conversation context server-side across messages
  const [sessionId, setSessionId] = useState<string | undefined>(undefined);
  const [resolvedConfirmations, setResolvedConfirmations] = useState<Record<string, 'confirmed' | 'declined'>>({});
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // scroll to bottom whenever messages update
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, typing]);

  // focus input when widget opens
  useEffect(() => {
    if (visible) {
      setTimeout(() => inputRef.current?.focus(), 320);
    }
  }, [visible]);

  const handleClose = useCallback(() => {
    setExiting(true);
    setTimeout(() => {
      setExiting(false);
      setIsMaximized(false);
      onClose();
    }, 180);
  }, [onClose]);

  const handleMinimize = useCallback(() => {
    setExiting(true);
    setTimeout(() => {
      setExiting(false);
      setIsMaximized(false);
      onMinimize();
    }, 180);
  }, [onMinimize]);

  const sendMessage = useCallback(async (text: string, customActionId?: string) => {
    if (!text.trim() || typing) return;
    const actionId = customActionId || `act-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const userMsg: Message = { id: Date.now().toString(), role: 'user', text: text.trim(), ts: new Date() };
    setMessages(prev => [...prev, userMsg]);
    setInput('');
    setTyping(true);

    // Call the real AI Assistant backend (Phase 1 support + Phase 2 discovery/compare + Phase 3 LangGraph workflows)
    const result = await fetchAiReply(text, sessionId, setSessionId, actionId);
    const aiMsg: Message = {
      id: (Date.now() + 1).toString(),
      role: 'assistant',
      text: result.reply,
      ts: new Date(),
      recommendations: result.recommendations,
      comparison: result.comparison,
      cart: result.cart,
      cartAction: result.cartAction,
      pendingConfirmation: result.pendingConfirmation,
      workflowResult: result.workflowResult,
    };
    setMessages(prev => [...prev, aiMsg]);

    if (result.cartAction?.success && result.cartAction.action !== 'get') {
      refreshCart().catch(() => {});
    }

    setTyping(false);
  }, [sessionId, typing, refreshCart]);

  const handleConfirmationDecision = useCallback(async (
    pending: PendingConfirmation,
    decision: 'confirmed' | 'declined',
  ) => {
    if (typing || resolvedConfirmations[pending.id]) return;
    setResolvedConfirmations(prev => ({ ...prev, [pending.id]: decision }));
    const text = decision === 'confirmed' ? 'Yes, confirm' : 'No, keep my order';
    await sendMessage(text, `${pending.id}:${decision}`);
  }, [typing, resolvedConfirmations, sendMessage]);

  const handleQuickAction = (action: QuickAction) => sendMessage(action.prompt);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    sendMessage(input);
  };

  const showWelcomeActions = messages.length === 1; // only welcome message shown

  return (
    <div
      role="dialog"
      aria-label="AI Shopping Assistant"
      aria-modal="true"
      className={cn(
        'flex flex-col overflow-hidden rounded-2xl shadow-2xl border border-white/20 dark:border-white/10 transition-all duration-300 ease-in-out',
        isMaximized
          ? 'w-[min(720px,calc(100vw-24px))] h-[min(800px,calc(100vh-48px))]'
          : 'w-[min(380px,calc(100vw-24px))] h-[min(600px,calc(100vh-120px))]',
        'bg-white dark:bg-gray-900',
        exiting ? 'ai-widget-exit' : 'ai-widget-enter',
      )}
    >
      {/* ── Header ── */}
      <div className="flex items-center gap-3 px-4 py-3 bg-gradient-to-r from-blue-600 via-indigo-600 to-purple-600 shrink-0">
        {/* Robot avatar in header */}
        <div className="relative shrink-0 w-11 h-11 rounded-full border-2 border-white/60 shadow-md overflow-hidden bg-white">
          <img
            src="/ai-chatbot.jpg"
            alt="AI Shopping Assistant"
            className="w-full h-full object-cover"
            draggable={false}
          />
          <span className="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full bg-emerald-400 border-2 border-white" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-bold text-white leading-tight">AI Shopping Assistant</p>
          <p className="text-xs text-emerald-300 font-medium flex items-center gap-1">
            <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-400" />
            Online
          </p>
        </div>
        {/* Controls */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            onClick={handleMinimize}
            aria-label="Minimize"
            title="Minimize"
            className="h-7 w-7 rounded-full bg-white/15 hover:bg-white/30 flex items-center justify-center transition-colors text-white"
          >
            <Minus size={14} />
          </button>
          <button
            onClick={() => setIsMaximized(prev => !prev)}
            aria-label={isMaximized ? "Restore size" : "Maximize"}
            title={isMaximized ? "Restore size" : "Maximize"}
            className="h-7 w-7 rounded-full bg-white/15 hover:bg-white/30 flex items-center justify-center transition-colors text-white"
          >
            {isMaximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
          <button
            onClick={handleClose}
            aria-label="Close"
            title="Close"
            className="h-7 w-7 rounded-full bg-white/15 hover:bg-red-400/80 flex items-center justify-center transition-colors text-white"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* ── Welcome hero (shown when only welcome message exists) ── */}
      {showWelcomeActions && (
        <div className="shrink-0 bg-gradient-to-b from-blue-50 to-white dark:from-blue-950/40 dark:to-gray-900 px-5 pt-5 pb-4 flex flex-col items-center text-center border-b border-gray-100 dark:border-gray-800">
          {/* Large robot photo — displayed in a generous circle with a soft glow ring */}
          <div className="mb-3 relative">
            <div className="w-28 h-28 rounded-full overflow-hidden border-4 border-white shadow-xl ring-4 ring-indigo-100 dark:ring-indigo-500/20">
              <img
                src="/ai-chatbot.jpg"
                alt="AI Shopping Assistant"
                className="w-full h-full object-cover"
                draggable={false}
              />
            </div>
            {/* online indicator on the hero image */}
            <span className="absolute bottom-1 right-1 h-4 w-4 rounded-full bg-emerald-400 border-2 border-white shadow" />
          </div>
          <h2 className="text-base font-bold text-gray-900 dark:text-white leading-snug">
            Hi! I'm your AI Shopping Assistant 👋
          </h2>
          <p className="text-xs text-gray-500 dark:text-gray-400 mt-1 max-w-[260px] leading-relaxed">
            Find products, compare options, track orders, and get personalized recommendations.
          </p>
        </div>
      )}

      {/* ── Messages / Quick actions ── */}
      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3 scroll-smooth">
        {/* Quick actions (only shown before first user message) */}
        {showWelcomeActions && (
          <div className={cn("space-y-2 pb-1", isMaximized && "grid grid-cols-1 sm:grid-cols-2 gap-2.5 space-y-0")}>
            {QUICK_ACTIONS.map((action) => (
              <button
                key={action.label}
                onClick={() => handleQuickAction(action)}
                className="w-full flex items-center gap-3 px-3 py-3 rounded-xl border border-gray-100 dark:border-gray-700 hover:border-indigo-200 dark:hover:border-indigo-500/40 hover:bg-indigo-50/60 dark:hover:bg-indigo-500/10 transition-all duration-200 group text-left"
              >
                <span className={cn('h-9 w-9 rounded-xl flex items-center justify-center shrink-0', action.iconBg, action.color)}>
                  {action.icon}
                </span>
                <span className="flex-1 min-w-0">
                  <span className="block text-xs font-semibold text-gray-800 dark:text-gray-100 leading-tight">{action.label}</span>
                  <span className="block text-[11px] text-gray-400 dark:text-gray-500 mt-0.5 leading-tight">{action.desc}</span>
                </span>
                <ChevronRight size={14} className="text-gray-300 group-hover:text-indigo-400 transition-colors shrink-0" />
              </button>
            ))}
          </div>
        )}

        {/* Messages (shown after first interaction) */}
        {!showWelcomeActions && messages.map((msg) => (
          <div key={msg.id} className="space-y-2 ai-msg-enter">
            <div
              className={cn(
                'flex gap-2',
                msg.role === 'user' ? 'flex-row-reverse' : 'flex-row',
              )}
            >
              {/* Avatar */}
              {msg.role === 'assistant' && (
                <div className="shrink-0 w-7 h-7 rounded-full border border-indigo-100 dark:border-indigo-700 shadow-sm self-end mb-0.5 overflow-hidden bg-white">
                  <img src="/ai-chatbot.jpg" alt="" className="w-full h-full object-cover" draggable={false} />
                </div>
              )}
              {msg.role === 'user' && (
                <div className="shrink-0 w-7 h-7 rounded-full bg-indigo-100 dark:bg-indigo-500/20 flex items-center justify-center self-end mb-0.5">
                  <span className="text-xs font-bold text-indigo-600 dark:text-indigo-300">You</span>
                </div>
              )}

              {/* Bubble */}
              <div
                className={cn(
                  'max-w-[75%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed shadow-sm',
                  msg.role === 'user'
                    ? 'bg-gradient-to-br from-blue-600 to-indigo-600 text-white rounded-br-sm'
                    : 'bg-gray-100 dark:bg-gray-800 text-gray-800 dark:text-gray-100 rounded-bl-sm',
                )}
              >
                {msg.text.split('\n').map((line, i) => {
                  // Render **bold** markdown from AI responses
                  const parts = line.split(/(\*\*[^*]+\*\*)/g);
                  return (
                    <span key={i}>
                      {parts.map((part, j) =>
                        part.startsWith('**') && part.endsWith('**')
                          ? <strong key={j}>{part.slice(2, -2)}</strong>
                          : part
                      )}
                      {i < msg.text.split('\n').length - 1 && <br />}
                    </span>
                  );
                })}
              </div>
            </div>

            {/* Product Recommendation Cards (Phase 2) */}
            {msg.role === 'assistant' && msg.recommendations && msg.recommendations.length > 0 && (
              <div className="pl-9 space-y-2">
                <div className={cn('grid gap-2', isMaximized ? 'grid-cols-2' : 'grid-cols-1')}>
                  {msg.recommendations.map((product, idx) => (
                    <div
                      key={product.id}
                      className="rounded-xl border border-indigo-100 dark:border-gray-700 bg-white dark:bg-gray-800/80 p-2.5 shadow-xs hover:border-indigo-300 dark:hover:border-indigo-500/50 transition-colors"
                    >
                      <div className="flex gap-2.5">
                        <Link
                          to={product.productUrl}
                          className="shrink-0 w-14 h-14 rounded-lg bg-gray-50 dark:bg-gray-900 border border-gray-100 dark:border-gray-700 flex items-center justify-center overflow-hidden"
                        >
                          {product.imageUrl ? (
                            <img
                              src={product.imageUrl}
                              alt={product.name}
                              className="w-full h-full object-contain p-1"
                              loading="lazy"
                            />
                          ) : (
                            <Package size={20} className="text-gray-300 dark:text-gray-600" />
                          )}
                        </Link>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-start justify-between gap-1.5">
                            <Link
                              to={product.productUrl}
                              className="text-xs font-bold text-gray-900 dark:text-white hover:text-indigo-600 dark:hover:text-indigo-400 truncate block"
                            >
                              {idx + 1}. {product.name}
                            </Link>
                            <Link
                              to={product.productUrl}
                              aria-label={`View ${product.name}`}
                              className="shrink-0 text-indigo-600 dark:text-indigo-400 hover:text-indigo-700"
                            >
                              <ExternalLink size={12} />
                            </Link>
                          </div>
                          <div className="flex items-center flex-wrap gap-1.5 mt-1">
                            <span className="text-xs font-extrabold text-gray-900 dark:text-white">
                              ₹{product.price.toLocaleString('en-IN')}
                            </span>
                            {product.brand && (
                              <span className="text-[10px] uppercase font-semibold px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-300">
                                {product.brand}
                              </span>
                            )}
                            <span
                              className={cn(
                                'text-[10px] font-semibold px-1.5 py-0.5 rounded',
                                product.availability === 'in_stock'
                                  ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                  : product.availability === 'low_stock'
                                    ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                    : 'bg-red-50 dark:bg-red-500/15 text-red-700 dark:text-red-300',
                              )}
                            >
                              {product.availability === 'in_stock'
                                ? 'In Stock'
                                : product.availability === 'low_stock'
                                  ? `Only ${product.stock} left`
                                  : 'Out of Stock'}
                            </span>
                            {product.rating !== null && product.rating !== undefined && (
                              <span className="inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-600 text-white">
                                <Star size={9} className="fill-white" />
                                {product.rating.toFixed(1)}
                              </span>
                            )}
                          </div>
                          {product.description && (
                            <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-1 line-clamp-2">
                              {product.description}
                            </p>
                          )}
                          {product.stock > 0 && (
                            <button
                              type="button"
                              disabled={typing}
                              onClick={() => sendMessage(`Add ${product.name} to my cart`)}
                              className="mt-1.5 inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-md bg-indigo-600 text-white hover:bg-indigo-500 transition-colors cursor-pointer disabled:opacity-50"
                            >
                              <ShoppingCart size={10} /> Add to Cart
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
                {msg.recommendations.length >= 2 && (
                  <button
                    type="button"
                    disabled={typing}
                    onClick={() => sendMessage('Compare the first two products')}
                    className="inline-flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-1 rounded-lg border border-indigo-200 dark:border-indigo-500/40 text-indigo-600 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <Scale size={12} /> Compare top 2 options
                  </button>
                )}
              </div>
            )}

            {/* Product Comparison Table (Phase 2) */}
            {msg.role === 'assistant' && msg.comparison && msg.comparison.products.length >= 2 && (
              <div className="pl-9">
                <div className="rounded-xl border border-indigo-100 dark:border-gray-700 bg-white dark:bg-gray-800/90 overflow-x-auto shadow-xs">
                  <table className="w-full text-left border-collapse text-[11px]">
                    <thead>
                      <tr className="bg-indigo-50/70 dark:bg-gray-900/70 border-b border-indigo-100 dark:border-gray-700">
                        <th className="p-2 font-semibold text-gray-600 dark:text-gray-300 w-24">Spec</th>
                        {msg.comparison.products.map((p) => (
                          <th key={p.id} className="p-2 font-bold text-gray-900 dark:text-white min-w-[110px]">
                            <Link to={p.productUrl} className="hover:text-indigo-600 dark:hover:text-indigo-400 underline-offset-2 hover:underline">
                              {p.name}
                            </Link>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 dark:divide-gray-700/70">
                      {msg.comparison.attributes.map((row) => (
                        <tr key={row.attribute}>
                          <td className="p-2 font-semibold text-gray-500 dark:text-gray-400 align-top">
                            {row.attribute}
                          </td>
                          {row.values.map((cell) => (
                            <td key={cell.productId} className="p-2 text-gray-800 dark:text-gray-100 align-top">
                              {cell.value}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Cart Snapshot / Action Result Card (Phase 3) */}
            {msg.role === 'assistant' && msg.cart && (
              <div className="pl-9">
                <div className="rounded-xl border border-indigo-100 dark:border-gray-700 bg-white dark:bg-gray-800/90 p-2.5 shadow-xs space-y-2">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="inline-flex items-center gap-1.5 font-bold text-gray-900 dark:text-white">
                      <ShoppingCart size={13} className="text-indigo-600 dark:text-indigo-400" />
                      {msg.cartAction?.action === 'add' && msg.cartAction.success
                        ? 'Added to Cart'
                        : msg.cartAction?.action === 'update' && msg.cartAction.success
                          ? 'Cart Updated'
                          : msg.cartAction?.action === 'remove' && msg.cartAction.success
                            ? 'Item Removed'
                            : 'Shopping Cart'}
                    </span>
                    <span className="font-semibold text-indigo-600 dark:text-indigo-400">
                      {msg.cart.itemCount} {msg.cart.itemCount === 1 ? 'item' : 'items'} · ₹{msg.cart.totalAmount.toLocaleString('en-IN')}
                    </span>
                  </div>
                  {msg.cart.items.length > 0 && (
                    <div className="divide-y divide-gray-100 dark:divide-gray-700/70">
                      {msg.cart.items.slice(0, 5).map((item) => (
                        <div key={item.productId} className="py-1.5 flex items-center justify-between gap-2 text-[11px]">
                          <Link
                            to={item.productUrl}
                            className="font-medium text-gray-800 dark:text-gray-100 hover:text-indigo-600 dark:hover:text-indigo-400 truncate"
                          >
                            {item.name} × {item.quantity}
                          </Link>
                          <span className="font-bold text-gray-900 dark:text-white shrink-0">
                            ₹{item.lineTotal.toLocaleString('en-IN')}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="flex justify-end">
                    <Link
                      to="/cart"
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:underline"
                    >
                      View full cart <ExternalLink size={11} />
                    </Link>
                  </div>
                </div>
              </div>
            )}

            {/* Guided Workflow Explicit Confirmation Card (Phase 3) */}
            {msg.role === 'assistant' && msg.pendingConfirmation && (
              <div className="pl-9">
                <div className="rounded-xl border border-amber-200 dark:border-amber-600/40 bg-amber-50/70 dark:bg-amber-950/30 p-3 shadow-xs space-y-2">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-amber-800 dark:text-amber-300">
                    <AlertTriangle size={14} />
                    {msg.pendingConfirmation.action === 'cancel_order'
                      ? 'Confirm Order Cancellation'
                      : 'Confirm Return Request'}
                  </div>
                  <p className="text-[11px] text-amber-900/90 dark:text-amber-200/90 leading-snug">
                    {msg.pendingConfirmation.summary}
                  </p>
                  {resolvedConfirmations[msg.pendingConfirmation.id] ? (
                    <p className="text-[11px] font-semibold text-gray-600 dark:text-gray-300">
                      {resolvedConfirmations[msg.pendingConfirmation.id] === 'confirmed'
                        ? 'Confirmation sent.'
                        : 'Kept order unchanged.'}
                    </p>
                  ) : (
                    <div className="flex items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        disabled={typing}
                        onClick={() => handleConfirmationDecision(msg.pendingConfirmation!, 'confirmed')}
                        className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-50"
                      >
                        {msg.pendingConfirmation.action === 'cancel_order'
                          ? 'Yes, Cancel Order'
                          : 'Yes, Confirm Return'}
                      </button>
                      <button
                        type="button"
                        disabled={typing}
                        onClick={() => handleConfirmationDecision(msg.pendingConfirmation!, 'declined')}
                        className="px-2.5 py-1 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-50"
                      >
                        Keep Order
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Guided Workflow Executed / Handoff Badge (Phase 3) */}
            {msg.role === 'assistant' &&
              msg.workflowResult &&
              msg.workflowResult.status !== 'awaiting_confirmation' && (
                <div className="pl-9">
                  <div
                    className={cn(
                      'inline-flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-1 rounded-lg border',
                      msg.workflowResult.status === 'executed'
                        ? 'bg-emerald-50 dark:bg-emerald-500/15 border-emerald-200 dark:border-emerald-700/40 text-emerald-700 dark:text-emerald-300'
                        : msg.workflowResult.status === 'guided_handoff'
                          ? 'bg-indigo-50 dark:bg-indigo-500/15 border-indigo-200 dark:border-indigo-700/40 text-indigo-700 dark:text-indigo-300'
                          : 'bg-gray-50 dark:bg-gray-800 border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300',
                    )}
                  >
                    {msg.workflowResult.status === 'executed' ? (
                      <CheckCircle2 size={12} />
                    ) : (
                      <ShieldCheck size={12} />
                    )}
                    Order {msg.workflowResult.shortOrderId} ·{' '}
                    {msg.workflowResult.status === 'executed'
                      ? `Updated (${msg.workflowResult.orderStatus ?? 'Done'})`
                      : msg.workflowResult.status === 'guided_handoff'
                        ? 'Support Handoff Ready'
                        : msg.workflowResult.status === 'cancelled_by_user'
                          ? 'No changes made'
                          : 'Eligibility Checked'}
                  </div>
                </div>
              )}
          </div>
        ))}

        {/* Typing / Contextual Loading indicator */}
        {typing && (
          <div className="flex gap-2 ai-msg-enter">
            <div className="shrink-0 w-7 h-7 rounded-full border border-indigo-100 dark:border-indigo-700 shadow-sm self-end mb-0.5 overflow-hidden bg-white">
              <img src="/ai-chatbot.jpg" alt="" className="w-full h-full object-cover" draggable={false} />
            </div>
            <div className="bg-gray-100 dark:bg-gray-800 rounded-2xl rounded-bl-sm px-3.5 py-2.5 shadow-sm flex items-center gap-2">
              <div className="ai-typing flex items-center h-4">
                <span /><span /><span />
              </div>
              <span className="text-[11px] text-gray-500 dark:text-gray-400">
                Checking catalog & account...
              </span>
            </div>
          </div>
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* ── Input Bar ── */}
      <div className="shrink-0 border-t border-gray-100 dark:border-gray-800 px-3 py-3 bg-white dark:bg-gray-900">
        <form onSubmit={handleSubmit} className="flex items-center gap-2">
          {/* Attachment placeholder (decorative) */}
          <button
            type="button"
            aria-label="Attach"
            className="shrink-0 h-9 w-9 rounded-xl border border-gray-200 dark:border-gray-700 flex items-center justify-center text-gray-400 hover:text-indigo-500 hover:border-indigo-300 transition-colors"
          >
            <Plus size={16} />
          </button>

          <input
            ref={inputRef}
            type="text"
            value={input}
            onChange={e => setInput(e.target.value)}
            placeholder="Ask anything about shopping..."
            className="flex-1 h-9 px-3 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 text-xs text-gray-800 dark:text-gray-100 placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-indigo-400/60 focus:border-indigo-300 transition-all"
            autoComplete="off"
          />

          <button
            type="submit"
            disabled={!input.trim() || typing}
            aria-label="Send"
            className="shrink-0 h-9 w-9 rounded-xl bg-gradient-to-br from-blue-600 to-indigo-600 flex items-center justify-center text-white shadow-md hover:from-blue-500 hover:to-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed transition-all"
          >
            <Send size={15} />
          </button>
        </form>
      </div>
    </div>
  );
}

// ─── Main Exported Component ──────────────────────────────────────────────────

export type WidgetState = 'robot' | 'open' | 'minimized';

export default function AiShoppingAssistant() {
  const [state, setState] = useState<WidgetState>('robot');

  const openWidget = useCallback(() => setState('open'), []);
  const minimizeWidget = useCallback(() => setState('minimized'), []);
  const closeWidget = useCallback(() => setState('robot'), []);

  return (
    // Fixed container: bottom-right corner, above all page content
    <div
      className="fixed bottom-6 right-6 z-[1000] flex flex-col items-end gap-3 pointer-events-none"
      aria-live="polite"
    >
      {/* Chat widget — rendered only when open or minimized */}
      {(state === 'open') && (
        <div className="pointer-events-auto">
          <ChatWidget
            visible={state === 'open'}
            onMinimize={minimizeWidget}
            onClose={closeWidget}
          />
        </div>
      )}

      {/* Floating robot — shown when widget is closed OR minimized */}
      <div className="pointer-events-auto">
        {state !== 'open' ? (
          <div
            onClick={openWidget}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openWidget();
              }
            }}
            className="ai-robot-float flex flex-col items-center gap-1.5 cursor-pointer group focus:outline-none"
            aria-label="Open AI Shopping Assistant"
          >
            {/* AI Assistant floating text badge above the logo by default */}
            <div className="bg-gradient-to-r from-blue-600 via-indigo-600 to-blue-600 text-white text-[11px] font-semibold px-3 py-1 rounded-full shadow-lg shadow-indigo-500/25 border border-white/30 tracking-wide select-none group-hover:scale-105 group-hover:shadow-indigo-500/40 transition-all duration-200">
              AI Assistant
            </div>
            <FloatingRobot onClick={openWidget} />
          </div>
        ) : null}
      </div>
    </div>
  );
}
