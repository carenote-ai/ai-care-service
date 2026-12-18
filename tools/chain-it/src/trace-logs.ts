import { readFile } from "node:fs/promises";

// 같은 사건의 `traceId`가 api·worker 로그에 이어지는지 (명세 02 F-OPS-03, 이슈 #168 완료 조건 2).
// 로그는 공통 로거의 JSON 한 줄입니다(규약 10). JSON이 아닌 줄(빌드 출력 등)은 건너뜁니다.

/** 로그 글에서 `traceId`가 같은 JSON 줄의 `msg`를 모읍니다. */
export function messagesWithTrace(logText: string, traceId: string): string[] {
  const found: string[] = [];
  for (const line of logText.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      const record = JSON.parse(line) as { traceId?: unknown; msg?: unknown };
      if (record.traceId === traceId) found.push(typeof record.msg === "string" ? record.msg : "");
    } catch {
      // 줄 중간에 잘린 로그 등
    }
  }
  return found;
}

/** 로그 파일을 읽어 `messagesWithTrace`를 부릅니다. 파일이 없으면 빈 배열. */
export async function messagesWithTraceInFile(file: string, traceId: string): Promise<string[]> {
  try {
    return messagesWithTrace(await readFile(file, "utf8"), traceId);
  } catch {
    return [];
  }
}
