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
 * - 실패하면 최대 3번 다시 보냅니다(F-NTF-03 4번). 서버가 거절한 요청(4xx)은 다시 보내지 않습니다. 다시 보내는 간격은 명세에 없어 바로 다시 보냅니다(웹의 열람 보고와 같음).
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

    @Override
    public Result check(String notificationId, String incidentId, String ackToken) {
        return report(notificationId, ackToken);
    }

    /** 도착을 보고하고 사건 진행 여부를 돌려줍니다. 일반 알림도 같은 길로 보고합니다(결과는 쓰지 않음). */
    Result report(String notificationId, String ackToken) {
        if (transport == null || notificationId == null || !UUID.matcher(notificationId).matches() || ackToken == null || ackToken.isEmpty()) {
            return Result.UNKNOWN;
        }
        String path = "/notifications/" + notificationId + "/events";
        String body = body(isoUtc(clock.nowMillis()), ackToken);
        for (int attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            Reply reply;
            try {
                reply = transport.post(path, body);
            } catch (IOException | RuntimeException e) {
                continue;
            }
            if (reply == null) continue;
            if (reply.status >= 200 && reply.status < 300) {
                if (reply.isActive == null) return Result.UNKNOWN;
                return reply.isActive ? Result.ACTIVE : Result.ENDED;
            }
            if (reply.status >= 400 && reply.status < 500) return Result.UNKNOWN;
        }
        return Result.UNKNOWN;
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
