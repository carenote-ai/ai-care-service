import { defineConfig } from "vitest/config";

// DB 시험(`*.db.test.ts`)만 따로 묶어 동시 실행 수와 제한 시간을 정합니다 (#437).
// 일반 시험(`unit`)은 지금까지처럼 기본 설정으로 병렬 실행합니다.
//
// 이 패키지의 DB 시험도 파일마다 임시 DB를 만들고 `afterAll`에서 `DROP DATABASE … WITH (FORCE)`로 지웁니다.
// PostgreSQL은 DB를 지울 때마다 체크포인트를 강제하므로 동시에 지우는 파일이 많으면 줄을 서서 기다립니다.
// Windows 로컬 Postgres(Docker)에서 `pnpm test`로 여러 패키지를 함께 돌리면 vitest 기본 10초를 넘겨 실패했고,
// 원인과 측정값은 `packages/shared/vitest.config.ts` 주석에 있습니다(이슈 #437).
// 그래서 DB 시험만 동시 실행을 4개로 제한하고(`maxWorkers`), 부하가 겹칠 때를 위해 제한 시간을 60초로 둡니다.
// 시험을 건너뛰거나 내용을 바꾸지 않습니다. `TEST_DB_URL`이 없으면 시험 파일 안의 `describe.skipIf`가 지금처럼 건너뜁니다.
// 같은 설정이 `packages/shared/vitest.config.ts`에도 있습니다. 한쪽을 바꾸면 다른 쪽도 맞춥니다.
export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["src/**/*.test.ts"],
          exclude: ["src/**/*.db.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "db",
          include: ["src/**/*.db.test.ts"],
          maxWorkers: 4,
          hookTimeout: 60_000,
          testTimeout: 60_000,
          // 일반 시험이 끝난 뒤 DB 시험을 돌려, 두 묶음이 CPU를 나눠 쓰지 않게 합니다.
          // 지우지 마세요: vitest 5.1.2는 maxWorkers가 다른 프로젝트끼리 groupOrder가 같으면 오류를 냅니다.
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
