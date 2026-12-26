import { extractText, getDocumentProxy, getResolvedPDFJS } from "unpdf";

// 올린 PDF를 저장하기 전에 검사하고 글자를 뽑습니다 (명세 04 F-VLOG-03 2·3번, 이슈 #152).
// 검사 범위는 형식(파일 머리)·크기·쪽수·암호·텍스트 추출까지입니다. 백신 검사는 하지 않습니다. **보안 확인 전**(부록 B 23번).
// PDF 안의 스크립트와 첨부는 실행하지 않습니다(pdf.js로 글자만 읽음). OCR은 하지 않습니다.

export type PdfRejectReason = "NOT_PDF" | "TOO_LARGE" | "TOO_MANY_PAGES" | "ENCRYPTED" | "UNREADABLE" | "NO_TEXT";

/** 400 `DOCUMENT_NO_TEXT`는 글자가 없는 경우뿐이고 나머지는 `DOCUMENT_TYPE_NOT_ALLOWED`입니다. */
export class PdfRejectedError extends Error {
  constructor(readonly reason: PdfRejectReason) {
    super(reason);
    this.name = "PdfRejectedError";
  }
  get code(): "DOCUMENT_TYPE_NOT_ALLOWED" | "DOCUMENT_NO_TEXT" {
    return this.reason === "NO_TEXT" ? "DOCUMENT_NO_TEXT" : "DOCUMENT_TYPE_NOT_ALLOWED";
  }
}

export interface PdfLimits {
  /** `upload.pdf_max_mb` */
  maxMb: number;
  /** `upload.pdf_max_pages` */
  maxPages: number;
}

export interface PdfText {
  pageCount: number;
  /** 쪽을 이어 붙인 글자. 줄바꿈은 PDF 안의 줄 단위입니다. */
  text: string;
}

/**
 * 사람 눈에 안 보이는 글자를 빼는 기준 (SR-03, 입력 가드레일 1층). 값은 설정 파일 `upload.pdf_hidden_*`에서 옵니다.
 * - `maxFontPt`: 실제 글자 크기(pt)가 이 값 이하면 숨긴 글자로 봅니다.
 * - `colorMin`: 채우기 색의 R·G·B가 모두 이 값(0~255) 이상이면 흰 바탕 위 흰 글씨로 봅니다.
 * 투명 글자(글자 그리기 방식 3·7)와 쪽 밖에 놓인 글자도 숨긴 글자로 봅니다.
 */
export interface PdfHiddenTextRule {
  maxFontPt: number;
  colorMin: number;
}

/** 숨긴 글자를 뺀 결과. `hiddenCharCount`는 뺀 글자 수(공백 제외)이고, 0보다 크면 경고 대상입니다. */
export interface PdfVisibleText extends PdfText {
  hiddenCharCount: number;
}

const MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"

function startsWithPdfHeader(bytes: Uint8Array): boolean {
  return MAGIC.every((byte, index) => bytes[index] === byte);
}

/** `unpdf`가 `getDocumentProxy`에 넘긴 버퍼를 가져가므로 복사본을 넘깁니다. */
async function open(bytes: Uint8Array) {
  try {
    return await getDocumentProxy(new Uint8Array(bytes));
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    throw new PdfRejectedError(name === "PasswordException" ? "ENCRYPTED" : "UNREADABLE");
  }
}

/** 글자만 뽑습니다(검사 없음). 워커가 저장된 파일에서 다시 뽑을 때 씁니다. */
export async function readPdfText(bytes: Uint8Array): Promise<PdfText> {
  const pdf = await open(bytes);
  const { text, totalPages } = await extractText(pdf, { mergePages: true });
  return { pageCount: totalPages, text };
}

type PdfDocument = Awaited<ReturnType<typeof getDocumentProxy>>;
type PdfPage = Awaited<ReturnType<PdfDocument["getPage"]>>;
interface TextItemLike {
  str: string;
  transform: number[];
  hasEOL: boolean;
}

/**
 * 사람 눈에 보이는 글자만 뽑습니다 (SR-03, 입력 가드레일 1층). 숨긴 글자를 지시문으로 넣는 간접 인젝션(S03)을 막습니다.
 * 글자를 이어 붙이는 방식은 `unpdf`의 `extractText`(`mergePages`)와 같아서, 숨긴 글자가 없으면 결과도 같습니다.
 * 색은 글자 목록(`getTextContent`)에 없어서 그리기 명령 목록(`getOperatorList`)을 같은 순서로 따라가며 맞춥니다.
 */
export async function readVisiblePdfText(bytes: Uint8Array, rule: PdfHiddenTextRule): Promise<PdfVisibleText> {
  const pdf = await open(bytes);
  const pages: string[] = [];
  let hiddenCharCount = 0;
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const result = await visiblePageText(page, rule);
    pages.push(result.text);
    hiddenCharCount += result.hiddenCharCount;
  }
  return { pageCount: pdf.numPages, text: normalizeMergedText(pages), hiddenCharCount };
}

