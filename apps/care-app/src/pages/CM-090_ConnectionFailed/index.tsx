import type { RecipientOfflineCacheItem } from "@ai-care/contracts";
import { Alert, Button, ButtonLink } from "@ai-care/ui";
import { useEffect, useRef, useState } from "react";
import { useServices, useSession } from "../../session/SessionProvider.js";

/** 전화 걸기 주소에는 숫자와 맨 앞의 `+`만 남깁니다. 저장된 값이 어떤 모양이든 다른 주소로 새지 않게 합니다. */
export function telHref(phone: string): string | null {
  const digits = phone.replace(/[^0-9+]/g, "");
  return /^\+?[0-9]{3,}$/.test(digits) ? `tel:${digits}` : null;
}

/**
 * CM-090 연결 실패(긴급 형태, 명세 F-OPS-07 "연결 실패 화면"·05장). 긴급 알림을 눌러 들어왔는데 API 서버에 닿지 못할 때 보입니다.
 * 알림의 `recipientId`로 담당자 폰에 저장한 목록(`offlineList`)에서 이름과 전화 걸기를 보여 주고, 조치 버튼은 서버가 돌아올 때까지 막습니다.
 * 저장 목록에 없으면(보호자 등) 이름 없이 "응급 시 직접 119에 신고하세요"만 보입니다.
 */
export function ConnectionFailed({ recipientId, incidentId }: { recipientId: string; incidentId?: string }) {
  const { offlineList, offlineViewLogs } = useServices();
  const { retry } = useSession();
  // `undefined`는 찾는 중, `null`은 목록에 없음입니다.
  const [recipient, setRecipient] = useState<RecipientOfflineCacheItem | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    const find = offlineList ? offlineList.find(recipientId).catch(() => null) : Promise.resolve(null);
    void find.then((found) => {
      if (!cancelled) setRecipient(found);
    });
    return () => {
      cancelled = true;
    };
  }, [offlineList, recipientId]);

  const tel = recipient?.phone ? telHref(recipient.phone) : null;

  // 서버 없이 전화번호를 본 기록을 폰에 남깁니다. 연결되면 올립니다(F-OPS-07, `OfflineListSync`). 화면을 다시 그려도 한 번만 남깁니다.
  const recorded = useRef(false);
  const shownPhone = tel !== null && recipient ? recipient.id : null;
  useEffect(() => {
    if (!shownPhone || !incidentId || !offlineViewLogs || recorded.current) return;
    recorded.current = true;
    const entry = { incidentId, recipientId: shownPhone };
    // 저장소 쓰기가 한 번 실패하면 한 번 더 시도합니다. 그래도 안 되면 화면은 그대로 보이고 다음에 열 때 남깁니다.
    void offlineViewLogs.add(entry).catch(() =>
      offlineViewLogs.add(entry).catch(() => {
        recorded.current = false;
      }),
    );
  }, [shownPhone, incidentId, offlineViewLogs]);
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-page p-4 text-fg">
      <h1 className="text-big font-bold text-fg-strong">돌봄노트</h1>
      <Alert tone="danger">서버에 연결할 수 없습니다. 긴급 알림이 왔습니다.</Alert>
      {recipient ? (
        <section aria-label="알림이 온 대상자" className="flex w-full max-w-sm flex-col gap-2 text-center">
          <p className="text-big font-bold text-fg-strong">{recipient.name}</p>
          <p>{recipient.recipientCode}</p>
          {tel ? (
            <ButtonLink href={tel} block>
              전화 걸기
            </ButtonLink>
          ) : (
            <p>저장된 전화번호가 없습니다.</p>
          )}
        </section>
      ) : recipient === null ? (
        <p className="text-center">응급 시 직접 119에 신고하세요.</p>
      ) : null}
      <div className="flex w-full max-w-sm flex-col gap-2">
        <Button disabled block>
          조치하기
        </Button>
        <p className="text-center">서버가 돌아올 때까지 조치할 수 없습니다.</p>
        <Button variant="secondary" onClick={retry} block>
          다시 시도
        </Button>
      </div>
    </main>
  );
}
