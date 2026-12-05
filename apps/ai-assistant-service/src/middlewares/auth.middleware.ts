import { Request, Response, NextFunction } from "express";
import { verifyToken } from "@packages/jwt";
import { UnauthorizedError } from "@packages/errors";

/**
 * Enforces JWT authentication on every assistant request.
 * Even when proxied through the API Gateway (which injects x-user-id and
 * x-user-role after validating the Bearer token), this service always verifies
 * the JWT signature independently and confirms any forwarded x-user-id matches
 * the token subject so direct requests cannot spoof x-user-id headers.
 */
export const authenticate = (
  req: Request,
  _res: Response,
  next: NextFunction
): void => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    throw new UnauthorizedError("Authentication token is missing or invalid");
  }

  const token = authHeader.slice("Bearer ".length).trim();
  if (!token) {
    throw new UnauthorizedError("Authentication token is missing or invalid");
  }

  let payload;
  try {
    payload = verifyToken(token);
  } catch {
    throw new UnauthorizedError("Invalid or expired token");
  }

  if (!payload?.userId) {
    throw new UnauthorizedError("Invalid authentication payload");
  }

  // If the API Gateway forwarded x-user-id, ensure it matches the verified JWT
  const gatewayUserId = (req.headers["x-user-id"] as string | undefined)?.trim();
  if (gatewayUserId && gatewayUserId !== String(payload.userId)) {
    throw new UnauthorizedError("User identity mismatch");
  }

  req.user = {
    userId: String(payload.userId),
    role: String(payload.role || "USER"),
  };

  next();
};
