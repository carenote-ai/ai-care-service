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

    private static final String STATE_EMBEDDED_MODE = "cn_embedded_mode";
    private static final String STATE_EMBEDDED_OPENED = "cn_embedded_opened";

    /** 내장 설정이 든 assets 하위 폴더. `CapConfig.loadFromAssets`는 파일이 아니라 폴더를 받고 그 안의 `capacitor.config.json`을 읽습니다. */
    private static final String EMBEDDED_CONFIG_DIR = "embedded";

    /**
     * 이 화면이 내장 화면 모드인지. 모드는 시작할 때 정합니다. `server.url`이 있으면 Capacitor는 APK 안의 웹 묶음을
     * `https://localhost`로 내주지 않고 원격 서버로 넘기기 때문입니다(연결 실패 화면 제외). 그래서 긴급 알림 누름은 원격 주소가 없는 설정으로 시작하고,
     * 긴급이 아닌 인텐트(런처, 일반 알림)가 오면 원격 화면으로 되돌립니다. 모드를 바꿀 때는 `recreate()`하므로 상태에 실어 넘깁니다.
     */
    private boolean embeddedMode = false;

    /** 지금 인텐트의 사건을 내장 화면에 이미 열었는지. 프로세스가 죽었다 복원될 때 옛 사건을 다시 열지 않게 상태에 실어 둡니다. */
    private boolean embeddedOpened = false;

    /** 복원 중 `load()`가 다시 보내는 옛 인텐트를 한 번 건너뜁니다. */
    private boolean skipRestoredIntent = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(CarePermissionsPlugin.class);
        registerPlugin(CareSecureStoragePlugin.class);
        registerPlugin(CareExternalLinkPlugin.class);
        registerPlugin(CareEmergencyBandPlugin.class);
        if (savedInstanceState == null) {
            // 새로 켤 때: 긴급 알림 누름이면 내장 화면, 아니면 원격 화면입니다.
            embeddedMode = embeddedQueryOf(getIntent()) != null;
        } else {
            // 복원(모드를 바꾸려는 `recreate()`, 프로세스 사망 뒤 복원): 저장한 모드를 따릅니다. 이미 연 사건이면 `load()`가 보내는 옛 인텐트를 건너뜁니다.
            embeddedMode = savedInstanceState.getBoolean(STATE_EMBEDDED_MODE, false);
            embeddedOpened = savedInstanceState.getBoolean(STATE_EMBEDDED_OPENED, false);
            skipRestoredIntent = embeddedOpened;
        }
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
        if (embeddedMode) config = CapConfig.loadFromAssets(this, EMBEDDED_CONFIG_DIR);
        super.load();
    }

    @Override
    public void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        outState.putBoolean(STATE_EMBEDDED_MODE, embeddedMode);
        outState.putBoolean(STATE_EMBEDDED_OPENED, embeddedOpened);
    }

    // `BridgeActivity.load()`가 첫 인텐트도 이 메서드로 보냅니다. 앱이 떠 있을 때 누른 알림도 여기로 옵니다.
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (skipRestoredIntent) {
            skipRestoredIntent = false;
            return;
        }
        routeIntent(intent);
    }

    /** 플러그인이 알림 누름으로 보는 인텐트(`google.message_id`가 있는 것)가 긴급 알림이면 내장 화면 주소의 쿼리를 돌려줍니다. 아니면 null. */
    private static String embeddedQueryOf(Intent intent) {
        if (intent == null || intent.getStringExtra(CareMessagingService.EXTRA_MESSAGE_ID) == null) return null;
        return EmbeddedLaunchPolicy.embeddedQuery(
            intent.getStringExtra("channel"),
            intent.getStringExtra("type"),
            intent.getStringExtra("notificationId"),
            intent.getStringExtra("incidentId"),
            intent.getStringExtra("recipientId"),
            "true".equals(intent.getStringExtra(CareMessagingService.EXTRA_BUNDLE))
        );
    }

    /**
     * 긴급 알림을 눌러 들어오면 원격 화면 대신 APK에 넣은 화면(내장본)을 엽니다(이슈 #124, 명세 F-OPS-07).
     * 알림 값은 주소의 쿼리로 넘겨, 화면을 바꾸는 사이에 누름 이벤트를 놓쳐도 내장 화면이 같은 사건을 엽니다.
     * 긴급이 아닌 인텐트(런처, 일반 알림)가 내장 모드에서 오면 원격 화면으로 되돌립니다.
     */
    private void routeIntent(Intent intent) {
        if (intent == null || getBridge() == null) return;
        String query = embeddedQueryOf(intent);
        if (query == null) {
            if (embeddedMode) restartIn(false, intent);
            return;
        }
        if (!embeddedMode) {
            restartIn(true, intent);
            return;
        }
        embeddedOpened = true;
        WebView web = getBridge().getWebView();
        // 시작할 때 불러 둔 첫 화면을 끊고 알림의 사건을 연 내장 화면을 엽니다.
        web.stopLoading();
        web.loadUrl(getBridge().getScheme() + "://" + getBridge().getHost() + "/" + query);
    }

    /** 모드를 바꿔 다시 시작합니다. 새 인텐트를 현재 인텐트로 바꿔 다시 시작한 쪽이 읽게 합니다. */
    private void restartIn(boolean embedded, Intent intent) {
        embeddedMode = embedded;
        embeddedOpened = false;
        setIntent(intent);
        recreate();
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
