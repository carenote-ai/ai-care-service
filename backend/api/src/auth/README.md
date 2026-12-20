# 인증 (backend/api/src/auth)

## 관리자 백업 코드 발급 (F-AUTH-12, #172)

메일 인증번호가 오지 않을 때 쓰는 1회용 백업 코드를 관리자 계정마다 10개 발급합니다. 발급 화면은 없습니다(`P2`).

```bash
# 로컬 (infra/local의 DB)
pnpm --filter @ai-care/api admin:backup-codes <관리자 계정 ID>
```

운영은 이미 떠 있는 api 파드 안에서 직접 실행합니다.

```bash
kubectl exec -it <api 파드> -- node dist/db/issue-backup-codes.js <관리자 계정 ID>
```

- 코드는 이 명령의 표준 출력에 한 번만 나옵니다. **Kubernetes Job·`kubectl run`으로 돌리지 않습니다.** 그 출력은 파드 로그로 수집(Loki)되어 코드가 로그에 남기 때문입니다. `kubectl exec`의 출력은 파드 로그에 남지 않습니다.
- 받은 코드는 종이 등 오프라인에 옮겨 적고 터미널 화면은 지웁니다.
- 다시 실행하면 남아 있던 이전 코드는 모두 쓸 수 없게 됩니다.
- 인자는 계정 ID(UUID)입니다. 로그인 ID(이메일)는 셸 기록에 남지 않게 받지 않습니다. 계정 ID는 관리자 웹 계정 목록에서 봅니다.
- DB에는 코드의 해시만 남고, 발급은 감사 로그 `BACKUP_CODE_ISSUED`(보안 이벤트)로 남습니다.

백업 코드로 로그인하는 경로(`POST /auth/sessions/challenges/{challengeId}`의 `backupCode`)와 `AD-002` 화면은 관리자 인증번호(#164)가 들어온 뒤 붙입니다. 확인 함수는 `backup-codes.service.ts`의 `verifyBackupCode`입니다.
