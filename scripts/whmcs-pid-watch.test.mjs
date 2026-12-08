import assert from "node:assert/strict";
import { test } from "node:test";
import {
  monitorWhmcsPidWatch,
  parseWhmcsCartView,
  parseWhmcsCartViewInvite,
  parseWhmcsConfProduct
} from "./adapters/whmcs-pid-watch.mjs";

const baseRecord = (source, result, extra) => ({
  sourceId: source.id,
  providerId: source.providerId,
  provider: source.provider,
  sourceUrl: source.url,
  finalUrl: result?.finalUrl ?? source.url,
  httpStatus: result?.statusCode ?? null,
  ...extra
});

const blockedRecord = (source, result, reason) => baseRecord(source, result, { status: "blocked", statusLabel: "被阻断", evidence: reason, error: reason });
const errorRecord = (source, error, extra = {}) => baseRecord(source, null, { status: "error", statusLabel: "抓取失败", evidence: error.message, error: error.message, ...extra });

const source = {
  id: "bwh-limited-pids",
  providerId: "bwh",
  provider: "搬瓦工(BWH)",
  category: "vps",
  adapter: "whmcs_pid_watch",
  url: "https://bandwagonhost.com/cart.php",
  currency: "USD",
  requestIntervalMs: 0,
  plans: [
    { pid: "159", name: "The Amsterdam Plan", region: "荷兰", route: "CN2 GIA / 9929 / CMIN2" },
    { pid: "151", name: "MINIBOX-10-512", region: "美国", route: "CN2 GIA" },
    { pid: "157", name: "MEGABOX-PRO", region: "美国", route: "CN2 GIA / CMIN2" },
    { pid: "999", name: "Retired Plan", region: "美国" }
  ]
};

const confHtml = ({ title, invite = false, price = "$39.00 USD Annually" }) => `
  <html><body>
    <div class="cartbox">
      <strong>VPS - Self-managed - ${title}</strong><br />
      ${invite ? "**Very limited availability - Invite code required**<br />" : "**Limited availability**<br />"}
      SSD: 20 GB RAID-10<br />
      RAM: 1024 MB<br />
      CPU: 1x AMD<br />
      Transfer: 1000 GB/mo<br />
      Link speed: 2.5 Gigabit<br />
      Location: Amsterdam, DC1<br />
    </div>
    <select name="billingcycle"><option value="annually">${price}</option></select>
  </body></html>
`;

test("parseWhmcsConfProduct extracts specs, billing cycle, and invite-only restriction", () => {
  const open = parseWhmcsConfProduct(confHtml({ title: "The Amsterdam Plan" }));
  assert.equal(open.name, "The Amsterdam Plan");
  assert.equal(open.price, "USD 39 Annually");
  assert.equal(open.priceValue, 39);
  assert.equal(open.currency, "USD");
  assert.equal(open.inviteRequired, false);
  assert.match(open.hardware, /1x AMD/);
  assert.match(open.bandwidth, /2\.5 Gigabit/);

  const gated = parseWhmcsConfProduct(confHtml({ title: "MINIBOX-10-512", invite: true, price: "$29.00 USD Annually" }));
  assert.equal(gated.inviteRequired, true);
  assert.equal(gated.priceValue, 29);
});

