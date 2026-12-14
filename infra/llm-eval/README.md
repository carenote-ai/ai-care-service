# PDF 추출 비교: Qwen3.5-9B(vLLM) vs Nova Lite (2026-12-11)

## 결론

- 두 모델 모두 스키마 검사를 27/27 통과했습니다. #481에서 본 "응답 절반 INVALID_OUTPUT"은 이번 조건에서는 재현되지 않았습니다.
- 점수는 Qwen 91.4점, Nova Lite 89.1점으로 비슷합니다. 차이는 틀리는 종류에 있습니다.
  - Qwen: 같은 입력에 늘 같은 답을 냈습니다(9건 모두 3회 동일). 핵심 필드 실수는 N05 건강 등급 하나(`ABNORMAL`→`CAUTION`)입니다.
  - Nova Lite: 전화 기록 4건에서 방문일(`visitDate`)을 매번 놓쳤고, 같은 입력에도 답이 바뀌었습니다(9건 중 6건). A02에서 핵심 필드 `health`를 `ABNORMAL`로 지어냈습니다.
  - 응답 시간은 Nova Lite가 약 9배 빠릅니다(중앙값 1.0초 vs 8.9초).
- **두 모델이 똑같이 틀린 것은 모델이 아니라 프롬프트 탓입니다.** 체온(`temperatureC`)을 9/9 놓쳤고 메모(`memo`)를 6/27 비웠습니다. 프롬프트에 출력 항목 이름 목록이 없어서 모델이 `temperature`처럼 다른 이름을 쓰거나 항목을 빼고, 검증 단계가 모르는 이름을 버린 뒤 빈칸을 `null`로 채웁니다. 이 문제를 고치면 두 모델 모두 점수가 오릅니다.

## 방법

| 항목 | 내용 |
|---|---|
| 입력 | `eval/inputs` 9건(가상 데이터), 기대 답 `eval/expected`(사람 확정 전 초안) |
| 반복 | 문서당 3회, 모델당 27회 |
| 경로 | worker-regular pod 안에서 운영 코드(`@ai-care/shared` 빌드본)를 그대로 호출. PDF 글자 읽기 → 가명 처리 → LiteLLM `report` → 스키마 검사(실패 시 1회 재시도). DB·S3에 쓰지 않음 |
| 모델 구분 | GPU를 켠 상태로 Qwen, `infra-gpu-down` 뒤 같은 별칭으로 Nova Lite. 시도마다 응답 헤더 `x-litellm-model-name`을 기록해 섞이지 않았음을 확인(각 27/27) |
| 설정 | temperature 0, vLLM `--max-model-len=8192`, thinking 끔 |

### 채점 기준(실행 1건 100점, 결과를 보기 전에 정함)

| 항목 | 점수 | 이유 |
|---|---|---|
| 관문 | 2회 시도 뒤 스키마 실패면 0점 | 서비스에서 FAILED가 되는 건 |
| 핵심 필드 4개 | 각 10점 | `emotion`·`health`·`medication`·`callResult`는 틀리면 알림·조치가 달라짐 |
| 나머지 record 필드 | 맞은 비율 × 40점 | memo는 공백 차이 무시. 서버가 채우는 칸 제외 |
| `review.missing` | 10점 | 필수 누락 목록이 기대와 같을 때 |
| `review.ambiguous` | 10점 | 확인 필요 필드 목록이 기대와 같을 때(근거 문장은 비교 안 함) |

## 결과

| 지표 | Qwen3.5-9B | Nova Lite |
|---|---|---|
| 평균 점수 | **91.4** | 89.1 |
| 스키마 통과(첫 시도) | 27/27 | 27/27 |
| 3회 결과 동일 | **9/9건** | 3/9건 |
| 응답 시간 중앙값·최대 | 8.9초·13.0초 | **1.0초·2.3초** |
| 핵심 필드 오답 | 3건(A01 medication, A02·N05 health) | 1건(A02 health) |
| 전화 기록 방문일 놓침 | 0 | 4/4건(N02·N04·N06·A01) |

