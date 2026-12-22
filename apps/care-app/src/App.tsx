import { Navigate, Route, Routes } from "react-router-dom";
import { IncidentScreen } from "./features/incident/IncidentScreen.js";
import { ReportChatLayout } from "./features/reportChat/ReportChatLayout.js";
import { ComingSoon } from "./components/ComingSoon.js";
import { EmergencyLayout } from "./components/EmergencyLayout.js";
import { RequireAuth } from "./components/RequireAuth.js";
import { Start } from "./pages/CM-001_Start/index.js";
import { Login } from "./pages/CM-010_Login/index.js";
import { RecipientRegistration } from "./pages/RC-001_RecipientRegistration/index.js";
import { RecipientHome } from "./pages/RC-010_RecipientHome/index.js";
import { StaffSignup } from "./pages/CM-020_StaffSignup/index.js";
import { GuardianSignup } from "./pages/CM-021_GuardianSignup/index.js";
import { TermsPage } from "./pages/CM-022_Terms/index.js";
import { NotificationInbox } from "./pages/CM-050_NotificationInbox/index.js";
import { PendingApproval } from "./pages/CM-030_PendingApproval/index.js";
import { Permissions } from "./pages/CM-040_Permissions/index.js";
import { MyInfo } from "./pages/CM-060_MyInfo/index.js";
import { CareWorkerHome } from "./pages/CW-010_CareWorkerHome/index.js";
import { PdfUpload } from "./pages/CW-030_PdfUpload/index.js";
import { ExtractionReview } from "./pages/CW-031_ExtractionReview/index.js";
import { VisitLogEntry } from "./pages/CW-020_VisitLogEntry/index.js";
import { VisitLogList } from "./pages/CW-040_VisitLogList/index.js";
import { VisitLogView } from "./pages/ST-050_VisitLogView/index.js";
import { RecipientDetail } from "./pages/ST-040_RecipientDetail/index.js";
import { ReportList } from "./pages/SW-020_ReportList/index.js";
import { ReportReview } from "./pages/SW-030_ReportReview/index.js";
import { DeliveryStatus } from "./pages/SW-033_DeliveryStatus/index.js";
import { GuardianHome } from "./pages/GD-010_GuardianHome/index.js";
import { GuardianIncident } from "./pages/GD-020_GuardianIncident/index.js";
import { GuardianReportList } from "./pages/GD-030_ReportList/index.js";
import { GuardianReportView } from "./pages/GD-031_ReportView/index.js";
import { GuardianLink } from "./pages/GD-040_GuardianLink/index.js";
import { IncidentList } from "./pages/ST-030_IncidentList/index.js";
import { SupplementList } from "./pages/ST-070_SupplementList/index.js";
import { SupplementDetail } from "./pages/ST-071_SupplementDetail/index.js";
import { MonitoringDashboard } from "./pages/SW-010_MonitoringDashboard/index.js";
import { Statistics } from "./pages/SW-040_Statistics/index.js";
import { RecipientList as ManagedRecipientList } from "./pages/SW-050_RecipientList/index.js";
import { RecipientForm as ManagedRecipientForm } from "./pages/SW-051_RecipientForm/index.js";
import { StaffAssignment } from "./pages/SW-052_StaffAssignment/index.js";
import type { QrScanner } from "./recipientPhone/qrScanner.js";
import { NewPassword } from "./pages/CM-011_NewPassword/index.js";
import { ScrollToTop } from "./components/ScrollToTop.js";
import { ROUTES } from "./routes.js";

/**
 * 만들지 않은 화면은 경로 자리만 둡니다. 화면을 만드는 이슈가 `pages/`에 화면을 만들고 이 목록에서 뺍니다.
 * 홈에 들어가기 전에 보는 화면은 `standalone`, 로그인 전 화면은 `public`입니다.
 */
const PLACEHOLDERS: ReadonlyArray<{ path: string; screenId: string; title: string; frame: "menu" | "standalone" | "public" }> = [];

