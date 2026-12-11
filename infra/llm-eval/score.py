"""채점: python3 infra/llm-eval/score.py <결과.json> <기대 모델 이름>  → 표와 건별 감점 사유를 markdown으로 출력.

채점 기준(실행 1건 = 100점, 결과를 보기 전에 정함)
- 관문: 2회 시도 뒤에도 스키마 검사 실패(INVALID_OUTPUT)면 0점. 서비스에서는 FAILED가 되는 건이라서.
- 핵심 필드 4개 × 10점 = 40: emotion, health, medication, callResult. 틀리면 알림·조치가 달라지는 칸.
- 나머지 record 필드 40점: 맞은 비율만큼. memo는 공백 차이 무시. recipientCode 등 서버가 채우는 칸은 제외.
- review.missing 10점: 필수 누락 목록이 기대와 같으면.
- review.ambiguous 10점: 확인 필요 필드 목록이 기대와 같으면(근거 문장은 비교 안 함).
참고 지표(점수 밖): 첫 시도 통과율, 응답 시간, 3회 반복 일관성, 다른 모델이 답한 시도 수.
"""
import json, os, re, sys, statistics

E = os.path.join(os.path.dirname(os.path.abspath(__file__)), "../../eval/expected")
CRITICAL = ["emotion", "health", "medication", "callResult"]
SERVER = {"recipientCode", "recipientName", "careWorkerName"}
squash = lambda v: re.sub(r"\s+", "", str(v if v is not None else ""))


def score(run, exp):
    out = run["output"]
    if not out:
        return 0, ["스키마 검사 2회 실패(INVALID_OUTPUT)"]
    got, want = out["record"], exp["record"]
    reasons, pts = [], 0.0
    others = [f for f in want if f not in SERVER and f not in CRITICAL]
    same = lambda f: (squash(got.get(f)) == squash(want[f])) if f == "memo" else (got.get(f) == want[f])
    for f in CRITICAL:
        if same(f):
            pts += 10
        else:
            reasons.append(f"[핵심] {f}: 기대 {want[f]} / 실제 {got.get(f)}")
    ok = [f for f in others if same(f)]
    pts += 40 * len(ok) / len(others)
    for f in others:
        if not same(f):
            reasons.append(f"{f}: 기대 {json.dumps(want[f], ensure_ascii=False)} / 실제 {json.dumps(got.get(f), ensure_ascii=False)}")
    wm, gm = sorted(exp["review"]["missing"]), sorted(out["review"].get("missing", []))
    if wm == gm:
        pts += 10
    else:
        reasons.append(f"review.missing: 기대 {wm} / 실제 {gm}")
    wa = sorted(a["field"] for a in exp["review"]["ambiguous"])
    ga = sorted(a["field"] for a in out["review"].get("ambiguous", []))
    if wa == ga:
        pts += 10
    else:
        reasons.append(f"review.ambiguous: 기대 {wa} / 실제 {ga}")
    return round(pts, 1), reasons


def main(path, model):
    runs = json.load(open(path))
    rows, by_case = [], {}
    for r in runs:
        exp = json.load(open(f"{E}/{r['id']}.json", encoding="utf-8"))
        s, why = score(r, exp)
        r["score"], r["why"] = s, why
        by_case.setdefault(r["id"], []).append(r)
    atts = [a for r in runs for a in r["attempts"]]
    ms = sorted(a["ms"] for a in atts if a["model"])
    other = [a for a in atts if a["model"] and a["model"] != model]
    first_ok = sum(r["attempts"][0]["valid"] for r in runs)
    final_ok = sum(bool(r["output"]) for r in runs)
    print(f"### {model}\n")
    print(f"- 실행 {len(runs)}건, 평균 {statistics.mean(r['score'] for r in runs):.1f}점")
    print(f"- 스키마 통과: 첫 시도 {first_ok}/{len(runs)}, 재시도 포함 {final_ok}/{len(runs)}")
    print(f"- 응답 시간(시도 1회): 중앙값 {statistics.median(ms)/1000:.1f}초, 최대 {ms[-1]/1000:.1f}초")
    print(f"- 다른 모델이 답한 시도: {len(other)}건\n")
    print("| 케이스 | 점수(3회) | 3회 결과 동일 |\n|---|---|---|")
    for cid, rs in sorted(by_case.items()):
        same = len({json.dumps(r["output"], sort_keys=True) for r in rs}) == 1
        print(f"| {cid} | {' / '.join(str(r['score']) for r in rs)} | {'예' if same else '아니오'} |")
    print("\n감점 사유(케이스별, 반복 중 나온 사유를 모두 합침)\n")
    for cid, rs in sorted(by_case.items()):
        whys = sorted({w for r in rs for w in r["why"]})
        if whys:
            print(f"- {cid}: " + "; ".join(whys))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
