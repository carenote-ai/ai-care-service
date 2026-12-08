import { extractText, getDocumentProxy } from "unpdf";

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
