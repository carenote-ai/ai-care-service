package cloud.carenoteai.care;

import java.net.URI;

/**
 * 폰의 브라우저로 열어도 되는 주소인지 판정합니다(`CareExternalLinkPlugin`). 안드로이드 클래스를 쓰지 않아 단위 시험이 됩니다.
 * `https`만 열고, 개발용(debug) 빌드에서만 `http`도 엽니다(시연용 APK의 로컬 주소). `intent:`·`file:`·`javascript:` 같은 다른 형식은 열지 않습니다.
 */
final class ExternalUrlPolicy {

    private ExternalUrlPolicy() {}

    static boolean isOpenable(String url, boolean allowCleartext) {
        if (url == null || url.length() > 2048) return false;
        try {
            URI uri = new URI(url);
            String scheme = uri.getScheme();
            if (uri.getHost() == null || uri.getUserInfo() != null) return false;
            return "https".equalsIgnoreCase(scheme) || (allowCleartext && "http".equalsIgnoreCase(scheme));
        } catch (Exception e) {
            return false;
        }
    }
}
