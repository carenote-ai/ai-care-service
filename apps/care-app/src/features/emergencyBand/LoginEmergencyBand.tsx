import { ButtonLink, EmergencyBand } from "@ai-care/ui";
import type { EmergencyBandResponse } from "../../api/index.js";
import { relativeAgo } from "../incident/view.js";

export interface LoginEmergencyBandViewProps {
  band: EmergencyBandResponse;
  nowMs: number;
  /** 로그인이 잠겼으면 풀리는 시각(밀리초). 잠기지 않았으면 없음 */
  lockedUntilMs?: number | null;
}

/** 잠금이 풀리기까지 남은 분(올림, 최소 1). 이미 풀렸으면 `null` */
export function lockRemainingMinutes(lockedUntilMs: number | null | undefined, nowMs: number): number | null {
  if (lockedUntilMs == null || lockedUntilMs <= nowMs) return null;
  return Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 60_000));
}

/**
 * 로그인 전 긴급 띠(05장 `CM-010` 7번, 02 F-AUTH-04 6번, 보안 확인 전). 화면 맨 위의 빨간 띠입니다.
 * 가린 이름 문장, 지난 시간, "119 전화" 버튼, 잠겼으면 잠금이 풀리기까지 남은 시간만 둡니다.
 * 전체 이름, 주소, 영상, 스켈레톤, 조치 버튼, 다른 대상자 목록은 넣지 않습니다(이슈 #127 하지 말 것).
 */
export function LoginEmergencyBandView({ band, nowMs, lockedUntilMs }: LoginEmergencyBandViewProps) {
  const ago = relativeAgo(band.detectedAt, nowMs);
  // 잠금은 로그인을 누른 때 생기므로 띠를 받은 시각(`nowMs`)보다 뒤일 수 있어 그리는 때의 시각으로 셉니다. 1분마다 다시 그려집니다.
  const lockMinutes = lockRemainingMinutes(lockedUntilMs, Math.max(nowMs, Date.now()));
  return (
    <section className="flex flex-col gap-2" aria-label="긴급 사건">
      <EmergencyBand>
        {band.maskedName} 어르신에게 긴급 사건이 생겼습니다{ago ? ` · ${ago}` : ""}
      </EmergencyBand>
      <ButtonLink href="tel:119" variant="danger" size="medium">
        119 전화
      </ButtonLink>
      {lockMinutes !== null ? <p className="text-center text-meta text-fg-subtle">로그인 잠금이 풀리기까지 {lockMinutes}분 남았습니다.</p> : null}
    </section>
  );
}
