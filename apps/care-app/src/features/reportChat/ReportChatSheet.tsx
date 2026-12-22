import { Button, Icon, Modal, TextInput } from "@ai-care/ui";
import type { ChatSource, Role } from "@ai-care/contracts";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ApiError, NetworkError, type ChatAnswer } from "../../api/index.js";
import { ROUTES } from "../../routes.js";
import { useServices } from "../../session/SessionProvider.js";
import type { ChatHistory } from "./chatHistory.js";
import type { ChatScope } from "./context.js";

export const QUESTION_MAX_LENGTH = 500;
// 명세(08장 6번) 문구를 줄였습니다(사용자 결정 12/21). 원문: "AI가 보고서를 바탕으로 쓴 답이며 틀릴 수 있습니다. 수치는 보고서에서 확인하세요"
const NOTICE = "AI 답은 틀릴 수 있어요";
const RETRY_LATER = "잠시 뒤 다시 질문해 주세요";
const REPORT_TYPE_LABEL: Record<ChatSource["reportType"], string> = { DAILY: "일일 리포트", INCIDENT: "사건 보고서" };

/** 범위 선택 상자의 값: "" 전체, "report" 지금 화면의 보고서, 그 밖은 대상자 ID */
const initialChoice = (scope: ChatScope) => (scope.reportId ? "report" : (scope.recipientId ?? ""));

const dateLabel = (date: string) => {
  const [, month, day] = date.split("-").map(Number);
  return `${month}월 ${day}일`;
};

function errorText(error: unknown): string {
  if (error instanceof ApiError && (error.status === 429 || error.status === 503)) return RETRY_LATER;
  if (error instanceof ApiError || error instanceof NetworkError) return error.message;
  return "지금 답할 수 없습니다";
}

/**
 * `CM-070` 공통 챗봇 시트. 질문과 답은 시트 밖(`history`, 앱 메모리)에 있어서 시트를 닫았다 열어도 남습니다.
 * 서버·기기에는 저장하지 않습니다.
 */
