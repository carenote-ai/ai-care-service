# 백엔드 (서버)

| 폴더 | 내용 |
|---|---|
| `api/` | API, 인증·권한, 검토·승인 |
| `worker/` | 알림 체인 타이머, 푸시 발송, 보고서 생성·전달 |
| `dlq-handler/` | 발송 실패 시 119(모의) 전환과 Discord 알림 |

언어는 TypeScript(Node.js)입니다. 공용 코드는 `../packages/`에 둡니다.

필수 항목: `/health`, Swagger(API 문서), 모델 엔드포인트 환경변수.
