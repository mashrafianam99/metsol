import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
// Load the pdf.js worker in this thread through a static import. Without it, pdf.js loads
// "./pdf.worker.mjs" with a dynamic import() that serverless bundlers (Vercel's file tracing)
// cannot see, so the worker is missing in production and every PDF fails to open.
import * as pdfjsWorker from "pdfjs-dist/legacy/build/pdf.worker.mjs";

globalThis.pdfjsWorker ??= pdfjsWorker;

const TEXT_LINE_TOLERANCE = 2.5;
// Pieces of text closer than this (in ems) are parts of the same cell, e.g. "Student" + "ID"
// when a PDF generator splits words. Table columns are always separated by more than this.
const WORD_JOIN_GAP_EM = 0.35;
const DEFAULT_FONT_SIZE = 10;

export class ResultPdfError extends Error {
  constructor(message, code = "INVALID_RESULT_PDF") {
    super(message);
    this.name = "ResultPdfError";
    this.code = code;
  }
}

export const normalizeStudentId = (value) =>
  String(value ?? "")
    .normalize("NFKC")
    .replace(/\s+/gu, "")
    .toLocaleUpperCase("en");

export const isPdfBuffer = (buffer) =>
  Buffer.isBuffer(buffer) && /%PDF-\d\.\d/u.test(buffer.subarray(0, 1024).toString("latin1"));

const fontSizeOf = (item) => {
  const [a = 0, b = 0, c = 0, d = 0] = item.transform ?? [];
  return Math.hypot(c, d) || Math.hypot(a, b) || item.height || DEFAULT_FONT_SIZE;
};

// Joins neighbouring text pieces on one line that belong to the same word or phrase.
export const joinAdjacentItems = (items) => {
  const joined = [];
  for (const item of items) {
    const previous = joined.at(-1);
    const gap = previous ? item.x - (previous.x + previous.width) : Infinity;
    const em = previous ? Math.max(previous.fontSize, item.fontSize) : DEFAULT_FONT_SIZE;
    if (previous && previous.width > 0 && gap < WORD_JOIN_GAP_EM * em && gap > -0.5 * em) {
      previous.str = `${previous.str}${gap > 0.1 * em ? " " : ""}${item.str}`;
      previous.width = item.x + item.width - previous.x;
    } else {
      joined.push({ ...item });
    }
  }
  return joined;
};

const makeTextLines = (items) => {
  const positioned = items
    .filter((item) => typeof item.str === "string" && item.str.trim())
    .map((item) => ({
      text: item.str.trim(),
      x: item.transform?.[4] ?? 0,
      y: item.transform?.[5] ?? 0,
      width: Number.isFinite(item.width) ? item.width : 0,
      fontSize: fontSizeOf(item),
    }))
    .sort((left, right) => right.y - left.y || left.x - right.x);

  const lines = [];
  for (const item of positioned) {
    let line = lines.at(-1);
    if (!line || Math.abs(line.y - item.y) > TEXT_LINE_TOLERANCE) {
      line = { y: item.y, items: [] };
      lines.push(line);
    }
    line.items.push({ str: item.text, x: item.x, width: item.width, fontSize: item.fontSize });
  }

  return lines.map((line) => ({ items: joinAdjacentItems(line.items.sort((left, right) => left.x - right.x)) }));
};

// Errors pdf.js raises when the file itself is damaged or not really a PDF.
const DAMAGED_PDF_ERRORS = new Set(["InvalidPDFException", "FormatError", "MissingPDFException"]);

export const extractPdfLines = async (buffer, { maxPages } = {}) => {
  if (!isPdfBuffer(buffer)) {
    throw new ResultPdfError("The uploaded file is not a valid PDF.");
  }

  let document;
  try {
    document = await getDocument({
      data: new Uint8Array(buffer),
      useSystemFonts: false,
      disableFontFace: true,
      isEvalSupported: false,
      stopAtErrors: false,
      verbosity: 0,
    }).promise;
    if (document.numPages === 0) {
      throw new ResultPdfError("The PDF contains no pages.", "PDF_EMPTY");
    }
    if (maxPages && document.numPages > maxPages) {
      throw new ResultPdfError(`The PDF must contain ${maxPages} pages or fewer.`, "PDF_PAGE_LIMIT");
    }
    const allLines = [];
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      allLines.push(...makeTextLines(content.items));
      page.cleanup();
    }

    if (!allLines.length) {
      throw new ResultPdfError("This PDF contains no extractable text. Scanned PDFs need OCR before import.", "OCR_REQUIRED");
    }
    return allLines;
  } catch (error) {
    if (error instanceof ResultPdfError) throw error;
    if (error?.name === "PasswordException") {
      throw new ResultPdfError("This PDF is password-protected and cannot be imported.", "PDF_PASSWORD_PROTECTED");
    }
    if (DAMAGED_PDF_ERRORS.has(error?.name)) {
      throw new ResultPdfError("The PDF is damaged or incomplete. Download it again and retry.", "PDF_READ_FAILED");
    }
    // Anything else is a fault on our side (for example the PDF engine failing to start),
    // not a problem with the file: let the route log it and answer 500 instead of blaming the PDF.
    throw new Error(`PDF engine failed while reading the document: ${error?.message || error}`, { cause: error });
  } finally {
    await document?.destroy();
  }
};
