import { useCallback, useEffect, useRef, useState } from "react";
import type { StoredVisitLogDraft, VisitLogDraftStore } from "../../offline/visitLogDraft.js";

// 안부확인 입력 임시 저장(명세 04 F-VLOG-06, #186). 폼이 열리면 이 사람·이 기록의 임시 저장을 찾아 "이어 쓰기"를 묻고,
// 그 뒤로 칸을 바꿀 때마다 기기 암호화 저장소에 씁니다. 서버 저장에 성공하면(`finish`) 지우고 더 쓰지 않습니다.

export type DraftOffer = Pick<StoredVisitLogDraft, "recipientId" | "fields" | "createdAt">;

export interface DraftAutosave {
  /** 이어 쓸 수 있는 임시 저장. 고르기 전까지만 있습니다. */
  offer: DraftOffer | null;
  /** "이어 쓰기": 임시 저장을 돌려주고 그 뒤로 이어서 저장합니다. */
  accept(): DraftOffer | null;
  /** "지우고 새로 쓰기": 임시 저장을 지우고 그 뒤로 새로 저장합니다. */
  discard(): void;
  /**
   * 지금 칸 값을 저장합니다. 이어 쓰기를 묻는 중이면 앞 임시 저장을 지우고 새로 저장합니다(지우고 새로 쓰기와 같음).
   * 임시 저장을 찾는 중(암호화 저장소를 한 번 읽는 동안)이거나 저장을 마친 뒤에는 쓰지 않습니다.
   */
  record(fields: Record<string, unknown>, recipientId: string | null): void;
  /** 서버 저장에 성공했을 때: 임시 저장을 지우고 더 쓰지 않습니다. */
  finish(): void;
}

interface Options {
  /** 없으면(PC 브라우저, 시험) 아무것도 하지 않습니다. */
  store: VisitLogDraftStore | null;
  userId: string | null;
  /** 고치는 기록. 새 기록이면 `null`입니다. */
  visitLogId: string | null;
  /** 추출 결과 확인(`CW-031`)처럼 서버에 이미 확인 전 기록이 있는 폼은 끕니다. */
  enabled: boolean;
}

export function useDraftAutosave({ store, userId, visitLogId, enabled }: Options): DraftAutosave {
  const active = enabled && store !== null && userId !== null;
  // `checking`: 임시 저장을 찾는 중, `offer`: 이어 쓰기를 묻는 중, `ready`: 칸을 바꾸면 저장, `done`: 저장을 마쳐 더 쓰지 않음
  const [phase, setPhase] = useState<"checking" | "offer" | "ready" | "done">("checking");
  const [offer, setOffer] = useState<DraftOffer | null>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  // 쓰기와 지우기를 차례로 합니다. 늦게 끝난 쓰기가 지운 임시 저장을 되살리지 않게 합니다.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const enqueue = useCallback((task: () => Promise<unknown>) => {
    queue.current = queue.current.then(task).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void store
      .load(userId)
      .catch(() => null)
      .then((found) => {
        if (cancelled || phaseRef.current !== "checking") return;
        if (found && found.visitLogId === visitLogId) {
          setOffer({ recipientId: found.recipientId, fields: found.fields, createdAt: found.createdAt });
          setPhase("offer");
        } else {
          setPhase("ready");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [active, store, userId, visitLogId]);

  return {
    offer: active && phase === "offer" ? offer : null,
    accept() {
      if (phaseRef.current !== "offer") return null;
      setPhase("ready");
      return offer;
    },
    discard() {
      if (!active || phaseRef.current !== "offer") return;
      setPhase("ready");
      setOffer(null);
      enqueue(() => store.clear());
    },
    record(fields, recipientId) {
      if (!active) return;
      if (phaseRef.current === "offer") {
        // 안내를 고르지 않고 칸을 바꾸면 "지우고 새로 쓰기"로 봅니다. 앞 임시 저장을 지우고 새로 쓴 내용을 저장합니다(검토 지적, PR #891).
        // 지운 뒤 저장하므로 지우는 기한도 지금부터 새로 잽니다.
        phaseRef.current = "ready";
        setPhase("ready");
        setOffer(null);
        enqueue(() => store.clear());
      } else if (phaseRef.current !== "ready") {
        return;
      }
      enqueue(() => store.save({ userId, visitLogId, recipientId, fields }));
    },
    finish() {
      if (!active || phaseRef.current === "done") return;
      phaseRef.current = "done";
      setPhase("done");
      enqueue(() => store.clear());
    },
  };
}
