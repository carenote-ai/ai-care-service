# AI 돌봄 서비스 (가칭: AI 안심돌봄 리포트)

독거노인 돌봄 보고 업무를 자동화하는 AI 서비스입니다. 어르신 댁 카메라(MVP: 스마트폰 n대)가 관절 좌표만 추출해 낙상과 장시간 누움을 감지합니다. 이 데이터를 안부확인 기록(웹 폼, PDF)과 결합해 AI가 일일 케어 리포트와 낙상 사건 보고서를 작성합니다. 담당자가 승인한 뒤 보호자와 기관에 전달하고 결과를 확인합니다.

서비스 흐름: 업로드 → AI 분석 → 보고서 생성 → 검토·승인 → 전달 → 결과 확인

- 기간: 2026-11-24 ~ 2026-12-28
- 과정: AI campus prism (풀스택, 보안, 인프라)
- [📁 프로젝트 산출물](docs/07-deliverables/README.md)

## 팀

| 이름 | 과정 | 주 담당 폴더 |
|---|---|---|
| 풀스택 담당자 (팀장) | 풀스택 | `apps/`, `backend/`, `packages/`, `docs/02-requirements/`, `docs/03-design/` |
| 인프라 담당자 | 인프라 | `infra/`, `.github/workflows/`, `docs/04-infra/` |
| 보안 담당자1 | 보안 | `security/`, `docs/05-security/` |
| 보안 담당자2 | 보안 | `security/`, `docs/05-security/` |

## 폴더 구조

| 폴더 | 내용 |
|---|---|
| `apps/` | 감지 앱, 담당자·보호자 앱, 관리자 웹 |
| `backend/` | API, 워커, DLQ 처리기 |
| `packages/` | 앱과 서버가 함께 쓰는 형식(`contracts`)·코드(`shared`) |
| `tools/` | 개발 도구 (감지 앱 없이 쓰는 이벤트 시뮬레이터 등) |
| `infra/` | Terraform, 로컬 개발 환경, 배포 스크립트, 인프라 스펙 ([infra/README.md](infra/README.md)). Kubernetes·모니터링 설정은 ai-care-deploy 저장소 |
| `security/` | 공격 시나리오 코드, 검증 도구 |
| `config/` | 감지 기준값 설정 |
| `docs/` | 기획, 요구사항, 설계, 운영, 보안, 회의록 |

문서 목차는 [docs/README.md](docs/README.md)에 있습니다. 작업 규칙은 [CONTRIBUTING.md](CONTRIBUTING.md)를 먼저 읽어 주세요.

## 실행 방법

AWS 계정 없이 내 컴퓨터에서 API, 워커, DLQ 처리기와 의존 서비스(PostgreSQL, Valkey, SQS 대체, S3 대체, 메일)를 띄웁니다.

### 준비

- Git, GitHub CLI, Node.js 24, pnpm 12.26.0, Docker Desktop이 필요합니다. 설치와 점검은 [풀스택 개발 환경](.claude/dev-env/풀스택_개발환경.md)을 따릅니다.
- 버전은 `.nvmrc`(Node.js), `package.json`의 `packageManager`(pnpm)에 고정되어 있습니다.

```bash
pnpm install
```

### 실행 순서

1. Docker Desktop을 켭니다. 고래 아이콘이 멈추면 준비된 것입니다.
2. 처음 한 번, 시드 계정 값을 채웁니다. 예시 파일을 복사한 뒤 `infra/local/.env`의 `SEED_*` 값을 적습니다(이 파일은 커밋되지 않습니다. 항목 설명은 [시드 안내](backend/api/src/seed/README.md)).

   ```bash
   cp infra/local/.env.example infra/local/.env
   ```

