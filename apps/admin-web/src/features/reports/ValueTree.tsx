import { formatKstDateTime } from "@ai-care/ui";
import type { ReactNode } from "react";
import { OUTCOME_LABEL, STATUS_LABEL, TYPE_LABEL } from "../incidents/labels.js";
import { ANOMALY_LABEL, REF_TYPE_LABEL, REPORT_SECTION_LABEL, VISIT_LOG_CHOICE_LABEL, visitLogFieldLabel } from "./labels.js";

/** 오프셋을 붙인 ISO 8601 시각이면 한국 시간으로 보입니다. */
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/** 코드 값을 이름으로 바꾸는 칸. 본문 안의 사건 줄(종류·처리 결과·상태)은 사건 화면의 이름표를 씁니다. */
const CODE_LABEL: Record<string, Record<string, string>> = { type: TYPE_LABEL, outcome: OUTCOME_LABEL, status: STATUS_LABEL, refType: REF_TYPE_LABEL };

/** 입력이 없던 칸(`NO_RECORD`) */
const NO_RECORD_TEXT = "기록 없음";

const keyLabel = (key: string): string => REPORT_SECTION_LABEL[key] ?? visitLogFieldLabel(key);

/** 화면에 보일 칸인지. 다른 기록을 가리키는 ID(`visitLogId`·`refId` 등)는 읽는 사람에게 뜻이 없어 그리지 않습니다. */
const shown = (key: string): boolean => !/Id$/.test(key);

/** 출처가 붙은 문장(`SourcedText`)이면 문장만 꺼냅니다. */
function sourcedText(value: object): string | null {
  const record = value as Record<string, unknown>;
  return typeof record.text === "string" && typeof record.source === "string" ? record.text : null;
}

function render(value: unknown, key?: string): ReactNode {
  // 그날 활동 요약 묶음이 없으면 `postureMinutes`는 `null`입니다(명세 06장 8-1, 부록 B 358번). 다른 칸의 `null`은 "-"입니다.
  if (value === null && key === "postureMinutes") return NO_RECORD_TEXT;
  if (value === null || value === undefined || value === "") return "-";
  if (typeof value === "boolean") return value ? "예" : "아니오";
  if (typeof value === "string") {
    if (value === "NO_RECORD") return NO_RECORD_TEXT;
    if (key === "code" && value in ANOMALY_LABEL) return ANOMALY_LABEL[value as keyof typeof ANOMALY_LABEL];
    if (ISO_DATETIME.test(value)) return formatKstDateTime(value);
    const choices = key === "meal" ? VISIT_LOG_CHOICE_LABEL.mealStatus : key ? (CODE_LABEL[key] ?? VISIT_LOG_CHOICE_LABEL[key]) : undefined;
    return choices?.[value] ?? value;
  }
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "없음";
    // 여러 줄짜리 항목은 줄 간격(4px)보다 넓게 띄워 어디까지가 한 항목인지 보이게 합니다.
    const multiLine = value.some((item) => typeof item === "object" && item !== null && sourcedText(item) === null);
    return (
      <ul className={`flex list-disc flex-col pl-5 ${multiLine ? "gap-3" : "gap-1"}`}>
        {value.map((item, i) => (
          <li key={i}>{render(item, key)}</li>
        ))}
      </ul>
    );
  }
  if (typeof value === "object") {
    const text = sourcedText(value);
    if (text !== null) return text;
    const entries = Object.entries(value as Record<string, unknown>).filter(([name]) => shown(name));
    if (entries.length === 0) return "-";
    return (
      <dl className="flex flex-col gap-1">
        {entries.map(([name, item]) => (
          <div key={name} className="flex flex-wrap gap-2">
            <dt className="text-fg-subtle">{keyLabel(name)}</dt>
            <dd>{render(item, name)}</dd>
          </div>
        ))}
      </dl>
    );
  }
  return String(value);
}

export interface ValueTreeProps {
  /** 보고서 본문의 구성들. 구성 이름 → 값 */
  sections: Record<string, unknown>;
  /** 읽는 도구가 목록 이름으로 읽습니다. */
  label: string;
}

/**
 * 보고서 본문 구성을 이름과 값으로 그립니다(`AD-063`). 본문 모양은 보고서 판마다 조금씩 달라 구성 이름만 이름표로 바꾸고 안쪽은 받은 그대로 보입니다.
 * 서버가 준 구성만 그립니다. 선택지 값은 안부확인 이름표로, 이상 소견 코드는 이름으로 바꾸고, 다른 기록을 가리키는 ID 칸만 뺍니다.
 */
export function ValueTree({ sections, label }: ValueTreeProps) {
  const entries = Object.entries(sections).filter(([key]) => shown(key));
  if (entries.length === 0) return <p className="text-fg-subtle">보일 내용이 없습니다.</p>;
  return (
    <dl className="cn-admin-tree" aria-label={label}>
      {entries.map(([key, value]) => (
        <div key={key}>
          <dt>{keyLabel(key)}</dt>
          <dd>{render(value, key)}</dd>
        </div>
      ))}
    </dl>
  );
}
