import { Badge, Button, Card, ChoiceButtons, InfoRows, ListState } from "@ai-care/ui";
import type { TestAnalysisAnswer, TestAnalysisOutcome, TestAnalysisResponse } from "@ai-care/contracts";
import { useRef, useState } from "react";
import { isForbidden } from "../../api/index.js";
import { createMediaPipeDetector, ExtractionError, extractFromFile, type Extracted, type ExtractOptions, type PoseDetect } from "../../features/validation/poseExtraction.js";
import { percentText, ratesOf } from "../../features/validation/rates.js";
import { useServices } from "../../session/SessionProvider.js";

// `AD-090` 검증용 영상 분석(명세 05장 9, 03 F-DET-09, 이슈 #195). P2.
// - 영상을 고르면 이 브라우저가 MediaPipe로 좌표를 뽑고, 좌표와 정답(낙상·일상 동작)만 서버로 보냅니다. 원본 영상은 보내지 않습니다.
// - 서버가 지금 감지 설정(관리자가 고른 낙상 감지 민감도 묶음 포함)으로 판정해 결과와 점수를 돌려줍니다. 사건·알림은 만들지 않고 결과는 저장하지 않습니다.
// - 여러 건의 결과를 표로 모아 정탐률·오탐률을 계산합니다. 표는 이 화면을 떠나면 사라집니다.

const ANSWER_OPTIONS = [
  { value: "FALL", label: "낙상" },
  { value: "DAILY", label: "일상 동작" },
] as const satisfies readonly { value: TestAnalysisAnswer; label: string }[];

const ANSWER_LABEL: Record<TestAnalysisAnswer, string> = { FALL: "낙상", DAILY: "일상 동작" };
const OUTCOME_LABEL: Record<TestAnalysisOutcome, string> = { TRUE_POSITIVE: "정탐", FALSE_POSITIVE: "오탐", FALSE_NEGATIVE: "미탐", TRUE_NEGATIVE: "정상" };
const OUTCOME_TONE: Record<TestAnalysisOutcome, "success" | "danger" | "warning" | "information"> = { TRUE_POSITIVE: "success", FALSE_POSITIVE: "danger", FALSE_NEGATIVE: "warning", TRUE_NEGATIVE: "information" };
const RESULT_LABEL: Record<TestAnalysisResponse["result"], string> = { FALL_DETECTED: "낙상으로 판정", NOT_DETECTED: "낙상 아님" };

/** 영상 한 건의 결과. 분석하지 못한 건은 `error`에 이유를 둡니다. */
interface Row {
  id: number;
  fileName: string;
  answer: TestAnalysisAnswer;
  response: TestAnalysisResponse | null;
  skippedFrames: number;
  error: string | null;
}

export interface ValidationVideosProps {
  /** 영상 파일에서 좌표를 뽑는 함수. 시험이 가짜를 넣을 수 있게 열어 둡니다(기본은 MediaPipe). */
  extractFile?: (file: File, options: ExtractOptions) => Promise<Extracted>;
}

/** 감지 앱의 초당 분석 프레임 수 설정(`device.inference_fps`). 설정값 표에서 읽습니다(숫자는 설정에서만). */
async function sampleFpsOf(read: () => Promise<{ items: { key: string; value: unknown }[] }>): Promise<number> {
  const value = (await read()).items.find((item) => item.key === "device.inference_fps")?.value;
  if (typeof value !== "number" || !(value > 0)) {
    throw new ExtractionError("VIDEO_ERROR", "설정에서 분석 프레임 수(device.inference_fps)를 읽지 못했습니다.");
  }
  return value;
}

function messageOf(error: unknown): string {
  if (error instanceof ExtractionError) return error.message;
  if (isForbidden(error)) return "관리자 권한이 필요합니다.";
  return "분석하지 못했습니다. 잠시 뒤 다시 시도해 주세요.";
}

