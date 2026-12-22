import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildEventHistory, eventLimit, publishBatch, trackEvents } from "../src/index.js";

const START = Date.parse("2026-12-01T00:00:00.000Z");
const iso = (minutes) => new Date(START + minutes * 60_000).toISOString();

function event(minutes, n, type = "restock") {
  const at = iso(minutes);
  return {
    id: `${at}|${type}|p:${n}`, type, at, productId: `p:${n}`, provider: "Vendor", providerId: "vendor",
    name: `Plan ${n}`, region: null, price: "$9 / month", priceValue: 9, currency: "USD", stockCount: null,
    orderUrl: "https://vendor.example/order/1"
  };
}

function payload(minutes, events) {
  return {
    generatedAt: iso(minutes),
    eventTracking: { startedAt: iso(0), retentionDays: 7, limit: 300 },
    events
  };
}

test("history keeps a full week of events that the 300-row snapshot has already dropped", () => {
  let history = null;
  let live = [];
  // 60 new events an hour fills the snapshot in five hours.
  for (let hour = 1; hour <= 72; hour += 1) {
    const fresh = Array.from({ length: 60 }, (_, i) => event(hour * 60, hour * 100 + i));
    live = [...fresh, ...live].slice(0, eventLimit);
    history = buildEventHistory(history, payload(hour * 60, live));
  }
  assert.equal(live.length, eventLimit);
  assert.equal(history.events.length, 72 * 60);
  assert.equal(history.coverageFrom, iso(0));
  assert.equal(history.events.at(-1).at, iso(60));
});

const plan = (n, minutes, status) => ({
  id: `p:${n}`, sourceId: "s", providerId: "vendor", provider: "Vendor", sourceUrl: "https://vendor.example/plans",
  name: `Plan ${n}`, price: "$9 / month", priceValue: 9, status, stockCount: null,
  orderUrl: `https://vendor.example/order/${n}`, fetchedAt: iso(minutes)
});
const run = (previous, minutes, count, status) => {
  const products = Array.from({ length: count }, (_, n) => plan(n, minutes, status));
  const current = { schemaVersion: 1, generatedAt: iso(minutes), products };
  return { ...current, ...trackEvents(previous, current) };
};

test("a run with more changes than the snapshot holds is kept whole, and the snapshot says it was cut", () => {
  const before = run(null, 0, 420, "unavailable");
  const history = buildEventHistory(null, before);
  const after = run(before, 20, 420, "available");
  assert.equal(after.events.length, eventLimit);
  // All 420 share one instant, so the snapshot cannot vouch even for that instant.
  assert.equal(after.eventTracking.completeSince, new Date(START + 20 * 60_000 + 1).toISOString());
  const next = buildEventHistory(history, after, { previousPayload: before });
  assert.equal(next.events.length, 420);
  assert.equal(next.coverageFrom, iso(0));
  // Without the previous inventory the lost rows are gone, and the file must not claim them.
  assert.equal(buildEventHistory(null, after).coverageFrom, new Date(START + 20 * 60_000 + 1).toISOString());
});

test("the size cap moves coverage past an instant that lost some of its events", () => {
  let history = null;
  for (let hour = 1; hour <= 21; hour += 1) {
    history = buildEventHistory(history, payload(hour * 60, Array.from({ length: 240 }, (_, i) => event(hour * 60, hour * 1000 + i))));
  }
  assert.equal(history.events.length, 5_000);
  assert.equal(history.events.at(-1).at, iso(60));
  assert.equal(history.coverageFrom, new Date(START + 60 * 60_000 + 1).toISOString());
});

test("the size cap never cuts into the run that alerts are about to read", () => {
  const before = run(null, 0, 5_010, "unavailable");
  const after = run(before, 20, 5_010, "available");
  const next = buildEventHistory(buildEventHistory(null, before), after, { previousPayload: before });
  assert.equal(next.events.length, 5_010);
  assert.equal(next.coverageFrom, iso(0));
  assert.equal(next.startedAt, before.generatedAt);
});

test("an interrupted collector restarts coverage and keeps what it had seen before", () => {
  const first = run(null, 0, 3, "unavailable");
  const second = run(first, 20, 3, "available");
  let history = buildEventHistory(buildEventHistory(null, first), second, { previousPayload: first });
  assert.equal(history.coverageFrom, iso(0));
  const resumed = run(second, 20 + 8 * 60, 3, "unavailable");
  assert.equal(resumed.eventTracking.completeSince, resumed.generatedAt);
  history = buildEventHistory(history, resumed, { previousPayload: second });
  assert.equal(history.coverageFrom, resumed.generatedAt);
  assert.equal(history.events.length, 6);
  // Later runs remember the interruption, in the snapshot and in the history.
  const later = run(resumed, 40 + 8 * 60, 3, "unavailable");
  assert.equal(later.eventTracking.completeSince, resumed.generatedAt);
  assert.equal(buildEventHistory(history, later, { previousPayload: resumed }).coverageFrom, resumed.generatedAt);
  // Eight silent days leave nothing that could be called a complete week.
  const week = buildEventHistory(history, run(later, 9 * 1440, 3, "unavailable"), { previousPayload: later });
  assert.equal(week.coverageFrom, iso(9 * 1440));
});

