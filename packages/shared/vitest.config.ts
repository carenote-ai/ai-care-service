import { defineConfig } from "vitest/config";

// DB 시험(`*.db.test.ts`)만 따로 묶어 동시 실행 수와 제한 시간을 정합니다 (#437).
// 일반 시험(`unit`)은 지금까지처럼 기본 설정으로 병렬 실행합니다.
//
// 왜 필요한가: DB 시험은 파일마다 임시 DB를 만들고 `afterAll`에서 `DROP DATABASE … WITH (FORCE)`로 지웁니다.
// PostgreSQL은 DB를 지울 때마다 체크포인트를 강제하므로, 파일 수십 개가 동시에 지우면 줄을 서서 기다립니다.
// 기본 설정(vitest 기본 10초)에서 Windows 로컬 Postgres(Docker, PostgreSQL 17)로 잰 값(이슈 #437):
//   - 시간 초과가 난 곳은 준비(`beforeAll`)가 아니라 정리(`afterAll`)의 DROP입니다.
//   - 이 패키지만 돌려도 DROP이 중앙값 5.3초, 최대 7.2초(동시 임시 DB 19개). `pnpm test`로 다른 패키지와 함께 돌면 10초를 넘겨 18개 파일이 실패했습니다.
//   - 동시 실행 1개로 돌리면 DROP은 중앙값 41ms였지만 전체가 89초 걸립니다. 4개로 제한하면 DROP 최대 3.3초, 전체 28초입니다.
// 그래서 DB 시험만 동시 실행을 4개로 제한하고(`maxWorkers`), 그래도 부하가 겹칠 때를 위해 제한 시간을 60초로 둡니다.
// 시험을 건너뛰거나 내용을 바꾸지 않습니다. `TEST_DB_URL`이 없으면 시험 파일 안의 `describe.skipIf`가 지금처럼 건너뜁니다.
// 같은 설정이 `backend/api/vitest.config.ts`에도 있습니다. 한쪽을 바꾸면 다른 쪽도 맞춥니다.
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
