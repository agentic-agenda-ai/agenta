import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("sidebar project rows share top-level horizontal padding at rest and swap badges with more button on hover/focus-visible", () => {
  const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const agenda = readFileSync(new URL("../src/components/agenda.css", import.meta.url), "utf8");

  assert.doesNotMatch(
    styles,
    /\.side-entry\s+\.side-item\s*\{\s*padding-right:\s*29px/,
    "static padding-right on .side-entry .side-item misaligns right-side count pills",
  );
  assert.match(styles, /\.side-entry:is\(:hover,\s*:has\(:focus-visible\)/);
  assert.doesNotMatch(styles, /\.side-entry:focus-within\s+\.side-more/);
  assert.match(styles, /\.side-entry:is\([^\n]+\)\s+\.side-badges\s*\{[^}]*opacity:\s*0/);
  assert.match(
    agenda,
    /@media\s*\(max-width:\s*540px\)[\s\S]*?\.side-entry[\s\S]*?\.side-badges\s*\{[^}]*opacity:\s*1/,
  );
});
