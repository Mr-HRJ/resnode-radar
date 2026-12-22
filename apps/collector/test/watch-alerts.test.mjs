import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { telegramWatchUrl, watchCode } from "@resnode-radar/contracts";
import { clearTelegramInventoryCache, handleTelegramUpdate } from "@resnode-radar/server";
import { MAX_WATCHES_PER_CHAT, TelegramWatchStore, resolveWatchDbPath } from "@resnode-radar/server/tg-watch-store";
import { deliverWatchAlerts, readRoundEvents } from "../src/index.js";

const NOW = Date.parse("2026-12-20T10:00:00.000Z");
const at = (minutes) => new Date(NOW + minutes * 60_000).toISOString();

function plan(n, status = "unavailable", extra = {}) {
  return {
    id: `bwh:pid:${n}`, sourceId: "bwh", providerId: "bwh", provider: "搬瓦工(BWH)", category: "vps", adapter: "whmcs_pid",
    sourceUrl: "https://bwh81.net/", fetchedAt: at(0), region: "美国", route: "CN2 GIA", name: `Tiny ${n}`,
    hardware: "1 vCPU / 1 GB RAM / 20 GB SSD", bandwidth: "1 Gbps / 1000 GB", price: "$49.99/year", priceValue: 49.99,
    currency: "USD", status, statusLabel: status, stockCount: null, orderUrl: `https://bwh81.net/cart.php?a=add&pid=${n}`,
    evidence: "t", evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-order", rank: 2 }, riskTags: [], ...extra
  };
}

function event(n, minutes, type = "restock", extra = {}) {
  return {
    id: `${at(minutes)}|${type}|bwh:pid:${n}`, type, at: at(minutes), productId: `bwh:pid:${n}`, provider: "搬瓦工(BWH)",
    providerId: "bwh", name: `Tiny ${n}`, region: "美国", price: "$49.99/year", priceValue: 49.99, currency: "USD",
    stockCount: null, orderUrl: `https://bwh81.net/cart.php?a=add&pid=${n}`, ...extra
  };
}

function telegram(respond = () => ({ status: 200, body: { ok: true } })) {
  const sent = [];
  const fetchImpl = async (url, init) => {
    const message = JSON.parse(init.body);
    sent.push(message);
    const { status, body } = respond(message);
    return new Response(body === null ? "<html>Gateway Timeout</html>" : JSON.stringify(body), { status });
  };
  return { sent, fetchImpl };
}

const quiet = { log() {}, error() {} };

// A private chat talking to the bot, with an inventory file behind it.
function botChat(dir, products, { chatId = 7, store = new TelegramWatchStore(":memory:"), now = () => NOW } = {}) {
  writeFileSync(join(dir, "products.json"), JSON.stringify({ schemaVersion: 1, generatedAt: at(0), events: [], products }));
  clearTelegramInventoryCache();
  let updateId = 100;
  const send = async (update) =>
    (await handleTelegramUpdate(update, {
      productsJsonPath: join(dir, "products.json"), latestJsonPath: join(dir, "none.json"), dataRoot: dir,
      getWatchStore: () => store, now, botToken: ""
    })).text;
  const say = (text, { id = (updateId += 1), chat = { id: chatId, type: "private" } } = {}) =>
    send({ update_id: id, message: { chat, text } });
  return { store, say, send };
}

