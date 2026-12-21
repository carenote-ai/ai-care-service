import { ListState } from "@ai-care/ui";
import { Component, type ReactNode } from "react";

export interface ScreenErrorBoundaryProps {
  /** 이 값이 바뀌면(다른 주소로 이동) 오류 상태를 풉니다. */
  resetKey: string;
  /** 화면 파일을 받지 못했을 때 "다시 시도"가 하는 일. 기본은 페이지 새로 고침입니다(시험에서 바꿈). */
  reload?: () => void;
  children: ReactNode;
}

interface State {
  error: unknown;
}

/**
 * 화면 파일을 받지 못한 오류인지(배포 뒤 옛 파일 이름, 개발 서버의 의존성 재최적화 504 등).
 * `React.lazy`는 실패를 기억하므로 이 경우 "다시 시도"는 페이지를 새로 불러옵니다.
 */
export function isScreenLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "ChunkLoadError" ||
    /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i.test(error.message)
  );
}

/**
 * 관리자 웹 본문 자리의 오류 경계(#1008). 화면 하나가 렌더링 중 오류를 던지거나 화면 파일을 받지 못해도
 * 앱 전체가 하얗게 되지 않고, 왼쪽 메뉴는 남은 채 이 자리에 안내와 "다시 시도"를 보입니다.
 * 안내에는 오류 내용을 넣지 않고 따로 기록하지도 않습니다(개인정보·토큰이 섞일 수 있음). 개발 콘솔의 오류는 React가 남깁니다.
 */
export class ScreenErrorBoundary extends Component<ScreenErrorBoundaryProps, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error ?? new Error("unknown") };
  }

  override componentDidUpdate(prev: ScreenErrorBoundaryProps) {
    if (this.state.error !== null && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  private retry = () => {
    if (isScreenLoadError(this.state.error)) (this.props.reload ?? (() => window.location.reload()))();
    else this.setState({ error: null });
  };

  override render() {
    if (this.state.error === null) return this.props.children;
    return <ListState state="error" errorMessage="화면을 불러오지 못했습니다." onRetry={this.retry} />;
  }
}
