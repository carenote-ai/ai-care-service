# 작업 규칙

## 기본 흐름

1. 이슈를 만들고 담당자를 한 명 지정합니다.
2. 최신 `main`에서 작업 브랜치를 만듭니다.
3. 작게 커밋하고 push합니다.
4. PR(Pull Request, 변경 검토 요청)을 만듭니다.
5. 다른 팀원 1명이 승인하면 병합합니다.

```bash
git switch main
```

```bash
git pull --ff-only
```

```bash
git switch -c "feat/#12-alert-chain"
```

## 브랜치 이름

`종류/#이슈번호-짧은설명` 형식을 씁니다. 예: `feat/#12-incident-action-api`

| 종류 | 용도 |
|---|---|
| `feat` | 기능 추가 |
| `fix` | 오류 수정 |
| `refactor` | 동작을 바꾸지 않는 구조 개선 |
| `docs` | 문서 |
| `test` | 테스트 |
| `chore` | 설정·정리 작업 |
| `contract` | 공통 형식(`packages/contracts`) 변경 |
| `infra` | 배포·모니터링 |
| `sec` | 보안 검증·가드레일 |

## 커밋 메시지

`종류: 내용 (#이슈)` 형식을 씁니다. 예: `feat: 사건 조치 기록 API (#12)`

PR 제목도 같은 형식을 쓰고, 이슈 1개는 PR 1개로 만듭니다.

## `main` 보호

비공개 저장소의 무료 요금제에서는 GitHub가 규칙을 강제하지 못합니다. 팀 약속으로 지킵니다.

- `main`에 직접 push하지 않습니다.
- force push(이력 덮어쓰기)를 하지 않습니다.
- 승인 없이 병합하지 않습니다.

## 공통 약속을 바꿀 때

아래 항목은 여러 파트가 함께 사용합니다. 바꾸기 전에 팀에 알리고, `docs/decisions/`에 결정 기록을 남깁니다.

- 이벤트 JSON 형식
- API 명세
- 역할·권한
- `config/detection.yaml`

이름·형식 규칙은 [공통 규약](docs/00-common/공통_규약.md)을 따릅니다. 형식을 바꿀 때는 `packages/contracts`를 먼저 바꾸는 PR을 올립니다.

## 비밀값

- `.env` 파일은 커밋하지 않습니다.
- 비밀값을 실수로 커밋했다면 즉시 팀에 알리고 해당 값을 폐기합니다. 파일 삭제만으로는 이력에 남습니다.
