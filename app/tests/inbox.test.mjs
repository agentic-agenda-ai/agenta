import assert from "node:assert/strict";
import { test } from "node:test";
import { compareInboxItems, inboxSearchTerms, inboxSection, matchesInboxSearch } from "../src/lib/inbox.ts";

const item = (status, extras = {}) => ({
  status, archived: false, todoId: null, source: { kind: "manual" }, ...extras,
});

test("reading an item leaves it pending, including reminders for existing Todos", () => {
  assert.equal(inboxSection(item("unread")), "pending");
  assert.equal(inboxSection(item("read")), "pending");
  const reminder = { source: { kind: "schedule" }, todoId: "todo" };
  assert.equal(inboxSection(item("read", reminder)), "pending");
  assert.equal(inboxSection(item("snoozed", reminder)), "snoozed");
  assert.equal(inboxSection(item("converted", reminder)), "processed");
  assert.equal(inboxSection(item("replied")), "processed");
  assert.equal(inboxSection(item("replied", { archived: true })), "archive");
  assert.equal(inboxSection(item("archived")), "archive");
});

test("snoozed messages show the next wake first and legacy undated rows last", () => {
  const legacy = item("snoozed", { receivedAt: "2026-12-04T05:00:00Z" });
  const soon = item("snoozed", { receivedAt: "2026-12-04T04:00:00Z", snoozeUntil: "2026-12-05T08:00:00+08:00" });
  const later = item("snoozed", { receivedAt: "2026-12-04T04:30:00Z", snoozeUntil: "2026-12-05T01:00:00Z" });
  assert.deepEqual([legacy, later, soon].sort((a, b) => compareInboxItems(a, b, "snoozed")), [soon, later, legacy]);
  assert.deepEqual([soon, later, legacy].sort((a, b) => compareInboxItems(a, b, "messages")), [legacy, later, soon]);
});

test("message ordering compares instants across timestamp precision", () => {
  const first = item("read", { receivedAt: "2026-12-04T05:00:00Z" });
  const second = item("read", { receivedAt: "2026-12-04T05:00:00.050Z" });
  assert.deepEqual([first, second].sort((a, b) => compareInboxItems(a, b, "pending")), [second, first]);
});

test("search combines the supplied localized label with raw source fields and message text", () => {
  const message = item("read", {
    title: "华东ＡＰＩ１２告警",
    body: "GPU 资源不足",
    sender: "张三",
    source: { kind: "lark", label: "飞书 · 值班群", detail: "切换记录" },
  });
  const displaySourceLabel = "Lark · Operations";
  const query = " 张三　ＬＡＲＫ  切换记录 api12 飞书 GPU ";

  assert.ok(matchesInboxSearch(message, inboxSearchTerms(query), displaySourceLabel));
  assert.equal(matchesInboxSearch(message, inboxSearchTerms(query), ""), false);
  assert.equal(matchesInboxSearch(message, inboxSearchTerms(query + " missing"), displaySourceLabel), false);
});
