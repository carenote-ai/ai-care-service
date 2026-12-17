package cloud.carenoteai.care;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.io.IOException;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import org.junit.Test;

/** 이슈 #127: 띄우기 전에 `ackToken`으로 도착을 보고하고, 끝난 사건이면 띄우지 않으며, 실패하면 최대 3번 다시 보낸다. */
public class DeliveryReporterTest {

    private static final String NID = "11111111-1111-4111-8111-111111111111";
    private static final String IID = "22222222-2222-4222-8222-222222222222";

    /** 미리 정한 결과를 차례로 돌려주는 가짜 전송. null은 서버에 닿지 못함(IOException)입니다. */
    private static final class FakeTransport implements DeliveryReporter.Transport {

        final Deque<DeliveryReporter.Reply> replies = new ArrayDeque<>();
        final List<String> paths = new ArrayList<>();
        final List<String> bodies = new ArrayList<>();

        FakeTransport then(DeliveryReporter.Reply reply) {
            replies.add(reply == null ? FAIL : reply);
            return this;
        }

        @Override
        public DeliveryReporter.Reply post(String path, String jsonBody) throws IOException {
            paths.add(path);
            bodies.add(jsonBody);
            DeliveryReporter.Reply next = replies.isEmpty() ? FAIL : replies.poll();
            if (next == FAIL) throw new IOException("닿지 못함");
            return next;
        }
    }

    private static final DeliveryReporter.Reply FAIL = new DeliveryReporter.Reply(-1, null);

    private static DeliveryReporter reporter(FakeTransport transport) {
        return new DeliveryReporter(transport, () -> 0L);
    }

    @Test
    public void 진행_중인_사건이면_띄우고_보고_본문은_DELIVERED와_ackToken이다() {
        FakeTransport t = new FakeTransport().then(new DeliveryReporter.Reply(200, true));
        assertEquals(IncidentActiveCheck.Result.ACTIVE, reporter(t).check(NID, IID, "tok"));
        assertEquals("/notifications/" + NID + "/events", t.paths.get(0));
        assertEquals("{\"status\":\"DELIVERED\",\"occurredAt\":\"1970-01-01T00:00:00.000Z\",\"ackToken\":\"tok\"}", t.bodies.get(0));
    }

    @Test
    public void 끝난_사건이면_띄우지_않는다() {
        FakeTransport t = new FakeTransport().then(new DeliveryReporter.Reply(200, false));
        assertEquals(IncidentActiveCheck.Result.ENDED, reporter(t).check(NID, IID, "tok"));
    }

    @Test
    public void 사건이_없는_알림이면_모름이다() {
        FakeTransport t = new FakeTransport().then(new DeliveryReporter.Reply(200, null));
        assertEquals(IncidentActiveCheck.Result.UNKNOWN, reporter(t).check(NID, null, "tok"));
    }

    @Test
    public void 실패하면_최대_3번_다시_보내고_그래도_실패하면_띄운다() {
        FakeTransport t = new FakeTransport().then(null).then(new DeliveryReporter.Reply(503, null)).then(null).then(null).then(new DeliveryReporter.Reply(200, false));
        assertEquals(IncidentActiveCheck.Result.UNKNOWN, reporter(t).check(NID, IID, "tok"));
        assertEquals(4, t.paths.size());
    }

    @Test
    public void 다시_보내서_성공하면_그_응답을_따른다() {
        FakeTransport t = new FakeTransport().then(null).then(new DeliveryReporter.Reply(500, null)).then(new DeliveryReporter.Reply(200, false));
        assertEquals(IncidentActiveCheck.Result.ENDED, reporter(t).check(NID, IID, "tok"));
        assertEquals(3, t.paths.size());
    }

