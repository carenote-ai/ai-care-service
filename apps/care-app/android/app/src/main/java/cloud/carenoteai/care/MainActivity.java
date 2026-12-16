package cloud.carenoteai.care;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(CarePermissionsPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        // 앱을 열 때 "긴급"·"일반" 알림 채널을 만듭니다(이슈 #125·#97). "긴급"은 푸시를 받을 때도 없으면 만듭니다.
        NotificationChannels.ensureAll(this);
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
