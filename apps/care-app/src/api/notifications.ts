import { NotificationInboxItem as NotificationInboxItemSchema, type NotificationChannel, type NotificationInboxItem } from "@ai-care/contracts";
import { NetworkError, type Http } from "./client.js";

export type { NotificationInboxItem };

export interface NotificationInboxPage {
  items: NotificationInboxItem[];
  nextCursor: string | null;
}

export interface NotificationInboxQueryInput {
  /** 긴급·일반 탭. 없으면 전체 */
  channel?: NotificationChannel;
  cursor?: string;
  limit?: number;
}

/** `GET /notifications` (내 알림함, 커서 방식, 최신순). 다음 쪽은 응답 `meta.nextCursor`를 `cursor`로 보냅니다. */
export async function listNotifications(http: Http, query: NotificationInboxQueryInput = {}): Promise<NotificationInboxPage> {
  const params = new URLSearchParams();
  if (query.channel) params.set("channel", query.channel);
  if (query.cursor) params.set("cursor", query.cursor);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  const text = params.toString();
  const page = await http.requestPage<unknown>("GET", `/notifications${text ? `?${text}` : ""}`);
  if (!Array.isArray(page.data)) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return {
    items: page.data.map((row) => {
      const parsed = NotificationInboxItemSchema.safeParse(row);
      if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
      return parsed.data;
    }),
    nextCursor: page.meta.nextCursor ?? null,
  };
}
