// `CM-022` 약관·개인정보 동의 내용. 앱에 넣어 두는 고정 문서이고 API는 없습니다(05장 CM-022 `[제안]`).
// 시연용 초안 문구입니다(부록 B 58번 `[팀장 결정 12/1]`, 보안 파트 확인 대상): 가상 데이터로 운영하는 시범 서비스,
// 수집 항목(이름, 로그인 ID, 전화번호, 소속), 이용 목적(돌봄 알림과 보고서), 보관 기간(과정이 끝나면 삭제).
// 문구를 바꾸면 contracts의 `CURRENT_TERMS_VERSION`도 함께 올려야 서버에 저장되는 동의 버전이 맞습니다.
import { CURRENT_TERMS_VERSION } from "@ai-care/contracts";

export interface TermsSection {
  heading: string;
  items: readonly string[];
}

export interface TermsDocument {
  key: "terms" | "privacy";
  /** 탭 이름 */
  title: string;
  sections: readonly TermsSection[];
}

export const TERMS_VERSION = CURRENT_TERMS_VERSION;
/** 시행일은 정하지 않았습니다(PR 본문 "확인이 필요한 점"). 정식 문구가 정해지면 날짜로 바꿉니다. */
export const TERMS_EFFECTIVE_LABEL = "정식 시행 전(시연용 초안)";

export const TERMS_DOCUMENTS: readonly TermsDocument[] = [
  {
    key: "terms",
    title: "서비스 이용 약관",
    sections: [
      {
        heading: "시범 서비스",
        items: [
          "돌봄노트는 교육 과정에서 만든 시범 서비스이며 가상 데이터로 운영합니다.",
          "실제 돌봄 대상자나 다른 사람의 개인정보를 입력하지 마세요.",
        ],
      },
      {
        heading: "서비스 내용",
        items: ["낙상 등 긴급 상황 알림, 안부확인 기록, 보고서 작성과 전달을 돕습니다."],
      },
      {
        heading: "가입과 승인",
        items: [
          "생활지원사·사회복지사가 가입을 신청하면 기관 관리자가 승인한 뒤에 쓸 수 있습니다.",
          "관리자는 승인할 때 역할을 확정하거나, 사유를 적어 신청을 반려할 수 있습니다.",
        ],
      },
      {
        heading: "주의",
        items: [
          "시범 서비스라 알림이 늦거나 오지 않을 수 있습니다. 실제 응급 상황에서는 119에 직접 신고하세요.",
          "교육 과정이 끝나면 서비스를 닫습니다.",
        ],
      },
    ],
  },
  {
    key: "privacy",
    title: "개인정보 수집·이용",
    sections: [
      { heading: "수집 항목", items: ["이름, 로그인 ID(이메일), 전화번호, 소속 기관"] },
      { heading: "이용 목적", items: ["돌봄 알림 발송과 보고서 작성·전달, 가입 승인을 위한 본인 확인"] },
      { heading: "보관 기간", items: ["교육 과정이 끝나면 모두 삭제합니다."] },
      { heading: "동의 거부", items: ["동의하지 않을 수 있습니다. 다만 동의하지 않으면 가입할 수 없습니다."] },
    ],
  },
];
