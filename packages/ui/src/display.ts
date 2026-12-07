/**
 * 화면 모드(선명한 화면)와 글자 크기.
 * - 선명한 화면: 루트(<html>)의 `data-krds-mode="high-contrast"` (문서 6장 3번)
 * - 글자 크기: 루트 글자 크기(KRDS 62.5%)에 배율을 곱함 (문서 6장 5번, 11-1)
 *   글자 크기 조절은 care-app에만 씁니다. admin-web은 브라우저 확대를 씁니다(문서 11-10).
 */

export type DisplayMode = "default" | "high-contrast";

/** KRDS 글자 크기 5단계. KRDS 1.1.0의 `--krds-zoom-small`~`--krds-zoom-xxlarge` 값과 같습니다(테스트로 확인). */
export const TEXT_SCALES = [0.9, 1, 1.1, 1.3, 1.5] as const;
export type TextScale = (typeof TEXT_SCALES)[number];

/** 이 배율 이상이면 조치 버튼 줄을 두 줄로 바꿉니다(문서 11-3, 팀장 결정 12/3). */
export const LARGE_TEXT_FROM: TextScale = 1.3;

/** 고른 글자 크기를 기기에 저장하는 키. 서버에는 보내지 않습니다(문서 11-12 4번). */
export const TEXT_SCALE_STORAGE_KEY = "cn.textScale";

function rootEl(): HTMLElement {
  return document.documentElement;
}

export function setDisplayMode(mode: DisplayMode, root: HTMLElement = rootEl()): void {
  if (mode === "high-contrast") root.setAttribute("data-krds-mode", "high-contrast");
  else root.removeAttribute("data-krds-mode");
}

export function getDisplayMode(root: HTMLElement = rootEl()): DisplayMode {
  return root.getAttribute("data-krds-mode") === "high-contrast" ? "high-contrast" : "default";
}

export function isTextScale(value: unknown): value is TextScale {
  return typeof value === "number" && (TEXT_SCALES as readonly number[]).includes(value);
}

/** 글자 크기를 루트에 적용합니다. 저장은 하지 않습니다. */
export function applyTextScale(scale: TextScale, root: HTMLElement = rootEl()): void {
  if (scale === 1) root.style.removeProperty("font-size");
  else root.style.setProperty("font-size", `calc(var(--krds-font-size-base) * ${scale})`);
  if (scale >= LARGE_TEXT_FROM) root.setAttribute("data-cn-text", "large");
  else root.removeAttribute("data-cn-text");
}

/** 고른 글자 크기를 적용하고 기기에 저장합니다. */
export function setTextScale(scale: TextScale, storage: Storage = window.localStorage, root: HTMLElement = rootEl()): void {
  applyTextScale(scale, root);
  storage.setItem(TEXT_SCALE_STORAGE_KEY, String(scale));
}

/** 기기에 저장된 글자 크기. 없거나 잘못된 값이면 null */
export function loadTextScale(storage: Storage = window.localStorage): TextScale | null {
  const raw = storage.getItem(TEXT_SCALE_STORAGE_KEY);
  if (raw === null) return null;
  const n = Number(raw);
  return isTextScale(n) ? n : null;
}

/**
 * 앱을 열 때 부릅니다. 저장된 값이 있으면 그 값을, 없으면 `defaultScale`을 적용합니다.
 * 보호자 앱의 기본값(1.1배)과 기기 글자 크기 연동은 그 화면 이슈가 `defaultScale`로 넘깁니다(문서 11-10, 11-12).
 */
export function initTextScale(defaultScale: TextScale = 1, storage: Storage = window.localStorage, root: HTMLElement = rootEl()): TextScale {
  const scale = loadTextScale(storage) ?? defaultScale;
  applyTextScale(scale, root);
  return scale;
}
