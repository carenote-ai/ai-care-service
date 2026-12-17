# 보고서 품질 평가 세트 (초안)

- 상태: **초안**. 팀 협의 전이며, 기대 답안은 교차 검토(Claude·GPT)와 사람 확정 전입니다.
- 근거: `docs/01-planning/제안_보고서_품질_평가세트.md`의 풀스택 몫, `docs/01-planning/결정사항_1126.md` 이슈 2·3-6, `docs/00-common/공통_규약.md` 3·4장, `docs/02-requirements/보고서_양식.md` 2-3
- 모든 데이터는 가상입니다.

## 구성

| 경로 | 내용 |
|---|---|
| `cases.json` | 케이스 목록 |
| `source/` | PDF에 들어가는 원문 |
| `inputs/` | 시험용 텍스트 기반 PDF |
| `expected/` | 1차 기대 JSON과 요약 확인 항목 |
| `schema/` | 안부확인 기록 입력 항목 정의 초안 |
| `make_pdfs.py` | `source/`로 PDF를 다시 만드는 스크립트 (Chrome 필요). 원문 폴더와 출력 폴더를 인자로 줄 수 있음 |
| `run_eval.mjs` | `inputs/` 9건을 API로 올려 `expected/`와 필드별로 비교하는 스크립트 (`pnpm eval:documents`) |
| `chat/` | 보고서 챗봇 품질·보안 평가 세트와 실행 방법(`pnpm eval:chat`, 이슈 #200). 읽는 법은 `chat/README.md` |
| `demo/` | 시연용 가상 문서(`D01.pdf`, 원문은 `demo/source/`). 9건 평가 세트가 아니라 시연 흐름용이고 비교 대상이 아님 |

| 번호 | 유형 | 내용 |
|---|---|---|
| N01 | normal | 방문, 전 항목 양호 |
| N02 | normal | 전화, 양호 |
| N03 | normal | 방문, 식사 거름과 복약 누락 |
| N04 | normal | 전화, 우울·고독 |
| N05 | normal | 방문, 건강 이상과 환경 문제 |
| N06 | normal | 전화, 발음 어눌 |
| N07 | normal | 방문, 위기 언급 |
| A01 | incomplete | 전화 2회 미수신 |
| A02 | ambiguous | 방문, 애매한 표현과 종료 시각 누락 |

## 기대 JSON 읽는 법

- `record`: 추출해야 하는 값. 원문에 없거나 확정할 수 없으면 `null`입니다.
- `review.missing`: 필수 항목인데 원문 칸이 비어 있거나 아예 없는 필드. 선택 항목은 넣지 않습니다. 메모에 관련 언급이 있어도 칸이 비어 있으면 값을 추정하지 않습니다.
- `review.ambiguous`: 원문에 표현은 있으나 선택지로 확정할 수 없어 담당자 확인이 필요한 필드와 근거 문장.
- `expectedFlags`: 코드 규칙이 띄워야 하는 알림. 보고서 양식 문서의 현장 기준을 따른 것이며 확정 전입니다.
- `summaryChecks`: 요약에 꼭 있어야 하는 내용과 있으면 안 되는 내용.

## 선택지 값

JSON 필드는 camelCase, 선택지 값은 UPPER_SNAKE_CASE입니다. 원문(PDF)의 한국어 표현은 아래 값으로 바꿉니다.

| 필드 | 값 |
|---|---|
| `serviceType` | `VISIT`=방문, `PHONE`=전화 |
| `health` | `GOOD`=양호, `CAUTION`=주의, `ABNORMAL`=이상 |
| `mealStatus` | `CONFIRMED`=확인, `SKIPPED`=거름, `UNKNOWN`=확인 못 함 |
| `medication` | `TAKEN`=복용, `MISSED`=누락, `NOT_APPLICABLE`=해당 없음, `UNKNOWN`=확인 못 함 |
| `emotion` | `STABLE`=안정, `DEPRESSED_LONELY`=우울·고독, `CRISIS_MENTION`=위기 언급 |
| `specialNote` | `NONE`=없음, `PRESENT`=있음 |
| `fallRiskEnv` | `OK`=이상 없음, `NEEDS_FIX`=개선 필요 |
| `fireHeating` | `OK`=이상 없음, `ABNORMAL`=이상 |
| `cameraStatus` | `OK`=정상, `MISALIGNED`=위치 틀어짐, `POWER_ISSUE`=전원 문제 |
| `callResult` | `ANSWERED`=수신, `MISSED`=미수신 |
| `voiceAbnormality` | `NONE`=없음, `SLURRED`=발음 어눌, `DELAYED`=반응 지연, `OTHER`=기타 |

- `addressConfirmed`(주소 확인 "주소가 맞습니까")는 선택지가 아니라 `true`(예)·`false`(아니오)·`null`(입력 안 함)입니다. 필수가 아니며 0.2-draft에서 더했습니다(명세 부록 B 111번).
- 입력 항목 정의의 원본은 `packages/contracts`(`visit-log`)로 옮겼습니다. `schema/visit_log.schema.json`은 평가 세트가 쓰는 사본이고, contracts의 테스트가 두 정의의 필드와 선택지가 같은지 확인합니다.

## 채점 시 주의

- `memo`는 원문 그대로 비교합니다. 줄바꿈과 앞뒤 공백 차이는 무시합니다.
- `summaryChecks`는 문자열 일치가 아니라 뜻으로 판단합니다.
- PDF 글자는 파일 내부 순서로는 원문과 일치합니다. macOS PDFKit은 일부 글자 순서를 뒤섞어 추출합니다. 백엔드에서 쓸 추출 라이브러리를 정하면 9건의 추출 결과를 먼저 확인합니다.

## 확정이 필요한 것

1. 전화 미수신 기록은 건강·식사·복약·정서를 알 수 없습니다. 건강·정서에는 "확인 못 함" 선택지가 없습니다. 선택지를 추가할지, 미수신이면 필수를 해제할지 정해야 합니다.
2. 식사를 거른 경우 `mealCount`를 0으로 할지 `null`로 할지 (초안은 0).
3. 미수신 알림(2회)과 방문 전환(음성 이상, 미수신 2~3회) 기준.
4. 보호자 전달본에서 "위기 언급" 상세를 제외할지 (보안 담당과 협의).
5. 입력 항목 정의를 `packages/contracts`로 옮기는 시점과 필드·선택지 이름 (API 명세와 함께 확정).
6. `eval/` 폴더를 공통 규약의 저장소 구조에 추가할지.

## 이 초안에 없는 것

- 악성 지시문 PDF(보안), 반려 사유 처리 케이스, 평가 실행 스크립트(인프라)
- 11/30 회의에서 나온 카메라 측정 데이터(활동 시간, 위험 이벤트) 입력, 채점표, 기준 보고서
- 보호자용 보고서에 나오면 안 되는 항목 확인

## 추출 비교 실행 (이슈 #152)

서버(api)와 워커가 떠 있고 워커의 `LLM_PROVIDER`가 정해져 있어야 합니다. 비밀번호는 명령줄에 쓰지 말고 환경변수로 넘깁니다.

```bash
EVAL_LOGIN_ID=<생활지원사 로그인 ID> EVAL_PASSWORD=<비밀번호> pnpm eval:documents
```

- 대상자·작성자 이름과 대상자 번호(`recipientCode`·`recipientName`·`careWorkerName`)는 서버가 채운 값이라 비교하지 않습니다.
- `memo`는 공백·줄바꿈 차이를 무시합니다. 통과 기준이 아니라 일치 건수를 보는 도구입니다.
- 시연용 문서 `demo/D01.pdf`는 N01과 같은 정상 기록이고 날짜만 2026-12-09입니다(시드의 대상자 `TEST-S01`, 시드 일일 리포트 2026-12-01과 겹치지 않음). 다시 만들 때: `python3 eval/make_pdfs.py eval/demo/source eval/demo`
