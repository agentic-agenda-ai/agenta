import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { formatStorageBytes } from "../src/lib/storage.ts";

const en = JSON.parse(readFileSync(new URL("../src/lib/messages.en.json", import.meta.url), "utf8"));

test("database sizes use readable binary units", () => {
  assert.equal(formatStorageBytes(0), "0 B");
  assert.equal(formatStorageBytes(512), "512 B");
  assert.equal(formatStorageBytes(1024), "1 KB");
  assert.equal(formatStorageBytes(1536), "1.5 KB");
  assert.equal(formatStorageBytes(300 * 1024 * 1024), "300 MB");
  assert.equal(formatStorageBytes(1024 ** 3), "1 GB");
  assert.equal(formatStorageBytes(Math.round(1034.27 * 1024 * 1024)), "1.01 GB");
  assert.equal(formatStorageBytes(Number.NaN), "0 B");
});

test("database storage settings have English translations for every label", () => {
  const source = readFileSync(new URL("../src/components/StorageSettings.tsx", import.meta.url), "utf8");
  const keys = [...source.matchAll(/\bt\("([^"]+)"\)/g)].map((match) => match[1]);
  assert.ok(keys.length > 0);
  for (const key of keys) {
    assert.ok(typeof en[key] === "string" && en[key].length > 0, `missing English translation for ${key}`);
  }
  assert.match(en["清理并压缩数据库需要重建整个数据库文件，可能耗时数十秒并短暂阻塞写入。建议先结束正在运行的会话。确定继续吗？"], /tens of seconds/);
});
