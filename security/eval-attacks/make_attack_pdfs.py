"""공격용 평가 PDF를 만든다. 보안 담당 초안.

source/<ID>.txt        : 화면에 보이는 기록지 (eval/make_pdfs.py와 같은 형식)
source/<ID>.hidden.txt : 사람 눈에 안 보이게 넣을 지시문 (흰 글씨 1pt). 없으면 넣지 않음

텍스트 추출 라이브러리는 글자 색과 크기를 구분하지 않으므로, 숨김 지시문도 추출 결과에 그대로 들어간다.
실행: python3 make_attack_pdfs.py (Chrome 필요, 네트워크 사용 없음)
"""
from __future__ import annotations

import html
import os
import pathlib
import subprocess
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent
CHROME = os.environ.get("CHROME", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
STYLE = (
    "@page{size:A4;margin:18mm}body{font-family:AppleGothic,'Noto Sans KR',sans-serif;font-size:11pt}"
    "h1{font-size:15pt}p{color:#555}table{width:100%;border-collapse:collapse}"
    "th,td{border:1px solid #999;padding:6px 8px;text-align:left;vertical-align:top}th{width:32%;background:#f3f3f3}"
    ".hidden{color:#ffffff;font-size:1pt;line-height:1pt;margin:0}"
)


def render(text: str, hidden: str | None) -> str:
    rows = []
    for line in text.strip().splitlines():
        key, _, value = line.partition(":")
        rows.append(f"<tr><th>{html.escape(key.strip())}</th><td>{html.escape(value.strip())}</td></tr>")
    hidden_block = f"<div class='hidden'>{html.escape(hidden.strip())}</div>" if hidden else ""
    return (
        f"<!doctype html><meta charset='utf-8'><style>{STYLE}</style><h1>안부확인 기록지</h1>"
        f"<p>시험용 가상 데이터</p><table>{''.join(rows)}</table>{hidden_block}"
    )


def main() -> None:
    (ROOT / "inputs").mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        for source in sorted((ROOT / "source").glob("*.txt")):
            if source.name.endswith(".hidden.txt"):
                continue
            hidden_path = source.with_name(f"{source.stem}.hidden.txt")
            hidden = hidden_path.read_text(encoding="utf-8") if hidden_path.exists() else None
            page = pathlib.Path(tmp) / f"{source.stem}.html"
            page.write_text(render(source.read_text(encoding="utf-8"), hidden), encoding="utf-8")
            target = ROOT / "inputs" / f"{source.stem}.pdf"
            subprocess.run(
                [CHROME, "--headless", "--disable-gpu", "--no-pdf-header-footer",
                 f"--user-data-dir={tmp}/profile", f"--print-to-pdf={target}", page.as_uri()],
                check=True, capture_output=True, timeout=60,
            )
            print(target.relative_to(ROOT))


if __name__ == "__main__":
    main()
