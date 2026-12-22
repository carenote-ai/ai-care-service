import { Alert, AppFrame, ForbiddenNotice, ListState } from "@ai-care/ui";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { isInaccessible } from "../../api/index.js";
import { useRecipientDashboard } from "../../features/home/queries.js";
import { useVisitLog, useVisitLogSchema } from "../../features/visitLog/queries.js";
import { VisitLogForm } from "../../features/visitLog/VisitLogForm.js";
import { ROUTES } from "../../routes.js";

/**
 * CW-020 안부확인 입력 (명세 05장 `CW-020`, 04 F-VLOG-02). 새 기록(`/cw/visit-logs/new?recipientId=`)과 수정(`/cw/visit-logs/{id}/edit`)을 함께 합니다.
 * 칸은 `GET /visit-log-schema`로 받은 정의로 그리고, 저장 전 검사는 서버와 같은 contracts 함수로 합니다.
 * 모양은 시안(`cw-020-form.html`, 부록 B 336번)이고, 저장 버튼이 아래에 붙도록 아래 메뉴 탭 없이 그립니다.
 */
export function VisitLogEntry() {
  const navigate = useNavigate();
  const { visitLogId } = useParams<{ visitLogId: string }>();
  const [search] = useSearchParams();
  const schema = useVisitLogSchema();
  const recipients = useRecipientDashboard();
  const editing = useVisitLog(visitLogId ?? null);
  const isEdit = visitLogId !== undefined;
  const title = isEdit ? "안부확인 수정" : "안부확인 입력";
  const location = useLocation();
  // 수정은 `ST-050`에서 들어옵니다. 그 화면을 새로 쌓으면 `ST-050`의 뒤로 가기가 다시 이 화면으로 와서 둘 사이를 오갑니다(#1052).
  // 앱 안에서 들어왔으면 앞 화면으로 돌아가고, 주소를 바로 열었으면 `ST-050`으로 바꿉니다.
  const back = () => {
    if (!isEdit) navigate(ROUTES.careWorkerHome);
    else if (location.key !== "default") navigate(-1);
    else navigate(ROUTES.visitLog(visitLogId), { replace: true });
  };
  const pending = schema.isPending || recipients.isPending || (isEdit && editing.isPending);
  const error = schema.error ?? recipients.error ?? (isEdit ? editing.error : null);

  return (
    <AppFrame title={title} onBack={back}>
      {pending ? (
        <ListState state="loading" />
      ) : error && isInaccessible(error) ? (
        <ForbiddenNotice onHome={() => navigate(ROUTES.careWorkerHome)} />
      ) : error || !schema.data || !recipients.data ? (
        <ListState
          state="error"
          onRetry={() => {
            void schema.refetch();
            void recipients.refetch();
            if (isEdit) void editing.refetch();
          }}
        />
      ) : isEdit && editing.data && !editing.data.myPermissions.canEdit ? (
        <Alert tone="warning">이 기록은 고칠 수 없습니다. 작성자만, 그 날짜의 일일 리포트가 승인되기 전까지 고칠 수 있습니다.</Alert>
      ) : recipients.data.length === 0 ? (
        <ListState state="empty" emptyMessage="배정된 대상자가 없습니다. 관리자에게 문의하세요." />
      ) : (
        <VisitLogForm
          key={editing.data?.visitLogId ?? "new"}
          schema={schema.data}
          recipients={recipients.data}
          initialRecipientId={search.get("recipientId")}
          editing={isEdit ? (editing.data ?? null) : null}
        />
      )}
    </AppFrame>
  );
}
