import { Alert, Button, Card, ChoiceChips, ForbiddenNotice, formatKstDate, ListState, TextArea, TextInput } from "@ai-care/ui";
import { ValidationFailedDetails, type AgencyListItem, type BenefitType, type CareGroup, type RecipientAdminDetail } from "@ai-care/contracts";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { generatePath, useNavigate, useParams } from "react-router-dom";
import { ApiError, isForbidden } from "../../api/index.js";
import { checkForm, emptyForm, formOf, serverFieldErrors, updateBodyOf, type FieldErrors, type RecipientForm as FormValues } from "../../features/recipients/form.js";
import { BENEFIT_TYPE, CARE_GROUP, GENDER } from "../../features/recipients/labels.js";
import { ROUTES } from "../../routes.js";
import { useServices } from "../../session/SessionProvider.js";

type Load =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "forbidden" }
  | { kind: "ready"; agencies: AgencyListItem[]; detail: RecipientAdminDetail | null };

const YES_NO = [
  { value: "yes", label: "예" },
  { value: "no", label: "아니오" },
] as const;
const ON_OFF = [
  { value: "yes", label: "켜기" },
  { value: "no", label: "끄기" },
] as const;

const options = <V extends string>(labels: Record<V, string>) => (Object.keys(labels) as V[]).map((value) => ({ value, label: labels[value] }));

/**
 * `AD-041` 대상자 등록·수정(명세 05장 9, 02 F-RCP-02 표, 이슈 #91 할 일 1).
 * 구역: 기본 정보 / 주소·연락처 / 돌봄 정보 / 감지 정보(취침 시간대) / 동의.
 * 상세 주소·전화번호·비상연락망·기저질환은 관리자에게 이 화면에서만 보입니다(명세 01장 3 개인정보 항목별 열람 범위).
 * 수정 화면을 열 때 서버가 상세 주소 열람을 감사 로그에 남기므로 그 안내를 함께 보입니다.
 */
