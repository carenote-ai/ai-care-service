package cloud.carenoteai.care;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKey;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * 기기 암호화 저장소(이슈 #124, 명세 F-OPS-07 "토큰 보관"·"서버 없이 보는 목록"). 웹 쪽은 `src/offline/secureStorage.ts`.
 * 값은 Android Keystore의 AES-256-GCM 키로 암호화한 SharedPreferences에 둡니다(키 이름과 값 모두 암호화).
 * 앱 데이터 백업에는 들어가지 않습니다(AndroidManifest의 `allowBackup="false"`).
 * 웹 화면은 원격 주소에서 오므로 이 플러그인은 갱신 토큰, 서버 없이 보는 목록, 서버 없이 본 기록, 안부확인 입력 임시 저장(#186) 네 키만 읽고 씁니다(그 밖의 키는 거절).
 */
@CapacitorPlugin(name = "CareSecureStorage")
public class CareSecureStoragePlugin extends Plugin {

    private static final String FILE = "care_secure_store";
    /** 웹 쪽이 쓰는 키. 원격 화면이 임의 키를 쓰지 못하게 목록으로 막습니다. */
    static final String[] ALLOWED_KEYS = { "refreshToken", "offlineRecipients", "offlineViewLogs", "visitLogDraft" };

    private SharedPreferences preferences;

    private synchronized SharedPreferences preferences() throws Exception {
        if (preferences == null) {
            Context context = getContext();
            MasterKey key = new MasterKey.Builder(context).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build();
            preferences = EncryptedSharedPreferences.create(
                context,
                FILE,
                key,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            );
        }
        return preferences;
    }

    static boolean isAllowed(String key) {
        if (key == null) return false;
        for (String allowed : ALLOWED_KEYS) {
            if (allowed.equals(key)) return true;
        }
        return false;
    }

    @PluginMethod
    public void get(PluginCall call) {
        String key = call.getString("key");
        if (!isAllowed(key)) {
            call.reject("허용하지 않는 키입니다.");
            return;
        }
        try {
            JSObject result = new JSObject();
            result.put("value", preferences().getString(key, null));
            call.resolve(result);
        } catch (Exception error) {
            // 키 저장소가 깨진 기기에서는 값을 못 읽습니다. 값 대신 이유 종류만 알립니다(토큰·이름을 로그에 쓰지 않음).
            call.reject("암호화 저장소를 읽지 못했습니다.");
        }
    }

    @PluginMethod
    public void set(PluginCall call) {
        String key = call.getString("key");
        String value = call.getString("value");
        if (!isAllowed(key) || value == null) {
            call.reject("허용하지 않는 키이거나 값이 없습니다.");
            return;
        }
        try {
            // commit은 쓰기가 끝난 뒤 알립니다. 로그인 직후 앱이 죽어도 토큰이 남게 합니다.
            if (!preferences().edit().putString(key, value).commit()) {
                call.reject("암호화 저장소에 쓰지 못했습니다.");
                return;
            }
            call.resolve();
        } catch (Exception error) {
            call.reject("암호화 저장소에 쓰지 못했습니다.");
        }
    }

    @PluginMethod
    public void remove(PluginCall call) {
        String key = call.getString("key");
        if (!isAllowed(key)) {
            call.reject("허용하지 않는 키입니다.");
            return;
        }
        try {
            // 지우기가 조용히 실패하면 로그아웃 뒤 앱을 다시 열 때 값이 되살아나므로 실패를 알립니다.
            if (!preferences().edit().remove(key).commit()) {
                call.reject("암호화 저장소에서 지우지 못했습니다.");
                return;
            }
            call.resolve();
        } catch (Exception error) {
            call.reject("암호화 저장소에서 지우지 못했습니다.");
        }
    }
}
