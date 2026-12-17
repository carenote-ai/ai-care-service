import type { SecureStorage } from "./secureStorage.js";

// 안부확인 입력 임시 저장(명세 04 F-VLOG-06, 이슈 #186). 입력 중인 칸 값을 기기 암호화 저장소(Android Keystore 키, `CareSecureStorage`)에 둡니다.
// 웹뷰 저장소(`localStorage`·`IndexedDB`)에는 두지 않습니다(#308 보안 답 B 25·SR-37). PC 브라우저는 저장소가 없어 임시 저장을 하지 않습니다.
// 서버 저장에 성공하면 지우고, `retention.draft_hour`시간이 지나거나 로그아웃하면 지웁니다. 보관 기간과 범위는 `보안 확인 전`입니다(부록 B 25번).
// 한 번에 하나만 둡니다. 다른 기록을 쓰기 시작하면 그 기록의 임시 저장으로 바뀝니다.

const KEY = "visitLogDraft";
const HOUR_MS = 60 * 60 * 1000;

export interface VisitLogDraftEntry {
  /** 쓴 사람(`me.id`). 같은 폰에 다른 사람이 로그인하면 보이지 않고 지웁니다. */
  userId: string;
  /** 고치던 기록. 새 기록이면 `null`입니다. */
  visitLogId: string | null;
  recipientId: string | null;
  /** 폼의 칸 값(`VisitLogDraft`) */
  fields: Record<string, unknown>;
}

export interface StoredVisitLogDraft extends VisitLogDraftEntry {
  /** 이 임시 저장을 처음 만든 시각(ms). 같은 기록을 이어 써도 바뀌지 않고, 지우는 기한의 기준입니다. */
  createdAt: number;
}

function parseStored(raw: string): StoredVisitLogDraft | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { createdAt, userId, visitLogId, recipientId, fields } = value as Record<string, unknown>;
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt) || typeof userId !== "string") return null;
  if (visitLogId !== null && typeof visitLogId !== "string") return null;
  if (recipientId !== null && typeof recipientId !== "string") return null;
  if (typeof fields !== "object" || fields === null || Array.isArray(fields)) return null;
  return { createdAt, userId, visitLogId, recipientId, fields: fields as Record<string, unknown> };
}

export interface VisitLogDraftStore {
  /** 입력 중인 값을 둡니다. 같은 사람이 같은 기록을 이어 쓰면 처음 만든 시각을 그대로 둡니다. */
  save(entry: VisitLogDraftEntry): Promise<void>;
  /** 이 사람의 임시 저장. 없거나 기한이 지났거나 다른 사람의 것이면 `null`입니다(기한이 지난 것과 다른 사람의 것은 이때 지웁니다). */
  load(userId: string): Promise<StoredVisitLogDraft | null>;
  /** 기한 안의 임시 저장이 있는지. 로그인 전 연결 실패 화면(`CM-090`)이 내용 없이 안내만 하려고 씁니다. */
  exists(): Promise<boolean>;
  clear(): Promise<void>;
  /** 기한이 지났으면 지웁니다. 앱을 켤 때 부릅니다. */
  purgeIfExpired(): Promise<void>;
}

export interface VisitLogDraftStoreOptions {
  storage: SecureStorage;
  /** `retention.draft_hour`. 코드에 숫자를 두지 않고 빌드 때 설정 파일에서 받습니다. */
  retentionHour: number;
  /** 시험이 시각을 정합니다. 기본은 기기 시각입니다. */
  now?: () => number;
}

export function createVisitLogDraftStore({ storage, retentionHour, now = Date.now }: VisitLogDraftStoreOptions): VisitLogDraftStore {
  const retentionMs = retentionHour * HOUR_MS;
  const remove = () => storage.remove(KEY).catch(() => undefined);

  /** 기한 안의 저장 값. 못 읽거나 기한이 지났으면 지우고 `null`입니다. */
  async function read(): Promise<StoredVisitLogDraft | null> {
    let raw: string | null;
    try {
      raw = await storage.get(KEY);
    } catch {
      return null;
    }
    if (raw === null) return null;
    const parsed = parseStored(raw);
    const age = parsed ? now() - parsed.createdAt : 0;
    // 못 읽는 값, 기한이 지난 값, 기기 시각이 만든 시각보다 앞서 있어(음수) 나이를 믿을 수 없는 값은 지웁니다.
    if (!parsed || age >= retentionMs || age < 0) {
      await remove();
      return null;
    }
    return parsed;
  }

  return {
    async save(entry) {
      const previous = await read();
      const same = previous !== null && previous.userId === entry.userId && previous.visitLogId === entry.visitLogId;
      const stored: StoredVisitLogDraft = { ...entry, createdAt: same ? previous.createdAt : now() };
      await storage.set(KEY, JSON.stringify(stored));
    },
    async load(userId) {
      const stored = await read();
      if (!stored) return null;
      if (stored.userId !== userId) {
        await remove();
        return null;
      }
      return stored;
    },
    async exists() {
      return (await read()) !== null;
    },
    clear: () => storage.remove(KEY),
    async purgeIfExpired() {
      await read();
    },
  };
}
