import test from "node:test";
import assert from "node:assert/strict";
import { tooltipTiming } from "../src/lib/tooltipTiming.ts";

const cold = { delay: 220, instant: false };
const instant = { delay: 0, instant: true };

test("passing over a cold target does not warm the next one", () => {
  const clock = tooltipTiming();
  assert.deepEqual(clock.enter(0), cold);
  assert.equal(clock.leave(), 0);
  clock.close(50);
  assert.deepEqual(clock.enter(60), cold);
});

test("switch immediately while open, in the gap and up to 400ms after hiding", () => {
  const clock = tooltipTiming();
  clock.reveal();
  assert.deepEqual(clock.enter(5000), instant);
  assert.equal(clock.leave(), 100);
  assert.deepEqual(clock.enter(5099), instant);
  clock.close(5100);
  assert.deepEqual(clock.enter(5500), instant);
  assert.deepEqual(clock.enter(5501), cold);
});

test("keyboard focus is immediate and another popover resets the group", () => {
  const clock = tooltipTiming();
  assert.deepEqual(clock.enter(0, true), instant);
  clock.reveal();
  clock.close(10, true);
  assert.deepEqual(clock.enter(11), cold);
  assert.deepEqual(clock.enter(12, true), instant);
});
