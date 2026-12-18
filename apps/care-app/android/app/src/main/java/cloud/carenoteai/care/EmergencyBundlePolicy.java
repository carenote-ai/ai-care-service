package cloud.carenoteai.care;

import java.util.ArrayList;
import java.util.List;

/**
 * 긴급 알림 묶음 규칙 (이슈 #181, 명세 03 F-NTF-06). 앞에 없을 때 띄우는 긴급 시스템 알림을 30초 안에 사건 둘 이상이면 "긴급 사건 n건" 하나로 바꿉니다.
 * 서버는 알림을 늦추지 않고 사건마다 보내므로 묶는 일은 이 수신 쪽이 합니다(부록 B 105번). 안드로이드 API에 기대지 않는 순수 코드라 JUnit으로 확인합니다.
 *
 * 창은 그 창의 첫 긴급 알림에서 시작해 30초 동안입니다. 창 안에서 서로 다른 사건이 2건째가 되면 묶음이고, 같은 사건의 알림이 또 와도 건수는 늘지 않습니다.
 * 창이 끝난 뒤의 알림은 새 창을 열어 따로 뜹니다. 알림 기록·타이머·도착·열람 보고는 이 규칙과 관계없이 사건별 알림 ID로 합니다.
 */
final class EmergencyBundlePolicy {

    /** 명세 F-NTF-06이 정한 값(30초). `config/detection.yaml`에 키가 없어 앱 안의 상수로 둡니다(PR 본문에 적음). */
    static final long WINDOW_MS = 30_000L;
    /** 묶음 알림의 태그. 사건 ID와 겹치지 않는 값입니다. */
    static final String BUNDLE_TAG = "emergency-bundle";
    private static final String PREFIX = "긴급 사건 ";
    private static final String SUFFIX = "건";

    private EmergencyBundlePolicy() {}

    /** 한 번의 기록 결과. `state`는 호출하는 쪽이 저장하고 다음 호출에 넘깁니다. */
    static final class Result {

        final int count;
        /** 이 창에 든 사건 ID(들어온 순서). 묶을 때 지울 개별 알림의 태그입니다. */
        final List<String> incidentIds;
        final String state;

        Result(int count, List<String> incidentIds, String state) {
            this.count = count;
            this.incidentIds = incidentIds;
            this.state = state;
        }

        boolean bundled() {
            return count >= 2;
        }

        String title() {
            return PREFIX + count + SUFFIX;
        }
    }

    /**
     * 긴급 알림 한 건이 도착했음을 기록합니다. `state`는 이전 결과의 `state`(없으면 null·빈 문자열), `nowMs`는 도착 시각입니다.
     * 저장된 값이 깨졌거나 시각이 거꾸로 가면(기기 시계가 바뀜) 새 창으로 시작합니다.
     */
    static Result record(String state, long nowMs, String incidentId) {
        long start = -1;
        List<String> ids = new ArrayList<>();
        if (state != null && !state.isEmpty()) {
            int bar = state.indexOf('|');
            try {
                if (bar > 0) start = Long.parseLong(state.substring(0, bar));
                String rest = state.substring(bar + 1);
                if (!rest.isEmpty()) for (String id : rest.split(",")) if (!id.isEmpty()) ids.add(id);
            } catch (NumberFormatException broken) {
                start = -1;
                ids.clear();
            }
        }
        if (start < 0 || nowMs < start || nowMs - start >= WINDOW_MS) {
            start = nowMs;
            ids.clear();
        }
        if (!ids.contains(incidentId)) ids.add(incidentId);
        return new Result(ids.size(), ids, start + "|" + String.join(",", ids));
    }
}