export function ReportChatSheet({ role, scope, history, onClose }: { role: Role; scope: ChatScope; history: ChatHistory; onClose: () => void }) {
  const { api } = useServices();
  const navigate = useNavigate();
  // 사용자가 고르기 전까지는 지금 화면의 범위를 따릅니다. 화면이 상세를 받기 전에 시트를 열어도 범위가 뒤따라 정해집니다.
  const [picked, setChoice] = useState<string | null>(null);
  const choice = picked ?? initialChoice(scope);
  const [draft, setDraft] = useState("");
  const { turns, pending: sending } = history;
  const lastTurn = useRef<HTMLLIElement>(null);

  // 열 때와 새 질문·답이 생길 때 가장 최근 것이 보이게 합니다.
  useEffect(() => {
    lastTurn.current?.scrollIntoView?.({ block: "end" });
  }, [turns]);

  const isGuardian = role === "GUARDIAN";
  const recipients = useQuery({
    queryKey: ["recipients", "chatScope", role],
    queryFn: async (): Promise<Array<{ id: string; name: string }>> =>
      isGuardian ? api.listGuardianRecipients() : api.listAllDashboardRecipients(),
  });

  const reportLabel = scope.reportDate ? `보고서 (${dateLabel(scope.reportDate)})` : "이 보고서";
  const options = [
    { value: "", label: "전체" },
    ...(scope.reportId ? [{ value: "report", label: reportLabel }] : []),
    ...(recipients.data ?? []).map((r) => ({ value: r.id, label: r.name })),
  ];
  // 대상자 목록을 받기 전이거나 목록에 없는 대상자면 "이 대상자"로 보입니다.
  if (!options.some((o) => o.value === choice)) options.push({ value: choice, label: "이 대상자" });
  const scopeLabel = options.find((o) => o.value === choice)?.label ?? "이 대상자";

  async function send(event: FormEvent) {
    event.preventDefault();
    const question = draft.trim();
    if (!question || sending) return;
    const id = history.add(question, scopeLabel);
    setDraft("");
    const patch = (value: { answer?: ChatAnswer; error?: string }) => history.patch(id, value);
    try {
      const target = choice === "report" ? { reportId: scope.reportId } : choice ? { recipientId: choice } : {};
      patch({ answer: await api.askReport({ question, ...target }) });
    } catch (error) {
      patch({ error: errorText(error) });
    }
  }

  // 시트의 방문 기록을 갈아 끼우며 이동합니다. 뒤로가기는 시트를 연 화면으로 갑니다.
  const openSource = (source: ChatSource) =>
    navigate((isGuardian ? ROUTES.guardianReport : ROUTES.report)(source.reportId, source.section), { replace: true });

  return (
    <Modal
      open
      placement="bottom"
      title="보고서 질문"
      titleAside={NOTICE}
      onClose={onClose}
      actions={
        <form className="cn-chat-form" onSubmit={send}>
          <TextInput
            label={<span className="sr-only">질문</span>}
            placeholder="질문을 입력하세요"
            value={draft}
            maxLength={QUESTION_MAX_LENGTH}
            onChange={(e) => setDraft(e.target.value)}
          />
          <Button type="submit" size="medium" disabled={sending || !draft.trim()}>
            보내기
          </Button>
        </form>
      }
    >
      <div className="cn-chat">
        {/* 범위는 제목 아래 칩 하나로 두고 그 자리에서 고릅니다(버튼이 선택 상자로 바뀌지 않게). */}
        <label className="cn-chat-scope">
          <span>범위</span>
          <span className="cn-chat-scope-pick">
            <select aria-label="범위" value={choice} onChange={(e) => setChoice(e.target.value)}>
              {options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            <Icon name="angle" />
          </span>
        </label>
        {turns.length === 0 ? (
          <p className="cn-chat-empty" aria-hidden="true">
            대상자 보고서에서 궁금한 것을 물어보세요
          </p>
        ) : null}
        {/* 안내 문구는 제목 줄 오른쪽(titleAside)에 있어 여기서 다시 쓰지 않습니다. */}
        {turns.length > 0 ? (
          <Button variant="tertiary" size="small" onClick={history.clear}>
            대화 지우기
          </Button>
        ) : null}
        <ol className="cn-chat-turns" aria-live="polite">
          {turns.map((turn, index) => (
            <li key={turn.id} ref={index === turns.length - 1 ? lastTurn : undefined}>
              <p className="cn-chat-question">{turn.question}</p>
              <p className="cn-chat-notice">범위: {turn.scopeLabel}</p>
              {turn.error ? (
                <p className="cn-chat-answer" role="alert">
                  {turn.error}
                </p>
              ) : turn.answer ? (
                <Answer answer={turn.answer} showStatistics={role === "SOCIAL_WORKER"} onSource={openSource} />
              ) : (
                <p className="cn-chat-answer" role="status">
                  답을 찾고 있습니다
                </p>
              )}
            </li>
          ))}
        </ol>
      </div>
    </Modal>
  );
}

function Answer({ answer, showStatistics, onSource }: { answer: ChatAnswer; showStatistics: boolean; onSource: (source: ChatSource) => void }) {
  return (
    <div className="cn-chat-answer">
      {answer.sentences.length === 0 ? <p>보고서에서 찾을 수 없습니다</p> : null}
      {answer.sentences.map((sentence, i) => (
        <p key={i}>
          {sentence.text}
          {sentence.sourceNos.map((no) => (
            <sup key={no}>[{no}]</sup>
          ))}
        </p>
      ))}
      {showStatistics && answer.statisticsLink ? <Link to={ROUTES.statistics}>통계 화면 열기</Link> : null}
      {answer.sources.length > 0 ? (
        <ul className="cn-chat-sources" aria-label="출처">
          {answer.sources.map((source) => (
            <li key={source.no}>
              <button type="button" className="cn-chat-source" onClick={() => onSource(source)}>
                [{source.no}] {dateLabel(source.reportDate)} {REPORT_TYPE_LABEL[source.reportType]} · {source.sectionName}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
