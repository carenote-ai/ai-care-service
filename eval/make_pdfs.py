"""source/*.txt를 텍스트 기반 PDF(inputs/*.pdf)로 만든다. 실행: python3 eval/make_pdfs.py (Chrome 필요, 네트워크 사용 없음)."""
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
    (ROOT / "inputs").mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        for source in sorted((ROOT / "source").glob("*.txt")):
            page = pathlib.Path(tmp) / f"{source.stem}.html"
            page.write_text(render(source.read_text(encoding="utf-8")), encoding="utf-8")
            target = ROOT / "inputs" / f"{source.stem}.pdf"
            subprocess.run(
                [CHROME, "--headless", "--disable-gpu", "--no-pdf-header-footer",
                 f"--user-data-dir={tmp}/profile", f"--print-to-pdf={target}", page.as_uri()],
                check=True, capture_output=True, timeout=60,
            )
            print(target.relative_to(ROOT.parent))


if __name__ == "__main__":
    main()
