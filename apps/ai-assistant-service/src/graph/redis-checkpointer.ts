import {
  MemorySaver,
  type Checkpoint,
  type CheckpointMetadata,
  type CheckpointTuple,
} from "@langchain/langgraph";
import type { RunnableConfig } from "@langchain/core/runnables";
import { logger } from "@packages/logger";

const CHECKPOINT_PREFIX = "ai-lg-checkpoint:";
const CHECKPOINT_TTL_SECONDS = 60 * 30; // 30 minutes

interface SerializedStorage {
  storage: Record<
    string,
    Record<string, [string, string, string | undefined]>
  >;
  writes: Record<
    string,
    Record<string, [string, string, string, string?]>
  >;
}

function encodeUint8(arr: Uint8Array): string {
  return Buffer.from(arr).toString("base64");
}

function decodeUint8(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

async function getRedisClient() {
  const mod = await import("@packages/redis");
  return mod.redisClient;
}

/**
 * Redis-backed LangGraph checkpoint saver extending MemorySaver.
 * Persists per-thread LangGraph checkpoints and pending writes in Redis
 * (keyed by thread_id, TTL 30 minutes) with safe in-memory fallback.
 */
export class RedisCheckpointSaver extends MemorySaver {
  private loadedThreads = new Set<string>();

  private async hydrateThread(threadId: string | undefined): Promise<void> {
    if (!threadId || this.loadedThreads.has(threadId)) return;

    try {
      const client = await getRedisClient();
      const raw = await client.get(`${CHECKPOINT_PREFIX}${threadId}`);
      this.loadedThreads.add(threadId);
      if (!raw) return;

      const parsed: SerializedStorage = JSON.parse(raw);
      const threadStorage: Record<
        string,
        Record<string, [Uint8Array, Uint8Array, string | undefined]>
      > = Object.create(null);

      for (const [ns, checkpoints] of Object.entries(parsed.storage ?? {})) {
        threadStorage[ns] = Object.create(null);
        for (const [cpId, [cpB64, metaB64, parentId]] of Object.entries(
          checkpoints
        )) {
          threadStorage[ns][cpId] = [
            decodeUint8(cpB64),
            decodeUint8(metaB64),
            parentId ?? undefined,
          ];
        }
      }
      this.storage[threadId] = threadStorage;

      for (const [writeKey, writeEntries] of Object.entries(
        parsed.writes ?? {}
      )) {
        this.writes[writeKey] = Object.create(null);
        for (const [entryKey, [taskId, channel, valB64, taskPath]] of Object.entries(
          writeEntries
        )) {
          this.writes[writeKey][entryKey] = [
            taskId,
            channel,
            decodeUint8(valB64),
            taskPath ?? undefined,
          ];
        }
      }
    } catch (err) {
      logger.error(
        `[ai-assistant] RedisCheckpointSaver hydrate error: ${String(err)}`
      );
    }
  }

  private async persistThread(threadId: string | undefined): Promise<void> {
    if (!threadId) return;
    try {
      const client = await getRedisClient();
      const threadStorage = this.storage[threadId] ?? {};
      const serialized: SerializedStorage = { storage: {}, writes: {} };

      for (const [ns, checkpoints] of Object.entries(threadStorage)) {
        serialized.storage[ns] = {};
        for (const [cpId, [cpBytes, metaBytes, parentId]] of Object.entries(
          checkpoints
        )) {
          serialized.storage[ns][cpId] = [
            encodeUint8(cpBytes),
            encodeUint8(metaBytes),
            parentId,
          ];
        }
      }

      for (const [writeKey, writeEntries] of Object.entries(this.writes)) {
        try {
          const [wThreadId] = JSON.parse(writeKey);
          if (wThreadId !== threadId) continue;
          serialized.writes[writeKey] = {};
          for (const [entryKey, [taskId, channel, valBytes, taskPath]] of Object.entries(
            writeEntries
          )) {
            serialized.writes[writeKey][entryKey] = [
              taskId,
              channel,
              encodeUint8(valBytes),
              taskPath,
            ];
          }
        } catch {
          // ignore malformed key
        }
      }

      await client.setex(
        `${CHECKPOINT_PREFIX}${threadId}`,
        CHECKPOINT_TTL_SECONDS,
        JSON.stringify(serialized)
      );
    } catch (err) {
      logger.error(
        `[ai-assistant] RedisCheckpointSaver persist error: ${String(err)}`
      );
    }
  }

  override async getTuple(
    config: RunnableConfig
  ): Promise<CheckpointTuple | undefined> {
    const threadId = config.configurable?.thread_id as string | undefined;
    await this.hydrateThread(threadId);
    return super.getTuple(config);
  }

  override async *list(
    config: RunnableConfig,
    options?: Parameters<MemorySaver["list"]>[1]
  ): AsyncGenerator<CheckpointTuple> {
    const threadId = config.configurable?.thread_id as string | undefined;
    await this.hydrateThread(threadId);
    yield* super.list(config, options);
  }

  override async getDeltaChannelHistory(
    options: Parameters<MemorySaver["getDeltaChannelHistory"]>[0]
  ) {
    const threadId = options.config.configurable?.thread_id as
      | string
      | undefined;
    await this.hydrateThread(threadId);
    return super.getDeltaChannelHistory(options);
  }

  override async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata
  ): Promise<RunnableConfig> {
    const threadId = config.configurable?.thread_id as string | undefined;
    await this.hydrateThread(threadId);
    const nextConfig = await super.put(config, checkpoint, metadata);
    await this.persistThread(threadId);
    return nextConfig;
  }

  override async putWrites(
    config: RunnableConfig,
    writes: any[],
    taskId: string,
    taskPath?: string
  ): Promise<void> {
    const threadId = config.configurable?.thread_id as string | undefined;
    await this.hydrateThread(threadId);
    await super.putWrites(config, writes, taskId, taskPath);
    await this.persistThread(threadId);
  }

  override async deleteThread(threadId: string): Promise<void> {
    await super.deleteThread(threadId);
    this.loadedThreads.delete(threadId);
    try {
      const client = await getRedisClient();
      await client.del(`${CHECKPOINT_PREFIX}${threadId}`);
    } catch {
      // non-fatal
    }
  }
}
