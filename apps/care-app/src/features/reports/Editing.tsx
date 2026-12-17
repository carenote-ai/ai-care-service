import { Button, TextArea } from "@ai-care/ui";
import { createContext, useContext, useState } from "react";
import type { TextSource } from "@ai-care/contracts";
import { SOURCE_LABEL } from "./labels.js";

/** 서버 `ReportEditRequest`의 문장 길이 상한(contracts) */
const TEXT_MAX = 2000;

export interface Editor {
  /** 저장에 성공하면 참 */
  save(path: string, text: string): Promise<boolean>;
  busy: boolean;
}

/** `null`이면 읽기 전용입니다(`ST-060`, 승인된 보고서). */
export const EditorContext = createContext<Editor | null>(null);

/**
 * 문장 하나와 작은 출처 표시(`[자동]`·`[입력]`·`[AI]`). `path`(고칠 수 있는 자리)가 있고 편집 중인 화면이면 "고치기"가 붙습니다.
 * 코드가 계산한 수치·표는 이 부품을 쓰지 않아 고칠 길이 없습니다.
 */
export function Sentence({ text, source, path, label }: { text: string | null; source?: TextSource; path?: string; label: string }) {
  const editor = useContext(EditorContext);
  const [draft, setDraft] = useState<string | null>(null);

  if (draft !== null && editor && path) {
    return (
      <div className="flex flex-col gap-2">
        <TextArea label={label} value={draft} onChange={setDraft} maxLength={TEXT_MAX} rows={3} />
        <div className="flex gap-2">
          <Button
            size="small"
            disabled={editor.busy || draft.trim() === ""}
            onClick={() => void editor.save(path, draft.trim()).then((saved) => (saved ? setDraft(null) : undefined))}
          >
            저장
          </Button>
          <Button size="small" variant="secondary" disabled={editor.busy} onClick={() => setDraft(null)}>
            취소
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-baseline gap-x-2">
      <p>
        {text ? text : <span className="text-fg-subtle">내용 없음</span>}{" "}
        {source ? <small className="text-meta text-fg-subtle">[{SOURCE_LABEL[source]}]</small> : null}
      </p>
      {editor && path ? (
        <Button size="small" variant="secondary" aria-label={`${label} 고치기`} onClick={() => setDraft(text ?? "")}>
          고치기
        </Button>
      ) : null}
    </div>
  );
}
