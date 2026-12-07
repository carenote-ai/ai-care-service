import { Redis } from "ioredis";
import type { Logger } from "../logger.js";

// 실시간 기능이 쓰는 Redis 접근 (명세 03 F-DET-07, 06장 5, 이슈 #101). 인프라 이름 `REDIS_URL`(Valkey)을 씁니다.
// 코드는 이 인터페이스만 보고, 시험은 메모리 가짜(`createMemoryRedisHub`)로, 실제 서버는 `createIoRedis`로 만듭니다.

export interface RedisLike {
  get(key: string): Promise<string | null>;
  /** `exSec`가 있으면 그 초 뒤에 사라집니다. */
  set(key: string, value: string, options?: { exSec?: number }): Promise<void>;
  del(key: string): Promise<void>;
  hset(key: string, field: string, value: string): Promise<void>;
  hget(key: string, field: string): Promise<string | null>;
  hdel(key: string, field: string): Promise<void>;
  /** 해시 필드의 수를 한 번에(원자적으로) `by`만큼 올리고 올린 뒤 값을 돌려줍니다. */
  hincrby(key: string, field: string, by: number): Promise<number>;
  hgetall(key: string): Promise<Record<string, string>>;
  /** 키가 있으면 남은 시간을 `sec`초로 다시 잡습니다. */
  expire(key: string, sec: number): Promise<void>;
  publish(channel: string, message: string): Promise<void>;
  /** 이 채널의 메시지를 받습니다. 돌려주는 함수가 구독을 끝냅니다. */
  subscribe(channel: string, handler: (message: string) => void): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

// ── 메모리 가짜 ───────────────────────────────────────────────────────────

interface Entry {
  value: string | Map<string, string>;
  expiresAtMs: number | null;
}

/**
 * 프로세스 안 메모리 Redis. 같은 허브에서 만든 클라이언트들은 같은 저장소와 같은 pub/sub을 씁니다(서버 여러 대 흉내).
 * 시계를 넘겨 받아 TTL을 시험에서 앞당길 수 있습니다. 메시지는 실제 Redis처럼 비동기(다음 마이크로태스크)로 전달됩니다.
 */
export interface MemoryRedisHub {
  client(): RedisLike;
  /** 시험용: 키의 남은 시간(초). 없거나 영구면 null */
  ttlSec(key: string): number | null;
  /** 시험용: 지금 살아 있는 키 */
  has(key: string): boolean;
}

export function createMemoryRedisHub(options: { now?: () => number } = {}): MemoryRedisHub {
  const now = options.now ?? (() => Date.now());
  const store = new Map<string, Entry>();
  const channels = new Map<string, Set<(message: string) => void>>();

  const live = (key: string): Entry | undefined => {
    const entry = store.get(key);
    if (entry && entry.expiresAtMs !== null && entry.expiresAtMs <= now()) {
      store.delete(key);
      return undefined;
    }
    return entry;
  };

  return {
    client() {
      const mine = new Set<() => Promise<void>>();
      return {
        async get(key) {
          const entry = live(key);
          return typeof entry?.value === "string" ? entry.value : null;
        },
        async set(key, value, opts) {
          store.set(key, { value, expiresAtMs: opts?.exSec ? now() + opts.exSec * 1000 : null });
        },
        async del(key) {
          store.delete(key);
        },
        async hset(key, field, value) {
          let entry = live(key);
          if (!entry || typeof entry.value === "string") {
            entry = { value: new Map(), expiresAtMs: null };
            store.set(key, entry);
          }
          (entry.value as Map<string, string>).set(field, value);
        },
        async hget(key, field) {
          const entry = live(key);
          return entry && typeof entry.value !== "string" ? (entry.value.get(field) ?? null) : null;
        },
        async hdel(key, field) {
          const entry = live(key);
          if (entry && typeof entry.value !== "string") {
            entry.value.delete(field);
          }
        },
        async hincrby(key, field, by) {
          let entry = live(key);
          if (!entry || typeof entry.value === "string") {
            entry = { value: new Map(), expiresAtMs: null };
            store.set(key, entry);
          }
          const map = entry.value as Map<string, string>;
          const next = Number(map.get(field) ?? "0") + by;
          map.set(field, String(next));
          return next;
        },
        async hgetall(key) {
          const entry = live(key);
          return entry && typeof entry.value !== "string" ? Object.fromEntries(entry.value) : {};
        },
        async expire(key, sec) {
          const entry = live(key);
          if (entry) {
            entry.expiresAtMs = now() + sec * 1000;
          }
        },
        async publish(channel, message) {
          for (const handler of [...(channels.get(channel) ?? [])]) {
            queueMicrotask(() => handler(message));
          }
        },
        async subscribe(channel, handler) {
          const set = channels.get(channel) ?? new Set();
          channels.set(channel, set);
          set.add(handler);
          const stop = async () => {
            set.delete(handler);
            mine.delete(stop);
          };
          mine.add(stop);
          return stop;
        },
        async close() {
          for (const stop of [...mine]) {
            await stop();
          }
        },
      };
    },
    ttlSec(key) {
      const entry = live(key);
      return entry?.expiresAtMs != null ? Math.ceil((entry.expiresAtMs - now()) / 1000) : null;
    },
    has: (key) => live(key) !== undefined,
  };
}

// ── 실제 Redis (ioredis) ──────────────────────────────────────────────────

/**
 * `REDIS_URL`로 붙는 실제 클라이언트. 구독은 명령 연결과 따로 연결을 하나 더 씁니다(Redis 규칙).
 * 주소에 비밀번호가 들어 있으므로 로그에는 오류의 종류만 남깁니다.
 */
export function createIoRedis(url: string, options: { logger: Logger }): RedisLike {
  const { logger } = options;
  const command = new Redis(url, { maxRetriesPerRequest: 2 });
  command.on("error", (error: Error) => logger.warn("Redis 연결 오류", { reason: error.name }));
  let subscriber: Redis | null = null;
  const handlers = new Map<string, Set<(message: string) => void>>();

  const ensureSubscriber = (): Redis => {
    if (!subscriber) {
      subscriber = new Redis(url, { maxRetriesPerRequest: null });
      subscriber.on("error", (error: Error) => logger.warn("Redis 구독 연결 오류", { reason: error.name }));
      subscriber.on("message", (channel: string, message: string) => {
        for (const handler of [...(handlers.get(channel) ?? [])]) {
          handler(message);
        }
      });
    }
    return subscriber;
  };

  return {
    get: (key) => command.get(key),
    async set(key, value, opts) {
      if (opts?.exSec) {
        await command.set(key, value, "EX", opts.exSec);
      } else {
        await command.set(key, value);
      }
    },
    async del(key) {
      await command.del(key);
    },
    async hset(key, field, value) {
      await command.hset(key, field, value);
    },
    hget: (key, field) => command.hget(key, field),
    async hdel(key, field) {
      await command.hdel(key, field);
    },
    hincrby: (key, field, by) => command.hincrby(key, field, by),
    hgetall: (key) => command.hgetall(key),
    async expire(key, sec) {
      await command.expire(key, sec);
    },
    async publish(channel, message) {
      await command.publish(channel, message);
    },
    async subscribe(channel, handler) {
      const set = handlers.get(channel) ?? new Set();
      handlers.set(channel, set);
      set.add(handler);
      if (set.size === 1) {
        await ensureSubscriber().subscribe(channel);
      }
      return async () => {
        set.delete(handler);
        if (set.size === 0) {
          handlers.delete(channel);
          await subscriber?.unsubscribe(channel);
        }
      };
    },
    async close() {
      subscriber?.disconnect();
      command.disconnect();
    },
  };
}
