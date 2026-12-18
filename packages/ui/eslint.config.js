import root from "../../eslint.config.js";

export default [
  ...root,
  // 부품 목록 화면의 빌드 결과(개발 전용)
  { ignores: ["dist-catalog/**"] },
  {
    // Node로 직접 실행하는 스크립트(토큰 생성, 직접 값 검사, 스크린샷 비교). 스크린샷 비교는 브라우저 안에서 도는 코드도 담고 있습니다.
    files: ["scripts/**/*.mjs"],
    languageOptions: { globals: { console: "readonly", process: "readonly", Buffer: "readonly", document: "readonly", Image: "readonly" } },
  },
];
