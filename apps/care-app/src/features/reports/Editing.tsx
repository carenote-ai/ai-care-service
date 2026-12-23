import { Button, Card, Icon, TextArea } from "@ai-care/ui";
import { createContext, useContext, useState, type ReactNode } from "react";
import type { TextSource } from "@ai-care/contracts";
import { SOURCE_LABEL } from "./labels.js";

/** 서버 `ReportEditRequest`의 문장 길이 상한(contracts) */
const TEXT_MAX = 2000;

export interface SentenceChange {
  path: string;
  text: string;
}

export interface Editor {
  /** 문장 여러 개를 한 번에 저장합니다. 저장에 성공하면 참 */
  save(changes: SentenceChange[]): Promise<boolean>;
  busy: boolean;
}

/** `null`이면 읽기 전용입니다(`ST-060`, 승인된 보고서). */
export const EditorContext = createContext<Editor | null>(null);

interface SentenceProps {
  text: string | null;
  source?: TextSource;
  path?: string;
  label: string;
}

/**
 * 문장 편집 상태와 고치기 아이콘. `button`은 제목 줄 오른쪽 같은 곳에 따로 놓을 수 있고, `body`는 문장(또는 고치는 칸)입니다.
 * `path`(고칠 수 있는 자리)가 있고 편집 중인 화면이어야 `button`이 생깁니다.
 */
export function useSentence({ text, source, path, label }: SentenceProps) {
  const editor = useContext(EditorContext);
  const [draft, setDraft] = useState<string | null>(null);
  const editing = draft !== null && editor !== null && path !== undefined;

  const button =
    editor && path && !editing ? (
      <button type="button" className="cn-iconbtn" aria-label={`${label} 고치기`} onClick={() => setDraft(text ?? "")}>
        <Icon name="edit" />
      </button>
    ) : null;

  const body = editing ? (
    <div className="flex flex-col gap-2">
      <TextArea label={label} value={draft} onChange={setDraft} maxLength={TEXT_MAX} rows={3} />
      <div className="flex gap-2">
        <Button
          size="small"
          disabled={editor.busy || draft.trim() === ""}
          onClick={() => void editor.save([{ path, text: draft.trim() }]).then((saved) => (saved ? setDraft(null) : undefined))}
        >
          저장
        </Button>
        <Button size="small" variant="secondary" className="cn-act-gray" disabled={editor.busy} onClick={() => setDraft(null)}>
          취소
        </Button>
      </div>
    </div>
  ) : (
    <p>
      {text ? text : <span className="text-fg-subtle">내용 없음</span>}{" "}
      {source ? <small className="text-meta text-fg-subtle">[{SOURCE_LABEL[source]}]</small> : null}
    </p>
  );
  return { button, body, editing };
}

/**
 * 문장 하나와 작은 출처 표시(`[자동]`·`[입력]`·`[AI]`). 고치기 아이콘은 문장 오른쪽에 세로 가운데로 붙습니다.
 * 코드가 계산한 수치·표는 이 부품을 쓰지 않아 고칠 길이 없습니다.
 */