const withDir = async (work) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-watch-"));
  try {
    await work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("a private chat can find, subscribe to, list and drop single plans; groups cannot", () => withDir(async (dir) => {
  const { store, say } = botChat(dir, [plan(1), plan(2, "available"), plan(3, "blocked", { diagnostic: true })]);
  const found = await say("/watch bwh");
  // Sold-out plans come first: those are the ones people wait for.
  assert.ok(found.indexOf("Tiny 1") < found.indexOf("Tiny 2"));
  assert.ok(!found.includes("Tiny 3"));
  const code = watchCode("bwh:pid:1");
  assert.ok(found.includes(`/w_${code}`));

  assert.match(await say(`/w_${code}`), /订阅成功/);
  assert.match(await say(`/start w_${code}`), /已经订阅过/);
  assert.match(await say("/watching"), new RegExp(`Tiny 1[\\s\\S]*/u_${code}`));
  assert.match(await say(`/w_${code}`, { chat: { id: -5, type: "supergroup" } }), /只在私聊中使用/);
  assert.deepEqual(store.list(-5), []);
  assert.match(await say(`/u_${code}`), /已取消/);
  assert.match(await say("/watching"), /还没有订阅/);
  // A plain /start still shows the help text.
  assert.match(await say("/start"), /可用指令/);

  for (let i = 0; i < MAX_WATCHES_PER_CHAT; i += 1) store.add(7, `x:${i}`, `x${i}`, NOW);
  assert.match(await say("/watching"), /可能已下架或更换编号/);
  assert.match(await say(`/w_${code}`), /最多订阅/);
  assert.match(await say("/unwatch all"), /已取消全部订阅（20 款）/);
}));

test("watch search and deep links exclude items that cannot generate VPS events", () => withDir(async (dir) => {
  const bare = plan(1, "available", { providerId: "vmrack", provider: "VMRack", name: "bms.large" });
  const fee = plan(2, "unavailable", { name: "IP Replacement", hardware: null });
  const { store, say } = botChat(dir, [bare, fee, plan(3)]);
  try {
    for (const record of [bare, fee]) {
      assert.match(await say(`/watch ${record.name}`), /没有找到匹配/);
      assert.match(await say(`/start w_${watchCode(record.id)}`), /已不在当前目录/);
    }
    assert.deepEqual(store.list(7), []);
    assert.match(await say("/watch Tiny 3"), /订阅成功/);
  } finally {
    store.close();
  }
}));

test("watch commands check a changed inventory inside the query cache window", () => withDir(async (dir) => {
  const { store, say } = botChat(dir, [plan(1), plan(2)]);
  try {
    assert.match(await say("/watch bwh"), /Tiny 1/);
    const replacement = plan(31, "available");
    writeFileSync(join(dir, "products.json"), JSON.stringify({
      schemaVersion: 1, generatedAt: at(0), events: [], products: [replacement]
    }));
    assert.match(await say(`/w_${watchCode(plan(1).id)}`), /已不在当前目录/);
    assert.match(await say(`/start w_${watchCode(replacement.id)}`), /订阅成功/);
    assert.deepEqual(store.list(7).map((row) => row.productId), [replacement.id]);
  } finally {
    store.close();
  }
}));

test("watch commands reject temporary Reader plans and positional IDs without blocking the official listing", () => withDir(async (dir) => {
  const reader = plan(1, "available", {
    id: "aaitr-reader-osaka-1", name: "ReaderBasic", adapter: "aaitr_store", raw: { strategy: "reader_snapshot" }
  });
  const snapshot = plan(2, "unknown", { name: "MirrorOnly", evidenceLevel: { value: "snapshot", label: "第三方快照" } });
  const card = plan(4, "unavailable", { id: "bwh-idx-4", name: "CardOnly" });
  const { store, say } = botChat(dir, [reader, snapshot, card, plan(3)]);
  try {
    for (const record of [reader, snapshot, card]) {
      assert.match(await say(`/watch ${record.name}`), /没有找到匹配/);
      assert.match(await say(`/start w_${watchCode(record.id)}`), /已不在当前目录/);
    }
    assert.deepEqual(store.list(7), []);
    assert.match(await say("/watch Tiny 3"), /订阅成功/);
  } finally {
    store.close();
  }
}));

test("a watch belongs to the catalogue actually loaded, even after the next publishedAt", () => withDir(async (dir) => {
  const { store, say } = botChat(dir, [plan(1)], { now: () => Date.parse(at(25)) });
  try {
    assert.match(await say(`/w_${watchCode(plan(1).id)}`), /订阅成功/);
    const change = { from: plan(1).id, to: plan(8).id, at: at(20), publishedAt: at(24) };
    store.applyRenames([change]);
    store.applyRenames([change]);
    assert.deepEqual(store.list(7).map((row) => row.productId), [plan(8).id]);
    store.enqueue([event(8, 20)]);
    assert.deepEqual(store.waitingChats(), []);
    store.enqueue([event(8, 40)]);
    assert.deepEqual(store.waitingChats(), ["7"]);
  } finally {
    store.close();
  }
}));

test("a queued alert cannot be sent as a different product after a catalogue reshuffle", () => withDir(async (dir) => {
  const { sent, run, read, follow } = rounds(dir);
  follow(1, 1);
  read((store) => {
    store.add(2, "bwh-idx-2", "Tiny 2", Date.parse(at(-60)));
    store.enqueue([event(1, -5), event(2, -5, "restock", { productId: "bwh-idx-2" })]);
  });
  await run({
    products: [plan(1, "available", { name: "New offer" }), plan(2, "available", { id: "bwh-idx-2", name: "Other offer" })],
    events: []
  });
  assert.deepEqual(sent, []);
}));

test("watch replies recheck freshness on cached results and plan verification times", () => withDir(async (dir) => {
  let clock = NOW;
  const old = { verification: { state: "verified", verifiedAt: at(-31), priceKind: "observed" } };
  const { store, say } = botChat(dir, [plan(1, "available"), plan(2), plan(3, "available", old)], { now: () => clock });
  try {
    const fresh = await say("/watch bwh");
    assert.match(fresh, /Tiny 1\n🟢 当前有货/);
    assert.match(fresh, /Tiny 2\n🔴 当前售罄/);
    assert.match(fresh, /Tiny 3\n🟡 库存待核验/);
    clock += 30 * 60_000;
    assert.match(await say("/watch bwh"), /当前有货/);
    clock += 1;
    assert.doesNotMatch(await say("/watch bwh"), /当前有货|当前售罄/);
    const added = await say(`/start w_${watchCode("bwh:pid:1")}`);
    assert.match(added, /订阅成功[\s\S]*库存待核验/);
    assert.doesNotMatch(added, /当前有货/);
  } finally {
    store.close();
  }
}));

test("late, repeated and edited commands never overturn a newer choice", () => withDir(async (dir) => {
  const { store, say, send } = botChat(dir, [plan(1), plan(2)]);
  const one = `/w_${watchCode("bwh:pid:1")}`;
  const two = `/w_${watchCode("bwh:pid:2")}`;
  // Both arrive together; the first has to load the inventory, the second does not.
  await Promise.all([say(one, { id: 10 }), say("/unwatch all", { id: 11 })]);
  assert.deepEqual(store.list(7), []);
  // Telegram repeats the subscribe, then the clear after a newer subscription.
  assert.match(await say(one, { id: 10 }), /已处理过/);
  assert.deepEqual(store.list(7), []);
  await say(two, { id: 12 });
  assert.match(await say("/unwatch all", { id: 11 }), /已处理过/);
  assert.equal(store.list(7).length, 1);
  // Commands about different plans do not outrank each other, in either order of arrival.
  store.removeChat(7);
  await say(one, { id: 20 });
  await say(two, { id: 22 });
  await say(`/u_${watchCode("bwh:pid:1")}`, { id: 21 });
  assert.deepEqual(store.list(7).map((watch) => watch.productId), ["bwh:pid:2"]);
  // An unsubscribe that arrives before its subscribe still wins.
  await say(`/u_${watchCode("bwh:pid:1")}`, { id: 31 });
  await say(one, { id: 30 });
  assert.deepEqual(store.list(7).map((watch) => watch.productId), ["bwh:pid:2"]);
  // A late clear removes only what was there when it was sent.
  await say(one, { id: 41 });
  // It says what stayed instead of claiming everything is gone.
  const partial = await say("/unwatch all", { id: 40 });
  assert.match(partial, /已取消 1 款。这条指令之后新订阅的 1 款保留[\s\S]*Tiny 1/);
  assert.doesNotMatch(partial, /全部订阅（/);
  assert.deepEqual(store.list(7).map((watch) => watch.productId), ["bwh:pid:1"]);
  store.removeChat(7);
  await say(two, { id: 50 });
  // Two subscribes swapped in transit are both wanted.
  await say(one, { id: 9_000 });
  assert.equal(store.list(7).length, 2);
  await send({ update_id: 9_001, edited_message: { chat: { id: 7, type: "private" }, text: "/unwatch all" } });
  assert.equal(store.list(7).length, 2);
}));

function rounds(dir, respond) {
  const dbPath = join(dir, "state/tg-watches.sqlite");
  const { sent, fetchImpl } = telegram(respond);
  const run = (payload, minutes = 0, options = {}) =>
    deliverWatchAlerts(payload, {
      dbPath, botToken: "t", siteOrigin: "https://vpsld.com", fetchImpl, logger: quiet,
      clock: () => NOW + minutes * 60_000, ...options
    });
  const follow = (chat, n, minutes = -60) => {
    const store = new TelegramWatchStore(dbPath);
    store.add(chat, `bwh:pid:${n}`, `Tiny ${n}`, NOW + minutes * 60_000);
    store.close();
  };
  const read = (work) => {
    const store = new TelegramWatchStore(dbPath);
    try {
      return work(store);
    } finally {
      store.close();
    }
  };
  return { sent, run, follow, read, chats: () => sent.splice(0).map((message) => message.chat_id) };
}

test("alerts reach only the people who asked, once, and only while the plan can still be bought", () => withDir(async (dir) => {
  const { sent, run, follow, chats } = rounds(dir);
  // Nobody ever subscribed: no database appears and nothing is sent.
  assert.equal((await run({ products: [plan(1, "available")], events: [event(1, -5)] })).sent, 0);

  follow(1, 1); follow(1, 2); follow(2, 9); follow(3, 1, 0);
  const cheaper = { priceValue: 40, price: "$40/year" };
  const payload = {
    products: [plan(1, "available"), plan(2, "available", cheaper), plan(4, "available"), plan(9)],
    events: [
      event(1, -5), event(4, -5), event(9, -5),
      event(2, -5, "price", { ...cheaper, previousPriceValue: 49.99, previousPrice: "$49.99/year" })
    ]
  };
  assert.equal((await run(payload)).sent, 1);
  // Both changes for chat 1 arrive together; chat 2's plan sold out again; chat 3 subscribed after the restock.
  assert.match(sent[0].text, /补货[\s\S]*Tiny 1[\s\S]*降价[\s\S]*Tiny 2/);
  assert.match(sent[0].text, /https:\/\/vpsld\.com\/go\/bwh/);
  assert.deepEqual(chats(), ["1"]);
  assert.equal((await run(payload)).sent, 0);

  // A plan that flips again within the hour waits; it is announced afterwards if still in stock.
  const again = { ...payload, events: [event(1, 20)] };
  await run(again, 21);
  assert.deepEqual(chats(), ["3"]);
  await run(again, 59);
  assert.deepEqual(chats(), []);
  await run(again, 61);
  assert.deepEqual(chats(), ["1"]);
}));

test("every plan that changed is named, however many there are", () => withDir(async (dir) => {
  const { sent, run, follow } = rounds(dir);
  const all = Array.from({ length: MAX_WATCHES_PER_CHAT }, (_, n) => n);
  all.forEach((n) => follow(1, n));
  await run({ products: all.map((n) => plan(n, "available")), events: all.map((n) => event(n, -5)) });
  assert.equal(new Set(sent[0].text.match(/Tiny \d+/g)).size, MAX_WATCHES_PER_CHAT);

  // Very long names do not all fit: the remainder comes next round instead of being written off.
  const long = "长".repeat(200);
  const other = rounds(join(dir, "long"));
  all.forEach((n) => other.follow(1, n));
  const payload = {
    products: all.map((n) => plan(n, "available", { name: `${n} ${long}`, provider: long })),
    events: all.map((n) => event(n, -5, "restock", { name: `${n} ${long}`, provider: long }))
  };
  let named = 0;
  for (let round = 0; round < 4; round += 1) await other.run(payload, round);
  for (const { text } of other.sent) {
    assert.ok(text.replace(/<[^>]+>/g, "").length <= 4_096);
    named += text.match(/取消：/g).length;
  }
  assert.equal(named, MAX_WATCHES_PER_CHAT);
}));

test("an alert describes the offer as it is now, or is not sent", () => withDir(async (dir) => {
  const drop = event(1, -5, "price", { priceValue: 80, price: "$80/year", previousPriceValue: 100, previousPrice: "$100/year" });
  const offers = [
    ["price moved on", plan(1, "available", { priceValue: 90, price: "$90/year" }), drop, 0],
    ["same amount, other cycle", plan(1, "available", { priceValue: 80, price: "$80/month" }), drop, 0],
    ["stock not readable", plan(1, "unknown", { priceValue: null, price: null }), drop, 0],
    ["sold out again", plan(1, "unavailable"), event(1, -5), 0],
    ["still true", plan(1, "available", { priceValue: 80, price: "$80/year" }), drop, 1]
  ];
  for (const [index, [label, product, change, expected]] of offers.entries()) {
    const { sent, run, follow } = rounds(join(dir, String(index)));
    follow(1, 1);
    await run({ products: [product], events: [change] });
    assert.equal(sent.length, expected, label);
  }
  // A restock announced later shows today's price, not the one from the event.
  const { sent, run, follow } = rounds(join(dir, "restock"));
  follow(1, 1);
  await run({ products: [plan(1, "available", { priceValue: 60, price: "$60/year" })], events: [event(1, -5)] });
  assert.match(sent[0].text, /\$60/);
  assert.doesNotMatch(sent[0].text, /49\.99/);
}));

test("a refused alert is kept even after the snapshot has forgotten the event", () => withDir(async (dir) => {
  let healthy = false;
  const { run, follow, chats } = rounds(dir, () => (healthy ? { status: 200, body: { ok: true } } : { status: 500, body: { ok: false } }));
  follow(1, 1);
  const products = [plan(1, "available")];
  assert.equal((await run({ products, events: [event(1, -5)] })).failed, 1);
  chats();
  healthy = true;
  assert.equal((await run({ products, events: [] }, 20)).sent, 1);
  assert.equal((await run({ products, events: [event(1, -5)] }, 40)).sent, 0);
  // Older than two hours is no longer news.
  follow(2, 1);
  healthy = false;
  await run({ products, events: [event(1, 50)] }, 51);
  healthy = true;
  chats();
  assert.equal((await run({ products, events: [] }, 200)).sent, 0);
}));

test("an unreadable round neither ends an alert nor resets its attempts", () => withDir(async (dir) => {
  const { sent, run, follow } = rounds(dir, () => { throw new TypeError("fetch failed"); });
  follow(1, 1);
  const offer = { priceValue: 80, price: "$80/year" };
  const events = [event(1, -5, "price", { ...offer, previousPriceValue: 100, previousPrice: "$100/year" })];
  const seen = (status, extra = offer) => ({ products: [plan(1, status, extra)], events });
  await run(seen("available"), 0);
  await run(seen("unknown", { priceValue: null, price: null }), 20);
  await run(seen("available"), 40);
  await run(seen("available"), 60);
  assert.equal(sent.length, 2);
}));

test("a queued reminder waits for direct evidence before announcing a restock", () => withDir(async (dir) => {
  const { sent, run, follow } = rounds(dir);
  follow(1, 1);
  const snapshot = plan(1, "available", { raw: { strategy: "reader_snapshot" }, evidenceLevel: { value: "snapshot" } });
  await run({ products: [snapshot], events: [event(1, -5)] });
  assert.equal(sent.length, 0);
  await run({ products: [plan(1, "available", { httpStatus: 403 })], events: [] }, 20);
  assert.equal(sent.length, 0);
  await run({ products: [plan(1, "available", { fetchedAt: at(40) })], events: [] }, 40);
  assert.equal(sent.length, 1);
}));

test("a price that is only quoted for reference is not announced as a price drop", () => withDir(async (dir) => {
  const offer = { priceValue: 80, price: "$80/year" };
  const drop = event(1, -5, "price", { ...offer, previousPriceValue: 100, previousPrice: "$100/year" });
  const { sent, run, follow } = rounds(dir);
  follow(1, 1);
  await run({ products: [plan(1, "available", { ...offer, raw: { referencePrice: true } })], events: [drop] });
  assert.equal(sent.length, 0);
  // It was waiting, not cancelled.
  await run({ products: [plan(1, "available", offer)], events: [] }, 20);
  assert.equal(sent.length, 1);
}));

test("an ended alert is not revived by the same event being listed again", () => withDir(async (dir) => {
  const { sent, run, follow } = rounds(dir);
  follow(1, 1);
  const events = [event(1, -5)];
  await run({ products: [plan(1, "unavailable")], events });
  await run({ products: [plan(1, "available")], events }, 20);
  assert.equal(sent.length, 0);
}));

test("a gateway error counts as an unknown outcome, Telegram's own refusal does not", () => withDir(async (dir) => {
  const gateway = rounds(join(dir, "gateway"), () => ({ status: 504, body: null }));
  const refusal = rounds(join(dir, "refusal"), () => ({ status: 500, body: { ok: false } }));
  for (const { run, follow } of [gateway, refusal]) {
    follow(1, 1);
    for (const minutes of [0, 20, 40, 60]) await run({ products: [plan(1, "available")], events: [event(1, -5)] }, minutes);
  }
  assert.equal(gateway.sent.length, 2);
  assert.equal(refusal.sent.length, 4);
}));

test("only Telegram itself can end someone's subscriptions, and only for a closed chat", () => withDir(async (dir) => {
  const answers = [
    ["gateway page", { status: 403, body: null }, 1],
    ["other refusal", { status: 403, body: { ok: false, description: "Forbidden: message thread is closed" } }, 1],
    ["blocked", { status: 403, body: { ok: false, description: "Forbidden: bot was blocked by the user" } }, 0]
  ];
  for (const [index, [label, answer, left]] of answers.entries()) {
    const { run, follow, read } = rounds(join(dir, String(index)), () => answer);
    follow(1, 1);
    await run({ products: [plan(1, "available")], events: [event(1, -5)] });
    assert.equal(read((store) => store.list(1).length), left, label);
    assert.equal(read((store) => store.db.prepare("SELECT COUNT(*) AS n FROM alerts").get().n), left, label);
  }
}));

test("a rate limit without Telegram's own answer pauses, and still counts as an attempt", () => withDir(async (dir) => {
  const { sent, run, follow } = rounds(dir, () => ({ status: 429, body: null }));
  follow(1, 1);
  const payload = { products: [plan(1, "available")], events: [event(1, -5)] };
  assert.equal((await run(payload)).pausedUntil, NOW + 60_000);
  for (const minutes of [20, 40, 60]) await run(payload, minutes);
  assert.equal(sent.length, 2);
}));

test("a known pause reaches the caller even when the queue cannot be maintained", () => withDir(async (dir) => {
  const { run, follow, read } = rounds(dir);
  follow(1, 1);
  read((store) => store.pauseUntil(NOW + 3600_000));
  const result = await run({ products: [], events: [] }, 0, { renames: [{ from: "a", to: Symbol("unwritable"), at: at(0) }] });
  assert.equal(result.pausedUntil, NOW + 3600_000);
}));

test("age, cooldown and budget are checked at the moment of sending", () => withDir(async (dir) => {
  const { follow, read } = rounds(dir);
  follow(1, 1, -180);
  read((store) => {
    const limits = { clock: () => NOW, maxAgeMs: 7200_000, repeatGapMs: 3600_000 };
    const old = event(1, -119);
    store.enqueue([old]);
    assert.equal(store.waitingAlerts(1, NOW).length, 1);
    // Chosen in time, but two hours old by the time the lock is held.
    assert.equal(store.claim(1, [old.id], { ...limits, clock: () => NOW + 61_000 }), false);
    assert.equal(store.claim(1, [old.id], { ...limits, clock: () => NOW + 59_000 }), true);
    store.markSent(1, [old.id], NOW - 30 * 60_000);
    store.enqueue([event(1, -20)]);
    assert.equal(store.claim(1, [event(1, -20).id], limits), false);
    store.dismiss(1, [old.id, event(1, -20).id]);
    store.db.exec("UPDATE alerts SET sent_ms = NULL");
    store.enqueue([event(1, -4), event(1, -3)]);
    assert.equal(store.claim(1, [event(1, -4).id], limits), true);
    // A second sender may not take another change of the same plan meanwhile.
    assert.equal(store.claim(1, [event(1, -3).id], limits), false);
  });
  // With almost no time left the alert goes back untouched instead of starting a request.
  const late = rounds(join(dir, "late"));
  late.follow(1, 1);
  let ticks = 0;
  await late.run({ products: [plan(1, "available")], events: [event(1, -5)] }, 0, {
    clock: () => NOW + ((ticks += 1) > 7 ? 19_500 : 0)
  });
  assert.equal(late.sent.length, 0);
  assert.deepEqual(late.read((store) => ({ ...store.db.prepare("SELECT state, attempts FROM alerts").get() })), { state: "queued", attempts: 0 });
}));

test("a lost answer is retried once and no more", () => withDir(async (dir) => {
  const { sent, run, follow } = rounds(dir, () => { throw new TypeError("fetch failed"); });
  follow(1, 1);
  const payload = { products: [plan(1, "available")], events: [event(1, -5)] };
  for (const minutes of [0, 20, 40, 60]) await run(payload, minutes);
  assert.equal(sent.length, 2);
}));

test("blocked chats are forgotten and a rate limit pauses the bot for as long as Telegram asks", () => withDir(async (dir) => {
  const { run, follow, read, chats } = rounds(dir, ({ chat_id }) =>
    chat_id === "1"
      ? { status: 403, body: { ok: false, description: "Forbidden: bot was blocked by the user" } }
      : { status: 429, body: { ok: false, parameters: { retry_after: 1800 } } });
  follow(1, 1); follow(2, 1); follow(3, 1);
  const payload = { products: [plan(1, "available")], events: [event(1, -5)] };
  const result = await run(payload);
  assert.equal(result.removedChats, 1);
  assert.equal(result.pausedUntil, NOW + 1800_000);
  assert.deepEqual(chats(), ["1", "2"]);
  assert.deepEqual(read((store) => store.list(1)), []);
  assert.equal((await run(payload, 20)).pausedUntil, NOW + 1800_000);
  assert.deepEqual(chats(), []);
  await run(payload, 31);
  assert.deepEqual(chats(), ["2"]);
}));

test("someone who unsubscribes while others are being served gets nothing", () => withDir(async (dir) => {
  let served = 0;
  const { run, follow, read, chats } = rounds(dir, ({ chat_id }) => {
    served += 1;
    if (served === 1) read((store) => store.removeChat(chat_id === "1" ? 2 : 1));
    return { status: 200, body: { ok: true } };
  });
  follow(1, 1); follow(2, 1);
  await run({ products: [plan(1, "available")], events: [event(1, -5)] });
  assert.equal(chats().length, 1);
}));

test("shutdown stops further sends and unsubscribing leaves no trace of past alerts", () => withDir(async (dir) => {
  const stop = new AbortController();
  const { run, follow, read, chats } = rounds(dir, () => { stop.abort(); return { status: 200, body: { ok: true } }; });
  follow(1, 1); follow(2, 1);
  await run({ products: [plan(1, "available")], events: [event(1, -5)] }, 0, { signal: stop.signal });
  const [first] = chats();
  read((store) => {
    store.remove(first, "bwh:pid:1");
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE chat_id = ?").get(first).n, 0);
  });
  // Old rows leave even when a round has nothing to send.
  await run({ products: [], events: [] }, 5 * 60);
  assert.equal(read((store) => store.db.prepare("SELECT COUNT(*) AS n FROM alerts").get().n), 0);
}));

test("subscriptions follow a renumbered plan, but not a new plan that reuses the old number", () => withDir(async (dir) => {
  const { run, follow, read, chats } = rounds(dir);
  follow(1, 1, -60);
  follow(2, 1, 5);
  const renames = [{ from: "bwh:pid:1", to: "bwh:pid:8", at: at(0) }];
  await run({ products: [plan(8, "available")], events: [event(8, 0)] }, 1, { renames });
  assert.deepEqual(chats(), ["1"]);
  assert.equal(read((store) => store.list(1)[0].productId), "bwh:pid:8");
  assert.equal(read((store) => store.list(2)[0].productId), "bwh:pid:1");
  // A clear sent before the subscription, but delivered after the plan was renumbered, spares it.
  read((store) => {
    store.subscribe(5, "bwh:pid:1", "Tiny 1", { updateId: 41, nowMs: NOW - 3600_000 });
    store.applyRenames(renames);
    assert.deepEqual(store.unsubscribeAll(5, { updateId: 40, nowMs: NOW }), { removed: 0, kept: 1 });
  });
  // Following the new id as well must not shorten the older subscription.
  const both = rounds(join(dir, "both"));
  both.follow(1, 1, -60);
  both.follow(1, 8, 1);
  await both.run({ products: [plan(8, "available")], events: [event(8, 0)] }, 2, { renames });
  assert.deepEqual(both.chats(), ["1"]);
  assert.equal(both.read((store) => store.list(1).length), 1);
}));

test("a cancellation on the new id wins even when the collector has not migrated watches yet", () => {
  const store = new TelegramWatchStore(":memory:");
  const from = "bwh:pid:1";
  const to = "bwh:pid:8";
  const renames = [{ from, to, at: at(0) }];
  try {
    store.subscribe(7, from, "Tiny", { updateId: 10, nowMs: Date.parse(at(-60)) });
    store.enqueue([event(1, -10)]);
    store.subscribe(7, to, "Tiny", { updateId: 11, nowMs: Date.parse(at(1)) });
    assert.equal(store.unsubscribe(7, watchCode(to), { updateId: 12, nowMs: Date.parse(at(2)) }).productId, to);
    store.applyRenames(renames);
    store.applyRenames(renames);
    assert.deepEqual(store.list(7), []);
    assert.deepEqual(store.waitingChats(), []);
    assert.equal(store.subscribe(7, to, "Tiny", { updateId: 11, nowMs: Date.parse(at(3)) }), "outdated");
    // A failed add at the limit is not a cancellation.
    store.subscribe(8, from, "Tiny", { updateId: 20, nowMs: Date.parse(at(-60)) });
    for (let i = 1; i < MAX_WATCHES_PER_CHAT; i++) store.add(8, `other:${i}`, "Other");
    assert.equal(store.subscribe(8, to, "Tiny", { updateId: 21, nowMs: Date.parse(at(1)) }), "full");
    store.applyRenames(renames);
    assert.ok(store.list(8).some((watch) => watch.productId === to));
  } finally {
    store.close();
  }
});

test("a watch made while collection is running follows the id visible until publication", () => {
  const store = new TelegramWatchStore(":memory:");
  try {
    store.add(1, "old", "Tiny", Date.parse(at(2)));
    store.add(2, "old", "New use", Date.parse(at(6)));
    store.applyRenames([{ from: "old", to: "new", at: at(0), publishedAt: at(4) }]);
    assert.equal(store.list(1)[0].productId, "new");
    assert.equal(store.list(2)[0].productId, "old");
  } finally {
    store.close();
  }
});

test("unsubscribing by an outdated code never claims a success it did not have", () => withDir(async (dir) => {
  const { store, say } = botChat(dir, [plan(8, "available")]);
  store.add(7, "bwh:pid:1", "Tiny 1", NOW);
  store.applyRenames([{ from: "bwh:pid:1", to: "bwh:pid:8", at: at(5) }]);
  const reply = await say(`/u_${watchCode("bwh:pid:1")}`);
  assert.match(reply, /没有找到这项订阅/);
  assert.ok(reply.includes(`/u_${watchCode("bwh:pid:8")}`));
  assert.equal(store.list(7).length, 1);
}));

test("each round reads the uncut list of changes when it belongs to the same publish", () => withDir(async (dir) => {
  const payload = { generatedAt: at(0), events: [event(1, 0)] };
  assert.deepEqual(readRoundEvents(dir, payload), { events: payload.events, renames: [] });
  mkdirSync(join(dir, "v2"));
  const history = { schemaVersion: 1, generatedAt: at(0), coverageFrom: at(-60), events: [event(1, 0), event(2, 0)], renames: [{ from: "a", to: "b", at: at(0) }] };
  const store = (value) => writeFileSync(join(dir, "v2/events.json"), JSON.stringify(value));
  store(history);
  assert.equal(readRoundEvents(dir, payload).events.length, 2);
  // A damaged file is not trusted for renames either.
  store({ ...history, renames: [{ from: "a", to: "b", at: at(60) }] });
  assert.deepEqual(readRoundEvents(dir, payload), { events: payload.events, renames: [] });
  store(history);
  assert.equal(readRoundEvents(dir, { ...payload, generatedAt: at(20) }).events.length, 1);
}));

test("a busy database delays a command instead of losing it or blocking the server", () => withDir(async (dir) => {
  const path = join(dir, "w.sqlite");
  const other = new TelegramWatchStore(path);
  const { store, say } = botChat(dir, [plan(1)], { store: new TelegramWatchStore(path, { busyTimeoutMs: 10 }) });
  other.db.exec("BEGIN IMMEDIATE");
  const reply = say(`/w_${watchCode("bwh:pid:1")}`);
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 10);
  await new Promise((done) => setTimeout(done, 250));
  other.db.exec("COMMIT");
  assert.match(await reply, /订阅成功/);
  clearInterval(timer);
  assert.ok(ticks >= 10, `other work kept running (${ticks})`);
  store.close();
  other.close();
}));

test("the bot and the collector resolve the same database, and site links open the right subscription", () => {
  assert.equal(resolveWatchDbPath("/srv/data", {}), "/srv/data/state/tg-watches.sqlite");
  assert.equal(resolveWatchDbPath("/srv/data", { MONITOR_STATE_DIR: "/srv/state" }), "/srv/state/tg-watches.sqlite");
  assert.equal(resolveWatchDbPath("/srv/data", { TG_WATCH_DB: "/x/w.sqlite", MONITOR_STATE_DIR: "/srv/state" }), "/x/w.sqlite");
  assert.equal(telegramWatchUrl("@vpsld_bot", "bwh:pid:1"), `https://t.me/vpsld_bot?start=w_${watchCode("bwh:pid:1")}`);
  assert.equal(telegramWatchUrl("bad handle", "x"), "");
  const ids = Array.from({ length: 20_000 }, (_, i) => watchCode(`catalog-x:plan:${i}`));
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every((code) => /^[0-9a-z]{1,11}$/.test(code)));
});