export function RecipientForm() {
  const { recipientId } = useParams();
  const isEdit = recipientId !== undefined;
  const { api } = useServices();
  const navigate = useNavigate();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [form, setForm] = useState<FormValues>(emptyForm());
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoad({ kind: "loading" });
    try {
      const [agencies, detail] = await Promise.all([api.listRecipientAgencies(), recipientId ? api.getRecipient(recipientId) : Promise.resolve(null)]);
      setForm(detail ? formOf(detail) : emptyForm(agencies.length === 1 ? agencies[0]!.id : ""));
      setLoad({ kind: "ready", agencies, detail });
    } catch (error) {
      setLoad(isForbidden(error) ? { kind: "forbidden" } : { kind: "error" });
    }
  }, [api, recipientId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  function set<K extends keyof FormValues>(key: K, value: FormValues[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  function setContact(index: number, key: "name" | "relationship" | "phone", value: string) {
    setForm((prev) => ({ ...prev, emergencyContacts: prev.emergencyContacts.map((c, i) => (i === index ? { ...c, [key]: value } : c)) }));
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (load.kind !== "ready" || saving) return;
    setFormError(null);
    setNotice(null);
    const checked = checkForm(form);
    if (!checked.ok) {
      setErrors(checked.errors);
      setFormError("입력값을 확인해 주세요. 표시한 항목을 고쳐야 저장됩니다.");
      return;
    }
    setErrors({});
    let body = null;
    if (load.detail) {
      body = updateBodyOf(formOf(load.detail), checked.body);
      if (!body) {
        setNotice("바뀐 항목이 없습니다.");
        return;
      }
    }
    setSaving(true);
    try {
      const saved = load.detail && body ? await api.updateRecipient(load.detail.id, body) : await api.createRecipient(checked.body);
      navigate(generatePath(ROUTES.recipientDetail, { recipientId: saved.id }));
    } catch (error) {
      if (error instanceof ApiError && error.code === "VALIDATION_FAILED") {
        const details = ValidationFailedDetails.safeParse(error.details);
        if (details.success) setErrors(serverFieldErrors(form, details.data));
        setFormError("입력값을 확인해 주세요. 표시한 항목을 고쳐야 저장됩니다.");
      } else {
        setFormError(error instanceof ApiError ? error.message : "저장하지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
      }
    } finally {
      setSaving(false);
    }
  }

  /** "주소 확인함": `PATCH`에 `isAddressCheckResolved: true`만 보냅니다(부록 B 135번). */
  async function resolveAddressCheck() {
    if (load.kind !== "ready" || !load.detail || resolving) return;
    setResolving(true);
    setFormError(null);
    try {
      const saved = await api.updateRecipient(load.detail.id, { isAddressCheckResolved: true });
      setLoad({ ...load, detail: { ...load.detail, addressCheckRequiredAt: saved.addressCheckRequiredAt } });
      setNotice("주소 확인을 기록했습니다.");
    } catch (error) {
      setFormError(error instanceof ApiError ? error.message : "주소 확인을 기록하지 못했습니다.");
    } finally {
      setResolving(false);
    }
  }

  const title = isEdit ? "대상자 수정" : "대상자 등록";
  const backTo = recipientId ? generatePath(ROUTES.recipientDetail, { recipientId }) : ROUTES.recipients;

  if (load.kind !== "ready") {
    return (
      <>
        <h1 className="text-big font-bold text-fg-strong">{title}</h1>
        {load.kind === "loading" ? <ListState state="loading" /> : null}
        {load.kind === "error" ? (
          <ListState state="error" errorMessage={isEdit ? "대상자 정보를 불러오지 못했습니다." : "기관 목록을 불러오지 못했습니다."} onRetry={() => void loadAll()} />
        ) : null}
        {load.kind === "forbidden" ? <ForbiddenNotice onHome={() => navigate(ROUTES.recipients)}>관리자 권한이 바뀌었을 수 있습니다.</ForbiddenNotice> : null}
      </>
    );
  }

  const err = (field: string) => errors[field];
  const addressCheckAt = load.detail?.addressCheckRequiredAt ?? null;

  return (
    <>
      <h1 className="text-big font-bold text-fg-strong">{title}</h1>
      {load.detail ? (
        <p className="text-meta text-fg-subtle">
          {load.detail.name} · {load.detail.recipientCode}
        </p>
      ) : null}
      <form aria-label={title} noValidate onSubmit={(e) => void onSubmit(e)} className="flex flex-col gap-6">
        {formError ? (
          <Alert tone="danger" title="저장하지 못했습니다">
            {formError}
          </Alert>
        ) : null}
        {notice ? <Alert tone="info">{notice}</Alert> : null}

        <Card title="기본 정보" titleAs="h2">
          <TextInput label="성명 (필수)" value={form.name} onChange={(e) => set("name", e.target.value)} error={err("name")} maxLength={50} />
          <TextInput label="생년월일 (필수)" type="date" value={form.birthDate} onChange={(e) => set("birthDate", e.target.value)} error={err("birthDate")} />
          <ChoiceChips label="성별 (필수)" options={options(GENDER)} value={form.gender || null} onChange={(v) => set("gender", v)} error={err("gender")} />
          <ChoiceChips
            label="소속 기관 (필수)"
            options={load.agencies.map((a) => ({ value: a.id, label: `${a.name} (${a.sigungu})` }))}
            value={form.agencyId || null}
            onChange={(v) => set("agencyId", v)}
            error={err("agencyId") ?? (load.agencies.length === 0 ? "등록된 기관이 없습니다. 기관을 먼저 등록해야 합니다." : undefined)}
          />
          <ChoiceChips<CareGroup> label="대상구분 (필수)" options={options(CARE_GROUP)} value={form.careGroup || null} onChange={(v) => set("careGroup", v)} error={err("careGroup")} />
          <ChoiceChips<BenefitType> label="수급여부 (필수)" options={options(BENEFIT_TYPE)} value={form.benefitType || null} onChange={(v) => set("benefitType", v)} error={err("benefitType")} />
          <ChoiceChips label="특화지원 여부" options={YES_NO} value={form.isSpecializedSupport ? "yes" : "no"} onChange={(v) => set("isSpecializedSupport", v === "yes")} />
          <TextInput
            label="서비스 개시일 (필수)"
            type="date"
            value={form.serviceStartDate}
            onChange={(e) => set("serviceStartDate", e.target.value)}
            error={err("serviceStartDate")}
          />
        </Card>

        <Card title="주소·연락처" titleAs="h2">
          {/* 수정 화면은 여는 순간 서버가 상세 주소 열람을 감사 로그에 남깁니다. 등록 화면은 서버에서 읽은 값이 없어 그 안내를 하지 않습니다. */}
          {isEdit ? (
            <Alert tone="info" title="개인정보 열람 안내">
              상세 주소·전화번호·비상연락망은 관리자에게 이 화면에서만 보입니다. 이 화면을 열면 상세 주소 열람이 감사 로그에 남습니다.
            </Alert>
          ) : (
            <Alert tone="info" title="개인정보 저장 안내">
              상세 주소·전화번호·비상연락망은 암호화해 저장합니다. 저장한 뒤에는 관리자에게 대상자 수정 화면에서만 보이고, 열람은 감사 로그에 남습니다.
            </Alert>
          )}
          {addressCheckAt ? (
            <Alert tone="warning" title="주소 확인 필요">
              <p>
                {formatKstDate(addressCheckAt)} 안부확인에서 주소가 맞지 않다고 기록했습니다. 주소를 고쳐 저장하거나, 맞으면 &quot;주소 확인함&quot;을 눌러 주세요.
              </p>
              <Button variant="secondary" size="small" onClick={() => void resolveAddressCheck()} disabled={resolving}>
                {resolving ? "기록하는 중" : "주소 확인함"}
              </Button>
            </Alert>
          ) : null}
          <TextInput
            label="주소 — 읍·면·동까지 (필수)"
            value={form.addressRegion}
            onChange={(e) => set("addressRegion", e.target.value)}
            error={err("addressRegion")}
            maxLength={100}
          />
          <TextInput
            label="상세 주소 (필수)"
            value={form.addressDetail}
            onChange={(e) => set("addressDetail", e.target.value)}
            error={err("addressDetail")}
            hint="암호화해 저장합니다. 담당자에게는 사건 대응 화면에서만 보입니다."
            maxLength={200}
            autoComplete="off"
          />
          <TextInput label="전화번호" type="tel" value={form.phone} onChange={(e) => set("phone", e.target.value)} error={err("phone")} maxLength={30} autoComplete="off" />
          <fieldset className="flex flex-col gap-4">
            <legend className="font-bold text-fg-strong">비상연락망</legend>
            {form.emergencyContacts.length === 0 ? <p className="text-meta text-fg-subtle">등록한 비상연락처가 없습니다.</p> : null}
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
          </fieldset>
        </Card>

        <Card title="돌봄 정보" titleAs="h2">
          <TextArea label="생활환경 일반사항" value={form.livingNotes} onChange={(v) => set("livingNotes", v)} maxLength={500} hint="가족·경제·건강 요약. 기관용 보고서에만 씁니다." error={err("livingNotes")} />
          <TextArea label="기저질환·주의사항" value={form.healthNotes} onChange={(v) => set("healthNotes", v)} maxLength={300} hint="암호화해 저장합니다. AI 참고용이며 보호자용에서 뺍니다." error={err("healthNotes")} />
        </Card>

        <Card title="감지 정보" titleAs="h2">
          <p className="text-meta text-fg-subtle">평소 취침 시간대(한국 시간). 누워 있음 판단에 씁니다. 기본은 22:00~06:00입니다.</p>
          <TextInput label="취침 시작 (필수)" type="time" value={form.sleepStart} onChange={(e) => set("sleepStart", e.target.value)} error={err("sleepStart")} />
          <TextInput label="취침 종료 (필수)" type="time" value={form.sleepEnd} onChange={(e) => set("sleepEnd", e.target.value)} error={err("sleepEnd")} />
        </Card>

        <Card title="동의" titleAs="h2">
          <TextInput
            label="수집 동의일"
            type="date"
            value={form.collectionConsentDate}
            onChange={(e) => set("collectionConsentDate", e.target.value)}
            error={err("collectionConsentedAt")}
            hint="없으면 운영 중으로 바꿀 수 없습니다."
          />
          <TextInput
            label="건강정보 처리 동의일"
            type="date"
            value={form.healthConsentDate}
            onChange={(e) => set("healthConsentDate", e.target.value)}
            error={err("healthConsentedAt")}
            hint="안부확인 기록과 기저질환은 민감정보라 따로 동의를 받습니다. 없으면 운영 중으로 바꿀 수 없습니다."
          />
          <ChoiceChips label="실시간 영상 열람 동의" options={YES_NO} value={form.isLiveVideoConsented ? "yes" : "no"} onChange={(v) => set("isLiveVideoConsented", v === "yes")} />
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
          <ChoiceChips label="보호자 공유 알림" options={ON_OFF} value={form.isGuardianAlertEnabled ? "yes" : "no"} onChange={(v) => set("isGuardianAlertEnabled", v === "yes")} />
        </Card>

        <div className="flex gap-4">
          <Button type="submit" size="medium" disabled={saving}>
            {saving ? "저장하는 중" : "저장"}
          </Button>
          <Button variant="secondary" size="medium" onClick={() => navigate(backTo)} disabled={saving}>
            취소
          </Button>
        </div>
      </form>
    </>
  );
}
