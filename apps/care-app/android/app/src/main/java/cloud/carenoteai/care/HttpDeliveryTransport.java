package cloud.carenoteai.care;

import android.content.Context;
import android.content.pm.PackageManager;
import com.getcapacitor.CapConfig;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * 도착 보고(`DeliveryReporter`)의 실제 전송. 원격 화면 주소(`capacitor.config.json`의 `server.url`) 뒤의 `/api/v1`로 보냅니다(이슈 #127).
 * 웹 화면의 API 주소도 같은 값에서 만듭니다(`scripts/android.mjs`의 `VITE_API_BASE_URL`).
 * 로그인 토큰과 쿠키는 싣지 않습니다. 본문의 `ackToken`으로만 인증합니다. 요청·응답 내용은 로그에 남기지 않습니다.
 */
final class HttpDeliveryTransport implements DeliveryReporter.Transport {

    /**
     * 한 번 보낼 때의 연결·응답 제한시간(밀리초). 명세와 `config/detection.yaml`에 값이 없어 PR 본문에 남긴 임시 값입니다.
     * 푸시를 받은 서비스는 짧은 시간 안에 끝나야 하므로 4번 보내도(최악 4 × (연결 + 응답)) 알림이 너무 늦지 않게 짧게 둡니다.
     */
    private static final int TIMEOUT_MS = 2000;

    private final String apiBase;
    private final String appVersion;

    private HttpDeliveryTransport(String apiBase, String appVersion) {
        this.apiBase = apiBase;
        this.appVersion = appVersion;
    }

    /** 원격 화면 주소가 없으면(설정이 깨짐) null입니다. 그러면 보고하지 않고 알림을 띄웁니다. */
    static HttpDeliveryTransport fromConfig(Context context) {
        try {
            String server = CapConfig.loadDefault(context).getServerUrl();
            if (server == null || server.isEmpty()) return null;
            String base = server.endsWith("/") ? server.substring(0, server.length() - 1) : server;
            return new HttpDeliveryTransport(base + "/api/v1", appVersion(context));
        } catch (RuntimeException e) {
            return null;
        }
    }

    /** 앱 버전(`versionName`, `주.부.수`). 웹 화면의 `X-App-Version`과 같은 값입니다(`build.gradle`이 package.json의 version을 넣음). */
    private static String appVersion(Context context) {
        try {
            String name = context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionName;
            return name == null ? "" : name;
        } catch (PackageManager.NameNotFoundException e) {
            return "";
        }
    }

    @Override
    public DeliveryReporter.Reply post(String path, String jsonBody) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(apiBase + path).openConnection();
        try {
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setUseCaches(false);
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setRequestProperty("Accept", "application/json");
            if (!appVersion.isEmpty()) connection.setRequestProperty("X-App-Version", appVersion);
            byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(bytes);
            }
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) return new DeliveryReporter.Reply(status, null);
            try (InputStream in = connection.getInputStream()) {
                return new DeliveryReporter.Reply(status, isActiveOf(read(in)));
            }
        } finally {
            connection.disconnect();
        }
    }

    /** `{ data: { incident: { isActive } } }`에서 진행 여부를 읽습니다. 사건이 없거나(`incident: null`) 형식이 다르면 null입니다. */
    private static Boolean isActiveOf(String text) {
        try {
            JSONObject data = new JSONObject(text).optJSONObject("data");
            JSONObject incident = data == null ? null : data.optJSONObject("incident");
            if (incident == null || !incident.has("isActive")) return null;
            Object value = incident.get("isActive");
            return value instanceof Boolean ? (Boolean) value : null;
        } catch (JSONException e) {
            return null;
        }
    }

    private static String read(InputStream in) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        byte[] chunk = new byte[4096];
        int n;
        while ((n = in.read(chunk)) != -1) buffer.write(chunk, 0, n);
        return buffer.toString("UTF-8");
    }
}
