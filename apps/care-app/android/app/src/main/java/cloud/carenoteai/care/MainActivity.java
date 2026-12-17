package cloud.carenoteai.care;

import android.os.Bundle;
import android.webkit.WebBackForwardList;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(CarePermissionsPlugin.class);
        registerPlugin(CareSecureStoragePlugin.class);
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
