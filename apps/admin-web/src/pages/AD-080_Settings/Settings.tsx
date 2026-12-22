import { Badge, Button, Card, Icon, ListState } from "@ai-care/ui";
import type { DetectionProfile, DetectionSettingItem, DetectionSettingsResponse } from "@ai-care/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isForbidden } from "../../api/index.js";
import { Forbidden } from "../../components/Forbidden.js";
import { useServices } from "../../session/SessionProvider.js";
import { FallSensitivitySection } from "./FallSensitivitySection.js";
import { LlmModelSection } from "./LlmModelSection.js";
import { SECTION_LABEL, SETTING_LABEL } from "./settingLabels.js";

// 화면 문구는 명세 01장 5의 이름입니다(운영·시연).
const PROFILE_LABEL: Record<DetectionProfile, string> = { operation: "운영", demo: "시연" };

type Load = { kind: "loading" } | { kind: "error" } | { kind: "forbidden" } | { kind: "ready"; data: DetectionSettingsResponse };

interface Section {
  name: string;
  items: DetectionSettingItem[];
}

/** `구역.키` 줄을 구역별로 모읍니다. 구역과 줄의 순서는 서버가 준 순서 그대로입니다. */
function sectionsOf(items: DetectionSettingItem[]): Section[] {
  const sections = new Map<string, DetectionSettingItem[]>();
  for (const item of items) {
    const dot = item.key.indexOf(".");
    const name = dot > 0 ? item.key.slice(0, dot) : item.key;
    const list = sections.get(name);
    if (list) list.push(item);
    else sections.set(name, [item]);
  }
  return [...sections].map(([name, list]) => ({ name, items: list }));
}

/** 값을 글자로 바꿉니다. 비어 있는 값(`null`)은 빈칸 대신 "비어 있음"으로 적습니다. */
function valueText(value: DetectionSettingItem["value"]): string {
  if (value === null) return "비어 있음";
  if (Array.isArray(value)) return value.length > 0 ? value.join(", ") : "비어 있음";
  if (typeof value === "boolean") return value ? "예" : "아니오";
  return String(value);
}

/**
 * `AD-080` 설정값 조회(명세 05장 9, 02 F-ADM-04, 이슈 #198·#673·#417).
 * - 현재 프로필(운영·시연)과 그 프로필을 적용한 설정값 표를 읽기 전용으로 보입니다. 값은 Git의 `config/detection.yaml`에서만 바꿉니다.
 *   표의 값은 관리자가 고른 낙상 감지 민감도 묶음이 반영된 값입니다(#673).
 * - 설정값 표에는 입력칸·저장 버튼을 두지 않습니다. 관리자가 바꿀 수 있는 것은 위 "LLM 모델" 구역의 작업별 별칭(#417)과 "낙상 감지 민감도" 구역의 묶음 이름(#673)뿐입니다.
 * - 줄마다 한글 이름을 먼저 보이고(`settingLabels.ts`), 그 아래에 설정 파일의 이름(`구역.키`)을 그대로 보여 파일과 견줄 수 있게 합니다.
 * - 서버는 조회할 때마다 감사 로그를 남깁니다.
 */
export function Settings() {
  const { api } = useServices();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  // 늦게 온 응답이 새 응답을 덮지 않게 합니다.
  const generation = useRef(0);

  const fetchSettings = useCallback(async () => {
    const gen = ++generation.current;
    setLoad({ kind: "loading" });
    try {
      const data = await api.getDetectionSettings();
      if (gen !== generation.current) return;
      setLoad({ kind: "ready", data });
    } catch (error) {
      if (gen !== generation.current) return;
      setLoad(isForbidden(error) ? { kind: "forbidden" } : { kind: "error" });
    }
  }, [api]);

  useEffect(() => {
    void fetchSettings();
  }, [fetchSettings]);

  const sections = useMemo(() => (load.kind === "ready" ? sectionsOf(load.data.items) : []), [load]);
  // 저장 뒤 안내의 N(`device.config_poll_min`, 분). 설정값 표에서 읽습니다.
  const configPollMin = useMemo(() => {
    if (load.kind !== "ready") return null;
    const value = load.data.items.find((item) => item.key === "device.config_poll_min")?.value;
    return typeof value === "number" ? value : null;
  }, [load]);

  return (
    <div className="cn-admin-page">
      <div className="cn-admin-head">
        <h1>설정값 조회</h1>
        <Button variant="secondary" size="small" className="cn-act-gray" onClick={() => void fetchSettings()} disabled={load.kind === "loading"}>
          새로 고침
        </Button>
        <p className="cn-admin-note">
          설정값 표는 읽기 전용입니다. 값은 이 화면에서 바꿀 수 없고, Git의 설정 파일(config/detection.yaml)을 고쳐 배포해야 바뀝니다. 이 화면에서는 LLM 모델 별칭과 낙상 감지 민감도 묶음만 고를 수 있습니다.
        </p>
      </div>
      <Card title="현재 프로필" titleAs="h2">
        {load.kind === "loading" ? <ListState state="loading" /> : null}
        {load.kind === "error" ? <ListState state="error" errorMessage="설정값을 불러오지 못했습니다." onRetry={() => void fetchSettings()} /> : null}
        {load.kind === "forbidden" ? <Forbidden onHome={() => void fetchSettings()} /> : null}
        {load.kind === "ready" ? (
          <p className="flex flex-wrap items-center gap-2">
            <Badge tone={load.data.profile === "demo" ? "warning" : "information"}>
              {PROFILE_LABEL[load.data.profile]}
            </Badge>
            <span className="text-meta text-fg-subtle">설정 파일의 profile 값: {load.data.profile}</span>
          </p>
        ) : null}
      </Card>

      <div className="cn-admin-pair">
        <LlmModelSection />
        <FallSensitivitySection configPollMin={configPollMin} onSaved={() => void fetchSettings()} />
      </div>

      {load.kind === "ready" && sections.length === 0 ? (
        <Card title="설정값" titleAs="h2">
          <ListState state="empty" emptyMessage="설정값이 없습니다." />
        </Card>
      ) : null}
      {sections.length > 0 ? (
        <section className="cn-admin-folds" aria-labelledby="settings-values">
          <h2 id="settings-values">설정값</h2>
          {/* 줄이 170개 가까이 되어 구역마다 상자로 나누고 접어 둡니다. */}
          {sections.map((section) => {
            const title = SECTION_LABEL[section.name] ?? section.name;
            return (
              <details key={section.name}>
                <summary>
                  <h3>{title}</h3>
                  <span>{section.items.length}개</span>
                  <Icon name="angle" />
                </summary>
                <table className="cn-admin-table cn-admin-values">
                  <caption className="sr-only">{title} 설정값</caption>
                  <thead>
                    <tr>
                      <th scope="col">항목</th>
                      <th scope="col">값</th>
                    </tr>
                  </thead>
                  <tbody>
                    {section.items.map((item) => {
                      const [name, unit] = SETTING_LABEL[item.key] ?? [];
                      return (
                        <tr key={item.key}>
                          <th scope="row">
                            {name ? <span>{name}</span> : null} <code>{item.key}</code>
                          </th>
                          <td>
                            <span>{valueText(item.value)}</span>
                            {unit && item.value !== null ? <span className="unit">{unit}</span> : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </details>
            );
          })}
        </section>
      ) : null}
    </div>
  );
}
