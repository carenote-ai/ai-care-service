/**
 * 관리자 화면 연결 표(`SCREENS`)와 왼쪽 메뉴 정의(`MENU`). 명세 05장 9의 보호 화면 16개가 한 줄씩 있습니다.
 * `AD-001`(로그인)·`AD-002`(인증번호)는 보호 경로가 아니라서 여기 없고, `App.tsx`와 `routes.ts`가 다룹니다.
 *
 * ## 화면 하나를 연결하는 방법 (공용 파일에서 고칠 곳은 이 파일의 두 줄뿐입니다)
 *
 * 1. 자기 화면 폴더를 만듭니다: `pages/AD-xxx_이름/`. 화면 컴포넌트는 이름 있는 export로 만들고,
 *    `AdminLayout`으로 감싸지 않습니다(레이아웃은 `App.tsx`가 한 번만 씌웁니다).
 * 2. 자기 API를 `api/<기능>.ts`의 인터페이스·구현에 더합니다(`api/index.ts`는 고치지 않습니다).
 *    화면에서는 `useServices().api`로 부릅니다. 기능별 타입(목록 항목 등)은 `api/<기능>.js`에서 바로 import하고,
 *    `api/index.ts`에 다시 내보내기를 더하지 않습니다.
 * 3. 화면 시험의 가짜 서버 경로는 `testing/fakeServer.ts`를 고치지 않고 자기 시험에서 `server.on("GET", "/경로", handler)`로 등록합니다.
 * 4. `SCREENS`에서 자기 화면 줄의 `component: null`을 바꿉니다. 줄 위쪽에 import를 더하지 않도록 `screen()`을 씁니다:
 *    `component: screen(() => import("./pages/AD-020_SignupApprovals/SignupApprovals.js"), "SignupApprovals")`
 * 5. `MENU`에서 자기 화면 줄의 `ready: false`를 `true`로 바꿉니다.
 *
 * 주소 상수는 `routes.ts`에 이미 있습니다. 줄을 합치거나 다른 화면 줄을 고치지 않습니다. 줄 사이의 빈 줄도 지우지 않습니다
 * (바로 옆 줄을 서로 다른 PR이 고치면 git이 충돌로 봅니다).
 * 4와 5를 어긋나게 고치면 `screens.test.tsx`가 알려 줍니다.
 */
import { lazy, type ComponentType } from "react";
import { ROUTES } from "./routes.js";

/** 연결 표 한 줄 = 화면 하나. `component`가 `null`이면 "준비 중" 화면이 보입니다. */
export interface ScreenDef {
  /** 화면 ID(명세 05장 9) */
  id: string;
  /** 화면 이름(명세 05장 2). 메뉴 이름과 다를 수 있습니다. */
  name: string;
  path: string;
  /** 같은 화면에 이어지는 다른 주소(`AD-041`의 수정처럼) */
  morePaths?: readonly string[];
  component: ComponentType | null;
}

/** 메뉴 정의 한 줄 = 메뉴 항목 하나. 이름은 명세 05장 1 그대로입니다. */
export interface MenuItem {
  /** 메뉴 이름(명세 05장 1) */
  label: string;
  /** 연결하는 화면 ID. `SCREENS`에 있어야 합니다. */
  screen: string;
  /** 화면을 연결했는가. `HIDE_UNREADY_MENU`가 켜져 있으면 `false`인 항목은 보이지 않습니다. */
  ready: boolean;
}

/**
 * 운영 배포에서 "준비 중" 메뉴를 숨길지. 지금은 13개를 모두 보입니다(이슈 #438).
 * 숨기기로 정하면 `true`로 바꿉니다. 사람이 정합니다.
 */
export const HIDE_UNREADY_MENU = false;

/** 화면 파일을 처음 열 때 불러옵니다. 연결 표에 import 줄이 늘지 않게 하려는 도우미입니다. */
export function screen<K extends string>(load: () => Promise<Record<K, ComponentType>>, exportName: K): ComponentType {
  return lazy(async () => {
    const component: ComponentType = (await load())[exportName];
    return { default: component };
  });
}