export function Sentence({ header, ...props }: SentenceProps & { header?: ReactNode }) {
  const { button, body, editing } = useSentence(props);
  if (editing) return (
    <div className="flex flex-col gap-1">
      {header}
      {body}
    </div>
  );
  // 머리말(`header`)이 있으면 아이콘은 머리말 줄 오른쪽, 없으면 문장 오른쪽 세로 가운데입니다.
  if (header) {
    return (
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">{header}</div>
          {button}
        </div>
        {body}
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <div className="min-w-0 flex-1">{body}</div>
      {button}
    </div>
  );
}

/** 제목 줄 오른쪽에 고치기 아이콘을 두는 문장 카드(오늘의 한 줄 요약, 보호자에게 보내는 문장). */
export function SentenceCard({ title, titleSub, aside, lead, children, ...sentence }: SentenceProps & { title: string; /** 제목 바로 오른쪽에 붙는 작은 글(예: 날짜) */ titleSub?: ReactNode; aside?: ReactNode; lead?: ReactNode; children?: ReactNode }) {
  const { button, body } = useSentence(sentence);
  // `titleSub`(날짜 등)는 제목 바로 오른쪽, 고치기 아이콘은 줄 오른쪽 끝(CSS `.cn-card-sub`). 제목 글자에 섞지 않아 제목 이름은 그대로입니다.
  const head =
    titleSub || aside || button ? (
      <span className="flex items-center gap-2">
        {titleSub ? <span className="cn-card-sub">{titleSub}</span> : null}
        {aside}
        {button}
      </span>
    ) : undefined;
  return (
    <Card title={title} titleAs="h2" aside={head}>
      {lead}
      {body}
      {children}
    </Card>
  );
}

export interface SentenceItem {
  /** 고치는 칸의 이름(예: "권고 1") */
  label: string;
  text: string;
  source?: TextSource;
  /** 없으면 읽기만 합니다. */
  path?: string;
}

/**
 * 문장 여러 개를 담는 카드(이상 징후, 권고 사항). 고치기 아이콘은 문장마다 두지 않고 다른 카드처럼 제목 줄 오른쪽에 하나만 둡니다(12/23 사용자 결정).
 * 누르면 고칠 수 있는 문장이 모두 입력 칸으로 바뀌고, 바꾼 문장만 한 번에 저장합니다.
 */
export function SentenceListCard({ title, items }: { title: string; items: SentenceItem[] }) {
  const editor = useContext(EditorContext);
  const [drafts, setDrafts] = useState<Record<string, string> | null>(null);
  const editing = drafts !== null && editor !== null;
  const canEdit = editor !== null && items.some((item) => item.path !== undefined);

  // 있던 문장을 비워서는 저장할 수 없습니다(서버도 빈 문장을 받지 않음). 처음부터 빈 문장은 그대로 둡니다.
  const hasBlank = items.some(({ path, text }) => path !== undefined && text !== "" && drafts?.[path]?.trim() === "");

  const save = () => {
    if (!editor || !drafts) return;
    const changes = items.flatMap(({ path, text }) => {
      const next = path === undefined ? undefined : drafts[path]?.trim();
      return path === undefined || next === undefined || next === text ? [] : [{ path, text: next }];
    });
    if (changes.length === 0) return setDrafts(null);
    void editor.save(changes).then((saved) => (saved ? setDrafts(null) : undefined));
  };

  const button =
    canEdit && !editing ? (
      <button
        type="button"
        className="cn-iconbtn"
        aria-label={`${title} 고치기`}
        onClick={() => setDrafts(Object.fromEntries(items.flatMap(({ path, text }) => (path === undefined ? [] : [[path, text]]))))}
      >
        <Icon name="edit" />
      </button>
    ) : undefined;

  return (
    <Card title={title} titleAs="h2" aside={button}>
      {items.length === 0 ? (
        <p className="text-fg-subtle">없음</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map(({ label, text, source, path }) => (
            <li key={label}>
              {editing && path !== undefined ? (
                <TextArea label={label} value={drafts[path] ?? text} onChange={(value) => setDrafts({ ...drafts, [path]: value })} maxLength={TEXT_MAX} rows={3} />
              ) : (
                <p>
                  {text ? text : <span className="text-fg-subtle">내용 없음</span>}{" "}
                  {source ? <small className="text-meta text-fg-subtle">[{SOURCE_LABEL[source]}]</small> : null}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      {editing ? (
        <div className="flex gap-2">
          <Button size="small" disabled={editor.busy || hasBlank} onClick={save}>
            저장
          </Button>
          <Button size="small" variant="secondary" className="cn-act-gray" disabled={editor.busy} onClick={() => setDrafts(null)}>
            취소
          </Button>
        </div>
      ) : null}
    </Card>
  );
}