export function ValidationVideos({ extractFile }: ValidationVideosProps = {}) {
  const { api } = useServices();
  const [answer, setAnswer] = useState<TestAnalysisAnswer | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ name: string; done: number; total: number } | null>(null);
  const nextId = useRef(1);
  const abort = useRef<AbortController | null>(null);
  const detector = useRef<Awaited<ReturnType<typeof createMediaPipeDetector>> | null>(null);

  async function extract(file: File, options: ExtractOptions): Promise<Extracted> {
    if (extractFile) return extractFile(file, options);
    detector.current ??= await createMediaPipeDetector();
    const detect: PoseDetect = detector.current.detect;
    return extractFromFile(file, detect, options);
  }

  async function run() {
    if (answer === null || files.length === 0 || busy) return;
    setBusy(true);
    const controller = new AbortController();
    abort.current = controller;
    try {
      const sampleFps = await sampleFpsOf(() => api.getDetectionSettings());
      for (const file of files) {
        const id = nextId.current++;
        try {
          setProgress({ name: file.name, done: 0, total: 0 });
          const extracted = await extract(file, { sampleFps, signal: controller.signal, onProgress: (done, total) => setProgress({ name: file.name, done, total }) });
          const response = await api.analyzeTestVideo({ answer, imageWidth: extracted.imageWidth, imageHeight: extracted.imageHeight, frames: extracted.frames });
          setRows((prev) => [...prev, { id, fileName: file.name, answer, response, skippedFrames: extracted.skippedFrames, error: null }]);
        } catch (error) {
          setRows((prev) => [...prev, { id, fileName: file.name, answer, response: null, skippedFrames: 0, error: messageOf(error) }]);
          if (error instanceof ExtractionError && error.code === "ABORTED") break;
        }
      }
    } catch (error) {
      setRows((prev) => [...prev, { id: nextId.current++, fileName: "(설정)", answer, response: null, skippedFrames: 0, error: messageOf(error) }]);
    } finally {
      setFiles([]);
      // 입력 칸도 비웁니다. 비우지 않으면 같은 파일을 다시 골라도 `change`가 나지 않습니다(#1054).
      if (fileInput.current) fileInput.current.value = "";
      setProgress(null);
      setBusy(false);
      abort.current = null;
    }
  }

  const rates = ratesOf(rows.flatMap((row) => (row.response ? [row.response.outcome] : [])));
  const analyzed = rows.filter((row) => row.response).length;

  return (
    <div className="cn-admin-page cn-admin-narrow">
      <div className="cn-admin-head">
        <h1>검증용 영상 분석</h1>
        <p className="cn-admin-note">
          영상은 이 브라우저 안에서만 읽고, 서버에는 관절 좌표와 정답만 보냅니다(원본 영상은 올라가지 않습니다). 서버는 지금 설정(고른 낙상 감지 민감도 묶음 포함)으로 판정하고, 사건·알림을 만들거나 결과를 저장하지 않습니다.
        </p>
      </div>

      <Card title="영상 분석" titleAs="h2">
        <div className="cn-admin-form">
          <div className="wide cn-admin-field">
            <p id="validation-answer-label">정답 (이 영상의 실제 상황)</p>
            <ChoiceButtons label="정답" labelledBy="validation-answer-label" options={ANSWER_OPTIONS} value={answer} onChange={setAnswer} disabled={busy} />
          </div>
          <div className="wide cn-admin-field">
            <label htmlFor="validation-files">영상 파일 (여러 개 가능, 같은 정답으로 분석)</label>
            <input
              id="validation-files"
              ref={fileInput}
              type="file"
              accept="video/*"
              multiple
              disabled={busy}
              onChange={(event) => setFiles(Array.from(event.target.files ?? []))}
              className="cn-admin-file"
            />
          </div>
          <div className="actions">
            {busy ? (
              <Button variant="secondary" size="medium" className="cn-act-gray" onClick={() => abort.current?.abort()}>
                멈추기
              </Button>
            ) : null}
            <Button size="medium" onClick={() => void run()} disabled={busy || answer === null || files.length === 0}>
              {busy ? "분석 중" : `분석 시작${files.length > 0 ? ` (${files.length}개)` : ""}`}
            </Button>
          </div>
          {progress ? (
            <p role="status" className="wide cn-admin-note">
              {progress.name} 좌표 추출 중{progress.total > 0 ? ` ${progress.done}/${progress.total}` : ""}
            </p>
          ) : null}
        </div>
      </Card>

      <Card
        title="결과"
        titleAs="h2"
        aside={
          <Button variant="secondary" size="small" className="cn-act-gray" onClick={() => setRows([])} disabled={busy || rows.length === 0}>
            결과 지우기
          </Button>
        }
      >
        {rows.length === 0 ? (
          <ListState state="empty" emptyMessage="분석한 영상이 없습니다." />
        ) : (
          <div className="cn-admin-scroll">
            <table className="cn-admin-table">
              <caption className="sr-only">검증용 영상 분석 결과</caption>
              <thead>
                <tr>
                  <th scope="col">영상</th>
                  <th scope="col">정답</th>
                  <th scope="col">판정</th>
                  <th scope="col">점수</th>
                  <th scope="col">결과</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id}>
                    <th scope="row">{row.fileName}</th>
                    <td>{ANSWER_LABEL[row.answer]}</td>
                    {row.response ? (
                      <>
                        <td>{RESULT_LABEL[row.response.result]}</td>
                        <td>{row.response.score ?? "-"}</td>
                        <td>
                          <Badge tone={OUTCOME_TONE[row.response.outcome]}>{OUTCOME_LABEL[row.response.outcome]}</Badge>
                        </td>
                      </>
                    ) : (
                      <td colSpan={3}>
                        <span role="alert" className="text-danger">{row.error}</span>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="정탐률·오탐률" titleAs="h2">
        <InfoRows
          label="정탐률·오탐률"
          rows={[
            {
              label: "정탐률",
              value: (
                <>
                  <span data-testid="true-positive-rate">{percentText(rates.truePositiveRate)}</span> <span className="text-meta text-fg-subtle">낙상 영상 중 낙상으로 판정</span>
                </>
              ),
            },
            {
              label: "오탐률",
              value: (
                <>
                  <span data-testid="false-positive-rate">{percentText(rates.falsePositiveRate)}</span> <span className="text-meta text-fg-subtle">일상 동작 영상 중 낙상으로 판정</span>
                </>
              ),
            },
            {
              label: "분석한 영상",
              value: `${analyzed}건 (정탐 ${rates.counts.TRUE_POSITIVE} · 미탐 ${rates.counts.FALSE_NEGATIVE} · 오탐 ${rates.counts.FALSE_POSITIVE} · 정상 ${rates.counts.TRUE_NEGATIVE})`,
            },
          ]}
        />
      </Card>
    </div>
  );
}

