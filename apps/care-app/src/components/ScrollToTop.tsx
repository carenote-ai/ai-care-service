import { useEffect } from "react";
import { useLocation, useNavigationType } from "react-router-dom";

/**
 * 새 화면으로 가면 맨 위에서 시작합니다. 앞 화면에서 내린 만큼 내려가 있으면 위쪽 안내("저장했습니다." 등)가 화면 밖에 놓입니다(#1052).
 * 뒤로 가기(`POP`)는 브라우저가 돌려놓는 자리를 그대로 둡니다. 같은 화면에서 탭·필터만 바뀌는 것(경로는 같고 쿼리만 바뀜)도 그대로 둡니다.
 */
export function ScrollToTop() {
  const { pathname } = useLocation();
  const type = useNavigationType();
  useEffect(() => {
    if (type !== "POP") window.scrollTo(0, 0);
  }, [pathname, type]);
  return null;
}
