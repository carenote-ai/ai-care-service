// RC-010의 "카메라가 꺼졌습니다. 충전기를 확인해 주세요" 안내 (명세 05장 `RC-010` 요소 5, 02 F-DEV-04, 부록 B 142번, 이슈 #171).
// `DEVICE_OFFLINE` 푸시를 받아 이 화면을 열었을 때만 보이고, 다음에 앱을 열 때는 보이지 않습니다. 서버에 기기 상태를 묻지 않으므로
// 값은 메모리에만 두고(앱을 다시 켜면 사라짐) 화면이 뒤로 갈 때도 지웁니다.
let shown = false;
const listeners = new Set<() => void>();

function set(next: boolean) {
  if (shown === next) return;
  shown = next;
  listeners.forEach((listener) => listener());
}

export const cameraOffNotice = {
  get: (): boolean => shown,
  show: () => set(true),
  clear: () => set(false),
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
