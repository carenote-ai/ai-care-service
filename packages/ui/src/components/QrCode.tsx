import { useMemo } from "react";
import { qrMatrix } from "./qr.js";

/** 규격이 요구하는 둘레 여백(칸) */
const QUIET_ZONE = 4;

export interface QrCodeProps {
  /** QR에 넣을 글자. 화면 어디에도 글자로는 보이지 않습니다. */
  value: string;
  /** 화면 읽기 도구가 읽는 이름. 내용(등록 코드)은 넣지 않습니다. */
  label: string;
}

/** QR 그림. 밝은 바탕 위에 어두운 칸을 SVG 하나로 그립니다. */
export function QrCode({ value, label }: QrCodeProps) {
  const { size, path } = useMemo(() => {
    const matrix = qrMatrix(value);
    const parts: string[] = [];
    matrix.forEach((row, y) => {
      row.forEach((dark, x) => {
        if (dark) parts.push(`M${x + QUIET_ZONE} ${y + QUIET_ZONE}h1v1h-1z`);
      });
    });
    return { size: matrix.length + QUIET_ZONE * 2, path: parts.join("") };
  }, [value]);
  return (
    <div className="self-center bg-surface text-fg-strong">
      <svg role="img" aria-label={label} viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" className="size-64">
        <path d={path} fill="currentColor" />
      </svg>
    </div>
  );
}
