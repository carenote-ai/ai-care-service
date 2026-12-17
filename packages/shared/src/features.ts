// 기능 표시. 아직 만들지 않은 화면·기능이 있는지 서버와 앱이 같은 값으로 압니다.

/**
 * 사회복지사 통계 화면(`SW-040`, P1)이 있는지. 보고서 챗봇의 집계 질문 안내가 통계 화면 링크(`statisticsLink`)를 줄지 정합니다(명세 06장 8-8, F-CHAT-04 7번).
 * `SW-040`을 만드는 이슈(#190)가 `true`로 바꿉니다(G-29, 풀스택 결정 2026-12-04, 명세 v0.14 부록 B 147번).
 */
export const isStatisticsScreenEnabled: boolean = false;
