// 긴급 창이 뜰 때의 소리와 진동(앱은 소리·진동, PC는 소리. 명세 05장 ST-010).
// 소리 파일 없이 Web Audio로 짧은 경고음을 만듭니다. 브라우저의 자동 재생 제한으로 소리를 못 내도 창은 뜹니다.

export interface AlertFeedback {
  /** 소리와 진동으로 알립니다. 실패해도 던지지 않습니다. */
  alert(): void;
}

interface AudioLike {
  state: string;
  currentTime: number;
  destination: unknown;
  createOscillator(): { type: string; frequency: { value: number }; connect(node: unknown): void; start(when?: number): void; stop(when?: number): void };
  createGain(): { gain: { value: number; setValueAtTime(v: number, t: number): void; linearRampToValueAtTime(v: number, t: number): void }; connect(node: unknown): void };
  resume(): Promise<void>;
}

export interface WebAlertFeedbackOptions {
  createAudioContext?: () => AudioLike | null;
  vibrate?: ((pattern: number[]) => boolean) | undefined;
}

/** 경고음: 삐-삐-삐 (주파수·길이는 소리 모양일 뿐 설정 값이 아닙니다) */
const BEEPS = [0, 0.3, 0.6];
const BEEP_LENGTH_SEC = 0.2;
const BEEP_HZ = 880;
const VIBRATION_MS = [300, 150, 300, 150, 300];

export function createWebAlertFeedback(options: WebAlertFeedbackOptions = {}): AlertFeedback {
  const createAudioContext =
    options.createAudioContext ??
    (() => {
      const Ctor = (globalThis as { AudioContext?: new () => AudioLike }).AudioContext;
      return Ctor ? new Ctor() : null;
    });
  const vibrate =
    "vibrate" in options
      ? options.vibrate
      : typeof navigator !== "undefined" && typeof navigator.vibrate === "function"
        ? (pattern: number[]) => navigator.vibrate(pattern)
        : undefined;
  let audio: AudioLike | null | undefined;

  function beep() {
    if (audio === undefined) audio = createAudioContext();
    if (!audio) return;
    if (audio.state === "suspended") void audio.resume().catch(() => {});
    const start = audio.currentTime;
    for (const offset of BEEPS) {
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      oscillator.type = "square";
      oscillator.frequency.value = BEEP_HZ;
      gain.gain.value = 0.2;
      oscillator.connect(gain);
      gain.connect(audio.destination);
      oscillator.start(start + offset);
      oscillator.stop(start + offset + BEEP_LENGTH_SEC);
    }
  }

  return {
    alert() {
      try {
        beep();
      } catch {
        /* 소리를 못 내도 창은 뜹니다. */
      }
      try {
        vibrate?.(VIBRATION_MS);
      } catch {
        /* 진동을 못 내도 창은 뜹니다. */
      }
    },
  };
}

/** 소리가 나지 않는 구현(서버 없는 실행과 시험의 기본값) */
export const silentFeedback: AlertFeedback = { alert() {} };
