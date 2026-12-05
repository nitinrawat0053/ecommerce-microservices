import rateLimit from "express-rate-limit";
import { TooManyRequestsError } from "@packages/errors";

/**
 * Per-user rate limiter: 20 chat messages per minute.
 * Runs after `authenticate`, so `req.user.userId` is always populated from the verified JWT.
 */
export const chatRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 20,
  keyGenerator: (req) => req.user?.userId || req.ip || "anonymous",
  validate: {
    trustProxy: false,
    xForwardedForHeader: false,
  },
  handler: (_req, _res, next) => {
    next(
      new TooManyRequestsError(
        "You are sending messages too quickly. Please wait a moment.",
        60
      )
    );
  },
  standardHeaders: true,
  legacyHeaders: false,
});
