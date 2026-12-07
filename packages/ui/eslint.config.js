import root from "../../eslint.config.js";

export default [
  ...root,
  {
    // Node로 직접 실행하는 스크립트(토큰 생성, 직접 값 검사)
    files: ["scripts/**/*.mjs"],
    languageOptions: { globals: { console: "readonly", process: "readonly" } },
  },
];
