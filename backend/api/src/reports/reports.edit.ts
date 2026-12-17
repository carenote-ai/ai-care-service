import { REPORT_EDITABLE_PATHS, type ReportEditRequest, type ReportType } from "@ai-care/contracts";
import { appErrorOf } from "@ai-care/shared";

// 보고서 수정이 고칠 수 있는 자리를 검사하고 본문 사본에 적용합니다 (명세 04 F-RPT-04 4·5번, 이슈 #141).
// 허용 목록(`REPORT_EDITABLE_PATHS`)에 없는 자리와 본문에 없는 배열 번호는 400입니다. 코드가 계산한 수치·표는 목록에 없습니다.

export interface ReportEdit {
  path: string;
  before: string | null;
  after: string;
}

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null;

const rejected = (path: string) => appErrorOf("VALIDATION_FAILED", { fields: [{ path, code: "NOT_EDITABLE" }] });

function isAllowed(type: ReportType, path: string): boolean {
  const normalized = path.replace(/\.(0|[1-9]\d*)(?=\.|$)/g, ".{n}");
  return (REPORT_EDITABLE_PATHS[type] as readonly string[]).includes(normalized);
}

export function applyReportEdits(type: ReportType, content: unknown, changes: ReportEditRequest["changes"]): { content: unknown; edits: ReportEdit[] } {
  const next: unknown = structuredClone(content);
  const edits: ReportEdit[] = [];
  for (const { path, text } of changes) {
    if (!isAllowed(type, path)) throw rejected(path);
    const keys = path.split(".");
    const last = keys.pop() as string;
    let node: unknown = next;
    for (const key of keys) {
      if (!isNode(node)) throw rejected(path);
      // 향후계획은 비어 있을 수 있어 담당자가 처음 쓰면 만듭니다.
      if (type === "INCIDENT" && key === "plan" && node[key] === null) node[key] = { text: "", source: "INPUT" };
      node = node[key];
    }
    if (!isNode(node)) throw rejected(path);
    const current = node[last];
    const isEmptySlot = type === "INCIDENT" && (current === null || current === undefined);
    if (typeof current !== "string" && !isEmptySlot) throw rejected(path);
    const before = typeof current === "string" && current !== "" ? current : null;
    if (before === text) continue;
    node[last] = text;
    edits.push({ path, before, after: text });
  }
  return { content: next, edits };
}