/** `unpdf` `extractText`의 `mergePages` 정리와 같습니다. 줄 구조는 두고 공백만 줄입니다. */
function normalizeMergedText(texts: readonly string[]): string {
  return texts.join("\n").replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n");
}

const nonSpaceLength = (value: string) => value.replace(/\s/g, "").length;

async function visiblePageText(page: PdfPage, rule: PdfHiddenTextRule): Promise<{ text: string; hiddenCharCount: number }> {
  const content = await page.getTextContent();
  const items = content.items.filter((item): item is typeof item & TextItemLike => "str" in item && item.str != null);
  const colorHidden = await hiddenGlyphFlags(page, rule);
  const [x0, y0, x1, y1] = page.view as [number, number, number, number];
  let cursor = 0;
  let hiddenCharCount = 0;
  const parts: string[] = [];
  for (const item of items) {
    const length = nonSpaceLength(item.str);
    // 그리기 명령에서 읽은 글자 순서대로 이 조각의 글자 수만큼 가져와 색을 봅니다. 절반 넘게 숨긴 색이면 숨긴 조각입니다.
    const flags = colorHidden.slice(cursor, cursor + length);
    cursor += length;
    const [, , c, d, e, f] = item.transform as [number, number, number, number, number, number];
    const fontPt = Math.hypot(c, d);
    const isTiny = length > 0 && fontPt <= rule.maxFontPt;
    const isOffPage = length > 0 && (e < x0 || e > x1 || f < y0 || f > y1);
    const isColorHidden = flags.length > 0 && flags.filter(Boolean).length * 2 > flags.length;
    if (isTiny || isOffPage || isColorHidden) {
      hiddenCharCount += length;
      parts.push(item.hasEOL ? "\n" : "");
      continue;
    }
    parts.push(item.str + (item.hasEOL ? "\n" : ""));
  }
  return { text: parts.join(""), hiddenCharCount };
}

/**
 * 그리기 명령을 따라가며 글자마다 "숨긴 색인지"를 순서대로 돌려줍니다(공백 글자는 뺌).
 * 채우기 색이 흰색에 가깝거나(`colorMin`), 글자 그리기 방식이 투명(3·7)이면 숨긴 글자입니다. 색 상태는 save·restore를 따릅니다.
 */
async function hiddenGlyphFlags(page: PdfPage, rule: PdfHiddenTextRule): Promise<boolean[]> {
  const { OPS } = await getResolvedPDFJS();
  const list = await page.getOperatorList();
  const flags: boolean[] = [];
  let state = { fill: "#000000", renderMode: 0 };
  const stack: (typeof state)[] = [];
  for (let index = 0; index < list.fnArray.length; index += 1) {
    const fn = list.fnArray[index];
    const args = list.argsArray[index] as unknown[] | null;
    if (fn === OPS.save) {
      stack.push({ ...state });
    } else if (fn === OPS.restore) {
      state = stack.pop() ?? state;
    } else if (fn === OPS.setFillRGBColor && typeof args?.[0] === "string") {
      state = { ...state, fill: args[0] };
    } else if (fn === OPS.setTextRenderingMode && typeof args?.[0] === "number") {
      state = { ...state, renderMode: args[0] };
    } else if (fn === OPS.showText || fn === OPS.showSpacedText) {
      const hidden = state.renderMode === 3 || state.renderMode === 7 || isNearWhite(state.fill, rule.colorMin);
      const glyphs = Array.isArray(args?.[0]) ? (args[0] as unknown[]) : [];
      for (const glyph of glyphs) {
        const unicode = glyph !== null && typeof glyph === "object" && "unicode" in glyph ? String((glyph as { unicode: unknown }).unicode) : "";
        for (let count = nonSpaceLength(unicode); count > 0; count -= 1) {
          flags.push(hidden);
        }
      }
    }
  }
  return flags;
}

function isNearWhite(hex: string, min: number): boolean {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!match) return false;
  return [match[1], match[2], match[3]].every((part) => Number.parseInt(part as string, 16) >= min);
}

/**
 * 저장 전 검사. 파일 이름의 확장자는 호출한 쪽이 먼저 봅니다(`.pdf`가 아니면 `NOT_PDF`).
 * 걸리면 `PdfRejectedError`를 던집니다.
 */
export async function inspectPdf(bytes: Uint8Array, limits: PdfLimits): Promise<PdfText> {
  if (!startsWithPdfHeader(bytes)) {
    throw new PdfRejectedError("NOT_PDF");
  }
  if (bytes.byteLength > limits.maxMb * 1024 * 1024) {
    throw new PdfRejectedError("TOO_LARGE");
  }
  const pdf = await open(bytes);
  if (pdf.numPages > limits.maxPages) {
    throw new PdfRejectedError("TOO_MANY_PAGES");
  }
  const { text, totalPages } = await extractText(pdf, { mergePages: true });
  if (!/\S/.test(text)) {
    throw new PdfRejectedError("NO_TEXT");
  }
  return { pageCount: totalPages, text };
}
