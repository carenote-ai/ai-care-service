// 부품 목록 화면(개발 전용). 위 막대에서 화면 모드·글자 크기·틀 너비를 바꿉니다.
// 주소의 `?mode=high-contrast&scale=1.3&frame=pc`로도 정해집니다(`pnpm ui:snap`이 이 주소로 엽니다).
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button, applyTextScale, setDisplayMode, TEXT_SCALES, type DisplayMode, type TextScale } from "../src/index.js";
import "../src/styles/index.css";
import "./catalog.css";
import { ENTRIES } from "./entries.js";

type Frame = "phone" | "pc";

function readParams(): { mode: DisplayMode; scale: TextScale; frame: Frame } {
  const q = new URLSearchParams(window.location.search);
  const scale = Number(q.get("scale"));
  return {
    mode: q.get("mode") === "high-contrast" ? "high-contrast" : "default",
    scale: (TEXT_SCALES as readonly number[]).includes(scale) ? (scale as TextScale) : 1,
    frame: q.get("frame") === "pc" ? "pc" : "phone",
  };
}

function Catalog() {
  const initial = readParams();
  const [mode, setMode] = useState<DisplayMode>(initial.mode);
  const [scale, setScale] = useState<TextScale>(initial.scale);
  const [frame, setFrame] = useState<Frame>(initial.frame);

  useEffect(() => {
    setDisplayMode(mode);
    applyTextScale(scale);
    const q = new URLSearchParams({ mode, scale: String(scale), frame });
    window.history.replaceState(null, "", `?${q.toString()}`);
  }, [mode, scale, frame]);

  return (
    <>
      <div className="cn-catalog-bar" role="toolbar" aria-label="보기 설정">
        <fieldset>
          <legend className="sr-only">화면 모드</legend>
          <Button size="small" variant={mode === "default" ? "primary" : "secondary"} onClick={() => setMode("default")}>기본</Button>
          <Button size="small" variant={mode === "high-contrast" ? "primary" : "secondary"} onClick={() => setMode("high-contrast")}>선명한 화면</Button>
        </fieldset>
        <fieldset>
          <legend className="sr-only">글자 크기</legend>
          {TEXT_SCALES.map((s) => (
            <Button key={s} size="small" variant={scale === s ? "primary" : "secondary"} onClick={() => setScale(s)}>
              {`${s}배`}
            </Button>
          ))}
        </fieldset>
        <fieldset>
          <legend className="sr-only">틀 너비</legend>
          <Button size="small" variant={frame === "phone" ? "primary" : "secondary"} onClick={() => setFrame("phone")}>폰 360</Button>
          <Button size="small" variant={frame === "pc" ? "primary" : "secondary"} onClick={() => setFrame("pc")}>PC</Button>
        </fieldset>
      </div>
      <div className="cn-catalog-frame" data-frame={frame} data-catalog-ready="true">
        {ENTRIES.map((entry) => (
          <section key={entry.id} id={entry.id} className="cn-catalog-section" data-catalog-section={entry.id}>
            <h2>{entry.title}</h2>
            <div className="cn-catalog-stage">{entry.render()}</div>
          </section>
        ))}
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Catalog />
  </StrictMode>,
);
