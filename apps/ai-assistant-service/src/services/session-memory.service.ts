import { randomUUID } from "crypto";
import { logger } from "@packages/logger";
import type { ChatSession } from "../types/assistant.types.js";

const SESSION_TTL = 60 * 30; // 30 minutes
const SESSION_PREFIX = "ai-session:";

async function getRedisClient() {
  const mod = await import("@packages/redis");
  return mod.redisClient;
}

export function createNewSession(userId: string): ChatSession {
  return {
    sessionId: randomUUID(),
    userId,
    history: [],
    pendingConfirmation: null,
    processedActionKeys: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

/**
 * Load a Redis-backed conversation session, strictly isolating by userId.
 * Clears expired pendingConfirmation automatically.
 */
export async function loadSession(
  sessionId: string,
  userId: string
): Promise<ChatSession> {
  try {
    const client = await getRedisClient();
    const raw = await client.get(`${SESSION_PREFIX}${sessionId}`);
    if (raw) {
      const session: ChatSession = JSON.parse(raw);
      if (session.userId !== userId) {
        logger.info(
          `Session ${sessionId} userId mismatch — creating new session`
        );
        return createNewSession(userId);
      }
      if (
        session.pendingConfirmation &&
        Date.now() > session.pendingConfirmation.expiresAt
      ) {
        session.pendingConfirmation = null;
      }
      return session;
    }
  } catch (err) {
    logger.error(`Redis load session error: ${String(err)}`);
  }
  return createNewSession(userId);
}

/**
 * Persist conversation memory, discovery context, cart context, and
 * pending workflow confirmations in Redis with sliding 30m TTL.
 */
export async function saveSession(session: ChatSession): Promise<void> {
  try {
    const client = await getRedisClient();
    session.updatedAt = Date.now();
    // Cap history and processedActionKeys to bound Redis payload size
    if (session.history.length > 40) {
      session.history = session.history.slice(-40);
    }
    if (session.processedActionKeys && session.processedActionKeys.length > 30) {
      session.processedActionKeys = session.processedActionKeys.slice(-30);
    }

    await client.setex(
      `${SESSION_PREFIX}${session.sessionId}`,
      SESSION_TTL,
      JSON.stringify(session)
    );
  } catch (err) {
    logger.error(`Redis save session error: ${String(err)}`);
  }
}
