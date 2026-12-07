// 재기동 유예: 프로세스가 켜진 시각을 기억하고, 켜진 뒤 일정 시간 안인지 알려 줍니다.
// 기준은 프로그램(프로세스)마다 자기 켜진 시각입니다. 초 값은 부르는 쪽이 설정(예: device.offline_threshold_sec)을 읽어 넘깁니다.
// (F-OPS-04 3번. 쓰는 곳: #99, #107, #153)
export interface StartupGrace {
  /** 이 프로세스가 켜진 시각 */
  readonly startedAt: Date;
  /** 켜진 뒤 `graceSec`초가 아직 지나지 않았으면 true */
  isWithinGrace(graceSec: number): boolean;
}

export function createStartupGrace(clock: () => number = Date.now): StartupGrace {
  const startedAtMs = clock();
  return {
    startedAt: new Date(startedAtMs),
    isWithinGrace(graceSec: number): boolean {
      if (!Number.isFinite(graceSec) || graceSec <= 0) {
        return false;
      }
      return clock() - startedAtMs < graceSec * 1000;
    },
  };
}

/** 이 프로세스가 켜진 시각을 기준으로 하는 기본 인스턴스 */
const processGrace = createStartupGrace();

export function processStartedAt(): Date {
  return processGrace.startedAt;
}

export function isWithinStartupGrace(graceSec: number): boolean {
  return processGrace.isWithinGrace(graceSec);
}