export const SCREENS: readonly ScreenDef[] = [
  { id: "AD-010", name: "개요", path: ROUTES.overview, component: screen(() => import("./pages/AD-010_Overview/Overview.js"), "Overview") },

  { id: "AD-020", name: "가입 승인", path: ROUTES.signupApprovals, component: screen(() => import("./pages/AD-020_SignupApprovals/SignupApprovals.js"), "SignupApprovals") },

  { id: "AD-021", name: "사용자 목록", path: ROUTES.users, component: screen(() => import("./pages/AD-021_Users/Users.js"), "Users") },

  { id: "AD-030", name: "기관", path: ROUTES.agencies, component: screen(() => import("./pages/AD-030_Agencies/Agencies.js"), "Agencies") },

  { id: "AD-040", name: "대상자 목록", path: ROUTES.recipients, component: screen(() => import("./pages/AD-040_RecipientList/RecipientList.js"), "RecipientList") },

  { id: "AD-041", name: "대상자 수정", path: ROUTES.recipientEdit, component: screen(() => import("./pages/AD-041_RecipientForm/RecipientForm.js"), "RecipientForm") },

  { id: "AD-042", name: "대상자 상세", path: ROUTES.recipientDetail, component: screen(() => import("./pages/AD-042_RecipientDetail/RecipientDetail.js"), "RecipientDetail") },

  { id: "AD-043", name: "기기 등록 QR", path: ROUTES.deviceRegistration, component: screen(() => import("./pages/AD-043_DeviceRegistrationQr/DeviceRegistrationQr.js"), "DeviceRegistrationQr") },

  { id: "AD-050", name: "기기 목록", path: ROUTES.devices, component: screen(() => import("./pages/AD-050_DeviceList/DeviceList.js"), "DeviceList") },

  { id: "AD-060", name: "사건 모니터", path: ROUTES.incidents, component: screen(() => import("./pages/AD-060_IncidentMonitor/IncidentMonitor.js"), "IncidentMonitor") },

  { id: "AD-061", name: "모의 119 접수", path: ROUTES.mock119, component: screen(() => import("./pages/AD-061_Mock119/Mock119.js"), "Mock119") },

  { id: "AD-062", name: "발송 실패 이력", path: ROUTES.deliveryFailures, component: screen(() => import("./pages/AD-062_DeliveryFailures/DeliveryFailures.js"), "DeliveryFailures") },

  { id: "AD-063", name: "보고서·안부확인 조회", path: ROUTES.reports, component: screen(() => import("./pages/AD-063_Reports/Reports.js"), "Reports") },

  { id: "AD-070", name: "감사 로그", path: ROUTES.auditLogs, component: screen(() => import("./pages/AD-070_AuditLogs/AuditLogs.js"), "AuditLogs") },

  { id: "AD-080", name: "설정값 조회", path: ROUTES.settings, component: screen(() => import("./pages/AD-080_Settings/Settings.js"), "Settings") },

  { id: "AD-090", name: "검증용 영상 분석", path: ROUTES.validationVideos, component: screen(() => import("./pages/AD-090_ValidationVideos/ValidationVideos.js"), "ValidationVideos") },
];

/** 왼쪽 메뉴. 명세 05장 1의 관리자 메뉴 13개를 그 순서대로 둡니다. `AD-041`~`AD-043`은 창이거나 대상자 안에서 열려 메뉴에 없습니다. */
export const MENU: readonly MenuItem[] = [
  { label: "개요", screen: "AD-010", ready: true },

  { label: "가입 승인", screen: "AD-020", ready: true },

  { label: "사용자", screen: "AD-021", ready: true },

  { label: "기관", screen: "AD-030", ready: true },

  { label: "대상자", screen: "AD-040", ready: true },

  { label: "기기", screen: "AD-050", ready: true },

  { label: "사건 모니터", screen: "AD-060", ready: true },

  { label: "모의 119", screen: "AD-061", ready: true },

  { label: "발송 실패", screen: "AD-062", ready: true },

  { label: "보고서 조회", screen: "AD-063", ready: true },

  { label: "감사 로그", screen: "AD-070", ready: true },

  { label: "설정", screen: "AD-080", ready: true },

  { label: "검증용 영상", screen: "AD-090", ready: true },
];
