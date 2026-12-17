package cloud.carenoteai.care;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.regex.Pattern;

/**
 * 로그인 전 긴급 띠(이슈 #127, 명세 05장 `CM-010` 7번)가 쓸 확인 토큰(`ackToken`)을 꺼내 줍니다. 웹 쪽은 `src/push/emergencyBand.ts`.
 * 토큰은 푸시를 받을 때 `CareMessagingService`가 `AckTokenStore`에 둡니다. 알림 ID(UUID)를 알아야 꺼낼 수 있고, 값은 로그에 남기지 않습니다.
 */
@CapacitorPlugin(name = "CareEmergencyBand")
public class CareEmergencyBandPlugin extends Plugin {

    private static final Pattern UUID = Pattern.compile("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$");

    @PluginMethod
    public void ackToken(PluginCall call) {
        String notificationId = call.getString("notificationId");
        JSObject result = new JSObject();
        if (notificationId == null || !UUID.matcher(notificationId).matches()) {
            result.put("value", null);
            call.resolve(result);
            return;
        }
        result.put("value", AckTokenStore.get(getContext(), notificationId));
        call.resolve(result);
    }
}
