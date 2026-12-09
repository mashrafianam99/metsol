// Regression tests for reading real-world result PDFs (see the "PDF is corrupted" production bug).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import { extractPdfLines, joinAdjacentItems, ResultPdfError } from "../src/result-import/pdfParser.js";
import { parseResultLines } from "../src/result-import/resultParser.js";

const officialSample = readFileSync(new URL("../test-data/sample-official-result.pdf", import.meta.url));

test("pdf.js worker is loaded in-process, so serverless bundles never need pdf.worker.mjs on disk", () => {
  assert.equal(typeof globalThis.pdfjsWorker?.WorkerMessageHandler, "function");
});

test("reads a browser-generated multi-page result sheet even when the worker path is unreachable", async () => {
  const previous = GlobalWorkerOptions.workerSrc;
  GlobalWorkerOptions.workerSrc = "file:///missing/pdf.worker.mjs"; // what a Vercel function effectively has
  try {
    const { records, studentCount } = parseResultLines(await extractPdfLines(officialSample));
    assert.equal(records.length, 60);
    assert.equal(studentCount, 6);
    const first = records.find((record) => record.studentIdNormalized === "STU-2026-001" && record.courseCode === "CSE 211");
    assert.deepEqual(
      { title: first.courseTitle, credits: first.credits, grade: first.grade, gradePoint: first.gradePoint, semester: first.semester },
      { title: "Data Structures", credits: 3, grade: "A", gradePoint: 3.75, semester: "Spring 2026" },
    );
  } finally {
    GlobalWorkerOptions.workerSrc = previous;
  }
});

test("a damaged PDF is reported as damaged, not as a server fault", async () => {
  await assert.rejects(
    extractPdfLines(Buffer.from("%PDF-1.4\nthis is not really a pdf\n")),
    (error) => error instanceof ResultPdfError && error.code === "PDF_READ_FAILED",
  );
});

test("a non-PDF upload is rejected before parsing", async () => {
  await assert.rejects(extractPdfLines(Buffer.from("hello")), (error) => error instanceof ResultPdfError);
});

test("words a PDF generator split into pieces are joined, while table columns stay apart", () => {
  const joined = joinAdjacentItems([
    { str: "Student", x: 40, width: 38, fontSize: 10 },
    { str: "ID", x: 80.5, width: 10, fontSize: 10 }, // a normal word gap (~0.25 em)
    { str: "Student", x: 140, width: 38, fontSize: 10 }, // the next column
    { str: "Name", x: 180.5, width: 26, fontSize: 10 },
  ]);
  assert.deepEqual(joined.map(({ str }) => str), ["Student ID", "Student Name"]);
});

const header = {
  items: [
    { str: "Student ID", x: 40, width: 50 },
    { str: "Course Code", x: 140, width: 56 },
    { str: "Course Title", x: 230, width: 58 },
    { str: "Credit", x: 360, width: 30 },
    { str: "Grade", x: 420, width: 28 },
  ],
};
const row = (id, code, title, credit, grade) => ({
  items: [
    { str: id, x: 40, width: 55 },
    { str: code, x: 140, width: 35 },
    { str: title, x: 230, width: 90 },
    { str: credit, x: 370, width: 12 },
    { str: grade, x: 428, width: 10 },
  ],
});

test("titles, footers, signatures and summary lines around the table are ignored", () => {
  const { records } = parseResultLines([
    { items: [{ str: "Office of the Controller of Examinations", x: 200, width: 210 }] },
    header,
    row("241-115-168", "CSE 310", "Algorithms", "3.0", "A"),
    { items: [{ str: "Total credits", x: 230, width: 60 }, { str: "3.0", x: 370, width: 12 }] },
    row("241-115-169", "CSE 310", "Algorithms", "3.0", "B+"),
    { items: [{ str: "Prepared by: Exam Office", x: 40, width: 120 }, { str: "Controller of Examinations", x: 400, width: 130 }] },
    { items: [{ str: "Page 1 of 1", x: 40, width: 50 }] },
  ]);
  assert.deepEqual(records.map((record) => [record.studentId, record.grade]), [["241-115-168", "A"], ["241-115-169", "B+"]]);
});

test("a real result row with a broken cell still stops the import instead of being skipped", () => {
  assert.throws(
    () => parseResultLines([header, row("241-115-168", "CSE 310", "Algorithms", "three", "A")]),
    (error) => error.code === "MALFORMED_RESULT_ROW",
  );
});

test("centred columns whose values start left of the header are mapped correctly", () => {
  const centredHeader = {
    items: [
      { str: "Student ID", x: 50, width: 50 },
      { str: "Course", x: 160, width: 34 },
      { str: "Credit", x: 260, width: 30 },
      { str: "Grade", x: 320, width: 28 },
    ],
  };
  const { records } = parseResultLines([
    centredHeader,
    // The ID and course title are wider than their headers, so they start to the left of them.
    { items: [{ str: "241-115-168-07", x: 40, width: 70 }, { str: "Software Engineering", x: 128, width: 98 }, { str: "3", x: 272, width: 6 }, { str: "A+", x: 328, width: 12 }] },
  ]);
  assert.equal(records[0].studentId, "241-115-168-07");
  assert.equal(records[0].courseTitle, "Software Engineering");
  assert.equal(records[0].credits, 3);
  assert.equal(records[0].grade, "A+");
});
