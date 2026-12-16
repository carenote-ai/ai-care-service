// 기관 목록 API의 형식 (명세 02 F-RCP-01, 06장 2-2 `GET /agencies`, 07장 4-2 `agencies`, 이슈 #86).
// 응답은 `{ data: …[], meta: { nextCursor, traceId } }`입니다(규약 5-3). 쿼리는 `CursorQuery`(`?cursor=…&limit=20`)입니다.
//
// - 인증 없이 부르면(가입 화면 `CM-020`의 소속 기관 선택) `AgencyOption`(ID와 이름)만 줍니다. 대표 이메일·전화는 싣지 않습니다.
// - 관리자 토큰으로 부르면 `AgencyListItem`(전체 항목)을 줍니다. 대상자 등록(#91)의 소속 기관 선택이 씁니다.
// 필드 이름은 07장 `agencies` 컬럼을 camelCase로 옮겼습니다(`report_email` → `reportEmail`). 명세 반영 PR 전까지 `[제안]`.
// 기관 등록·수정(`POST /agencies` 201, `PATCH /agencies/{agencyId}` 200, `AD-030`, 이슈 #173)은 관리자만 부릅니다.
// 응답 `data`는 둘 다 `AgencyListItem`입니다. 글자 수 상한은 명세에 없어 이 파일이 정했습니다(`[제안]`).
import { z } from "zod";
import { Uuid } from "../common.js";

/** 인증 없이 부른 `GET /agencies`의 `data[]` 한 항목. ID와 이름만입니다(허용 목록. 서버 시험이 다른 키가 없는지 확인합니다). */
export const AgencyOption = z.looseObject({
  id: Uuid,
  name: z.string(),
});
export type AgencyOption = z.infer<typeof AgencyOption>;

/** 관리자 토큰으로 부른 `GET /agencies`의 `data[]` 한 항목. */
export const AgencyListItem = z.looseObject({
  id: Uuid,
  sido: z.string(),
  sigungu: z.string(),
  name: z.string(),
  /** 기관용 보고서 수신 주소. 관리자만 봅니다. */
  reportEmail: z.string(),
  /** 기관 대표 전화. */
  phone: z.string(),
});
export type AgencyListItem = z.infer<typeof AgencyListItem>;

const agencyFields = {
  sido: z.string().trim().min(1).max(30),
  sigungu: z.string().trim().min(1).max(30),
  name: z.string().trim().min(1).max(100),
  /** 기관용 보고서 수신 주소. 운영에서는 SES 샌드박스에서 검증한 주소만 넣습니다(화면 안내). */
  reportEmail: z.string().trim().pipe(z.email().max(254)),
  phone: z.string().trim().min(1).max(30),
};

/** `POST /agencies` 본문. 모든 항목이 필수입니다. */
export const AgencyCreateRequest = z.object(agencyFields);
export type AgencyCreateRequest = z.infer<typeof AgencyCreateRequest>;

/** `PATCH /agencies/{agencyId}` 본문. 바꿀 항목만 보냅니다(하나 이상). */
export const AgencyUpdateRequest = z
  .object(agencyFields)
  .partial()
  .refine((body) => Object.values(body).some((value) => value !== undefined), { message: "바꿀 항목을 하나 이상 보내 주세요." });
export type AgencyUpdateRequest = z.infer<typeof AgencyUpdateRequest>;
