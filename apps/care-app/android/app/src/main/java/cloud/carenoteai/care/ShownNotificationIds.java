package cloud.carenoteai.care;

import java.util.ArrayList;
import java.util.List;

/**
 * 이미 띄운 알림 ID의 기억 (이슈 #125, 명세 03 F-NTF-02 5번). 같은 알림 ID는 한 번만 띄웁니다.
 * 오래된 ID부터 잊습니다(푸시 유효시간이 짧아 오래된 ID는 다시 오지 않습니다). 저장은 호출하는 쪽이 문자열로 합니다.
 */
final class ShownNotificationIds {

    private static final String SEPARATOR = ",";
    private final int limit;
    private final List<String> ids = new ArrayList<>();

    ShownNotificationIds(int limit, String stored) {
        this.limit = Math.max(1, limit);
        if (stored != null && !stored.isEmpty()) {
            for (String id : stored.split(SEPARATOR)) {
                if (!id.isEmpty()) ids.add(id);
            }
            trim();
        }
    }

    boolean contains(String id) {
        return ids.contains(id);
    }

    /** 처음 보는 ID면 기억하고 true, 이미 있으면 false. */
    boolean markIfNew(String id) {
        if (ids.contains(id)) return false;
        ids.add(id);
        trim();
        return true;
    }

    /** 오래된 것부터 지워 `max`개만 남기고, 지운 ID를 돌려줍니다(그 ID에 딸린 값을 함께 지우려고, #127 `AckTokenStore`). */
    List<String> trimTo(int max) {
        List<String> dropped = new ArrayList<>();
        while (ids.size() > Math.max(1, max)) dropped.add(ids.remove(0));
        return dropped;
    }

    String serialize() {
        return String.join(SEPARATOR, ids);
    }

    private void trim() {
        while (ids.size() > limit) ids.remove(0);
    }
}
