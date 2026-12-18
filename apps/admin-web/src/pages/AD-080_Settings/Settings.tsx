import { Alert, Badge, Button, Card, ForbiddenNotice, ListState } from "@ai-care/ui";
import type { DetectionProfile, DetectionSettingItem, DetectionSettingsResponse } from "@ai-care/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isForbidden } from "../../api/index.js";
import { useServices } from "../../session/SessionProvider.js";
import { FallSensitivitySection } from "./FallSensitivitySection.js";
import { LlmModelSection } from "./LlmModelSection.js";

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
 * - 키 이름은 설정 파일의 이름 그대로(`구역.키`) 보여 파일과 견줄 수 있게 합니다.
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
    <>
      <h1 className="text-big font-bold text-fg-strong">설정값 조회</h1>
      <Alert tone="info">
        설정값 표는 읽기 전용입니다. 값은 이 화면에서 바꿀 수 없고, Git의 설정 파일(config/detection.yaml)을 고쳐 배포해야 바뀝니다. 이 화면에서는 LLM 모델 별칭과 낙상 감지 민감도 묶음만 고를 수 있습니다.
      </Alert>
      <Card
        title="현재 프로필"
        titleAs="h2"
        aside={
          <Button variant="secondary" size="small" onClick={() => void fetchSettings()} disabled={load.kind === "loading"}>
            새로 고침
          </Button>
        }
      >
        {load.kind === "loading" ? <ListState state="loading" /> : null}
        {load.kind === "error" ? <ListState state="error" errorMessage="설정값을 불러오지 못했습니다." onRetry={() => void fetchSettings()} /> : null}
        {load.kind === "forbidden" ? <ForbiddenNotice onHome={() => void fetchSettings()}>관리자 권한이 바뀌었을 수 있습니다.</ForbiddenNotice> : null}
        {load.kind === "ready" ? (
          <p className="flex flex-wrap items-center gap-2">
            <Badge tone={load.data.profile === "demo" ? "warning" : "information"} size="large">
              {PROFILE_LABEL[load.data.profile]}
            </Badge>
            <span className="text-meta text-fg-subtle">설정 파일의 profile 값: {load.data.profile}</span>
          </p>
        ) : null}
      </Card>

      <LlmModelSection />

      <FallSensitivitySection configPollMin={configPollMin} onSaved={() => void fetchSettings()} />

      {load.kind === "ready" && sections.length === 0 ? (
        <Card title="설정값" titleAs="h2">
          <ListState state="empty" emptyMessage="설정값이 없습니다." />
        </Card>
      ) : null}
      {sections.map((section) => (
        <Card key={section.name} title={section.name} titleAs="h2">
          <table className="w-full text-left">
            <caption className="sr-only">{section.name} 설정값</caption>
            <thead className="border-b border-border text-meta text-fg-subtle">
              <tr>
                <th scope="col" className="py-2 pr-4">키</th>
                <th scope="col" className="py-2">값</th>
              </tr>
            </thead>
            <tbody>
              {section.items.map((item) => (
                <tr key={item.key} className="border-b border-divider">
                  <th scope="row" className="py-2 pr-4 font-normal">{item.key}</th>
                  <td className="py-2">{valueText(item.value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      ))}
    </>
  );
}
