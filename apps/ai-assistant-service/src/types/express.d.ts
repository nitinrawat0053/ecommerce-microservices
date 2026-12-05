import { JwtPayload } from "@packages/jwt";

// Augment Express Request to include the authenticated user payload
declare global {
  namespace Express {
    interface Request {
      user?: JwtPayload;
    }
  }
}