3. 한 번에 띄웁니다. 처음에는 이미지를 받고 빌드하느라 몇 분 걸립니다.

   ```bash
   pnpm local:up
   ```

   먼저 API와 두 웹 앱(care-app, admin-web)이 쓰는 공통 패키지(`@ai-care/contracts`, `@ai-care/shared`, `@ai-care/ui`)를 빌드합니다. 다음에 의존 서비스(`infra/local/compose.yaml`, 인프라 소유)를 띄워 DB 마이그레이션을 한 뒤, 이 저장소의 API·워커·DLQ 처리기를 띄우고 모두 정상(healthy)이 되면 시드를 넣습니다. `SEED_*`가 비어 있으면 서버는 뜨지만 시드는 건너뛰고 빠진 키 이름을 알려 줍니다. LiveKit까지 필요하면 `COMPOSE_PROFILES=live pnpm local:up`으로 띄웁니다. DB만 다시 채울 때는 `pnpm db:migrate`, `pnpm db:seed`를 따로 실행합니다. 여러 번 실행해도 중복되지 않습니다.
4. 확인합니다.

   | 주소 | 내용 |
   |---|---|
   | http://localhost:3000/health | API 살아 있음 (DB를 확인하지 않음) |
   | http://localhost:3000/ready | API 준비됨 (DB 연결 확인. 꺼져 있으면 503) |
   | http://localhost:3000/api/docs | API 문서(Swagger) |
   | http://localhost:3001/health, http://localhost:3002/health | 워커, DLQ 처리기 |
   | http://localhost:8025 | 메일함(Mailpit). 로컬에서 승인한 보고서의 기관 메일이 여기로 옵니다 |

   `curl -s -o /dev/null -w '%{http_code}' localhost:3000/api/v1/recipients`가 `401`(로그인 필요)이면 대상자·사건 API가 열린 것입니다. `404`이면 api 로그에서 "대상자 API를 열지 않습니다" 경고를 봅니다.
5. 화면은 개발 서버로 띄웁니다. 3번이 공통 패키지를 빌드해 두므로 바로 뜹니다. `packages/ui`·`packages/contracts`·`packages/shared`를 고친 뒤에는 `pnpm turbo run build --filter=@ai-care/care-app^... --filter=@ai-care/admin-web^...`로 다시 빌드합니다.

   ```bash
   pnpm --filter @ai-care/care-app dev
   pnpm --filter @ai-care/admin-web dev
   ```

   담당자 앱은 http://localhost:5173, 관리자 웹은 http://localhost:5174입니다(자세한 것은 [apps/care-app/README.md](apps/care-app/README.md)).
6. 끝나면 내립니다. DB 볼륨까지 지우려면 `pnpm local:down -- -v`를 씁니다.

   ```bash
   pnpm local:down
   ```

접속 값은 `infra/local/.env.example`에 있고, 내 환경용으로 바꾸려면 `infra/local/.env`로 복사해 고칩니다(자세한 내용은 [infra/local/README.md](infra/local/README.md)). 컨테이너 안의 API·워커·DLQ 처리기는 이 값에서 호스트 이름만 서비스 이름으로 바꿔 읽습니다(`compose.yaml`). 이미지는 운영과 같게 `NODE_ENV=production`으로 만들고, 로컬 compose에서만 `NODE_ENV=development`로 덮어 로컬 암호화 키(`FIELD_ENCRYPTION_LOCAL_KEY`)를 씁니다. LLM은 가짜(`LLM_PROVIDER=mock`), 푸시는 콘솔 로그를 남기는 가짜 구현입니다.

### 시연 PC

12/10 리허설·12/11 중간발표용 PC를 처음 세팅하는 순서(설치할 프로그램, 따로 받을 비밀 파일, APK, 시연 명령)는 [tools/demo/README.md](tools/demo/README.md)에 있습니다.

### 검증 명령

저장소 루트에서 실행합니다. 새로 받은 저장소에서 `pnpm install` 뒤 `pnpm verify`가 통과해야 합니다.

| 명령 | 내용 |
|---|---|
| `pnpm lint` | ESLint |
| `pnpm typecheck` | TypeScript 검사 |
| `pnpm test` | Vitest |
| `pnpm build` | 모든 패키지 빌드 |
| `pnpm verify` | 위 넷을 차례로 실행 |

패키지 하나만 돌릴 때는 `pnpm --filter @ai-care/api test`처럼 씁니다.

## 주의

- 실제 개인정보를 넣지 않습니다. 가상·합성 데이터만 사용합니다.
- API 키와 비밀번호를 커밋하지 않습니다. `.env.example`에는 키 이름만 적습니다.
- 시연용 MVP이며 의료·안전 판정 서비스가 아닙니다.
