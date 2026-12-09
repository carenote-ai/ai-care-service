# DB 마이그레이션

명세 7장(데이터 모델)을 PostgreSQL에 만드는 SQL입니다. 표 정의의 코드 쪽은 `../src/db/schema/`(Drizzle)이고, 두 곳은 `../src/db/schema.db.test.ts`가 실제 DB에서 대조합니다.

## 규칙

- 파일 이름은 `YYYYMMDDHHmm_설명.sql`이고, 되돌리기 파일 `YYYYMMDDHHmm_설명.down.sql`을 함께 둡니다(공통 규약 9).
- 한 PR에 마이그레이션 하나만 더합니다. 이미 병합된 파일은 고치지 않고 새 파일로 바꿉니다.
- 표나 컬럼을 바꾸면 `../src/db/schema/`의 Drizzle 정의도 같은 PR에서 고칩니다. 어긋나면 위 테스트가 실패합니다.
- 상태 컬럼의 허용 값은 `packages/contracts`의 enum과 같아야 합니다. enum에 값을 더하면 제약을 바꾸는 마이그레이션도 함께 둡니다.
- 적용 기록은 업무 표와 섞이지 않게 `migrations.applied`(별도 스키마)에 남깁니다.

## 실행

```bash
pnpm db:migrate            # 적용하지 않은 것을 모두 올림
pnpm db:migrate:down       # 마지막 1개를 되돌림 (개수를 붙일 수 있음: pnpm db:migrate:down 2)
```

접속 값은 `DB_URL`이고, 없으면 `infra/local/.env.example`의 로컬 값을 씁니다. 운영은 api 이미지에서 `node dist/db/migrate.js`를 ArgoCD PreSync Job이 돌립니다.

## DB 테스트

`TEST_DB_URL`이 있을 때만 돌고, 없으면 건너뜁니다. 실행마다 임시 DB를 만들고 끝나면 지웁니다. 루트의 `pnpm verify`·`pnpm test`에도 이 값이 각 패키지 시험에 넘어갑니다(`turbo.json`의 `test.env`). 값이 없으면 `pnpm verify`가 통과해도 DB 시험은 건너뛴 것입니다.

루트에서 DB 시험까지 돌릴 때는 패키지를 하나씩 돌립니다. 여러 패키지의 DB 시험이 같은 Postgres에서 동시에 돌면 시간 초과(`HookTimeoutError`)로 실패할 수 있습니다.

```bash
TEST_DB_URL=… pnpm test --concurrency=1
```

`pnpm verify -- --concurrency=1`은 쓰지 않습니다. 인자가 마지막 `pnpm build`에만 붙어 시험에는 적용되지 않습니다. 로컬 DB(`pnpm local:up`)를 쓸 때:

```bash
TEST_DB_URL=postgres://ai_care:local-only-postgres-password@localhost:5432/ai_care pnpm --filter @ai-care/shared test
```
