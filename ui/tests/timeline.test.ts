import test from "node:test";
import assert from "node:assert/strict";
import {
  buildExportFilePath,
  buildHighlightSegmentsFromPeaks,
  clampSegmentBounds,
  computeActiveSegmentsWithPadding,
  computeRemovedGaps,
  formatSegmentsCsv,
  formatYouTubeChapters,
  insertSegmentSorted,
  invertActiveSegments,
  mergeAdjacentSegments,
  parseSegmentsCsv,
  parseTimecodeInput,
} from "../src/utils/timeline.ts";
import { createPlayheadStore } from "../src/utils/playheadStore.ts";

test("computeActiveSegmentsWithPadding keeps speech padding and filters tiny clips", () => {
  const active = computeActiveSegmentsWithPadding(
    [
      [2.0, 4.0],
      [4.1, 8.0],
    ],
    10.0,
    0.06,
    0.2
  );
  assert.equal(active.length, 3);
  assert.ok(Math.abs(active[0][0] - 0) < 1e-9 && Math.abs(active[0][1] - 2.06) < 1e-9);
  assert.ok(Math.abs(active[1][0] - 3.94) < 1e-9 && Math.abs(active[1][1] - 4.16) < 1e-9);
  assert.ok(Math.abs(active[2][0] - 7.94) < 1e-9 && Math.abs(active[2][1] - 10) < 1e-9);

  const strict = computeActiveSegmentsWithPadding(
    [
      [2.0, 4.0],
      [4.1, 8.0],
    ],
    10.0,
    0.0,
    0.2
  );
  assert.deepEqual(strict, [
    [0, 2],
    [8, 10],
  ]);
});

test("buildHighlightSegmentsFromPeaks merges overlapping windows and clamps to duration", () => {
  const segs = buildHighlightSegmentsFromPeaks([14.0, 10.0, 30.0], 32.0, 2.5, 4.5);
  assert.deepEqual(segs, [
    [7.5, 18.5],
    [27.5, 32.0],
  ]);
});

test("clampSegmentBounds prevents overlap with neighbors", () => {
  const segs: [number, number][] = [
    [0, 2],
    [3, 5],
    [6, 10],
  ];
  assert.deepEqual(clampSegmentBounds(segs, 1, 1.0, 8.0, 10.0), [2, 6]);
  assert.deepEqual(clampSegmentBounds(segs, 1, 4.0, 4.01, 10.0), [4.0, 4.1]);
});

test("computeRemovedGaps, invertActiveSegments, mergeAdjacentSegments, insertSegmentSorted", () => {
  const segs: [number, number][] = [
    [1, 3],
    [5, 8],
  ];
  assert.deepEqual(computeRemovedGaps(segs, 10, 0.15), [
    [0, 1],
    [3, 5],
    [8, 10],
  ]);
  assert.deepEqual(invertActiveSegments(segs, 10, 0.15), [
    [0, 1],
    [3, 5],
    [8, 10],
  ]);
  assert.deepEqual(mergeAdjacentSegments(segs, 0), [[1, 8]]);
  assert.equal(mergeAdjacentSegments(segs, 1), null);
  assert.deepEqual(insertSegmentSorted(segs, 3.2, 4.8), {
    segments: [
      [1, 3],
      [3.2, 4.8],
      [5, 8],
    ],
    insertedIndex: 1,
  });
});

test("parseTimecodeInput validates formats and bounds", () => {
  assert.equal(parseTimecodeInput("01:23.5", 120), 83.5);
  assert.equal(parseTimecodeInput("01:02:03", 5000), 3723);
  assert.equal(parseTimecodeInput("999", 60), 60);
  assert.equal(parseTimecodeInput("-5", 60), null);
  assert.equal(parseTimecodeInput("01:60", 120), null);
  assert.equal(parseTimecodeInput("abc", 120), null);
});

test("chapters and CSV roundtrip", () => {
  const segs: [number, number][] = [
    [1.0, 4.0],
    [10.0, 22.0],
    [30.0, 35.0],
  ];
  assert.equal(
    formatYouTubeChapters(segs),
    "00:00 Part 1\n00:03 Part 2\n00:15 Part 3"
  );
  const csv = formatSegmentsCsv(segs);
  assert.equal(csv, "start,end,label\n1.000,4.000,Clip 1\n10.000,22.000,Clip 2\n30.000,35.000,Clip 3\n");
  assert.deepEqual(parseSegmentsCsv("\uFEFF# comment\n" + csv, 40), segs);
});

test("buildExportFilePath preserves separator and respects container override", () => {
  assert.equal(
    buildExportFilePath("D:\\Videos\\clip.mkv", null, "_cut", "mp4"),
    "D:\\Videos\\clip_cut.mp4"
  );
  assert.equal(
    buildExportFilePath("/tmp/demo.mov", "/out/", "_clean", "auto"),
    "/out/demo_clean.mov"
  );
});

test("playheadStore notifies subscribers, dedupes identical seeks, and supports reset", () => {
  const store = createPlayheadStore(1.5);
  const events: Array<[number, string]> = [];
  const unsub = store.subscribe((t, src) => events.push([t, src]));

  assert.equal(store.get(), 1.5);
  store.set(1.5, "video");
  assert.equal(events.length, 0);

  store.set(2.25, "video");
  store.set(0.0, "seek");
  store.set(0.0, "reset");
  assert.deepEqual(events, [
    [2.25, "video"],
    [0, "seek"],
    [0, "reset"],
  ]);

  unsub();
  store.set(5.0, "seek");
  assert.equal(events.length, 3);
});
