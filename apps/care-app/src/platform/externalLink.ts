import { isNativeShell } from "../config/platform.js";

interface CareExternalLinkPlugin {
  open(options: { url: string }): Promise<void>;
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
