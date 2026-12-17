package cloud.carenoteai.care;

import java.io.IOException;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.regex.Pattern;

/**
 * 푸시를 받은 직후 도착(`DELIVERED`)을 서버에 알리고, 응답의 사건 진행 여부로 알림을 띄울지 정합니다(이슈 #127, 명세 03 F-NTF-03 1·4·6번, F-NTF-02 9번).
 * 앱이 꺼져 있어도 보내야 하므로 로그인 토큰 대신 푸시에 실린 그 알림 전용 확인 토큰(`ackToken`)을 본문에 싣습니다(06장 3-3).
 *
 * - 실패하면 최대 3번 다시 보냅니다(F-NTF-03 4번). 띄우기 전에는 `PRE_SHOW_BUDGET_MS` 안에서만 보내고, 남은 재시도는 띄운 뒤에 합니다. 서버가 거절한 요청(4xx)은 다시 보내지 않습니다. 다시 보내는 간격은 명세에 없어 바로 다시 보냅니다(웹의 열람 보고와 같음).
 * - 응답의 `incident.isActive`가 거짓이면 `ENDED`(띄우지 않음), 참이면 `ACTIVE`입니다. 사건이 없는 알림, 보고 실패, 토큰 없음은 `UNKNOWN`(띄움)입니다.
 * - `ackToken`과 응답 내용은 로그에 남기지 않습니다.
 *
 * 전송(`Transport`)을 바꿔 끼울 수 있어 안드로이드 없이 JUnit으로 확인합니다. 실제 전송은 `HttpDeliveryTransport`입니다.
 */
final class DeliveryReporter implements IncidentActiveCheck {

    /** 처음 1번 + 다시 보내기 3번(F-NTF-03 4번). */
    static final int MAX_ATTEMPTS = 4;

    private static final Pattern UUID = Pattern.compile("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$");

    /** 한 번 보낸 결과. 서버에 닿지 못했으면 전송이 `IOException`을 던집니다. */
    static final class Reply {

        final int status;
        /** 응답의 `data.incident.isActive`. 사건이 없거나 읽지 못했으면 null입니다. */
        final Boolean isActive;

        Reply(int status, Boolean isActive) {
            this.status = status;
            this.isActive = isActive;
        }
    }

    interface Transport {
        /** `path`는 `/notifications/{id}/events`처럼 API 주소 앞부분(`/api/v1`) 뒤의 경로입니다. */
        Reply post(String path, String jsonBody) throws IOException;
    }

    interface Clock {
        long nowMillis();
    }

    private final Transport transport;
    private final Clock clock;

    DeliveryReporter(Transport transport, Clock clock) {
        this.transport = transport;
        this.clock = clock;
    }

    /**
     * 알림을 띄우기 전에 쓸 시간 한도(밀리초). 이 시간이 지나면 더 보내지 않고 `UNKNOWN`(띄움)으로 돌려주고, 남은 재시도는 띄운 뒤에 합니다(`reportRest`).
     * 푸시를 받은 서비스는 짧은 시간(Firebase 예제 기준 10초) 안에 끝나야 하고, 알림을 놓치는 것보다 끝난 사건의 알림이 한 번 뜨는 편이 안전하기 때문입니다(F-NTF-02 9번).
     * 한도는 새 시도를 시작할지만 정하므로, 한도 직전에 시작한 시도까지 더하면 최악 한도 + 한 번의 전송 제한시간(`HttpDeliveryTransport`)입니다.
     * 명세와 `config/detection.yaml`에 값이 없어 PR 본문에 남긴 임시 값입니다.
     */
    static final long PRE_SHOW_BUDGET_MS = 3000;

    /** 보고 결과와, 더 보낼 필요가 있는지. */
    static final class Outcome {

        final Result result;
        /** 서버가 받았거나(2xx) 거절했거나(4xx) 보낼 수 없는 입력이라 더 보낼 것이 없음 */
        final boolean settled;
        /** 지금까지 보낸 횟수 */
        final int attempts;

