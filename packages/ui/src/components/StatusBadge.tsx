import { Badge } from "./Badge.js";

/** 대상자 상태 수준. 서버가 계산한 값(`DANGER`·`CAUTION`·`NORMAL`)을 그대로 받습니다. */
export type StatusLevel = "NORMAL" | "CAUTION" | "DANGER";

const STATUS: Record<StatusLevel, { tone: "information" | "warning" | "danger"; label: string }> = {
  NORMAL: { tone: "information", label: "정상" },
  CAUTION: { tone: "warning", label: "주의" },
  DANGER: { tone: "danger", label: "위험" },
};

export type StatusBadgeProps = { level: StatusLevel; className?: string };

/** 상태 배지: 정상 파랑·주의 주황·위험 빨강, 색만으로 구분하지 않고 글자를 함께 보입니다 (명세 01장 10). */
export function StatusBadge({ level, className }: StatusBadgeProps) {
  const { tone, label } = STATUS[level];
  return (
    <Badge tone={tone} className={className}>
      {label}
    </Badge>
  );
}
