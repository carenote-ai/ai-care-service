import type { SelfCheckReply } from "@ai-care/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "../../api/client.js";
import type { RecipientPhoneSession } from "../../recipientPhone/phoneSession.js";
import { replySelfCheck } from "./api.js";
import { POLL_MS } from "./useHelpFlow.js";

// 본인 확인 "넘어지셨나요?" (명세 03 F-INC-12, 05장 `RC-020`, 이슈 #171).
// `SELF_CHECK` 푸시를 받거나 앱을 열었을 때 `GET /recipient-devices/me`의 `selfCheck`가 있으면 화면 전체를 덮습니다.
// 답이 없어도 체인은 그대로 갑니다(서버가 정함). 사건이 끝나면(`selfCheck`가 `null`) 화면을 닫습니다.

/** 답한 뒤 "담당자에게 알렸습니다"를 최소한 이만큼은 보여 줍니다(ms). 괜찮아요는 사건이 바로 끝나 화면이 곧바로 닫히기 때문입니다. */
export const ANSWERED_SHOW_MS = 3000;

export interface SelfCheck {
  /** 화면을 덮고 있는 본인 확인의 사건. 없으면 화면이 없습니다. */
  incidentId: string | null;
  answered: boolean;
  /** 답을 서버에 보내지 못해 다시 눌러야 함 */
  replyFailed: boolean;
  /** `SELF_CHECK` 푸시를 받았을 때 */
  open(incidentId: string): void;
  reply(value: SelfCheckReply): void;
}

export function useSelfCheck(phone: RecipientPhoneSession): SelfCheck {
  const [incidentId, setIncidentId] = useState<string | null>(null);
  const [answered, setAnswered] = useState(false);
  const [replyFailed, setReplyFailed] = useState(false);
  const answeredAt = useRef<number | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const close = useCallback(() => {
    answeredAt.current = null;
    setIncidentId(null);
    setAnswered(false);
    setReplyFailed(false);
  }, []);

  const open = useCallback((id: string) => {
    setIncidentId((current) => {
      if (current === id) return current;
      answeredAt.current = null;
      setAnswered(false);
      setReplyFailed(false);
      return id;
    });
  }, []);

  // 앱을 열었을 때와 앞으로 돌아왔을 때: 알림을 놓쳤어도 답 없는 본인 확인이 있으면 띄웁니다.
  useEffect(() => {
    const check = async () => {
      const me = await phone.fetchMe();
      if (me?.selfCheck && mounted.current) open(me.selfCheck.incidentId);
    };
    void check();
    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [phone, open]);

  // 화면이 떠 있는 동안 사건이 끝났는지 서버에 묻고, 끝났으면 닫습니다.
  useEffect(() => {
    if (incidentId === null) return;
    let stopped = false;
    const timer = setInterval(() => {
      void phone.fetchMe().then((me) => {
        if (stopped || !me) return;
        if (me.selfCheck?.incidentId === incidentId) return;
        // 답한 뒤에는 안내를 잠깐 보여 준 다음에 닫습니다.
        if (answeredAt.current !== null && Date.now() - answeredAt.current < ANSWERED_SHOW_MS) return;
        close();
      });
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [incidentId, phone, close]);

  const reply = useCallback(
    (value: SelfCheckReply) => {
      if (incidentId === null) return;
      setReplyFailed(false);
      replySelfCheck(phone.http, incidentId, value).then(
        () => {
          if (!mounted.current) return;
          answeredAt.current = Date.now();
          setAnswered(true);
        },
        (error: unknown) => {
          if (!mounted.current) return;
          // 사건이 이미 끝났거나 본인 확인 대상이 아니면(409) 더 물을 것이 없습니다.
          if (error instanceof ApiError && error.status === 409) {
            answeredAt.current = Date.now();
            setAnswered(true);
            return;
          }
          setReplyFailed(true);
        },
      );
    },
    [incidentId, phone],
  );

  return { incidentId, answered, replyFailed, open, reply };
}
