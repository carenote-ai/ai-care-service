// 화면 코드는 이 패키지의 부품과 Tailwind 테마 클래스 이름만 씁니다.
// CSS는 앱 진입 파일에서 한 번: import "@ai-care/ui/styles.css";

export { ActionBar, type ActionBarProps } from "./components/ActionBar.js";
export { Alert, type AlertProps, type AlertTone } from "./components/Alert.js";
export { AppBar, type AppBarProps } from "./components/AppBar.js";
export { Badge, type BadgeProps, type BadgeTone } from "./components/Badge.js";
export { Button, type ButtonProps, type ButtonSize, type ButtonVariant } from "./components/Button.js";
export { Card, type CardProps } from "./components/Card.js";
export { EmergencyBand, type EmergencyBandProps } from "./components/EmergencyBand.js";
export { Icon, type IconName, type IconProps } from "./components/Icon.js";
export { Modal, type ModalProps } from "./components/Modal.js";
export { TabBar, type TabBarProps, type TabItem } from "./components/TabBar.js";
export { TextInput, type TextInputProps } from "./components/TextInput.js";
export { TimerBar, type TimerBarProps } from "./components/TimerBar.js";
export {
  applyTextScale,
  getDisplayMode,
  initTextScale,
  isTextScale,
  LARGE_TEXT_FROM,
  loadTextScale,
  setDisplayMode,
  setTextScale,
  TEXT_SCALE_STORAGE_KEY,
  TEXT_SCALES,
  type DisplayMode,
  type TextScale,
} from "./display.js";
