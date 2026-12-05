import type { Request, Response, NextFunction } from "express";
import { ZodError } from "zod";
import { AppError } from "@packages/errors";
import { logger } from "@packages/logger";

export const errorHandler = (
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction
): void => {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      success: false,
      message: err.message,
    });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      success: false,
      message: err.errors.map((e) => e.message).join("; "),
    });
    return;
  }

  if (err instanceof SyntaxError && (err as any).type === "entity.parse.failed") {
    res.status(400).json({
      success: false,
      message: "Invalid JSON request body.",
    });
    return;
  }

  logger.error(`[ai-assistant] Unhandled error: ${err.message}`);

  const isTimeout = err.message.toLowerCase().includes("timed out");
  res.status(isTimeout ? 504 : 500).json({
    success: false,
    message: isTimeout
      ? "The AI assistant took too long to respond. Please try again."
      : "Something went wrong. Please try again later.",
  });
};
