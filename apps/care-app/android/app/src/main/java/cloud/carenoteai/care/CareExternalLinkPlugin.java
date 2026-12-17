package cloud.carenoteai.care;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * 주소를 앱 안이 아니라 폰의 브라우저로 엽니다(이슈 #124, 명세 05장 `CM-091`의 "업데이트" 버튼). 웹 쪽은 `src/platform/externalLink.ts`.
 * 원격 화면의 주소(`carenote-ai.cloud`)는 앱 웹뷰가 안에서 여는 도메인이라, 웹뷰에서 APK 파일 주소를 열면 내려받기가 되지 않습니다.
 * 주소 형식 판정은 `ExternalUrlPolicy`가 합니다. 원격 화면의 스크립트도 이 기능을 부를 수 있으므로 `https`(개발용 빌드는 `http`도)만 엽니다.
 */
@CapacitorPlugin(name = "CareExternalLink")
public class CareExternalLinkPlugin extends Plugin {

    /** APK를 만들 때 넣은 배포 주소(`build.gradle`의 `app_download_url`, GitHub Variables `APP_DOWNLOAD_URL`). 비어 있으면 `url`은 빈 문자열입니다. */
    @PluginMethod
    public void downloadUrl(PluginCall call) {
        JSObject result = new JSObject();
        result.put("url", getContext().getString(R.string.app_download_url));
        call.resolve(result);
    }

    @PluginMethod
    public void open(PluginCall call) {
        String url = call.getString("url");
        boolean debug = (getContext().getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        if (!ExternalUrlPolicy.isOpenable(url, debug)) {
            call.reject("열 수 없는 주소입니다.");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("주소를 열 앱이 없습니다.");
        }
    }
}
