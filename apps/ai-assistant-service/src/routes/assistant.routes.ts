import { Router } from "express";
import { authenticate } from "../middlewares/auth.middleware.js";
import { chatRateLimiter } from "../middlewares/rate-limit.js";
import { assistantController } from "../controllers/assistant.controller.js";

const router = Router();

/**
 * POST /api/assistant/chat
 * Unified conversational endpoint (Phase 1 Support + Phase 2 Discovery & Comparison)
 */
router.post(
  "/chat",
  authenticate,
  chatRateLimiter,
  assistantController.chat
);

/**
 * POST /api/assistant/discover
 * Structured product discovery & ranking endpoint
 */
router.post(
  "/discover",
  authenticate,
  chatRateLimiter,
  assistantController.discover
);

/**
 * POST /api/assistant/compare
 * Structured product comparison endpoint
 */
router.post(
  "/compare",
  authenticate,
  chatRateLimiter,
  assistantController.compare
);

export default router;
