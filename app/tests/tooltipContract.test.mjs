import { deepEqual } from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

test("one tooltip system, no native button titles or duplicate hints", () => {
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const violations = [];
  const buttonTags = new Set(["button", "Button", "ControlButton", "MenuTrigger", "Combobox.Trigger"]);
  for (const file of readdirSync(root, { recursive: true })) {
    if (!file.endsWith(".tsx")) continue;
    const code = readFileSync(join(root, file), "utf8");
    const ast = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
    function report(node, reason) {
      const line = ast.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      violations.push(`${file}:${line} ${reason}`);
    }
    function visit(node) {
      if (ts.isStringLiteral(node) && /(?:^|\/)t3-ui\/tooltip$|^@base-ui\/react\/tooltip$/.test(node.text)) {
        report(node, "Use ActionTooltips");
      }
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const attrs = new Set(node.attributes.properties.filter(ts.isJsxAttribute).map(p => p.name.getText()));
        const tag = node.tagName.getText();
        if (attrs.has("title") && (buttonTags.has(tag) || attrs.has("data-tooltip"))) {
          report(node, `Remove title from <${tag}>`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
  }
  deepEqual(violations, []);
});
