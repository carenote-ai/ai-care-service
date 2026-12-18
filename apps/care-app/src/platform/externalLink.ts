import { isNativeShell } from "../config/platform.js";

interface CareExternalLinkPlugin {
  open(options: { url: string }): Promise<void>;
  downloadUrl(): Promise<{ url: string }>;
}

let loaded: Promise<CareExternalLinkPlugin> | null = null;
function plugin(): Promise<CareExternalLinkPlugin> {
  return (loaded ??= import("@capacitor/core").then(({ registerPlugin }) => registerPlugin<CareExternalLinkPlugin>("CareExternalLink")));
}

/** 주소를 앱 안이 아니라 폰의 브라우저로 엽니다(껍데기). PC 브라우저는 새 탭입니다. 열지 못하면 `false`. */
export async function openExternal(url: string): Promise<boolean> {
  try {
    if (isNativeShell()) {
      await (await plugin()).open({ url });
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
    return true;
  } catch {
    return false;
  }
}

/** APK에 빌드 때 넣은 배포 주소(`APP_DOWNLOAD_URL`). 껍데기가 아니거나 값이 비었으면 `null`. 원격 화면(서버 FE 묶음)은 이 값을 빌드에 받지 못하므로 껍데기에서 읽습니다. */
export async function nativeDownloadUrl(): Promise<string | null> {
  if (!isNativeShell()) return null;
  try {
    const { url } = await (await plugin()).downloadUrl();
    return url ? url : null;
  } catch {
    return null;
  }
}
