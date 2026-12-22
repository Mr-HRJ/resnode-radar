import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ref } from "vue";
import { formatSnapshotId, projectToCompact, savedKey } from "@resnode-radar/contracts";
import { foldEventTape } from "../src/utils/event-tape.js";
import { createRadarStore } from "../src/stores/radar-store.js";

const SAVED = "resnode-radar:saved:v1";
const SEEN = "resnode-radar:saved-seen:v1";
const now = Date.now();
const iso = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
const TRACKED_SINCE = iso(30 * 1440);
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

const plan = (id) => ({
  id, sourceId: "s", providerId: "bwh", provider: "搬瓦工(BWH)", category: "vps", adapter: "whmcs_pid",
  sourceUrl: "https://bwh81.net/", fetchedAt: iso(1), region: "美国", route: "BGP", name: `Plan ${id}`,
  hardware: "1 vCPU / 1 GB RAM", bandwidth: "1 Gbps", price: "$10/month", priceValue: 10, currency: "USD",
  status: "available", statusLabel: "在售", stockCount: null, orderUrl: "https://bwh81.net/cart.php?a=add&pid=1", evidence: "t",
  evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-order", rank: 2 },
  riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
});
const event = (productId, minutesAgo, extra = {}) => ({
  id: `${iso(minutesAgo)}|restock|${productId}`, type: "restock", at: iso(minutesAgo), productId, provider: "搬瓦工(BWH)",
  providerId: "bwh", name: `Plan ${productId}`, region: "美国", price: "$10/month", priceValue: 10, currency: "USD",
  stockCount: null, orderUrl: null, ...extra
});

// The snapshot's 300 rows reach back one hour.
function snapshot(generatedMinutesAgo = 1, tracking = {}, planId = "a") {
  const payload = {
    schemaVersion: 1, generatedAt: iso(generatedMinutesAgo), publishedAt: iso(generatedMinutesAgo), sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: TRACKED_SINCE, retentionDays: 7, limit: 300, completeSince: iso(60), ...tracking },
    exchangeRates: { base: "CNY", date: new Date(now).toISOString().slice(0, 10), rates: { CNY: 1, USD: 7, EUR: 7.6 } },
    events: Array.from({ length: 300 }, (_, i) => event(`gone-${i}`, generatedMinutesAgo + 1 + i * 0.1)),
    products: [plan(planId)]
  };
  const v1Sha256 = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const snapshotId = formatSnapshotId(payload.generatedAt, v1Sha256);
  const { snapshot: compact } = projectToCompact(payload, { v1Sha256, snapshotId, observationsByProduct: new Map() });
  const pointer = {
    schemaVersion: 2, dictVersion: 1, mode: "v2", snapshotId, v1Sha256, generatedAt: payload.generatedAt, publishedAt: payload.publishedAt,
    snapshotPath: `data/snapshots/${snapshotId}/snapshot.json`, auditDirPath: `data/snapshots/${snapshotId}/audit`
  };
  return { payload, compact, pointer, snapshotId };
}

const key = savedKey(plan("a"));
const week = (events) => ({ schemaVersion: 1, startedAt: TRACKED_SINCE, generatedAt: iso(1), coverageFrom: iso(7 * 1440), events });

