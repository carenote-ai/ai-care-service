import { Alert, Button, Card, Checkbox, ChoiceChips, ForbiddenNotice, ListState, TextArea, TextInput } from "@ai-care/ui";
import { ValidationFailedDetails, type BenefitType, type CareGroup } from "@ai-care/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { ApiError, isInaccessible } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import {
  checkForm,
  emptyForm,
  formOf,
  hasExtraError,
  serverFieldErrors,
  updateBodyOf,
  type FieldErrors,
  type RecipientForm as FormValues,
  type WriteOnlyField,
} from "../../features/recipientManage/form.js";
import { BENEFIT_TYPE, CARE_GROUP, GENDER, kstToday } from "../../features/recipientManage/labels.js";
import { MANAGED_RECIPIENTS_KEY, useRecipientEditView } from "../../features/recipientManage/queries.js";
import { ROUTES } from "../../routes.js";
import { roleHome } from "../../session/destination.js";
import { useServices, useSession } from "../../session/SessionProvider.js";
import type { RecipientDetailLocationState } from "../ST-040_RecipientDetail/index.js";
import type { StaffAssignmentLocationState } from "../SW-052_StaffAssignment/index.js";

const YES_NO = [
  { value: "yes", label: "예" },
  { value: "no", label: "아니오" },
] as const;

const options = <V extends string>(labels: Record<V, string>) => (Object.keys(labels) as V[]).map((value) => ({ value, label: labels[value] }));

const INVALID_MESSAGE = "입력값을 확인해 주세요. 표시한 항목을 고쳐야 저장됩니다.";

/**
 * SW-051 대상자 등록·수정(명세 05장 SW-051, 02 F-RCP-02 표와 6번, 이슈 #485).
 * 입력 항목과 검증은 관리자 `AD-041`과 같고, 소속 기관 칸은 없습니다(서버가 본인 기관으로 정함).
 * 상세 주소·비상연락망·생활환경·기저질환은 쓰기만 합니다: 수정할 때는 저장된 값을 보여 주지 않고, "새로 입력"을 고른 칸만 보냅니다
 * (01장 3 열람 범위, 부록 B 352번, 보안 확인 전). 상태 변경·"주소 확인함"은 관리자 화면에 있습니다.
 * 한 화면에 위쪽 "필수"(8칸과 동의 체크)와 접힌 "추가 정보 (나중에 입력 가능)" 두 구역을 둡니다. 새 등록은 서비스 개시일이 오늘,
 * 대상구분이 "일반"이고, 동의를 체크하면 동의일이 오늘로 채워집니다(05장 SW-051, 부록 B 356번 `[제안]`, #957).
 * 등록하면 담당자 배정(`SW-052`)으로 갑니다.
 */
