// 로컬 구성을 띄우고 내리는 도구. `pnpm local:up`, `pnpm local:down`이 부릅니다.
// 의존 서비스의 접속 값은 infra/local/.env.example에서 읽고, infra/local/.env가 있으면 그 값으로 덮습니다.
// (compose 파일의 `${...}` 치환에 같은 값을 쓰려고 `--env-file`로 넘깁니다.)
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const envFiles = ["infra/local/.env.example", "infra/local/.env"].filter((file) => existsSync(join(root, file)));
const envArgs = envFiles.flatMap((file) => ["--env-file", file]);

const result = spawnSync("docker", ["compose", ...envArgs, ...process.argv.slice(2)], {
  cwd: root,
  stdio: "inherit",
});

if (result.error) {
  console.error(`docker를 실행하지 못했습니다: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
