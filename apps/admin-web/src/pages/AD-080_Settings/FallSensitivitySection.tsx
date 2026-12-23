import { Alert, Badge, Button, Card, ListState, Select } from "@ai-care/ui";
import type { FallSensitivityPreset, FallSensitivityResponse } from "@ai-care/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { isForbidden } from "../../api/index.js";
import { useServices } from "../../session/SessionProvider.js";

// 화면 글자와 한 줄 설명은 명세 05장 9 `AD-080`(12/15 사용자 결정 '가', 부록 B 327번)입니다. 내부 키는 `sit`·`high`·`normal`·`low`입니다.
export const PRESET_LABEL: Record<FallSensitivityPreset, string> = { sit: "시연(앉아도 감지)", high: "높음", normal: "보통", low: "낮음" };
export const PRESET_DESCRIPTION: Record<FallSensitivityPreset, string> = {
  sit: "앉기만 해도 낙상으로 감지. 시연 전용",
  high: "시연용. 119(모의)까지 체인을 끝까지 보여 줌",
  normal: "기본값",
  low: "확실한 낙상만 감지",
};
const ORDER: readonly FallSensitivityPreset[] = ["sit", "high", "normal", "low"];
const OPTIONS = ORDER.map((preset) => ({ value: preset, label: PRESET_LABEL[preset] }));

type Load = { kind: "loading" } | { kind: "error" } | { kind: "forbidden" } | { kind: "ready"; data: FallSensitivityResponse };

export interface FallSensitivitySectionProps {
  /** `device.config_poll_min`(감지 앱이 설정을 다시 받는 주기, 분). 설정값 표에서 읽습니다. 모르면 null */
  configPollMin: number | null;
  /** 저장한 뒤 부릅니다. 설정값 표를 다시 불러 고른 묶음이 반영된 값을 보이게 합니다. */
  onSaved: () => void;
}

/**
 * `AD-080`의 "낙상 감지 민감도" 구역(명세 05장 9, 02 F-ADM-04, 06장 3-12, 이슈 #673).
 * - 지금 묶음과 처음 값인지 보이고, 셀렉트 박스에서 네 묶음 중 하나를 골라 "저장"합니다. 키별 값은 입력하지 않습니다.
 * - 저장하면 "감지 기기는 다음 설정 받기(최대 N분) 뒤부터 적용됩니다"를 보입니다(N = `device.config_poll_min`).
 */
export function FallSensitivitySection({ configPollMin, onSaved }: FallSensitivitySectionProps) {
  const { api } = useServices();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [choice, setChoice] = useState<FallSensitivityPreset | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const generation = useRef(0);

  const fetchSensitivity = useCallback(async () => {
    const gen = ++generation.current;
    setLoad({ kind: "loading" });
    try {
      const data = await api.getFallSensitivity();
      if (gen !== generation.current) return;
      setLoad({ kind: "ready", data });
      setChoice(data.preset);
    } catch (error) {
      if (gen !== generation.current) return;
      setLoad(isForbidden(error) ? { kind: "forbidden" } : { kind: "error" });
    }
  }, [api]);

  useEffect(() => {
    void fetchSensitivity();
  }, [fetchSensitivity]);

  async function save() {
    if (!choice) return;
    setSaving(true);
    setNotice(null);
    try {
      const data = await api.updateFallSensitivity(choice);
      generation.current++;
      setLoad({ kind: "ready", data });
      setChoice(data.preset);
      const wait = configPollMin === null ? "다음 설정 받기" : `다음 설정 받기(최대 ${configPollMin}분)`;
      setNotice({ tone: "success", text: `감지 기기는 ${wait} 뒤부터 적용됩니다` });
      onSaved();
    } catch (error) {
      setNotice({ tone: "danger", text: isForbidden(error) ? "관리자 권한이 바뀌었을 수 있습니다." : "저장하지 못했습니다. 다시 시도해 주세요." });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card title="낙상 감지 민감도" titleAs="h2">
      {load.kind === "loading" ? <ListState state="loading" /> : null}
      {load.kind === "error" ? <ListState state="error" errorMessage="낙상 감지 민감도를 불러오지 못했습니다." onRetry={() => void fetchSensitivity()} /> : null}
      {load.kind === "forbidden" ? <Alert tone="danger">관리자 권한이 바뀌었을 수 있습니다.</Alert> : null}
      {load.kind === "ready" ? (
        <div className="cn-admin-settings">
          <section className="cn-admin-setting" aria-label="민감도 묶음">
            <p>
              <b>지금 묶음</b>
              <span>
                <Badge tone={load.data.preset === "sit" ? "warning" : "information"}>{PRESET_LABEL[load.data.preset]}</Badge>
                {load.data.isDefault ? <span>처음 값</span> : null}
              </span>
            </p>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <Select
                label="낙상 감지 민감도"
                options={OPTIONS}
                value={choice ?? load.data.preset}
                onChange={(event) => {
                  setChoice(event.target.value as FallSensitivityPreset);
                  setNotice(null);
                }}
                // 아래 목록과 겹치므로 다른 묶음을 골랐을 때만 그 설명을 보입니다.
                hint={choice && choice !== load.data.preset ? PRESET_DESCRIPTION[choice] : undefined}
                disabled={saving}
              />
              <Button type="submit" size="small" disabled={saving || !choice}>
                저장
              </Button>
            </form>
            {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
          </section>
          <ul className="cn-admin-note">
            {ORDER.map((preset) => (
              <li key={preset}>
                {PRESET_LABEL[preset]}: {PRESET_DESCRIPTION[preset]}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Card>
  );
}