export function RecipientForm() {
  const { recipientId } = useParams();
  const isEdit = recipientId !== undefined;
  const { api } = useServices();
  const { me } = useSession();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const editView = useRecipientEditView(recipientId);
  const [form, setForm] = useState<FormValues>(() => emptyForm(kstToday()));
  const [extraOpen, setExtraOpen] = useState(false);
  const [original, setOriginal] = useState<FormValues | null>(null);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // 수정 화면은 서버 값이 오면 한 번만 폼에 채웁니다(입력 중에 다시 받아도 덮어쓰지 않게).
  useEffect(() => {
    if (editView.data && original === null) {
      const loaded = formOf(editView.data);
      setForm(loaded);
      setOriginal(loaded);
    }
  }, [editView.data, original]);

  function set<K extends keyof FormValues>(key: K, value: FormValues[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  function setReplace(field: WriteOnlyField, on: boolean) {
    // 새로 입력을 끄면 입력한 값도 지워 실수로 보내지 않게 합니다.
    setForm((prev) => ({
      ...prev,
      replace: { ...prev.replace, [field]: on },
      ...(on ? {} : { [field]: field === "emergencyContacts" ? [] : "" }),
    }));
  }

  function setContact(index: number, key: "name" | "relationship" | "phone", value: string) {
    setForm((prev) => ({ ...prev, emergencyContacts: prev.emergencyContacts.map((c, i) => (i === index ? { ...c, [key]: value } : c)) }));
  }

  /** 동의 체크: 켜면 동의일을 오늘로 채우고(이미 있으면 둠), 끄면 비웁니다. */
  function setConsent(key: "collectionConsentDate" | "healthConsentDate", on: boolean) {
    setForm((prev) => ({ ...prev, [key]: on ? prev[key] || kstToday() : "" }));
  }

  function showErrors(next: FieldErrors) {
    setErrors(next);
    if (hasExtraError(next)) setExtraOpen(true);
  }

  const location = useLocation();
  /**
   * 수정은 `ST-040`의 "정보 수정"에서 들어오므로 그 화면으로 돌아갑니다(05장 SW-050·ST-040, 부록 B 356번, #1052). 새 등록은 목록(`SW-050`)입니다.
   * 앱 안에서 들어왔으면 앞 화면으로 돌아가 `ST-040`이 두 번 쌓이지 않게 하고, 주소를 바로 열었으면 `ST-040`으로 바꿉니다.
   */
  const back = () => {
    if (!isEdit) navigate(ROUTES.socialWorkerRecipients);
    else if (location.key !== "default") navigate(-1);
    else navigate(ROUTES.recipient(recipientId), { replace: true });
  };

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (saving || (isEdit && (!editView.data || original === null))) return;
    setFormError(null);
    setNotice(null);
    const checked = checkForm(form);
    if (!checked.ok) {
      showErrors(checked.errors);
      setFormError(INVALID_MESSAGE);
      return;
    }
    setErrors({});
    const body = isEdit && original ? updateBodyOf(original, form, checked.body) : null;
    if (isEdit && !body) {
      setNotice("바뀐 항목이 없습니다.");
      return;
    }
    setSaving(true);
    try {
      if (isEdit && body) {
        await api.updateRecipient(recipientId, body);
        await Promise.all([queryClient.invalidateQueries({ queryKey: ["recipients"] }), queryClient.invalidateQueries({ queryKey: [MANAGED_RECIPIENTS_KEY] })]);
        navigate(ROUTES.recipient(recipientId), { replace: true, state: { saved: "updated" } satisfies RecipientDetailLocationState });
      } else {
        const created = await api.createRecipient(checked.body);
        await queryClient.invalidateQueries({ queryKey: [MANAGED_RECIPIENTS_KEY] });
        // 등록한 사회복지사는 서버가 같은 트랜잭션에서 배정해 두었습니다. 이어서 1·2차를 배정합니다(F-RCP-03).
        navigate(ROUTES.staffAssignment(created.id), { replace: true, state: { created: true } satisfies StaffAssignmentLocationState });
      }
    } catch (error) {
      if (error instanceof ApiError && error.code === "VALIDATION_FAILED") {
        const details = ValidationFailedDetails.safeParse(error.details);
        if (details.success) showErrors(serverFieldErrors(form, details.data));
        setFormError(INVALID_MESSAGE);
      } else {
        setFormError(error instanceof ApiError ? error.message : "저장하지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
      }
    } finally {
      setSaving(false);
    }
  }

  const title = isEdit ? "대상자 수정" : "대상자 등록";

  // 사회복지사의 화면입니다. 다른 역할이 주소로 열면 입력 칸을 보이지 않습니다(#1064). 저장은 서버가 어차피 막습니다.
  if (me && me.role !== "SOCIAL_WORKER") {
    return (
      <AppShell title={title} onBack={() => navigate(roleHome(me.role))}>
        <ForbiddenNotice onHome={() => navigate(roleHome(me.role))} />
      </AppShell>
    );
  }

  if (isEdit && (editView.isPending || editView.isError || original === null)) {
    return (
      <AppShell title={title} onBack={() => back()}>
        {editView.isError ? (
          isInaccessible(editView.error) ? (
            <ForbiddenNotice onHome={() => back()}>배정된 대상자만 고칠 수 있습니다.</ForbiddenNotice>
          ) : (
            <ListState state="error" errorMessage="대상자 정보를 불러오지 못했습니다." onRetry={() => void editView.refetch()} />
          )
        ) : (
          <ListState state="loading" />
        )}
      </AppShell>
    );
  }

  const err = (field: string) => errors[field];

  /** 쓰기 전용 칸: 수정할 때는 "새로 입력"을 골라야 입력칸이 열립니다. 새 등록은 그대로 입력합니다. */
  const writeOnly = (field: WriteOnlyField, label: string, input: ReactNode) =>
    isEdit ? (
      <div className="flex flex-col gap-3">
        <Checkbox
          label={`${label} 새로 입력`}
          description="저장된 값은 보이지 않습니다. 바꿀 때만 골라 새로 입력하세요. 고르지 않으면 그대로 둡니다."
          checked={form.replace[field]}
          onChange={(e) => setReplace(field, e.target.checked)}
        />
        {form.replace[field] ? input : null}
      </div>
    ) : (
      input
    );

  return (
    <AppShell title={title} onBack={() => back()}>
      {editView.data ? (
        <p className="text-meta text-fg-subtle">
          {editView.data.name} · {editView.data.recipientCode}
        </p>
      ) : null}
      <form aria-label={title} noValidate onSubmit={(e) => void onSubmit(e)} className="flex flex-col gap-6">
        {formError ? (
          <Alert tone="danger" title="저장하지 못했습니다">
            {formError}
          </Alert>
        ) : null}
        {notice ? <Alert tone="info">{notice}</Alert> : null}

        <Card title="필수" titleAs="h2">
          <TextInput label="성명 (필수)" value={form.name} onChange={(e) => set("name", e.target.value)} error={err("name")} maxLength={50} />
          <TextInput label="생년월일 (필수)" type="date" value={form.birthDate} onChange={(e) => set("birthDate", e.target.value)} error={err("birthDate")} />
          <ChoiceChips label="성별 (필수)" options={options(GENDER)} value={form.gender || null} onChange={(v) => set("gender", v)} error={err("gender")} />
          <TextInput
            label="주소 — 읍·면·동까지 (필수)"
            value={form.addressRegion}
            onChange={(e) => set("addressRegion", e.target.value)}
            error={err("addressRegion")}
            maxLength={100}
          />
          {writeOnly(
            "addressDetail",
            "상세 주소",
            <TextInput
              label="상세 주소 (필수)"
              value={form.addressDetail}
              onChange={(e) => set("addressDetail", e.target.value)}
              error={err("addressDetail")}
              hint="암호화해 저장합니다. 저장한 뒤 이 화면에서 다시 보이지 않고, 담당자에게는 사건 대응 화면에서만 보입니다."
              maxLength={200}
              autoComplete="off"
            />,
          )}
          <ChoiceChips<CareGroup> label="대상구분 (필수)" options={options(CARE_GROUP)} value={form.careGroup || null} onChange={(v) => set("careGroup", v)} error={err("careGroup")} />
          <ChoiceChips<BenefitType> label="수급여부 (필수)" options={options(BENEFIT_TYPE)} value={form.benefitType || null} onChange={(v) => set("benefitType", v)} error={err("benefitType")} />
          <TextInput
            label="서비스 개시일 (필수)"
            type="date"
            value={form.serviceStartDate}
            onChange={(e) => set("serviceStartDate", e.target.value)}
            error={err("serviceStartDate")}
          />
          <fieldset className="flex flex-col gap-3">
            <legend className="font-bold text-fg-strong">동의</legend>
            <p className="text-meta text-fg-subtle">저장할 때는 비워도 됩니다. 비우면 운영 준비 체크리스트에 남고, 두 동의가 없으면 운영을 시작할 수 없습니다.</p>
            <Checkbox
              label="수집 동의 받음"
              checked={form.collectionConsentDate !== ""}
              onChange={(e) => setConsent("collectionConsentDate", e.target.checked)}
              error={form.collectionConsentDate === "" ? err("collectionConsentedAt") : undefined}
            />
            {form.collectionConsentDate !== "" ? (
              <TextInput
                label="수집 동의일"
                type="date"
                value={form.collectionConsentDate}
                onChange={(e) => set("collectionConsentDate", e.target.value)}
                error={err("collectionConsentedAt")}
              />
            ) : null}
            <Checkbox
              label="건강정보 처리 동의 받음"
              description="안부확인 기록과 기저질환은 민감정보라 따로 동의를 받습니다."
              checked={form.healthConsentDate !== ""}
              onChange={(e) => setConsent("healthConsentDate", e.target.checked)}
              error={form.healthConsentDate === "" ? err("healthConsentedAt") : undefined}
            />
            {form.healthConsentDate !== "" ? (
              <TextInput
                label="건강정보 처리 동의일"
                type="date"
                value={form.healthConsentDate}
                onChange={(e) => set("healthConsentDate", e.target.value)}
                error={err("healthConsentedAt")}
              />
            ) : null}
          </fieldset>
          {!isEdit ? <p className="text-meta text-fg-subtle">소속 기관은 내 기관으로 등록됩니다.</p> : null}
        </Card>

        <section className="flex flex-col gap-4" aria-label="추가 정보">
          <Button variant="tertiary" size="medium" aria-expanded={extraOpen} aria-controls="sw051-extra" onClick={() => setExtraOpen((open) => !open)}>
            {extraOpen ? "추가 정보 접기" : "추가 정보 (나중에 입력 가능)"}
          </Button>
          {extraOpen ? (
            <div id="sw051-extra" className="flex flex-col gap-6">
              <Card title="연락처·돌봄 정보" titleAs="h2">
                <TextInput label="전화번호" type="tel" value={form.phone} onChange={(e) => set("phone", e.target.value)} error={err("phone")} maxLength={30} autoComplete="off" />
                <ChoiceChips label="특화지원 여부" options={YES_NO} value={form.isSpecializedSupport ? "yes" : "no"} onChange={(v) => set("isSpecializedSupport", v === "yes")} />
                {writeOnly(
                  "emergencyContacts",
                  "비상연락망",
                  <fieldset className="flex flex-col gap-4">
                    <legend className="font-bold text-fg-strong">비상연락망</legend>
                    <p className="text-meta text-fg-subtle">
                      {isEdit ? "새로 입력한 목록으로 바뀝니다. 비워 두면 바꾸지 않습니다. " : ""}암호화해 저장하고, 저장한 뒤 이 화면에서 다시 보이지 않습니다.
                    </p>
                    {form.emergencyContacts.length === 0 ? <p className="text-meta text-fg-subtle">입력한 비상연락처가 없습니다.</p> : null}
                    {form.emergencyContacts.map((contact, index) => (
                      <div key={index} className="flex flex-wrap items-end gap-4 border-b border-divider pb-4">
                        <TextInput
                          label={`비상연락처 ${index + 1} 이름`}
                          value={contact.name}
                          onChange={(e) => setContact(index, "name", e.target.value)}
                          error={err(`emergencyContacts.${index}.name`)}
                          maxLength={50}
                        />
                        <TextInput
                          label={`비상연락처 ${index + 1} 관계`}
                          value={contact.relationship}
                          onChange={(e) => setContact(index, "relationship", e.target.value)}
                          error={err(`emergencyContacts.${index}.relationship`)}
                          maxLength={50}
                        />
                        <TextInput
                          label={`비상연락처 ${index + 1} 전화번호`}
                          type="tel"
                          value={contact.phone}
                          onChange={(e) => setContact(index, "phone", e.target.value)}
                          error={err(`emergencyContacts.${index}.phone`)}
                          maxLength={30}
                          autoComplete="off"
                        />
                        <Button
                          variant="tertiary"
                          size="medium"
                          aria-label={`비상연락처 ${index + 1} 빼기`}
                          onClick={() => set("emergencyContacts", form.emergencyContacts.filter((_, i) => i !== index))}
                        >
                          빼기
                        </Button>
                      </div>
                    ))}
                    {form.emergencyContacts.length < 10 ? (
                      <Button variant="secondary" size="medium" onClick={() => set("emergencyContacts", [...form.emergencyContacts, { name: "", relationship: "", phone: "" }])}>
                        비상연락처 추가
                      </Button>
                    ) : null}
                  </fieldset>,
                )}
                {writeOnly(
                  "livingNotes",
                  "생활환경 일반사항",
                  <TextArea
                    label="생활환경 일반사항"
                    value={form.livingNotes}
                    onChange={(v) => set("livingNotes", v)}
                    maxLength={500}
                    hint={isEdit ? "가족·경제·건강 요약. 비워 두면 바꾸지 않습니다." : "가족·경제·건강 요약. 기관용 보고서에만 씁니다."}
                    error={err("livingNotes")}
                  />,
                )}
                {writeOnly(
                  "healthNotes",
                  "기저질환·주의사항",
                  <TextArea
                    label="기저질환·주의사항"
                    value={form.healthNotes}
                    onChange={(v) => set("healthNotes", v)}
                    maxLength={300}
                    hint={isEdit ? "암호화해 저장합니다. 비워 두면 바꾸지 않습니다." : "암호화해 저장합니다. AI 참고용이며 보호자용에서 뺍니다."}
                    error={err("healthNotes")}
                  />,
                )}
              </Card>

              <Card title="감지 정보" titleAs="h2">
                <p className="text-meta text-fg-subtle">평소 취침 시간대(한국 시간). 누워 있음 판단에 씁니다. 기본은 22:00~06:00입니다.</p>
                <TextInput label="취침 시작 (필수)" type="time" value={form.sleepStart} onChange={(e) => set("sleepStart", e.target.value)} error={err("sleepStart")} />
                <TextInput label="취침 종료 (필수)" type="time" value={form.sleepEnd} onChange={(e) => set("sleepEnd", e.target.value)} error={err("sleepEnd")} />
              </Card>

              <Card title="실시간 영상 열람 동의" titleAs="h2">
                <ChoiceChips
                  label="실시간 영상 열람 동의"
                  options={YES_NO}
                  value={form.isLiveVideoConsented ? "yes" : "no"}
                  onChange={(v) =>
                    setForm((prev) => ({ ...prev, isLiveVideoConsented: v === "yes", liveVideoConsentDate: v === "yes" ? prev.liveVideoConsentDate || kstToday() : prev.liveVideoConsentDate }))
                  }
                />
                {form.isLiveVideoConsented ? (
                  <TextInput
                    label="실시간 영상 열람 동의일"
                    type="date"
                    value={form.liveVideoConsentDate}
                    onChange={(e) => set("liveVideoConsentDate", e.target.value)}
                    error={err("liveVideoConsentedAt")}
                    hint="동의한 경우에만 사건 때 영상을 송출합니다."
                  />
                ) : null}
              </Card>
            </div>
          ) : null}
        </section>

        <div className="flex gap-4">
          <Button type="submit" size="medium" disabled={saving}>
            {saving ? "저장하는 중" : "저장"}
          </Button>
          <Button variant="secondary" size="medium" onClick={() => back()} disabled={saving}>
            취소
          </Button>
        </div>
      </form>
    </AppShell>
  );
}
