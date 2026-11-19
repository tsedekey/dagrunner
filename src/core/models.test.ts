import { test } from "node:test";
import assert from "node:assert/strict";
import { MODEL_IDS, modelLabel } from "./models.js";

test("MODEL_IDS: pins the 5.5 generation for every tier", () => {
  assert.deepEqual(MODEL_IDS, {
    haiku: "claude-haiku-5-5",
    sonnet: "claude-sonnet-5-5",
    opus: "claude-opus-5-5",
  });
});

test("modelLabel: ids render as '<Family> <major>.<minor>' (the number is never dropped)", () => {
  assert.equal(modelLabel("claude-sonnet-5-5"), "Sonnet 5.5");
  assert.equal(modelLabel("claude-opus-5-5"), "Opus 5.5");
  assert.equal(modelLabel("claude-haiku-5-5"), "Haiku 5.5");
});

test("modelLabel: a major-only id (the pre-5.5 'claude-sonnet-5') is 'Sonnet 5', not 'Sonnet 5.5'", () => {
  assert.equal(modelLabel("claude-sonnet-5"), "Sonnet 5");
  assert.equal(modelLabel("claude-opus-5"), "Opus 5");
});

test("modelLabel: date-suffixed ids drop the date, keep the version", () => {
  assert.equal(modelLabel("claude-haiku-4-5-20251001"), "Haiku 4.5");
});

test("modelLabel: a tier alias resolves through MODEL_IDS", () => {
  assert.equal(modelLabel("sonnet"), "Sonnet 5.5");
  assert.equal(modelLabel("opus"), "Opus 5.5");
  assert.equal(modelLabel("haiku"), "Haiku 5.5");
});

test("modelLabel: anything that is not a Claude haiku/sonnet/opus id is returned verbatim", () => {
  assert.equal(modelLabel("claude-mystery-model"), "claude-mystery-model");
  assert.equal(modelLabel("gemini"), "gemini");
  assert.equal(modelLabel(""), "");
});
