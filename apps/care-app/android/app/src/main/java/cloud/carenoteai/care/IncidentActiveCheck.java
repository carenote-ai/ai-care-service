package cloud.carenoteai.care;

/**
 * 긴급 알림을 띄우기 전에 그 사건이 아직 진행 중인지 확인하는 자리 (이슈 #125 할 일 4번, 명세 03 F-NTF-02 9번).
 * 진행 여부는 도착 보고(F-NTF-03)의 응답으로 받습니다. 도착 보고 연결은 #127에서 하고, 그 전에는 늘 "모름"이라 알림을 띄웁니다.
 */
interface IncidentActiveCheck {

    enum Result {
        /** 진행 중. 띄웁니다. */
        ACTIVE,
        /** 끝난 사건. 띄우지 않습니다. */
        ENDED,
        /** 확인하지 못함(네트워크 오류, 아직 연결 안 됨). 띄웁니다. */
        UNKNOWN,
    }

    /** 푸시를 받은 스레드에서 부릅니다. 도착 보고용 토큰(`ackToken`)은 로그에 남기지 않습니다. */
    Result check(String notificationId, String incidentId, String ackToken);

    /** #127이 도착 보고를 연결하기 전의 기본값. */
    IncidentActiveCheck NOT_CONNECTED = (notificationId, incidentId, ackToken) -> Result.UNKNOWN;
}