describe("seven-day history in the store", () => {
  const stores = [];
  afterEach(() => stores.splice(0).forEach((store) => store.dispose()));

  function open({ storage = {}, history, current = snapshot(), url = "https://vpsld.com/" }) {
    const world = { current, history, requests: 0 };
    const localStorage = {
      getItem: (name) => storage[name] ?? null,
      setItem: (name, value) => { storage[name] = String(value); },
      removeItem: (name) => { delete storage[name]; }
    };
    const fetchImpl = async (input) => {
      const path = String(input);
      if (path.includes("data/v2/events.json")) {
        world.requests += 1;
        const body = await world.history();
        return body ? Response.json(body) : new Response("", { status: 502 });
      }
      if (path.includes(`${world.current.snapshotId}/snapshot.json`)) return Response.json(world.current.compact);
      if (path.includes("latest.json")) return Response.json(world.current.pointer);
      return new Response("", { status: 404 });
    };
    const listeners = new Map();
    const window = {
      localStorage, sessionStorage: localStorage, location: { href: url }, history: { replaceState() {}, pushState() {} },
      addEventListener: (type, listener) => listeners.set(type, listener), removeEventListener: (type) => listeners.delete(type)
    };
    const store = createRadarStore({ window, document: undefined, fetchImpl, statsEndpoint: "" });
    stores.push(store);
    // What the browser does in this tab when another tab writes to the shared storage.
    const heard = (name) => listeners.get("storage")({ key: name });
    return { store, world, storage, heard };
  }
  const saved = (seenMinutesAgo) => ({ [SAVED]: JSON.stringify([key]), [SEEN]: JSON.stringify({ [key]: now - seenMinutesAgo * 60_000 }) });

  it("follows confirmed catalogue renames for saved plans and folds their stock flips across both lists", async () => {
    const nextKey = savedKey(plan("b"));
    const changes = [10, 30, 50, 70, 90].map((minutes, i) =>
      event(i % 2 ? "a" : "b", minutes, { type: i % 2 ? "soldout" : "restock" })
    );
    const current = snapshot(1, {}, "b");
    current.compact.events = changes.slice(0, 3);
    const history = async () => ({
      ...week(changes),
      renames: changes.map(({ productId, at }) => ({ from: productId === "b" ? "a" : "b", to: productId, at })).reverse()
    });
    const { store, storage } = open({ storage: saved(120), history, current });
    await store.refreshSnapshot();
    await tick();
    expect(store.savedUpdates.value.get(nextKey)?.id).toBe(changes[0].id);
    expect([...store.state.savedKeys]).toEqual([nextKey]);
    expect(JSON.parse(storage[SAVED])).toEqual([nextKey]);
    expect(JSON.parse(storage[SEEN])).toEqual({ [nextKey]: Date.parse(iso(120)) });
    expect(store.recentEvents.value.map((e) => e.id)).toEqual(changes.map((e) => e.id));
    expect(foldEventTape(store.recentEvents.value)).toMatchObject([{ ev: { productId: "b" }, flips: 4 }]);
    store.setSavedDrawerOpen(true);
    store.setSavedDrawerOpen(false);
    expect(store.savedUpdates.value.size).toBe(0);
  });

  it("follows the first rename after the visitor saved a reissued id", async () => {
    const current = snapshot(1, {}, "b");
    current.compact.events = [event("b", 5), event("a", 25)];
    const history = async () => ({
      ...week([]), renames: [
        { from: "a", to: "b", at: iso(45) },
        { from: "b", to: "a", at: iso(25) },
        { from: "a", to: "b", at: iso(5) }
      ]
    });
    const { store } = open({ storage: saved(20), current, history });
    await store.refreshSnapshot();
    await tick();
    expect(store.savedUpdates.value.get(savedKey(plan("b")))?.id).toBe(current.compact.events[0].id);
  });

  it("keeps the unseen restock through A → B → A when the last rename has no event", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const current = snapshot();
    current.compact.events = [event("b", 21)];
    const history = { ...week([]), renames: [
      { from: "a", to: "b", at: iso(21) },
      { from: "b", to: "a", at: iso(1) }
    ] };
    const { store, world, storage } = open({ storage: saved(41), current, history: async () => { await gate; return null; } });
    await store.refreshSnapshot();
    store.setSavedDrawerOpen(true);
    store.setSavedDrawerOpen(false);
    expect(JSON.parse(storage[SEEN])[key]).toBe(Date.parse(iso(41)));
    expect(world.requests).toBe(1);
    release();
    await tick();
    store.setSavedDrawerOpen(true);
    store.setSavedDrawerOpen(false);
    expect(JSON.parse(storage[SEEN])[key]).toBe(Date.parse(iso(41)));
    world.history = async () => history;
    await store.refreshSnapshot({ force: true });
    await tick();
    expect(store.savedUpdates.value.get(key)?.id).toBe(current.compact.events[0].id);
    expect([...store.state.savedKeys]).toEqual([key]);
    store.setSavedDrawerOpen(true);
    store.setSavedDrawerOpen(false);
    expect(JSON.parse(storage[SEEN])[key]).toBe(Date.parse(iso(1)));
  });

  it("checks a missing favourite even inside snapshot coverage without restoring a removal from another tab", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const current = snapshot(1, {}, "b");
    current.compact.events = [event("b", 5)];
    const storage = saved(20);
    const { store, world } = open({ storage, current, history: async () => {
      await gate;
      return { ...week([]), renames: [{ from: "a", to: "b", at: iso(5) }] };
    } });
    await store.refreshSnapshot();
    storage[SAVED] = JSON.stringify(["other-tab-plan"]);
    storage[SEEN] = JSON.stringify({ "other-tab-plan": 123 });
    release();
    await tick();
    expect(world.requests).toBe(1);
    expect(store.savedUpdates.value.has(savedKey(plan("b")))).toBe(true);
    expect(JSON.parse(storage[SAVED])).toEqual(["other-tab-plan"]);
    expect(JSON.parse(storage[SEEN])).toEqual({ "other-tab-plan": 123 });
  });

  it("does not link a reused id after a rename or replay a future rename over an older snapshot", async () => {
    const current = snapshot(5, {}, "b");
    current.compact.events = [event("a", 10), event("b", 20), event("a", 30)];
    const history = async () => ({
      ...week([]),
      renames: [{ from: "a", to: "b", at: iso(20) }, { from: "b", to: "c", at: iso(1) }]
    });
    const { store } = open({ current, history, url: "https://vpsld.com/?view=radar" });
    await store.refreshSnapshot();
    await tick();
    expect(store.recentEvents.value.map((e) => e.productId)).toEqual(["a", "b", "b"]);
  });

  it("does not mark a change as read while the history that holds it is still loading", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { store, storage } = open({ storage: saved(300), history: async () => { await gate; return week([event("a", 240)]); } });
    await store.refreshSnapshot();
    store.setSavedDrawerOpen(true);
    expect(store.savedUpdates.value.size).toBe(0);
    store.setSavedDrawerOpen(false);
    release();
    await tick();
    expect(store.savedUpdates.value.has(key)).toBe(true);
    // Once it has been on screen it is read.
    store.setSavedDrawerOpen(true);
    store.setSavedDrawerOpen(false);
    expect(store.savedUpdates.value.size).toBe(0);
    expect(JSON.parse(storage[SEEN])[key]).toBe(Date.parse(iso(1)));
  });

  it("keeps the change unread when the history cannot be loaded at all", async () => {
    const { store, world } = open({ storage: saved(300), history: async () => null });
    await store.refreshSnapshot();
    await tick();
    store.setSavedDrawerOpen(true);
    store.setSavedDrawerOpen(false);
    world.history = async () => week([event("a", 240)]);
    await store.refreshSnapshot({ force: true });
    await tick();
    expect(store.savedUpdates.value.has(key)).toBe(true);
  });

  it("never moves a read mark backwards, whichever tab writes last", async () => {
    const storage = saved(50);
    const { store: older } = open({ storage, history: async () => null, current: snapshot(40) });
    await older.refreshSnapshot();
    storage[SEEN] = JSON.stringify({ [key]: now - 2 * 60_000 });
    older.setSavedDrawerOpen(true);
    older.setSavedDrawerOpen(false);
    expect(JSON.parse(storage[SEEN])[key]).toBe(now - 2 * 60_000);
    // Unsaving forgets the mark, so saving again starts fresh.
    older.toggleSave(key);
    expect(JSON.parse(storage[SEEN])).toEqual({});
  });

  it("does not mark a plan as read while it is missing from the snapshot", async () => {
    const { store, world, storage } = open({ storage: saved(300), history: async () => week([event("a", 240)]), current: snapshot(2, {}, "other") });
    await store.refreshSnapshot();
    await tick();
    store.setSavedDrawerOpen(true);
    store.setSavedDrawerOpen(false);
    expect(JSON.parse(storage[SEEN])[key]).toBe(now - 300 * 60_000);
    world.current = snapshot(1);
    await store.refreshSnapshot({ force: true });
    await tick();
    expect(store.savedUpdates.value.has(key)).toBe(true);
  });

  it("never brings back the read mark of a plan that another tab unsaved", async () => {
    const storage = saved(300);
    const { store: stale } = open({ storage, history: async () => null });
    await stale.refreshSnapshot();
    const { store: active } = open({ storage, history: async () => null });
    await active.refreshSnapshot();
    active.toggleSave(key);
    expect(JSON.parse(storage[SEEN])).toEqual({});
    // The other tab has not noticed yet, and refreshes and closes its drawer.
    await stale.refreshSnapshot({ force: true });
    stale.setSavedDrawerOpen(true);
    stale.setSavedDrawerOpen(false);
    expect(JSON.parse(storage[SEEN])).toEqual({});
    // Saved again, it starts from today and not from the forgotten mark.
    active.toggleSave(key);
    expect(JSON.parse(storage[SEEN])[key]).toBe(Date.parse(iso(1)));
  });

  it("keeps the marks of plans that only another tab knows about", async () => {
    const storage = saved(300);
    const { store } = open({ storage, history: async () => null });
    await store.refreshSnapshot();
    storage[SAVED] = JSON.stringify([key, "other-tab-plan"]);
    storage[SEEN] = JSON.stringify({ [key]: now - 300 * 60_000, "other-tab-plan": 123 });
    store.setSavedDrawerOpen(true);
    store.setSavedDrawerOpen(false);
    expect(JSON.parse(storage[SEEN])["other-tab-plan"]).toBe(123);
  });

  it("repairs a read mark that another tab overwrote with an older one", async () => {
    const { store, storage, heard } = open({ storage: saved(5), history: async () => null });
    store.startLifecycle();
    await store.refreshSnapshot();
    storage[SEEN] = JSON.stringify({ [key]: now - 90 * 60_000 });
    heard(SEEN);
    expect(JSON.parse(storage[SEEN])[key]).toBe(now - 5 * 60_000);
  });

  it("does not mix in a stored week from another timeline after a rollback", async () => {
    const { store, world } = open({ history: async () => week([event("a", 240)]), url: "https://vpsld.com/?view=radar" });
    await store.refreshSnapshot();
    await tick();
    expect(store.recentEvents.value.some((e) => e.productId === "a")).toBe(true);
    world.current = snapshot(0.5, { startedAt: iso(90), completeSince: iso(90) });
    world.history = async () => null;
    await store.refreshSnapshot({ force: true });
    await tick();
    expect(store.recentEvents.value.some((e) => e.productId === "a")).toBe(false);
    expect(store.eventCoverageFrom.value).toBe(Date.parse(iso(90)));
  });

  it("downloads the week once for someone who has not looked for longer than a week", async () => {
    const { store, world } = open({ storage: saved(10 * 1440), history: async () => week([]) });
    await store.refreshSnapshot();
    await tick();
    expect(world.requests).toBe(1);
    await store.refreshSnapshot({ force: true });
    await tick();
    expect(world.requests).toBe(1);
  });

  it("asks for a week that is itself incomplete only once per snapshot", async () => {
    const { store, world } = open({ storage: saved(10 * 1440), history: async () => ({ ...week([]), coverageFrom: iso(3 * 1440) }) });
    await store.refreshSnapshot();
    await tick();
    await store.refreshSnapshot({ force: true });
    await tick();
    expect(world.requests).toBe(1);
  });

  it("treats a snapshot with an unusable date as unknown coverage", async () => {
    for (const completeSince of ["unknown", "2026-12-01"]) {
      const { store, world } = open({ history: async () => null });
      world.current.compact.eventTracking.completeSince = completeSince;
      await store.refreshSnapshot();
      // The strict reader refuses such a snapshot outright.
      expect(store.state.loadState).toBe("error");
      expect(store.eventCoverageFrom.value).toBe(null);
    }
  });

  it("retries on re-entry even when a saved plan is waiting for the same week", async () => {
    const { store, world } = open({ storage: saved(300), history: async () => null, url: "https://vpsld.com/?view=radar" });
    await store.refreshSnapshot();
    await tick();
    const before = world.requests;
    store.setView("terminal");
    await tick();
    expect(world.requests).toBe(before);
    store.setView("radar");
    await tick();
    expect(world.requests).toBe(before + 1);
  });

  it("lets the snapshot decide where it is complete and drops non-plans from older rows", async () => {
    const rows = [event("dropped-on-purpose", 30), event("a", 240), event("fee", 250, { name: "IP Replacement" }), event("metal", 255, { name: "HKG.Forge.1", providerId: "gomami" })];
    const { store } = open({ history: async () => week(rows), url: "https://vpsld.com/?view=radar" });
    await store.refreshSnapshot();
    await tick();
    const ids = store.recentEvents.value.map((e) => e.productId);
    expect(ids).toContain("a");
    expect(ids).not.toContain("dropped-on-purpose");
    expect(ids).not.toContain("fee");
    expect(ids).not.toContain("metal");
    expect(store.eventCoverageFrom.value).toBeLessThanOrEqual(now - 7 * 86_400_000 + 5_000);
  });

  it("ignores a stored week with a damaged row", async () => {
    const { store } = open({ history: async () => week([event("a", 240), { id: 1 }]), url: "https://vpsld.com/?view=radar" });
    await store.refreshSnapshot();
    await tick();
    expect(store.eventCoverageFrom.value).toBe(Date.parse(iso(60)));
  });

  it("retries after a failure when the view is reopened or refreshed", async () => {
    const { store, world } = open({ history: async () => null, url: "https://vpsld.com/?view=radar" });
    await store.refreshSnapshot();
    await tick();
    expect(world.requests).toBe(1);
    store.setView("terminal");
    await tick();
    store.setView("radar");
    await tick();
    expect(world.requests).toBe(2);
    world.history = async () => week([event("a", 240)]);
    await store.refreshSnapshot({ force: true });
    await tick();
    expect(store.recentEvents.value.some((e) => e.productId === "a")).toBe(true);
    // A joined-up week is not downloaded again for the same or the next snapshot.
    const settled = world.requests;
    await store.refreshSnapshot({ force: true });
    await tick();
    expect(world.requests).toBe(settled);
  });

  it("drops a late answer that belongs to a snapshot no longer on screen", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { store, world } = open({ history: async () => { await gate; return week([event("a", 240)]); }, url: "https://vpsld.com/?view=radar" });
    await store.refreshSnapshot();
    world.current = snapshot(0.5);
    world.history = async () => null;
    await store.refreshSnapshot({ force: true });
    release();
    await tick();
    expect(store.recentEvents.value.some((e) => e.productId === "a")).toBe(false);
  });

  it("keeps the page of a shared link until the history has settled", async () => {
    const { store } = open({ history: async () => null, url: "https://vpsld.com/?view=radar&radarPage=3" });
    const filters = ref(store.state.radar);
    const pending = ref(true);
    await store.refreshSnapshot();
    const { paging } = store.useResultPage(ref(Array.from({ length: 10 })), filters, pending);
    await tick();
    expect(paging.value.page).toBe(1);
    expect(filters.value.page).toBe(3);
    pending.value = false;
    await tick();
    expect(filters.value.page).toBe(1);
  });
});