export function App({ recipientScanner }: { recipientScanner?: QrScanner } = {}) {
  return (
    <>
    <ScrollToTop />
    <Routes>
      <Route path={ROUTES.start} element={<Start />} />
      <Route path={ROUTES.login} element={<Login />} />
      {/* RC-001 대상자 폰 등록, RC-010 대상자 메인(#169). 담당자 로그인 없이 대상자 폰 토큰으로 엽니다. 긴급 창(ST-010)은 띄우지 않습니다. */}
      <Route path={ROUTES.recipientRegister} element={<RecipientRegistration scanner={recipientScanner} />} />
      <Route path={ROUTES.recipientHome} element={<RecipientHome />} />
      {/* CM-020 담당자 가입(#87), CM-021 보호자 가입(#119), CM-022 약관 내용(내 정보의 "약관 보기"도 이 화면. 로그인 전에도 봄) (#87) */}
      <Route path={ROUTES.signupCareWorker} element={<StaffSignup />} />
      <Route path={ROUTES.signupGuardian} element={<GuardianSignup />} />
      <Route path={ROUTES.terms} element={<TermsPage />} />
      <Route element={<RequireAuth />}>
        {/* 로그인한 모든 화면 위에 긴급 창(ST-010)을 띄웁니다(#125). */}
        <Route element={<EmergencyLayout />}>
          {/* CM-030 승인 대기·반려(#87). 승인 전 계정은 긴급 창이 연결하지 않습니다. */}
          <Route path={ROUTES.pendingApproval} element={<PendingApproval />} />
          {/* CM-011 새 비밀번호 설정(#163). 임시 비밀번호 계정은 다른 화면으로 갈 수 없습니다(RequireAuth). */}
          <Route path={ROUTES.newPassword} element={<NewPassword />} />
          {/* CM-040 권한 설정(#97) */}
          <Route path={ROUTES.permissions} element={<Permissions />} />
          {/* 떠 있는 "질문" 버튼과 챗봇 시트(#689). 온보딩 화면(CM-030·040)은 밖에 둡니다. */}
          <Route element={<ReportChatLayout />}>
            <Route path={ROUTES.careWorkerHome} element={<CareWorkerHome />} />
            {/* SW-010 사회복지사 모니터링 대시보드(#161) */}
            <Route path={ROUTES.socialWorkerHome} element={<MonitoringDashboard />} />
            {/* SW-040 통계(#190) */}
            <Route path={ROUTES.statistics} element={<Statistics />} />
            {/* SW-050 대상자 목록·SW-051 대상자 등록·수정(#485) */}
            <Route path={ROUTES.socialWorkerRecipients} element={<ManagedRecipientList />} />
            <Route path={ROUTES.newManagedRecipient} element={<ManagedRecipientForm />} />
            <Route path="/sw/recipients/:recipientId/edit" element={<ManagedRecipientForm />} />
            <Route path="/sw/recipients/:recipientId/assignments" element={<StaffAssignment />} />
            <Route path={ROUTES.guardianHome} element={<GuardianHome />} />
            <Route path="/gd/incidents/:incidentId" element={<GuardianIncident />} />
            {/* GD-030 보고서 목록·GD-031 보고서 보기(#145) */}
            <Route path={ROUTES.guardianReports} element={<GuardianReportList />} />
            <Route path="/gd/reports/:reportId" element={<GuardianReportView />} />
            {/* GD-040 어르신 추가(#1002) */}
            <Route path={ROUTES.guardianLink} element={<GuardianLink />} />
            {/* CM-050 알림함(#180) */}
            <Route path={ROUTES.notifications} element={<NotificationInbox />} />
            <Route path={ROUTES.myInfo} element={<MyInfo />} />
            <Route path={ROUTES.pdfUpload} element={<PdfUpload />} />
            <Route path={ROUTES.extractions} element={<ExtractionReview />} />
            <Route path="/cw/extractions/:documentId" element={<ExtractionReview />} />
            {/* CW-020 안부확인 입력·수정, ST-050 기록 보기(#138) */}
            {/* CW-040 안부확인 목록(#139) */}
            <Route path={ROUTES.visitLogs} element={<VisitLogList />} />
            <Route path={ROUTES.newVisitLog} element={<VisitLogEntry />} />
            <Route path="/cw/visit-logs/:visitLogId/edit" element={<VisitLogEntry />} />
            <Route path="/visit-logs/:visitLogId" element={<VisitLogView />} />
            {/* ST-040 대상자 상세(#120) */}
            <Route path="/recipients/:recipientId" element={<RecipientDetail />} />
            <Route path={ROUTES.incidents} element={<IncidentList />} />
            {/* ST-020 사건 대응·ST-031 사건 기록: 서버가 준 view로 정합니다(#131). */}
            <Route path="/incidents/:incidentId" element={<IncidentScreen />} />
            {/* SW-020 보고서 목록·SW-030 일일 리포트 검토(#142) */}
            <Route path={ROUTES.socialWorkerReports} element={<ReportList />} />
            <Route path="/sw/reports/:reportId" element={<ReportReview />} />
            {/* SW-033 전달 현황(#144) */}
            <Route path="/sw/reports/:reportId/deliveries" element={<DeliveryStatus />} />
            {/* ST-060 보고서 보기(읽기 전용). 같은 화면이 역할과 상태를 보고 읽기 전용으로 그립니다. */}
            <Route path="/reports/:reportId" element={<ReportReview />} />
            {/* ST-070 보완 요청 목록·ST-071 상세(#156) */}
            <Route path={ROUTES.supplements} element={<SupplementList />} />
            <Route path="/supplements/:reportId" element={<SupplementDetail />} />
            {PLACEHOLDERS.map((p) => (
              <Route key={p.path} path={p.path} element={<ComingSoon screenId={p.screenId} title={p.title} frame={p.frame} />} />
            ))}
          </Route>
        </Route>
      </Route>
      <Route path="*" element={<Navigate to={ROUTES.start} replace />} />
    </Routes>
    </>
  );
}
