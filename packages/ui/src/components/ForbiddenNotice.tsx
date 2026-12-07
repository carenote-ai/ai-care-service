import type { ReactNode } from "react";
import { Button } from "./Button.js";
import { Alert } from "./Alert.js";

export type ForbiddenNoticeProps = {
  /** "홈으로" 버튼을 눌렀을 때 */
  onHome: () => void;
  /** 제목 아래 설명. 기본은 배정이 바뀌었을 수 있다는 안내 */
  children?: ReactNode;
};

/** 403 안내: "이 내용을 볼 수 없습니다"와 홈으로 가는 버튼 (명세 01장 10, 05장 11). */
export function ForbiddenNotice({ onHome, children = "배정이 바뀌었을 수 있습니다." }: ForbiddenNoticeProps) {
  return (
    <div className="cn-state">
      <Alert tone="warning" title="이 내용을 볼 수 없습니다">
        {children}
      </Alert>
      <Button onClick={onHome}>홈으로</Button>
    </div>
  );
}
