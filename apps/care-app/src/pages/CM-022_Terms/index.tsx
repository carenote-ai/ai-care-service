import { AppFrame, Button, Card, Modal, Tabs } from "@ai-care/ui";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { TERMS_DOCUMENTS, TERMS_EFFECTIVE_LABEL, TERMS_VERSION, type TermsDocument } from "../../features/signup/terms.js";
import { ROUTES } from "../../routes.js";

type DocKey = TermsDocument["key"];

function DocumentBody({ doc }: { doc: TermsDocument }) {
  return (
    <div className="flex flex-col gap-4">
      {doc.sections.map((section) => (
        <section key={section.heading} className="flex flex-col gap-2">
          {/* 소제목은 카드 안 소제목 규칙(15px/600, 12/21 사용자 결정: 13px이면 탭·본문보다 작아 보임) */}
          <h3 className="cn-subhead">{section.heading}</h3>
          <ul className="flex list-disc flex-col gap-1 pl-5 text-body">
            {section.items.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** 이용약관과 개인정보 수집·이용 안내를 탭으로 나눈 전문, 아래에 버전과 시행일 (05장 CM-022). */
export function TermsContent({ initial = "terms" }: { initial?: DocKey }) {
  const [current, setCurrent] = useState<DocKey>(initial);
  return (
    <div className="flex flex-col gap-4">
      <Tabs
        label="약관 문서"
        current={current}
        onSelect={setCurrent}
        items={TERMS_DOCUMENTS.map((doc) => ({ key: doc.key, label: doc.title, content: <DocumentBody doc={doc} /> }))}
      />
      <p className="text-meta text-fg-subtle">
        버전 {TERMS_VERSION} · 시행일 {TERMS_EFFECTIVE_LABEL}
      </p>
    </div>
  );
}

export interface TermsDialogProps {
  open: boolean;
  onClose: () => void;
  /** "동의하고 닫기". 가입 화면의 동의 체크를 켭니다. 없으면 이 버튼을 두지 않습니다. */
  onAgree?: () => void;
}

/** CM-022 약관·개인정보 동의 내용 창. 가입 화면(`CM-020`)과 재신청(`CM-030`)에서 엽니다. */
export function TermsDialog({ open, onClose, onAgree }: TermsDialogProps) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="약관·개인정보 동의 내용"
      size="lg"
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            닫기
          </Button>
          {onAgree ? (
            <Button
              onClick={() => {
                onAgree();
                onClose();
              }}
            >
              동의하고 닫기
            </Button>
          ) : null}
        </>
      }
    >
      <TermsContent />
    </Modal>
  );
}

/** 내 정보(`CM-060`)의 "약관 보기"가 여는 같은 내용의 화면. 로그인 전에도 볼 수 있습니다. */
export function TermsPage() {
  const navigate = useNavigate();
  const back = () => (window.history.length > 1 ? navigate(-1) : navigate(ROUTES.start));
  return (
    <AppFrame title="약관·개인정보 동의 내용" onBack={back}>
      <Card>
        <TermsContent />
      </Card>
    </AppFrame>
  );
}
