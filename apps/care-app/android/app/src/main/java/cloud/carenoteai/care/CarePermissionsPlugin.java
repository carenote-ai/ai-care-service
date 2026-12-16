package cloud.carenoteai.care;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import androidx.activity.result.ActivityResult;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.firebase.FirebaseApp;

/**
 * 긴급 알림에 필요한 폰 설정을 읽고 설정 화면을 엽니다(이슈 #97, 명세 F-AUTH-06·CM-040). 웹 쪽은 `src/permissions/devicePermissions.ts`.
 * 방해 금지 예외와 절전 제외의 근거는 Android 공식 문서의 `NotificationChannel#setBypassDnd`, `doze-standby#exemption-cases`입니다.
 */
@CapacitorPlugin(
    name = "CarePermissions",
    permissions = { @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }) }
)
public class CarePermissionsPlugin extends Plugin {

    @PluginMethod
    public void status(PluginCall call) {
        Context context = getContext();
        // 방해 금지 접근을 허용받고 돌아온 경우 "긴급" 채널에 예외를 적용합니다.
        NotificationChannels.ensureAll(context);
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        PowerManager power = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        NotificationChannel emergency = manager.getNotificationChannel(NotificationChannels.EMERGENCY_ID);

        JSObject result = new JSObject();
        result.put("notifications", NotificationManagerCompat.from(context).areNotificationsEnabled());
        result.put("emergencyChannel", emergency != null && emergency.getImportance() != NotificationManager.IMPORTANCE_NONE);
        result.put("batteryExempt", power.isIgnoringBatteryOptimizations(context.getPackageName()));
        result.put("dndAllowed", emergency != null && emergency.canBypassDnd());
        // google-services.json 없이 만든 APK는 Firebase가 초기화되지 않아, 토큰 등록을 부르면 앱이 종료됩니다.
        result.put("pushAvailable", !FirebaseApp.getApps(context).isEmpty());
        call.resolve(result);
    }

    /** 알림 권한 창을 띄웁니다. 창이 더 뜨지 않는 경우(이미 거부, Android 12 이하)에는 알림 설정 화면을 엽니다. */
    @PluginMethod
    public void requestNotifications(PluginCall call) {
        Context context = getContext();
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            !NotificationManagerCompat.from(context).areNotificationsEnabled() &&
            ActivityCompat.shouldShowRequestPermissionRationale(getActivity(), Manifest.permission.POST_NOTIFICATIONS)
        ) {
            // 사용자가 창에 답한 뒤에 끝내야 화면이 바뀐 값을 읽습니다.
            requestPermissionForAlias("notifications", call, "notificationsAnswered");
            return;
        }
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        NotificationChannel emergency = manager.getNotificationChannel(NotificationChannels.EMERGENCY_ID);
        boolean channelOff =
            NotificationManagerCompat.from(context).areNotificationsEnabled() &&
            emergency != null &&
            emergency.getImportance() == NotificationManager.IMPORTANCE_NONE;
        open(call, channelOff ? channelSettings() : appSettings(Settings.ACTION_APP_NOTIFICATION_SETTINGS));
    }

    @PermissionCallback
    private void notificationsAnswered(PluginCall call) {
        call.resolve();
    }

    @PluginMethod
    public void requestBatteryExemption(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, packageUri());
        open(call, intent);
    }

    /** 방해 금지 접근이 없으면 그 허용 화면, 있는데도 채널에 예외가 없으면(사용자가 채널을 바꾼 경우) 채널 설정 화면을 엽니다. */
    @PluginMethod
    public void requestDndAccess(PluginCall call) {
        NotificationManager manager = (NotificationManager) getContext().getSystemService(Context.NOTIFICATION_SERVICE);
        open(
            call,
            manager.isNotificationPolicyAccessGranted()
                ? channelSettings()
                : new Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS)
        );
    }

    @ActivityCallback
    private void settingsClosed(PluginCall call, ActivityResult result) {
        if (call != null) call.resolve();
    }

    private Uri packageUri() {
        return Uri.parse("package:" + getContext().getPackageName());
    }

    private Intent appSettings(String action) {
        return new Intent(action).putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
    }

    private Intent channelSettings() {
        return appSettings(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_CHANNEL_ID, NotificationChannels.EMERGENCY_ID);
    }

    /** 설정 화면·창이 닫힌 뒤에 끝냅니다. 작은 창은 앱을 뒤로 보내지 않아, 이렇게 해야 화면이 바뀐 값을 읽습니다. */
    private void open(PluginCall call, Intent intent) {
        try {
            startActivityForResult(call, intent, "settingsClosed");
        } catch (ActivityNotFoundException error) {
            call.reject("설정 화면을 열 수 없습니다.");
        }
    }
}