        Outcome(Result result, boolean settled, int attempts) {
            this.result = result;
            this.settled = settled;
            this.attempts = attempts;
        }
    }

    @Override
    public Result check(String notificationId, String incidentId, String ackToken) {
        return report(notificationId, ackToken, Long.MAX_VALUE, MAX_ATTEMPTS).result;
    }

    /** 띄우기 전 보고: `PRE_SHOW_BUDGET_MS` 안에서만 보냅니다. 한도를 넘으면 `UNKNOWN`이고 `settled`가 거짓입니다. */
    Outcome reportBeforeShow(String notificationId, String ackToken) {
        return report(notificationId, ackToken, PRE_SHOW_BUDGET_MS, MAX_ATTEMPTS);
    }

    /** 띄운 뒤 남은 재시도. 띄우기 전 보고가 끝나지 않았을 때(`settled` 거짓)만 남은 횟수만큼 보냅니다. 결과는 쓰지 않습니다. */
    void reportRest(String notificationId, String ackToken, Outcome before) {
        if (before == null || before.settled) return;
        int left = MAX_ATTEMPTS - before.attempts;
        if (left > 0) report(notificationId, ackToken, Long.MAX_VALUE, left);
    }

    /**
     * 도착을 보고하고 사건 진행 여부를 돌려줍니다. 일반 알림도 같은 길로 보고합니다(결과는 쓰지 않음).
     * `budgetMs`가 지나면 새 시도를 시작하지 않습니다. 첫 시도는 늘 합니다.
     */
    Outcome report(String notificationId, String ackToken, long budgetMs, int maxAttempts) {
        if (transport == null || notificationId == null || !UUID.matcher(notificationId).matches() || ackToken == null || ackToken.isEmpty()) {
            return new Outcome(Result.UNKNOWN, true, 0);
        }
        String path = "/notifications/" + notificationId + "/events";
        long start = clock.nowMillis();
        String body = body(isoUtc(start), ackToken);
        int attempts = 0;
        while (attempts < maxAttempts) {
            if (attempts > 0 && clock.nowMillis() - start >= budgetMs) break;
            attempts++;
            Reply reply;
            try {
                reply = transport.post(path, body);
            } catch (IOException | RuntimeException e) {
                continue;
            }
            if (reply == null) continue;
            if (reply.status >= 200 && reply.status < 300) {
                Result result = reply.isActive == null ? Result.UNKNOWN : reply.isActive ? Result.ACTIVE : Result.ENDED;
                return new Outcome(result, true, attempts);
            }
            if (reply.status >= 400 && reply.status < 500) return new Outcome(Result.UNKNOWN, true, attempts);
        }
        return new Outcome(Result.UNKNOWN, attempts >= maxAttempts, attempts);
    }

    /** 요청 본문(contracts `NotificationEventRequest`). `ackToken`은 JSON 문자열로 감쌉니다. */
    static String body(String occurredAt, String ackToken) {
        return "{\"status\":\"DELIVERED\",\"occurredAt\":\"" + occurredAt + "\",\"ackToken\":" + jsonString(ackToken) + "}";
    }

    /** 오프셋을 붙인 ISO 8601(UTC, `Z`). 기기 시각이라 서버는 기록만 하고 마감 판단에 쓰지 않습니다(contracts). */
    static String isoUtc(long millis) {
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT);
        format.setTimeZone(TimeZone.getTimeZone("UTC"));
        return format.format(new Date(millis));
    }

    static String jsonString(String value) {
        StringBuilder out = new StringBuilder("\"");
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '"':
                    out.append("\\\"");
                    break;
                case '\\':
                    out.append("\\\\");
                    break;
                default:
                    if (c < 0x20) out.append(String.format(Locale.ROOT, "\\u%04x", (int) c));
                    else out.append(c);
            }
        }
        return out.append('"').toString();
    }
}
