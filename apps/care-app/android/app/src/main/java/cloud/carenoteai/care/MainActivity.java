package cloud.carenoteai.care;

import android.content.Intent;
import android.os.Bundle;
import android.webkit.WebBackForwardList;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.CapConfig;
import com.getcapacitor.WebViewListener;

public class MainActivity extends BridgeActivity {

    private static final String EXTRA_EMBEDDED_ROUTED = "cn_embedded_routed";

    private static final String EMBEDDED_CONFIG = "capacitor.config.embedded.json";

    /**
     * 이 프로세스가 내장 화면 모드인지. 모드는 시작할 때 정합니다. `server.url`이 있으면 Capacitor는 APK 안의 웹 묶음을
     * `https://localhost`로 내주지 않고 원격 서버로 넘기기 때문입니다(연결 실패 화면 제외). 그래서 긴급 알림 누름은 원격 주소가 없는 설정으로 시작합니다.
     */
    private static boolean embeddedMode = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(CarePermissionsPlugin.class);
        registerPlugin(CareSecureStoragePlugin.class);
        // 새로 켤 때(상태 복원이 아닐 때)만 모드를 정합니다. 알림 누름이 아니면 원격 화면입니다. 모드를 바꾸려는 `recreate()`는 복원으로 오므로 값을 지키지 않습니다.
        if (savedInstanceState == null) embeddedMode = embeddedQueryOf(getIntent()) != null;
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        // 앱을 열 때 "긴급"·"일반" 알림 채널을 만듭니다(이슈 #125·#97). "긴급"은 푸시를 받을 때도 없으면 만듭니다.
        NotificationChannels.ensureAll(this);
        // "다시 시도"로 복구하면 방문 기록에 연결 실패 화면이 남아, 뒤로 버튼이 그 화면을 다시 보입니다. 복구한 첫 화면에서 기록을 비웁니다(#124).
        getBridge()
            .addWebViewListener(
                new WebViewListener() {
                    @Override
                    public void onPageLoaded(WebView view) {
                        WebBackForwardList history = view.copyBackForwardList();
                        int previous = history.getCurrentIndex() - 1;
                        if (previous >= 0 && history.getItemAtIndex(previous).getUrl().equals(getBridge().getErrorUrl())) {
                            view.clearHistory();
                        }
                    }
                }
            );
        // 안드로이드 뒤로 버튼은 웹 화면의 방문 기록을 먼저 되돌립니다(챗봇 시트 닫기, 앞 화면). 되돌릴 것이 없으면 앱을 나갑니다(#689).
        getOnBackPressedDispatcher()
            .addCallback(
                this,
                new OnBackPressedCallback(true) {
                    @Override
                    public void handleOnBackPressed() {
                        // 연결 실패 화면(CM-090)에서 되돌아가면 실패한 주소를 다시 불러 같은 화면이 되풀이되므로 앱을 나갑니다(#124).
                        String current = getBridge().getWebView().getUrl();
                        boolean onErrorPage = current != null && current.equals(getBridge().getErrorUrl());
                        if (!onErrorPage && getBridge().getWebView().canGoBack()) {
                            getBridge().getWebView().goBack();
                            return;
                        }
                        setEnabled(false);
                        getOnBackPressedDispatcher().onBackPressed();
                        setEnabled(true);
                    }
                }
            );
    }

    @Override
    protected void load() {
        if (embeddedMode) config = CapConfig.loadFromAssets(this, EMBEDDED_CONFIG);
        super.load();
    }

    // `BridgeActivity.load()`가 첫 인텐트도 이 메서드로 보냅니다. 앱이 떠 있을 때 누른 알림도 여기로 옵니다.
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        openEmergencyEmbedded(intent);
    }

    /** 플러그인이 알림 누름으로 보는 인텐트(`google.message_id`가 있는 것)가 긴급 알림이면 내장 화면 주소의 쿼리를 돌려줍니다. 아니면 null. */
    private static String embeddedQueryOf(Intent intent) {
        if (intent == null || intent.getStringExtra(CareMessagingService.EXTRA_MESSAGE_ID) == null) return null;
        return EmbeddedLaunchPolicy.embeddedQuery(
            intent.getStringExtra("channel"),
            intent.getStringExtra("notificationId"),
            intent.getStringExtra("incidentId"),
            intent.getStringExtra("recipientId")
        );
    }

    /**
     * 긴급 알림을 눌러 들어오면 원격 화면 대신 APK에 넣은 화면(내장본)을 엽니다(이슈 #124, 명세 F-OPS-07).
     * 알림 값은 주소의 쿼리로 넘겨, 화면을 바꾸는 사이에 누름 이벤트를 놓쳐도 내장 화면이 같은 사건을 엽니다.
     */
    private void openEmergencyEmbedded(Intent intent) {
        if (intent == null || getBridge() == null || intent.getBooleanExtra(EXTRA_EMBEDDED_ROUTED, false)) return;
        String query = embeddedQueryOf(intent);
        if (query == null) return;
        if (!embeddedMode) {
            // 원격 화면으로 떠 있던 앱: 내장 모드로 다시 시작합니다. 새 인텐트를 현재 인텐트로 바꿔 다시 시작한 쪽이 읽게 합니다.
            embeddedMode = true;
            setIntent(intent);
            recreate();
            return;
        }
        // 같은 인텐트가 화면 재생성으로 다시 오면 또 열지 않습니다.
        intent.putExtra(EXTRA_EMBEDDED_ROUTED, true);
        WebView web = getBridge().getWebView();
        // 시작할 때 불러 둔 첫 화면을 끊고 알림의 사건을 연 내장 화면을 엽니다.
        web.stopLoading();
        web.loadUrl(getBridge().getScheme() + "://" + getBridge().getHost() + "/" + query);
    }

    // 앱 화면이 앞에 있는 동안은 시스템 알림 대신 앱 안의 긴급 창이 알립니다(CareMessagingService).
    @Override
    public void onStart() {
        super.onStart();
        CareAppState.setForeground(true);
    }

    @Override
    public void onStop() {
        CareAppState.setForeground(false);
        super.onStop();
    }
}