test("monitorWhmcsPidWatch distinguishes available confproduct, invite-only, out-of-stock, and retired pids", async () => {
  const seenCookies = [];
  const fetchImpl = async (url, options = {}) => {
    const u = new URL(url);
    if (u.searchParams.get("a") === "add") {
      const pid = u.searchParams.get("pid");
      if (pid === "159") {
        return new Response("", { status: 302, headers: { location: "/cart.php?a=confproduct&i=0", "set-cookie": "PHPSESSID=abc159; path=/" } });
      }
      if (pid === "151") {
        return new Response("", { status: 302, headers: { location: "/cart.php?a=confproduct&i=0", "set-cookie": "PHPSESSID=abc151; path=/" } });
      }
      if (pid === "157") {
        return new Response("<html><body><h2>Out of Stock</h2><p>We are currently out of stock on this plan.</p></body></html>", { status: 200 });
      }
      return new Response("", { status: 302, headers: { location: "/cart.php" } });
    }
    if (u.searchParams.get("a") === "confproduct") {
      seenCookies.push(options.headers?.cookie);
      if (options.headers?.cookie === "PHPSESSID=abc159") {
        return new Response(confHtml({ title: "The Amsterdam Plan" }), { status: 200 });
      }
      return new Response(confHtml({ title: "MINIBOX-10-512", invite: true, price: "$29.00 USD Annually" }), { status: 200 });
    }
    if (u.searchParams.get("a") === "view") {
      return new Response(
        '<html><body><div id="order-web20cart"><h1>Order Summary</h1><table><tr><td><strong>VPS - Self-managed - The Amsterdam Plan</strong></td></tr></table><a href="/cart.php?a=confproduct&i=0">[Edit Configuration]</a><input type="text" name="promocode" /><a href="/cart.php?a=checkout">Checkout</a></div></body></html>',
        { status: 200 }
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const records = await monitorWhmcsPidWatch(source, {
    waitForRequestSlot: async () => {},
    userAgent: "TestAgent/1.0",
    isAntiBotResult: () => false,
    baseRecord,
    blockedRecord,
    errorRecord,
    fetchImpl
  });

  assert.equal(records.length, 4);
  assert.deepEqual(seenCookies, ["PHPSESSID=abc159", "PHPSESSID=abc151"]);

  const byPid = Object.fromEntries(records.map((r) => [r.raw.pid, r]));
  assert.equal(byPid["159"].status, "available");
  assert.equal(byPid["159"].priceValue, 39);
  assert.equal(byPid["159"].orderUrl, "https://bandwagonhost.com/cart.php?a=add&pid=159");

  assert.equal(byPid["151"].status, "unknown");
  assert.equal(byPid["151"].statusLabel, "需邀请码");
  assert.equal(byPid["151"].priceValue, 29);

  assert.equal(byPid["157"].status, "unavailable");
  assert.equal(byPid["157"].stockCount, 0);
  assert.equal(byPid["157"].priceValue, null);

  assert.equal(byPid["999"].status, "unknown");
  assert.equal(byPid["999"].statusLabel, "入口未开放");
});

test("monitorWhmcsPidWatch stops immediately on Cloudflare/403 challenge without bypassing", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response("<html><title>Just a moment...</title></html>", { status: 403 });
  };
  const records = await monitorWhmcsPidWatch(source, {
    waitForRequestSlot: async () => {},
    userAgent: "TestAgent/1.0",
    isAntiBotResult: () => true,
    baseRecord,
    blockedRecord,
    errorRecord,
    fetchImpl
  });
  assert.equal(calls, 1);
  assert.equal(records.length, 1);
  assert.equal(records[0].diagnostic, true);
  assert.equal(records[0].status, "blocked");
});

test("configuration-page failures and empty 200 pages never become available plans", async () => {
  for (const [status, body, expected] of [[403, 'Forbidden', 'blocked'], [503, 'Unavailable', 'error'], [200, '<h2>Maintenance</h2>', 'unknown']]) {
    const records = await monitorWhmcsPidWatch({ ...source, plans: source.plans.slice(0, 1) }, {
      waitForRequestSlot: async () => {}, userAgent: 'test', isAntiBotResult: () => false,
      baseRecord, blockedRecord, errorRecord,
      fetchImpl: async (url) => new URL(url).searchParams.get('a') === 'add'
        ? new Response('', { status: 302, headers: { location: '/cart.php?a=confproduct&i=0' } })
        : new Response(body, { status })
    });
    assert.equal(records[0].status, expected);
  }
});

test("stock keywords in scripts and comments do not prove a sellout", async () => {
  const records = await monitorWhmcsPidWatch({ ...source, plans: source.plans.slice(0, 1) }, {
    waitForRequestSlot: async () => {}, userAgent: 'test', isAntiBotResult: () => false,
    baseRecord, blockedRecord, errorRecord,
    fetchImpl: async () => new Response('<script>const message="Out of Stock";</script><!-- Sold Out --><main>Choose a plan</main>')
  });
  assert.equal(records[0].status, 'unknown');
});

test("parseWhmcsConfProduct resolves complete currency prefixes before defaulting bare $ to USD", () => {
  for (const [price, expectedCurrency, expectedLabel] of [
    ["CA$10 Monthly", "CAD", "CAD 10 Monthly"],
    ["C$12.50 Annually", "CAD", "CAD 12.5 Annually"],
    ["A$15.00 Quarterly", "AUD", "AUD 15 Quarterly"],
    ["HK$88.00 Monthly", "HKD", "HKD 88 Monthly"],
    ["NT$300 Monthly", "TWD", "TWD 300 Monthly"],
    ["US$19.99 Annually", "USD", "USD 19.99 Annually"],
    ["EUR 9.99 Monthly", "EUR", "EUR 9.99 Monthly"],
    ["£7.50 Monthly", "GBP", "GBP 7.5 Monthly"]
  ]) {
    const parsed = parseWhmcsConfProduct(confHtml({ title: "Currency Test", price }));
    assert.equal(parsed.currency, expectedCurrency, price);
    assert.equal(parsed.price, expectedLabel, price);
  }
});

test("monitorWhmcsPidWatch enforces streaming decoded-byte cap on oversized responses", async () => {
  const hugeBody = "X".repeat(6 * 1024 * 1024 + 512);
  const records = await monitorWhmcsPidWatch({ ...source, plans: source.plans.slice(0, 1) }, {
    waitForRequestSlot: async () => {},
    userAgent: "test",
    isAntiBotResult: () => false,
    baseRecord,
    blockedRecord,
    errorRecord,
    fetchImpl: async () => new Response(hugeBody, { status: 200 })
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "error");
  assert.match(records[0].error, /exceeds size limit/i);
});

test("parseWhmcsCartViewInvite detects invite_code inputs and visible copy while ignoring promo codes, scripts, and comments", () => {
  assert.equal(
    parseWhmcsCartViewInvite(
      '<html><body><div id="order-web20cart"><strong>Invite Code Required</strong><input type="text" name="invite_code" /></div></body></html>'
    ),
    true
  );
  assert.equal(
    parseWhmcsCartViewInvite(
      '<html><body><form><input type="text" name="invitation_code" /></form></body></html>'
    ),
    true
  );
  assert.equal(
    parseWhmcsCartViewInvite(
      '<html><body><script>const s = "Invite Code Required";</script><!-- <input name="invite_code"> --><strong>Promotional Code</strong><input type="text" name="promocode" /></body></html>'
    ),
    false
  );
});

test("monitorWhmcsPidWatch detects cart-view invite gate when confproduct omits invite text (e.g. BWH Amsterdam Plan)", async () => {
  const seenViewCookies = [];
  const records = await monitorWhmcsPidWatch(
    { ...source, plans: [source.plans[0]] },
    {
      waitForRequestSlot: async () => {},
      userAgent: "TestAgent/1.0",
      isAntiBotResult: () => false,
      baseRecord,
      blockedRecord,
      errorRecord,
      fetchImpl: async (url, options = {}) => {
        const u = new URL(url);
        const action = u.searchParams.get("a");
        if (action === "add") {
          return new Response("", {
            status: 302,
            headers: {
              location: "/cart.php?a=confproduct&i=0",
              "set-cookie": "WHMCSSESS=s159; path=/; HttpOnly"
            }
          });
        }
        if (action === "confproduct") {
          return new Response(confHtml({ title: "The Amsterdam Plan", invite: false }), {
            status: 200,
            headers: { "set-cookie": "PHPSESSID=p159; path=/" }
          });
        }
        if (action === "view") {
          seenViewCookies.push(options.headers?.cookie);
          return new Response(
            `<html><body><div id="order-web20cart">
              <form method="post" action="/cart.php?a=view">
                <strong>Invite Code Required</strong><br />
                <input type="text" name="invite_code" size="20" value="" />
                <input type="submit" value="Validate Invite" />
              </form>
            </div></body></html>`,
            { status: 200 }
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      }
    }
  );

  assert.equal(records.length, 1);
  assert.equal(records[0].status, "unknown");
  assert.equal(records[0].statusLabel, "需邀请码");
  assert.equal(records[0].raw.inviteRequired, true);
  assert.equal(records[0].raw.cartViewChecked, true);
  assert.equal(records[0].raw.inviteDetectedAt, "cart_view");
  assert.match(records[0].evidence, /inviteRequired=true.*cart_view/);
  assert.equal(seenViewCookies.length, 1);
  assert.match(seenViewCookies[0], /WHMCSSESS=s159/);
  assert.match(seenViewCookies[0], /PHPSESSID=p159/);
});

test("monitorWhmcsPidWatch fails closed if cart.php?a=view invite verification is blocked or errors", async () => {
  for (const [viewStatus, viewBody, expectedStatus] of [
    [403, "<html><title>Just a moment...</title></html>", "blocked"],
    [503, "Service Unavailable", "error"],
    [302, "", "error"]
  ]) {
    const records = await monitorWhmcsPidWatch(
      { ...source, plans: [source.plans[0]] },
      {
        waitForRequestSlot: async () => {},
        userAgent: "TestAgent/1.0",
        isAntiBotResult: (meta) => meta.statusCode === 403,
        baseRecord,
        blockedRecord,
        errorRecord,
        fetchImpl: async (url) => {
          const action = new URL(url).searchParams.get("a");
          if (action === "add") {
            return new Response("", {
              status: 302,
              headers: { location: "/cart.php?a=confproduct&i=0", "set-cookie": "PHPSESSID=s1; path=/" }
            });
          }
          if (action === "confproduct") {
            return new Response(confHtml({ title: "The Amsterdam Plan", invite: false }), { status: 200 });
          }
          if (action === "view") {
            return new Response(viewBody, {
              status: viewStatus,
              headers: viewStatus === 302 ? { location: "/cart.php" } : {}
            });
          }
          throw new Error(`Unexpected URL: ${url}`);
        }
      }
    );
    assert.equal(records.length, 1);
    assert.equal(records[0].status, expectedStatus, `view HTTP ${viewStatus}`);
  }
});

test("parseWhmcsCartView distinguishes invite_required, open_cart, empty_cart, unrecognized, and ignores negated invite copy", () => {
  assert.equal(
    parseWhmcsCartView(
      '<html><body><div id="order-web20cart"><h1>Order Summary</h1><td>The Amsterdam Plan</td><p>No invite code is required.</p><a href="/cart.php?a=checkout">Checkout</a></div></body></html>',
      "The Amsterdam Plan"
    ),
    "open_cart"
  );
  assert.equal(
    parseWhmcsCartView(
      '<html><body><div id="order-web20cart"><h1>Order Summary</h1><p>无需邀请码，直接下单</p><td>The Amsterdam Plan</td><a href="/cart.php?a=checkout">Checkout</a></div></body></html>',
      "The Amsterdam Plan"
    ),
    "open_cart"
  );
  assert.equal(
    parseWhmcsCartView(
      '<html><body><div id="order-web20cart"><h1>Order Summary</h1>Your Shopping Cart is Empty<input name="promocode" /></div></body></html>',
      "The Amsterdam Plan"
    ),
    "empty_cart"
  );
  assert.equal(
    parseWhmcsCartView("<html><body><h2>Maintenance</h2></body></html>", "The Amsterdam Plan"),
    "unrecognized"
  );
  assert.equal(
    parseWhmcsCartView(
      '<html><body><div id="order-web20cart">Your Shopping Cart is Empty<strong>Invite Code Required</strong><input type="text" name="invite_code" /></div></body></html>',
      "The Amsterdam Plan"
    ),
    "invite_required"
  );
  assert.equal(
    parseWhmcsConfProduct(
      `${confHtml({ title: "Public Plan", invite: false }).replace("</body>", "<p>No invite code is required.</p></body>")}`
    ).inviteRequired,
    false
  );
  assert.equal(
    parseWhmcsConfProduct(
      `${confHtml({ title: "Public Plan", invite: false }).replace("</body>", "<p>This plan does not require an invite code.</p></body>")}`
    ).inviteRequired,
    false
  );
  // Another product in cart must NOT verify the target plan, nor should a generic word like "Plan" outside cart items
  assert.equal(
    parseWhmcsCartView(
      '<html><body><div id="order-web20cart"><h1>Order Summary</h1><table class="data"><tr><td><strong>VPS - Self-managed - MINIBOX-10-512</strong></td></tr></table><a href="/cart.php?a=confproduct&i=0">[Edit]</a><a href="/cart.php?a=checkout">Checkout</a><p>Choose your Plan</p></div></body></html>',
      "The Amsterdam Plan",
      "159"
    ),
    "unrecognized"
  );
  // A similarly named sibling plan with a suffix must NOT satisfy exact target matching
  assert.equal(
    parseWhmcsCartView(
      '<html><body><div id="order-web20cart"><h1>Order Summary</h1><table class="data"><tr><td><strong>VPS - Self-managed - The Amsterdam Plan Plus</strong></td></tr></table><a href="/cart.php?a=checkout">Checkout</a></div></body></html>',
      "The Amsterdam Plan",
      "159"
    ),
    "unrecognized"
  );
  // Affirmative "do require" vs negated "never require" pair
  assert.equal(
    parseWhmcsCartView(
      '<html><body><div id="order-web20cart"><h1>Order Summary</h1><table class="data"><tr><td><strong>The Amsterdam Plan</strong></td></tr></table><p>You do require an invite code to order this plan.</p><a href="/cart.php?a=checkout">Checkout</a></div></body></html>',
      "The Amsterdam Plan",
      "159"
    ),
    "invite_required"
  );
  assert.equal(
    parseWhmcsCartView(
      '<html><body><div id="order-web20cart"><h1>Order Summary</h1><table class="data"><tr><td><strong>The Amsterdam Plan</strong></td></tr></table><p>We never require an invite code.</p><a href="/cart.php?a=checkout">Checkout</a></div></body></html>',
      "The Amsterdam Plan",
      "159"
    ),
    "open_cart"
  );
});

test("monitorWhmcsPidWatch does not treat HTTP 200 failed confproduct POST as open_cart; re-checks a=view and fails closed", async () => {
  let viewCalls = 0;
  const records = await monitorWhmcsPidWatch(
    { ...source, plans: [{ pid: "46", name: "80G KVM - PROMO VPS", region: "美国" }] },
    {
      waitForRequestSlot: async () => {},
      userAgent: "TestAgent/1.0",
      isAntiBotResult: () => false,
      baseRecord,
      blockedRecord,
      errorRecord,
      fetchImpl: async (url, options = {}) => {
        const u = new URL(url);
        const action = u.searchParams.get("a");
        if (action === "add") {
          return new Response("", {
            status: 302,
            headers: { location: "/cart.php?a=confproduct&i=0", "set-cookie": "WHMCSSESS=s46err; path=/" }
          });
        }
        if (action === "confproduct" && (!options.method || options.method === "GET")) {
          return new Response(
            `<html><body><form method="post" action="/cart.php?a=confproduct&i=0">
              <input type="hidden" name="token" value="tok46" />
              <div class="cartbox">
                <strong>VPS - Self-managed - 80G KVM - PROMO VPS</strong><br />
                CPU: 2x AMD<br />RAM: 2048 MB<br />SSD: 40 GB<br />
              </div>
              <select name="billingcycle"><option value="monthly" selected="selected">$19.99 USD Monthly</option></select>
            </form></body></html>`,
            { status: 200 }
          );
        }
        if (action === "confproduct" && options.method === "POST") {
          // Validation error: returns HTTP 200 with the same confproduct form and plan name!
          return new Response(
            `<html><body><div id="order-web20cart"><form method="post" action="/cart.php?a=confproduct&i=0">
              <div class="errorbox">Please correct configuration options</div>
              <strong>VPS - Self-managed - 80G KVM - PROMO VPS</strong>
            </form></div></body></html>`,
            { status: 200 }
          );
        }
        if (action === "view") {
          viewCalls += 1;
          return new Response(
            '<html><body><div id="order-web20cart"><h1>Order Summary</h1>Your Shopping Cart is Empty<input name="promocode" /></div></body></html>',
            { status: 200 }
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      }
    }
  );
  assert.equal(viewCalls, 1);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "unknown");
  assert.equal(records[0].statusLabel, "购物车核验异常");
});

test("monitorWhmcsPidWatch fails closed on HTTP 204, maintenance 200, and unconfirmed empty cart responses", async () => {
  for (const [label, viewResFactory, expectedStatus] of [
    ["HTTP 204", () => new Response(null, { status: 204 }), "error"],
    ["HTTP 200 maintenance", () => new Response("<html><body><h2>Maintenance</h2></body></html>", { status: 200 }), "unknown"],
    [
      "HTTP 200 empty cart without conf form",
      () =>
        new Response(
          '<html><body><div id="order-web20cart"><h1>Order Summary</h1>Your Shopping Cart is Empty<input name="promocode" /></div></body></html>',
          { status: 200 }
        ),
      "unknown"
    ]
  ]) {
    const records = await monitorWhmcsPidWatch(
      { ...source, plans: [source.plans[0]] },
      {
        waitForRequestSlot: async () => {},
        userAgent: "TestAgent/1.0",
        isAntiBotResult: () => false,
        baseRecord,
        blockedRecord,
        errorRecord,
        fetchImpl: async (url) => {
          const action = new URL(url).searchParams.get("a");
          if (action === "add") {
            return new Response("", {
              status: 302,
              headers: { location: "/cart.php?a=confproduct&i=0", "set-cookie": "PHPSESSID=s1; path=/" }
            });
          }
          if (action === "confproduct") {
            return new Response(confHtml({ title: "The Amsterdam Plan", invite: false }), { status: 200 });
          }
          if (action === "view") {
            return viewResFactory();
          }
          throw new Error(`Unexpected URL: ${url}`);
        }
      }
    );
    assert.equal(records.length, 1, label);
    assert.equal(records[0].status, expectedStatus, label);
    assert.notEqual(records[0].status, "available", label);
  }
});

test("monitorWhmcsPidWatch confirms open plan via anonymous confproduct POST when initial GET cart view is empty", async () => {
  let posted = false;
  const records = await monitorWhmcsPidWatch(
    { ...source, plans: [{ pid: "46", name: "80G KVM - PROMO VPS", region: "美国" }] },
    {
      waitForRequestSlot: async () => {},
      userAgent: "TestAgent/1.0",
      isAntiBotResult: () => false,
      baseRecord,
      blockedRecord,
      errorRecord,
      fetchImpl: async (url, options = {}) => {
        const u = new URL(url);
        const action = u.searchParams.get("a");
        if (action === "add") {
          return new Response("", {
            status: 302,
            headers: { location: "/cart.php?a=confproduct&i=0", "set-cookie": "WHMCSSESS=s46; path=/" }
          });
        }
        if (action === "confproduct" && (!options.method || options.method === "GET")) {
          return new Response(
            `<html><body><form method="post" action="/cart.php?a=confproduct&i=0">
              <input type="hidden" name="token" value="tok46" />
              <input type="hidden" name="configure" value="true" />
              <div class="cartbox">
                <strong>VPS - Self-managed - 80G KVM - PROMO VPS</strong><br />
                CPU: 2x AMD<br />RAM: 2048 MB<br />SSD: 40 GB<br />
              </div>
              <select name="billingcycle"><option value="monthly" selected="selected">$19.99 USD Monthly</option></select>
            </form></body></html>`,
            { status: 200 }
          );
        }
        if (action === "confproduct" && options.method === "POST") {
          posted = true;
          assert.match(String(options.body || ""), /token=tok46/);
          assert.match(String(options.headers?.cookie || ""), /WHMCSSESS=s46/);
          return new Response("", { status: 302, headers: { location: "/cart.php?a=view" } });
        }
        if (action === "view") {
          if (!posted) {
            return new Response(
              '<html><body><div id="order-web20cart"><h1>Order Summary</h1>Your Shopping Cart is Empty<input name="promocode" /></div></body></html>',
              { status: 200 }
            );
          }
          return new Response(
            '<html><body><div id="order-web20cart"><h1>Order Summary</h1><td><strong>VPS - Self-managed - 80G KVM - PROMO VPS</strong></td><a href="/cart.php?a=confproduct&i=0">[Edit]</a><a href="/cart.php?a=checkout">Checkout</a></div></body></html>',
            { status: 200 }
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      }
    }
  );
  assert.equal(posted, true);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "available");
  assert.equal(records[0].raw.cartViewChecked, true);
});

test("monitorWhmcsPidWatch refuses to send session cookies on cross-origin confproduct redirects", async () => {
  let leakedCookie = false;
  const records = await monitorWhmcsPidWatch(
    { ...source, plans: [source.plans[0]] },
    {
      waitForRequestSlot: async () => {},
      userAgent: "TestAgent/1.0",
      isAntiBotResult: () => false,
      baseRecord,
      blockedRecord,
      errorRecord,
      fetchImpl: async (url, options = {}) => {
        const u = new URL(url);
        if (u.searchParams.get("a") === "add") {
          return new Response("", {
            status: 302,
            headers: {
              location: "https://billing.bandwagonhost.com/cart.php?a=confproduct&i=0",
              "set-cookie": "WHMCSSESS=secret159; path=/"
            }
          });
        }
        if (options.headers?.cookie) leakedCookie = true;
        return new Response(confHtml({ title: "The Amsterdam Plan" }), { status: 200 });
      }
    }
  );
  assert.equal(leakedCookie, false);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "unknown");
  assert.equal(records[0].statusLabel, "跨源重定向未核验");
});

test("monitorWhmcsPidWatch fails over to configured official fallbackUrls when primary host is Cloudflare-blocked", async () => {
  const visitedHosts = [];
  const failoverSource = {
    ...source,
    url: "https://bandwagonhost.com/cart.php",
    fallbackUrls: ["https://bwh81.net/cart.php"],
    allowedOrigins: ["https://bandwagonhost.com", "https://bwh81.net"],
    plans: [source.plans[0], source.plans[2]]
  };
  const records = await monitorWhmcsPidWatch(failoverSource, {
    waitForRequestSlot: async () => {},
    userAgent: "TestAgent/1.0",
    isAntiBotResult: (meta) => meta.statusCode === 403,
    baseRecord,
    blockedRecord,
    errorRecord,
    fetchImpl: async (url) => {
      const u = new URL(url);
      visitedHosts.push(u.hostname);
      if (u.hostname === "bandwagonhost.com") {
        return new Response("<html><title>Just a moment...</title></html>", { status: 403 });
      }
      const action = u.searchParams.get("a");
      if (action === "add" && u.searchParams.get("pid") === "159") {
        return new Response("", {
          status: 302,
          headers: { location: "/cart.php?a=confproduct&i=0", "set-cookie": "WHMCSSESS=bwh81; path=/" }
        });
      }
      if (action === "add" && u.searchParams.get("pid") === "157") {
        return new Response("<html><body><h2>Out of Stock</h2></body></html>", { status: 200 });
      }
      if (action === "confproduct") {
        return new Response(confHtml({ title: "The Amsterdam Plan", invite: false }), { status: 200 });
      }
      if (action === "view") {
        return new Response(
          '<html><body><div id="order-web20cart"><strong>Invite Code Required</strong><input type="text" name="invite_code" /></div></body></html>',
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }
  });

  assert.ok(visitedHosts.includes("bandwagonhost.com"));
  assert.ok(visitedHosts.includes("bwh81.net"));
  assert.equal(records.some((r) => r.diagnostic), false);
  const byPid = Object.fromEntries(records.map((r) => [r.raw.pid, r]));
  assert.equal(byPid["159"].status, "unknown");
  assert.equal(byPid["159"].statusLabel, "需邀请码");
  assert.equal(byPid["159"].orderUrl, "https://bwh81.net/cart.php?a=add&pid=159");
  assert.equal(byPid["157"].status, "unavailable");
});
