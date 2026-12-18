import { Alert, Badge, Button, Card, ListState, Select } from "@ai-care/ui";
import type { LlmModelSettingsResponse, LlmModelTaskSetting, LlmTask } from "@ai-care/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { isForbidden } from "../../api/index.js";
import { useServices } from "../../session/SessionProvider.js";

// 화면 글자는 명세 05장 9 `AD-080`과 02 F-ADM-04의 작업 이름입니다(문서 추출, 보고서 생성, 보고서 챗봇). 내부 값은 `LlmTask`입니다.
export const TASK_LABEL: Record<LlmTask, string> = { DOCUMENT_EXTRACT: "문서 추출", DAILY_REPORT: "보고서 생성", CHAT: "보고서 챗봇" };
/** 처음 값이 허용 목록에 없을 때 "처음 값으로 되돌리기"를 고르는 선택지의 값. 저장할 때 `modelAlias: null`로 보냅니다. */
const DEFAULT_CHOICE = "";

type Load = { kind: "loading" } | { kind: "error" } | { kind: "forbidden" } | { kind: "ready"; data: LlmModelSettingsResponse };
type Notice = { task: LlmTask; tone: "success" | "danger"; text: string };

/** 그 작업의 선택지: 허용 목록의 별칭. 처음 값이 허용 목록에 없으면 "처음 값" 선택지를 앞에 둡니다. */
function optionsOf(allowedModels: string[], row: LlmModelTaskSetting) {
  const options = allowedModels.map((alias) => ({ value: alias, label: alias === row.defaultModel ? `${alias} (처음 값)` : alias }));
  return allowedModels.includes(row.defaultModel) ? options : [{ value: DEFAULT_CHOICE, label: `${row.defaultModel} (처음 값)` }, ...options];
}

/** 지금 상태에 맞는 선택지 값. 처음 값이 허용 목록에 없고 처음 값을 쓰는 중이면 "처음 값" 선택지입니다. */
function choiceOf(allowedModels: string[], row: LlmModelTaskSetting): string {
  return row.isDefault && !allowedModels.includes(row.defaultModel) ? DEFAULT_CHOICE : row.modelAlias;
}

/**
 * `AD-080`의 "LLM 모델" 구역(명세 05장 9, 02 F-ADM-04, 06장 3-10, 이슈 #417).
 * - 작업(문서 추출, 보고서 생성, 보고서 챗봇)마다 지금 별칭과 처음 값인지 보이고, 허용 목록의 별칭을 골라 "저장"합니다.
 * - 저장하면 "다음 작업부터 적용됩니다"를 보입니다. 이미 만든 결과는 바뀌지 않습니다.
 * - 화면은 별칭만 압니다. 모델의 주소·키는 서버도 보내지 않습니다.
 */
export function LlmModelSection() {
  const { api } = useServices();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [choices, setChoices] = useState<Partial<Record<LlmTask, string>>>({});
  const [saving, setSaving] = useState<LlmTask | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const generation = useRef(0);

  const applyData = useCallback((data: LlmModelSettingsResponse) => {
    setLoad({ kind: "ready", data });
    setChoices(Object.fromEntries(data.tasks.map((row) => [row.task, choiceOf(data.allowedModels, row)])));
  }, []);

  const fetchModels = useCallback(async () => {
    const gen = ++generation.current;
    setLoad({ kind: "loading" });
    try {
      const data = await api.getLlmModels();
      if (gen !== generation.current) return;
      applyData(data);
    } catch (error) {
      if (gen !== generation.current) return;
      setLoad(isForbidden(error) ? { kind: "forbidden" } : { kind: "error" });
    }
  }, [api, applyData]);

  useEffect(() => {
    void fetchModels();
  }, [fetchModels]);

  async function save(data: LlmModelSettingsResponse, task: LlmTask) {
    const choice = choices[task];
    if (choice === undefined) return;
    setSaving(task);
    setNotice(null);
    try {
      const row = await api.updateLlmModel(task, choice === DEFAULT_CHOICE ? null : choice);
      generation.current++;
      applyData({ ...data, tasks: data.tasks.map((current) => (current.task === row.task ? row : current)) });
      setNotice({ task, tone: "success", text: "다음 작업부터 적용됩니다. 이미 만든 결과는 바뀌지 않습니다." });
    } catch (error) {
      setNotice({ task, tone: "danger", text: isForbidden(error) ? "관리자 권한이 바뀌었을 수 있습니다." : "저장하지 못했습니다. 허용된 모델인지 확인하고 다시 시도해 주세요." });
    } finally {
      setSaving(null);
    }
  }

  return (
    <Card title="LLM 모델" titleAs="h2">
      {load.kind === "loading" ? <ListState state="loading" /> : null}
      {load.kind === "error" ? <ListState state="error" errorMessage="LLM 모델 설정을 불러오지 못했습니다." onRetry={() => void fetchModels()} /> : null}
      {load.kind === "forbidden" ? <Alert tone="danger">관리자 권한이 바뀌었을 수 있습니다.</Alert> : null}
      {load.kind === "ready" ? (
        <div className="flex flex-col gap-4">
          <p className="text-meta text-fg-subtle">작업마다 부를 모델 별칭을 고릅니다. 고를 수 있는 별칭: {load.data.allowedModels.join(", ")}</p>
          {load.data.tasks.map((row) => (
            <section key={row.task} aria-label={TASK_LABEL[row.task]} className="flex flex-col gap-2">
              <p className="flex flex-wrap items-center gap-2">
                <span className="font-bold">{TASK_LABEL[row.task]}</span>
                <span>지금 별칭:</span>
                <Badge tone="information" size="large">
                  {row.modelAlias}
                </Badge>
                {row.isDefault ? <span className="text-meta text-fg-subtle">처음 값</span> : null}
              </p>
              <form
                className="flex flex-wrap items-end gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void save(load.data, row.task);
                }}
              >
                <Select
                  label={`${TASK_LABEL[row.task]} 모델`}
                  options={optionsOf(load.data.allowedModels, row)}
                  value={choices[row.task] ?? choiceOf(load.data.allowedModels, row)}
                  onChange={(event) => {
                    const value = event.target.value;
                    setChoices((current) => ({ ...current, [row.task]: value }));
                    setNotice(null);
                  }}
                  disabled={saving !== null}
                />
                <Button type="submit" disabled={saving !== null}>
                  저장
                </Button>
              </form>
              {notice?.task === row.task ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
            </section>
          ))}
        </div>
      ) : null}
    </Card>
  );
}
