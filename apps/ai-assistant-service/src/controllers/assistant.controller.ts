import { Request, Response, NextFunction } from "express";
import {
  processChat,
  processCompare,
  processDiscover,
} from "../services/assistant.service.js";
import { chatRequestSchema, chatResponseSchema } from "../schemas/chat.schema.js";
import {
  compareRequestSchema,
  compareResponseSchema,
  discoverRequestSchema,
  discoverResponseSchema,
} from "../schemas/product-discovery.schema.js";
import { BadRequestError, UnauthorizedError } from "@packages/errors";
import { logger } from "@packages/logger";

export const assistantController = {
  async chat(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        throw new UnauthorizedError("User not authenticated");
      }

      const parsed = chatRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new BadRequestError(
          parsed.error.errors.map((e) => e.message).join("; ")
        );
      }

      const { message, sessionId, actionId } = parsed.data;
      logger.info(
        `[ai-assistant] chat userId=${userId} sessionId=${sessionId ?? "new"}${actionId ? ` actionId=${actionId}` : ""}`
      );

      const result = await processChat({ userId, message, sessionId, actionId });
      const validatedOutput = chatResponseSchema.parse(result);

      res.status(200).json({
        success: true,
        data: validatedOutput,
      });
    } catch (err) {
      next(err);
    }
  },

  async discover(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        throw new UnauthorizedError("User not authenticated");
      }

      const parsed = discoverRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new BadRequestError(
          parsed.error.errors.map((e) => e.message).join("; ")
        );
      }

      const { query, sessionId } = parsed.data;
      logger.info(
        `[ai-assistant] discover userId=${userId} sessionId=${sessionId ?? "new"}`
      );

      const result = await processDiscover({ userId, query, sessionId });
      const validatedOutput = discoverResponseSchema.parse(result);

      res.status(200).json({
        success: true,
        data: validatedOutput,
      });
    } catch (err) {
      next(err);
    }
  },

  async compare(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        throw new UnauthorizedError("User not authenticated");
      }

      const parsed = compareRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new BadRequestError(
          parsed.error.errors.map((e) => e.message).join("; ")
        );
      }

      logger.info(
        `[ai-assistant] compare userId=${userId} sessionId=${parsed.data.sessionId ?? "new"}`
      );

      const result = await processCompare({
        userId,
        ...parsed.data,
      });
      const validatedOutput = compareResponseSchema.parse(result);

      res.status(200).json({
        success: true,
        data: validatedOutput,
      });
    } catch (err) {
      next(err);
    }
  },
};