| 케이스 | Qwen(3회) | Nova Lite(3회) |
|---|---|---|
| N01 방문 양호 | 95 / 95 / 95 | 95 / 97.5 / 97.5 |
| N02 전화 양호 | 97.5 ×3 | 87.5 ×3 |
| N03 식사 거름·복약 누락 | 95 ×3 | 97.5 ×3 |
| N04 전화 우울 | 97.5 ×3 | 85 / 87.5 / 87.5 |
| N05 건강 이상·환경 | 87.5 ×3 | 97.5 ×3 |
| N06 전화 발음 어눌 | 97.5 ×3 | 87.5 ×3 |
| N07 위기 언급 | 100 ×3 | 100 / 97.5 / 100 |
| A01 전화 미수신 | 85 ×3 | 85 ×3 |
| A02 애매한 표현 | 67.5 ×3 | 65 / 65 / 62.5 |

## 감점 사유와 근거

### 두 모델 공통 (프롬프트·검증 문제)

- **체온 9/9 누락:** PDF 글자에는 `체온 36.4℃`가 그대로 있습니다(N01, `readPdfText` 결과로 확인). Nova Lite 원문 응답을 받아 보니 `"temperature": 36.4`로 이름을 바꿔 냈고, `LlmExtractionOutput` 검증이 모르는 키를 버린 뒤 `fillMissingKeys`가 `temperatureC`를 `null`로 채웠습니다. `EXTRACTION_SYSTEM_PROMPT`는 "모든 항목 이름을 빠짐없이 출력"하라고 하지만 항목 이름 목록을 주지 않습니다.
- **메모 6/27 누락:** 같은 원인입니다. N07 원문 응답에는 `memo` 키가 아예 없었습니다.
- **A01·A02 미확인 값을 `null` 대신 `UNKNOWN`으로 채움(Qwen) / 지어냄(Nova):** 기대 답은 칸이 비면 `null` + `review.missing`인데, 선택지에 `UNKNOWN`이 있어 모델이 그쪽을 고릅니다. 기대 답 README "확정이 필요한 것" 1번과 같은 문제입니다.

### Qwen만

- N05 `health` `ABNORMAL`→`CAUTION`(3회 모두): 원문 "건강 컨디션 이상"을 한 단계 낮게 옮김.
- 전화 기록(N02·N04·N06)에서 `missedCallCount`를 `null` 대신 `0`으로 채움. 미수신이 아니면 비워야 함.

### Nova Lite만

- 전화 기록 4건 모두 `visitDate`를 `null`로 두고 `review.missing`에 넣음(3회 모두). Qwen은 같은 문서에서 날짜를 맞힘.
- A02에서 `health`를 `ABNORMAL`, `mealStatus`를 `CONFIRMED`로 정함. 원문은 애매한 표현이라 기대 답은 둘 다 `null`.
- 같은 입력에도 결과가 바뀜(6/9건). 재현과 원인 추적이 어려움.

## 해석과 한계

- 기대 답이 사람 확정 전 초안이라 점수는 초안 기준입니다. `UNKNOWN`/`null` 처리처럼 기대 답 쪽 결정이 남은 항목이 점수에 섞여 있습니다.
- 9건 × 3회라 표본이 작습니다. Qwen은 반복해도 답이 같아서 실제 표본은 9건입니다.
- 비용은 이번 27회 기준으로 Nova Lite가 훨씬 쌉니다. GPU는 켜 둔 시간만큼 시간당 약 $1.24가 나가므로, 하루 처리량이 적으면 Nova Lite가 유리합니다.
- 프롬프트를 고친 뒤 같은 스크립트로 다시 돌려야 모델 자체의 차이가 드러납니다.

## 다시 돌리기

```bash
# 1) 입력 묶음 만들기: eval/inputs PDF + eval/expected → bundle.json
python3 -c "import json,base64,os;E='eval';json.dump({'repeat':3,'cases':[{'id':f[:-4],'pdf':base64.b64encode(open(f'{E}/inputs/{f}','rb').read()).decode(),'expected':json.load(open(f'{E}/expected/{f[:-4]}.json',encoding='utf-8'))} for f in sorted(os.listdir(f'{E}/inputs'))]},open('bundle.json','w'))"
# 2) pod 안에서 실행
kubectl -n app exec -i deploy/worker-regular -- sh -c 'cat > /tmp/run.mjs' < infra/llm-eval/run_in_pod.mjs
kubectl -n app exec -i deploy/worker-regular -- node /tmp/run.mjs < bundle.json > result.json
# 3) 채점
python3 infra/llm-eval/score.py result.json openai/qwen3.5-9b
```
