// 폰 카메라로 QR을 읽는 부분 (명세 05장 `RC-001`, 이슈 #169).
// 브라우저의 `BarcodeDetector`와 카메라 영상(`getUserMedia`)으로 읽습니다. 새 네이티브 플러그인을 더하지 않았습니다.
// Android 껍데기에서 카메라가 열리는지(CAMERA 권한, WebView 권한 요청)는 실제 폰에서 확인해야 합니다(PR 본문의 실행하지 못한 검증).

/** QR 한 장을 읽어 글자를 돌려줍니다. 사용자가 그만두면 `null`입니다. */
export interface QrScanner {
  /** 카메라와 QR 읽기를 쓸 수 있는 기기인가 */
  isSupported(): boolean;
  /** `video`에 카메라를 열고 QR을 찾을 때까지 읽습니다. `signal`이 끊기면 멈추고 `null`을 돌려줍니다. */
  scan(video: HTMLVideoElement, signal: AbortSignal): Promise<string | null>;
}

interface DetectorLike {
  detect(source: CanvasImageSource): Promise<Array<{ rawValue: string }>>;
}
type DetectorCtor = new (options: { formats: string[] }) => DetectorLike;

const SCAN_INTERVAL_MS = 250;

function detectorCtor(): DetectorCtor | null {
  return (globalThis as { BarcodeDetector?: DetectorCtor }).BarcodeDetector ?? null;
}

export const cameraQrScanner: QrScanner = {
  isSupported: () => detectorCtor() !== null && typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia,
  async scan(video, signal) {
    const Detector = detectorCtor();
    if (!Detector) return null;
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
    try {
      video.srcObject = stream;
      await video.play().catch(() => undefined);
      const detector = new Detector({ formats: ["qr_code"] });
      while (!signal.aborted) {
        const found = await detector.detect(video).catch(() => []);
        if (found[0]?.rawValue) return found[0].rawValue;
        await new Promise((resolve) => setTimeout(resolve, SCAN_INTERVAL_MS));
      }
      return null;
    } finally {
      // 카메라를 바로 끕니다.
      stream.getTracks().forEach((track) => track.stop());
      video.srcObject = null;
    }
  },
};