    @Test
    public void 서버가_거절하면_다시_보내지_않고_띄운다() {
        FakeTransport t = new FakeTransport().then(new DeliveryReporter.Reply(401, null));
        assertEquals(IncidentActiveCheck.Result.UNKNOWN, reporter(t).check(NID, IID, "tok"));
        assertEquals(1, t.paths.size());
    }

    @Test
    public void 토큰이_없거나_알림_ID가_UUID가_아니면_보내지_않고_띄운다() {
        FakeTransport t = new FakeTransport();
        assertEquals(IncidentActiveCheck.Result.UNKNOWN, reporter(t).check(NID, IID, null));
        assertEquals(IncidentActiveCheck.Result.UNKNOWN, reporter(t).check(NID, IID, ""));
        assertEquals(IncidentActiveCheck.Result.UNKNOWN, reporter(t).check("../x", IID, "tok"));
        assertTrue(t.paths.isEmpty());
        assertEquals(IncidentActiveCheck.Result.UNKNOWN, new DeliveryReporter(null, () -> 0L).check(NID, IID, "tok"));
    }

    /** 시도마다 `stepMs`씩 흐르는 가짜 시계와 늘 실패하는 전송. */
    private static final class SlowFailing implements DeliveryReporter.Transport {

        final long[] now;
        final long stepMs;
        int calls;

        SlowFailing(long[] now, long stepMs) {
            this.now = now;
            this.stepMs = stepMs;
        }

        @Override
        public DeliveryReporter.Reply post(String path, String jsonBody) throws IOException {
            calls++;
            now[0] += stepMs;
            throw new IOException("응답 없음");
        }
    }

    @Test
    public void 띄우기_전_한도를_넘으면_더_보내지_않고_띄우고_남은_재시도는_띄운_뒤에_한다() {
        long[] now = { 0 };
        SlowFailing t = new SlowFailing(now, 2000);
        DeliveryReporter r = new DeliveryReporter(t, () -> now[0]);
        DeliveryReporter.Outcome before = r.reportBeforeShow(NID, "tok");
        // 0초에 1번, 2초에 2번째(한도 3초 전), 4초에는 한도를 넘어 멈춤
        assertEquals(IncidentActiveCheck.Result.UNKNOWN, before.result);
        assertEquals(2, t.calls);
        assertEquals(false, before.settled);
        assertTrue(now[0] - 0 <= DeliveryReporter.PRE_SHOW_BUDGET_MS + 2000);
        r.reportRest(NID, "tok", before);
        assertEquals(DeliveryReporter.MAX_ATTEMPTS, t.calls);
    }

    @Test
    public void 띄우기_전에_답을_받으면_띄운_뒤_다시_보내지_않는다() {
        FakeTransport t = new FakeTransport().then(new DeliveryReporter.Reply(200, true));
        DeliveryReporter r = reporter(t);
        DeliveryReporter.Outcome before = r.reportBeforeShow(NID, "tok");
        assertEquals(IncidentActiveCheck.Result.ACTIVE, before.result);
        assertTrue(before.settled);
        r.reportRest(NID, "tok", before);
        assertEquals(1, t.paths.size());
    }

    @Test
    public void 첫_시도는_한도와_관계없이_한다() {
        long[] now = { 0 };
        SlowFailing t = new SlowFailing(now, 10_000);
        new DeliveryReporter(t, () -> now[0]).reportBeforeShow(NID, "tok");
        assertEquals(1, t.calls);
    }

    @Test
    public void ackToken은_JSON_문자열로_감싼다() {
        assertEquals("\"a\\\"b\\\\c\\u000a\"", DeliveryReporter.jsonString("a\"b\\c\n"));
    }

    @Test
    public void 오래된_ID부터_지우고_지운_ID를_돌려준다() {
        ShownNotificationIds order = new ShownNotificationIds(Integer.MAX_VALUE, "a,b,c");
        order.markIfNew("d");
        assertEquals(java.util.Arrays.asList("a", "b"), order.trimTo(2));
        assertEquals("c,d", order.serialize());
    }
}
