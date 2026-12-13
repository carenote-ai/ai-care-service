// admin-web 화면 시험의 기다림 한도(#570). 앱 코드의 시간 값과는 상관없습니다.
// `pnpm verify`처럼 다른 패키지의 시험이 함께 돌면 화면이 그려지는 데 3배쯤 걸려(시험 파일 전체 7초 → 22초),
// `findBy…`·`waitFor`의 기본 1초를 넘겨 실패했습니다. 성공할 때는 화면이 나오는 즉시 넘어가므로 느려지지 않습니다.
import { configure } from "@testing-library/react";

configure({ asyncUtilTimeout: 5_000 });