test("a damaged, corrupt or future history is rebuilt instead of quietly losing rows", () => {
  const current = payload(120, [event(100, 1)]);
  const good = { schemaVersion: 1, startedAt: iso(0), generatedAt: iso(100), coverageFrom: iso(0), events: [event(90, 2), event(80, 3)], renames: [] };
  assert.equal(buildEventHistory(good, current).events.length, 3);
  const damaged = { ...good, events: [event(90, 2), { ...event(80, 3), id: "broken" }] };
  for (const previous of [undefined, {}, damaged, { ...good, events: [event(80, 3), event(90, 2)] }, { ...good, generatedAt: iso(999) },
    { ...good, renames: [{ from: "a", to: "b", at: iso(101) }] }, { ...good, renames: [{ from: "a", to: "a", at: iso(50) }] }, { ...good, renames: [{ from: " ", to: "b", at: iso(50) }] }, { ...good, renames: undefined }]) {
    assert.deepEqual(buildEventHistory(previous, current).events.map((e) => e.productId), ["p:1"]);
  }
});

test("a new baseline does not inherit events, renames or coverage from the old one", () => {
  const old = { schemaVersion: 1, startedAt: iso(0), generatedAt: iso(100), coverageFrom: iso(0), events: [event(90, 2)], renames: [{ from: "a", to: "b", at: iso(50) }] };
  const fresh = run(null, 120, 3, "available");
  const next = buildEventHistory(old, fresh);
  assert.deepEqual([next.startedAt, next.coverageFrom, next.events, next.renames], [iso(120), iso(120), [], []]);
});

test("items that are not plans never come back through the history", () => {
  const fee = { ...event(50, 1), name: "IP Replacement" };
  const bareMetal = { ...event(40, 4), providerId: "gomami", provider: "Gomami", name: "HKG.Forge.1" };
  const old = { schemaVersion: 1, startedAt: iso(0), generatedAt: iso(100), coverageFrom: iso(0), events: [event(90, 2), fee, bareMetal], renames: [] };
  assert.deepEqual(buildEventHistory(old, payload(110, [])).events.map((e) => e.name), ["Plan 2"]);
});

test("a renumbered plan is reported as the same plan", () => {
  const first = run(null, 0, 2, "unavailable");
  const products = first.products.map((p) => ({ ...p, id: `new:${p.id}`, fetchedAt: iso(20), status: "available" }));
  const current = { schemaVersion: 1, generatedAt: iso(20), products };
  const second = { ...current, ...trackEvents(first, current) };
  const history = buildEventHistory(buildEventHistory(null, first), second, { previousPayload: first });
  assert.deepEqual(history.renames, [
    { from: "p:0", to: "new:p:0", at: iso(20) },
    { from: "p:1", to: "new:p:1", at: iso(20) }
  ]);
  assert.deepEqual(second.events.map((e) => e.productId), ["new:p:0", "new:p:1"]);
  const published = buildEventHistory(null, { ...second, publishedAt: iso(24) }, { previousPayload: first });
  assert.equal(published.renames[0].publishedAt, iso(24));
  assert.equal(published.renames[0].at, iso(20));
});

test("publishing rolls v2/events.json forward and survives an unreadable copy", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "resnode-history-"));
  const product = (at, status) => ({
    id: "s:pid:1", sourceId: "s", providerId: "vendor", provider: "Vendor", category: "vps", adapter: "whmcs_pid",
    sourceUrl: "https://vendor.example/", fetchedAt: at, region: "美国", route: "BGP", name: "Plan 1",
    hardware: "1 vCPU / 1 GB RAM / 20 GB SSD", bandwidth: "1 Gbps / 1000 GB", price: "$9/month", priceValue: 9,
    currency: "USD", status, statusLabel: status, stockCount: null, orderUrl: "https://vendor.example/order/1",
    evidence: "test", evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-order", rank: 2 },
    riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
  });
  const build = (previous, at, status) => {
    const products = [product(at, status)];
    const counts = { total: 1, available: 0, unavailable: 0, unknown: 0, blocked: 0, error: 0, [status]: 1 };
    const current = { schemaVersion: 1, generatedAt: at, publishedAt: at, sourceCount: 1, summary: counts, products };
    return { ...current, ...trackEvents(previous, current) };
  };
  const read = () => JSON.parse(readFileSync(join(dataDir, "v2/events.json"), "utf8"));
  const warnings = [];
  const logger = { log() {}, warn: (message) => warnings.push(message) };
  try {
    const first = build(null, iso(0), "unavailable");
    await publishBatch({ fullPayload: first, dataDir, logger });
    assert.deepEqual(read().events, []);
    const second = build(first, iso(20), "available");
    await publishBatch({ fullPayload: second, dataDir, logger });
    assert.deepEqual(read().events.map((e) => e.type), ["restock"]);
    writeFileSync(join(dataDir, "v2/events.json"), "{broken");
    const third = build(second, iso(40), "unavailable");
    await publishBatch({ fullPayload: third, dataDir, logger });
    assert.deepEqual(read().events.map((e) => e.type), ["soldout", "restock"]);
    assert.ok(warnings.some((message) => /Rebuilding unreadable/.test(message)));
    assert.ok(existsSync(join(dataDir, "v2/latest.json")));
    assert.deepEqual(readdirSync(join(dataDir, "v2")).filter((name) => name.endsWith(".tmp")), []);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
