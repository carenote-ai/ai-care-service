"""source/*.txt를 텍스트 기반 PDF(inputs/*.pdf)로 만든다. 실행: python3 eval/make_pdfs.py (Chrome 필요, 네트워크 사용 없음).

원문 폴더와 출력 폴더를 인자로 줄 수 있다(시연용 가상 문서: python3 eval/make_pdfs.py eval/demo/source eval/demo).
인자가 없으면 source/ → inputs/ 이다(9건 평가 세트)."""
import html
import os
import pathlib
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent
CHROME = os.environ.get("CHROME", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
STYLE = (
    "@page{size:A4;margin:18mm}body{font-family:AppleGothic,'Noto Sans KR',sans-serif;font-size:11pt}"
    "h1{font-size:15pt}p{color:#555}table{width:100%;border-collapse:collapse}"
    "th,td{border:1px solid #999;padding:6px 8px;text-align:left;vertical-align:top}th{width:32%;background:#f3f3f3}"
)


def render(text: str) -> str:
    rows = []
    for line in text.strip().splitlines():
        key, _, value = line.partition(":")
        rows.append(f"<tr><th>{html.escape(key.strip())}</th><td>{html.escape(value.strip())}</td></tr>")
    return (
        f"<!doctype html><meta charset='utf-8'><style>{STYLE}</style><h1>안부확인 기록지</h1>"
        f"<p>시험용 가상 데이터</p><table>{''.join(rows)}</table>"
    )


def main() -> None:
    source_dir = pathlib.Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else ROOT / "source"
    output_dir = pathlib.Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else ROOT / "inputs"
    output_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        for source in sorted(source_dir.glob("*.txt")):
            page = pathlib.Path(tmp) / f"{source.stem}.html"
            page.write_text(render(source.read_text(encoding="utf-8")), encoding="utf-8")
            target = output_dir / f"{source.stem}.pdf"
            subprocess.run(
                [CHROME, "--headless", "--disable-gpu", "--no-pdf-header-footer",
                 f"--user-data-dir={tmp}/profile", f"--print-to-pdf={target}", page.as_uri()],
                check=True, capture_output=True, timeout=60,
            )
            print(target.relative_to(ROOT.parent) if target.is_relative_to(ROOT.parent) else target)


if __name__ == "__main__":
    main()
