package cloud.carenoteai.care;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(CarePermissionsPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        // 앱을 열 때 "긴급"·"일반" 알림 채널을 만듭니다(이슈 #125·#97). "긴급"은 푸시를 받을 때도 없으면 만듭니다.
        NotificationChannels.ensureAll(this);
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
