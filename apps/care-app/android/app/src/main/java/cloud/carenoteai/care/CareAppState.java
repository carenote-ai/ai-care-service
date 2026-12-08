package cloud.carenoteai.care;

/** 앱 화면이 앞에 있는지. 앞에 있으면 시스템 알림 대신 앱 안의 긴급 창이 알립니다(이슈 #125). */
final class CareAppState {

    private static volatile boolean foreground = false;

    private CareAppState() {}

    static boolean isForeground() {
        return foreground;
    }

    static void setForeground(boolean value) {
        foreground = value;
    }
}
