import { AgencyCreateRequest, type AgencyListItem, type AgencyUpdateRequest } from "@ai-care/contracts";
import { Alert, Button, Card, ForbiddenNotice, ListState, TextInput } from "@ai-care/ui";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, isForbidden } from "../../api/index.js";
import { useServices } from "../../session/SessionProvider.js";

type Field = keyof AgencyCreateRequest;
type Values = Record<Field, string>;

const FIELDS: readonly { key: Field; label: string; maxLength: number; type?: "email" | "tel"; hint?: string; message: string }[] = [
  { key: "sido", label: "시·도", maxLength: 30, message: "시·도를 입력해 주세요." },
  { key: "sigungu", label: "시·군·구", maxLength: 30, message: "시·군·구를 입력해 주세요." },
  { key: "name", label: "기관명", maxLength: 100, message: "기관명을 입력해 주세요." },
  {
    key: "reportEmail",
    label: "대표 이메일",
    maxLength: 254,
    type: "email",
    hint: "기관용 보고서를 받는 주소입니다. SES 샌드박스에서 검증한 주소만 넣어 주세요.",
    message: "이메일 주소 형식으로 입력해 주세요.",
  },
  { key: "phone", label: "대표 전화", maxLength: 30, type: "tel", message: "대표 전화를 입력해 주세요." },
];

const EMPTY: Values = { sido: "", sigungu: "", name: "", reportEmail: "", phone: "" };

type Load = { kind: "loading" } | { kind: "error" } | { kind: "forbidden" } | { kind: "ready"; items: AgencyListItem[] };

/** 열린 폼. `agency`가 `null`이면 등록입니다. */
type Editor = { agency: AgencyListItem | null; values: Values; errors: Partial<Values> };

/** `AD-030` 기관(명세 05장 9, 02 F-RCP-01, 이슈 #173): 기관 표와 등록·수정 폼. 삭제는 없습니다. */
export function Agencies() {
  const { api } = useServices();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [editor, setEditor] = useState<Editor | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoad({ kind: "loading" });
    try {
      setLoad({ kind: "ready", items: await api.listAgencies() });
    } catch (error) {
      setLoad(isForbidden(error) ? { kind: "forbidden" } : { kind: "error" });
    }
  }, [api]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  function open(agency: AgencyListItem | null) {
    setNotice(null);
    setFormError(null);
    const values = agency ? { sido: agency.sido, sigungu: agency.sigungu, name: agency.name, reportEmail: agency.reportEmail, phone: agency.phone } : EMPTY;
    setEditor({ agency, values, errors: {} });
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!editor || saving) return;
    setFormError(null);
    const checked = AgencyCreateRequest.safeParse(editor.values);
    if (!checked.success) {
      const bad = new Set(checked.error.issues.map((issue) => issue.path[0]));
      setEditor({ ...editor, errors: Object.fromEntries(FIELDS.filter((f) => bad.has(f.key)).map((f) => [f.key, f.message])) });
      return;
    }
    const { agency } = editor;
    // 수정은 바뀐 항목만 보냅니다.
    const changed: AgencyUpdateRequest = agency ? Object.fromEntries(Object.entries(checked.data).filter(([key, value]) => agency[key as Field] !== value)) : {};
    if (agency && Object.keys(changed).length === 0) {
      setFormError("바뀐 항목이 없습니다.");
      return;
    }
    setEditor({ ...editor, errors: {} });
    setSaving(true);
    try {
      const saved = agency ? await api.updateAgency(agency.id, changed) : await api.createAgency(checked.data);
      setEditor(null);
      setNotice(`${saved.name}을(를) 저장했습니다.`);
      await loadAll();
    } catch (error) {
      setFormError(error instanceof ApiError ? error.message : "저장하지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
    } finally {
      setSaving(false);
    }
  }

  const title = editor?.agency ? "기관 수정" : "기관 등록";

  return (
    <>
      <h1 className="text-big font-bold text-fg-strong">기관</h1>
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      <Card
        title="기관 목록"
        titleAs="h2"
        aside={
          load.kind === "ready" ? (
            <Button size="small" onClick={() => open(null)} disabled={saving}>
              기관 등록
            </Button>
          ) : null
        }
      >
        {load.kind === "loading" ? <ListState state="loading" /> : null}
        {load.kind === "error" ? <ListState state="error" errorMessage="기관 목록을 불러오지 못했습니다." onRetry={() => void loadAll()} /> : null}
        {load.kind === "forbidden" ? <ForbiddenNotice onHome={() => void loadAll()}>관리자 권한이 바뀌었을 수 있습니다.</ForbiddenNotice> : null}
        {load.kind === "ready" && load.items.length === 0 ? (
          <ListState
            state="empty"
            emptyMessage="등록된 기관이 없습니다."
            emptyAction={
              <Button variant="secondary" size="medium" onClick={() => open(null)}>
                기관 등록
              </Button>
            }
          />
        ) : null}
        {load.kind === "ready" && load.items.length > 0 ? (
          <table className="w-full text-left">
            <caption className="sr-only">등록된 기관</caption>
            <thead className="border-b border-border text-meta text-fg-subtle">
              <tr>
                {["시·도", "시·군·구", "기관명", "대표 이메일", "대표 전화", "처리"].map((head) => (
                  <th key={head} scope="col" className="py-2 pr-4">
                    {head}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {load.items.map((agency) => (
                <tr key={agency.id} className="border-b border-divider">
                  <td className="py-2 pr-4">{agency.sido}</td>
                  <td className="py-2 pr-4">{agency.sigungu}</td>
                  <th scope="row" className="py-2 pr-4 font-bold">
                    {agency.name}
                  </th>
                  <td className="py-2 pr-4">{agency.reportEmail}</td>
                  <td className="py-2 pr-4">{agency.phone}</td>
                  <td className="py-2">
                    <Button variant="secondary" size="small" onClick={() => open(agency)} disabled={saving} aria-label={`${agency.name} 수정`}>
                      수정
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </Card>

      {editor ? (
        <Card title={title} titleAs="h2">
          <form aria-label={title} noValidate onSubmit={(e) => void onSubmit(e)} className="flex flex-col gap-4">
            {formError ? <Alert tone="danger">{formError}</Alert> : null}
            {FIELDS.map((f) => (
              <TextInput
                key={f.key}
                label={`${f.label} (필수)`}
                type={f.type}
                hint={f.hint}
                maxLength={f.maxLength}
                value={editor.values[f.key]}
                onChange={(e) => setEditor({ ...editor, values: { ...editor.values, [f.key]: e.target.value } })}
                error={editor.errors[f.key]}
              />
            ))}
            <span className="flex flex-wrap gap-2">
              <Button type="submit" size="medium" disabled={saving}>
                {saving ? "저장하는 중" : "저장"}
              </Button>
              <Button variant="secondary" size="medium" onClick={() => setEditor(null)} disabled={saving}>
                취소
              </Button>
            </span>
          </form>
        </Card>
      ) : null}
    </>
  );
}
