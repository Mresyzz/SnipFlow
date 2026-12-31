import test from "node:test";
import assert from "node:assert/strict";
import {
  buildTranscriptCutSegments,
  generateTitledChapters,
  isFillerCueText,
  parseTranscriptClient,
} from "../src/utils/transcript.ts";

test("isFillerCueText detects pure EN/ZH fillers without false positives", () => {
  assert.equal(isFillerCueText("um..."), true);
  assert.equal(isFillerCueText("uh, you know"), true);
  assert.equal(isFillerCueText("嗯…"), true);
  assert.equal(isFillerCueText("那个呃"), true);
  assert.equal(isFillerCueText("customword", ["customword"]), true);

  assert.equal(isFillerCueText("um we should build this"), false);
  assert.equal(isFillerCueText("那个方案其实很不错"), false);
  assert.equal(isFillerCueText("Hello world"), false);
});

test("parseTranscriptClient parses SRT, VTT, and whisper.cpp JSON", () => {
  const srt = [
    "1",
    "00:00:00,000 --> 00:00:01,500",
    "<i>Intro</i> topic",
    "",
    "2",
    "00:00:01,600 --> 00:00:02,200",
    "um uh",
    "",
  ].join("\n");
  const docSrt = parseTranscriptClient(srt, "srt");
  assert.equal(docSrt.source_format, "srt");
  assert.equal(docSrt.cues.length, 2);
  assert.equal(docSrt.cues[0].text, "Intro topic");
  assert.equal(docSrt.cues[1].is_filler, true);
  assert.equal(docSrt.filler_count, 1);

  const vtt = [
    "WEBVTT",
    "",
    "NOTE skip this",
    "",
    "00:05.000 --> 00:08.250 align:start",
    "Main point here",
    "",
  ].join("\n");
  const docVtt = parseTranscriptClient(vtt, "vtt");
  assert.equal(docVtt.source_format, "vtt");
  assert.equal(docVtt.cues.length, 1);
  assert.equal(docVtt.cues[0].start, 5);
  assert.equal(docVtt.cues[0].end, 8.25);

  const whisperJson = JSON.stringify({
    transcription: [
      { offsets: { from: 0, to: 2000 }, text: "Welcome everyone" },
      { offsets: { from: 2100, to: 2800 }, text: "嗯" },
    ],
  });
  const docJson = parseTranscriptClient(whisperJson, "json");
  assert.equal(docJson.source_format, "json");
  assert.equal(docJson.cues.length, 2);
  assert.equal(docJson.filler_count, 1);
});

test("buildTranscriptCutSegments merges adjacent kept cues and clamps bounds", () => {
  const cues = [
    { index: 0, start: 0.02, end: 1.0, text: "First", is_filler: false },
    { index: 1, start: 1.1, end: 2.0, text: "um", is_filler: true },
    { index: 2, start: 2.05, end: 3.5, text: "Second", is_filler: false },
    { index: 3, start: 5.0, end: 6.2, text: "Third", is_filler: false },
  ];
  const segs = buildTranscriptCutSegments(cues, [0, 2, 3], 6.0, 0.05, 0.2);
  assert.equal(segs.length, 3);
  assert.equal(segs[0][0], 0);
  assert.ok(Math.abs(segs[0][1] - 1.05) < 1e-9);
  assert.equal(segs[2][1], 6.0);
});

test("generateTitledChapters aligns non-filler cues and falls back to Part N", () => {
  const cues = [
    { index: 0, start: 0.0, end: 5.0, text: "开场介绍", is_filler: false },
    { index: 1, start: 6.0, end: 6.5, text: "嗯", is_filler: true },
  ];
  const out = generateTitledChapters(
    [
      [0.0, 5.0],
      [6.0, 12.0],
    ],
    cues
  );
  assert.equal(out, "00:00 开场介绍\n00:05 Part 2");
});
