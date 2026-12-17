import { Alert, Button } from "@ai-care/ui";
import { useEffect, useState, type ReactNode } from "react";
import { APP_DOWNLOAD_URL } from "../../config/env.js";
import { nativeDownloadUrl, openExternal } from "../../platform/externalLink.js";
import type { VersionBlock } from "../../version/versionGate.js";

/**
 * CM-091 업데이트 안내(명세 05장·F-OPS-07). 서버가 앱 버전을 거절하면(403 `CLIENT_VERSION_UNSUPPORTED`) 앱 전체를 이 화면으로 바꿉니다.
 * 업데이트하기 전에는 다른 화면으로 갈 수 없습니다. "업데이트"는 배포 주소(`APP_DOWNLOAD_URL`)를 폰의 브라우저로 엽니다. 받은 파일은 사용자가 직접 설치합니다.
 * `band`는 사건 중 보안 차단 때 보일 긴급 띠입니다(#127). 보안 차단이고 띠가 있으면 띠와 "업데이트" 버튼만 보입니다(05장 `CM-091`).
 */
export function UpdateRequired({ block, downloadUrl: given = APP_DOWNLOAD_URL, band }: { block: VersionBlock; downloadUrl?: string | null; band?: ReactNode }) {
  const [failed, setFailed] = useState(false);
  // 빌드 값이 없으면(서버 FE 묶음) APK에 넣은 `APP_DOWNLOAD_URL`을 껍데기에서 읽습니다.
  const [fromShell, setFromShell] = useState<string | null>(null);
  useEffect(() => {
    if (given) return;
    let cancelled = false;
    void nativeDownloadUrl().then((url) => !cancelled && setFromShell(url));
    return () => {
      cancelled = true;
    };
  }, [given]);
  const downloadUrl = given ?? fromShell;
  // 사건 중 보안 차단: 띠와 "업데이트" 버튼만. 화면 읽기 도구용 제목은 남깁니다.
  const bandOnly = block.securityBlocked && band != null;
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-page p-4 text-center text-fg" aria-labelledby="update-required-title">
      {band}
      <h1 id="update-required-title" className={bandOnly ? "sr-only" : "text-big font-bold text-fg-strong"}>
        앱을 업데이트해 주세요
      </h1>
      {!bandOnly && block.securityBlocked && <p>이 버전은 더 이상 쓸 수 없습니다.</p>}
      {!bandOnly && (
        <dl>
          <dt>지금 버전</dt>
          <dd>{block.currentVersion}</dd>
          <dt>필요한 버전</dt>
          <dd>{block.requiredVersion}</dd>
        </dl>
      )}
      {downloadUrl ? (
        <Button
          onClick={async () => {
            setFailed(!(await openExternal(downloadUrl)));
          }}
        >
          업데이트
        </Button>
      ) : (
        <p>업데이트 주소를 찾지 못했습니다. 담당 관리자에게 새 앱 설치 파일을 받아 주세요.</p>
      )}
      {failed && <Alert tone="danger">브라우저를 열지 못했습니다. 잠시 뒤 다시 눌러 주세요.</Alert>}
    </main>
  );
}
