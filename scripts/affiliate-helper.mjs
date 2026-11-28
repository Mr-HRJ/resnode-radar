import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomInt } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  AFFILIATE_PROFILES,
  classifyProduct,
  providerBaseWeight,
  providers,
  safeUrl
} from "@resnode-radar/contracts";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));

function writeAtomicFile(filePath, content, mode = undefined) {
  const absPath = resolve(filePath);
  mkdirSync(dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, content, mode ? { encoding: "utf8", mode } : "utf8");
  if (mode !== undefined) {
    chmodSync(tmpPath, mode);
  }
  renameSync(tmpPath, absPath);
  if (mode !== undefined) {
    chmodSync(absPath, mode);
  }
}

function readJsonIfExists(filePath, fallback = null) {
  if (!filePath || !existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function generatePlusEmail(baseEmail = "haorenjie1997@gmail.com", providerId = "") {
  const rawEmail = String(baseEmail || "").trim();
  const atIndex = rawEmail.lastIndexOf("@");
  if (atIndex <= 0 || atIndex === rawEmail.length - 1) {
    throw new Error(`Invalid base email: ${baseEmail}`);
  }
  const localRaw = rawEmail.slice(0, atIndex).split("+")[0];
  const domain = rawEmail.slice(atIndex + 1);
  const cleanTag = String(providerId || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "");
  if (!cleanTag) {
    return `${localRaw}@${domain}`;
  }
  return `${localRaw}+${cleanTag}@${domain}`;
}

export function generateVaultPassword(length = 20) {
  const targetLen = Math.max(16, Number.isInteger(length) ? length : 20);
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const symbols = "!@#$%^&*-_=+";
  const all = upper + lower + digits + symbols;

  const chars = [
    upper[randomInt(upper.length)],
    lower[randomInt(lower.length)],
    digits[randomInt(digits.length)],
    symbols[randomInt(symbols.length)]
  ];

  while (chars.length < targetLen) {
    chars.push(all[randomInt(all.length)]);
  }

  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

export function extractAffiliateIdFromHtml(htmlOrText = "", pageUrl = "") {
  const decoded = `${String(pageUrl || "")}\n${String(htmlOrText || "")}`
    .replaceAll("&amp;", "&")
    .replaceAll("&#38;", "&");

  // 1. Prefer full http(s) referral links with numeric/explicit aff or affid parameter
  const fullUrlRegex = /https?:\/\/[^\s"'<>\\]+?\?(?:[^\s"'<>\\]*?&)?(aff|affid|aff_id|ref)=([A-Za-z0-9_-]{1,64})/gi;
  const ignoredHostRe = /(?:doubleclick\.net|googleads|googlesyndication|googletagmanager|google-analytics|facebook\.com|cloudflare\.com)/i;
  const urlMatches = [];
  let match;
  while ((match = fullUrlRegex.exec(decoded)) !== null) {
    const rawUrl = match[0].replace(/[),.;]+$/, "");
    const affParam = match[1].toLowerCase() === "aff_id" ? "affid" : match[1].toLowerCase();
    const affId = match[2];
    if (ignoredHostRe.test(rawUrl)) continue;
    if (affParam === "ref" && /^(?:http|https|www|none|null)$/i.test(affId)) continue;
    urlMatches.push({ affUrl: rawUrl, affParam, affId });
  }

  if (urlMatches.length > 0) {
    const numericPreferred =
      urlMatches.find((m) => (m.affParam === "aff" || m.affParam === "affid") && /^\d+$/.test(m.affId)) ||
      urlMatches.find((m) => /^\d+$/.test(m.affId)) ||
      urlMatches[0];
    return {
      found: true,
      affId: numericPreferred.affId,
      affParam: numericPreferred.affParam,
      affUrl: numericPreferred.affUrl
    };
  }

  // 2. Relative query links or inline parameters like ?aff=1234 or &affid=567
  const queryMatch = decoded.match(/[?&](aff|affid|aff_id|ref)=([A-Za-z0-9_-]{1,64})/i);
  if (queryMatch) {
    const affParam = queryMatch[1].toLowerCase() === "aff_id" ? "affid" : queryMatch[1].toLowerCase();
    return {
      found: true,
      affId: queryMatch[2],
      affParam,
      affUrl: safeUrl(pageUrl) || ""
    };
  }

  // 3. Explicit assignment patterns like aff=12345 or affid: "987"
  const kvMatch = decoded.match(/\b(aff|affid)\s*[:=]\s*["']?(\d{1,16})["']?/i);
  if (kvMatch) {
    return {
      found: true,
      affId: kvMatch[2],
      affParam: kvMatch[1].toLowerCase(),
      affUrl: safeUrl(pageUrl) || ""
    };
  }

  return {
    found: false,
    affId: "",
    affParam: "",
    affUrl: ""
  };
}

function extractWhmcsBasePrefix(urlObj) {
  const path = urlObj.pathname || "/";
  const prefixMatch = path.match(
    /^(\/(?:billing|client|clients|portal|my|shop|whmcs|account))(?=\/(?:cart\.php|index\.php|store|register\.php|affiliates\.php|$))/i
  );
  return prefixMatch ? `${urlObj.origin}${prefixMatch[1]}` : urlObj.origin;
}

export function inferBillingPanelAndUrls(provider, sampleRecords = [], profileOverride = {}) {
  const website = safeUrl(provider?.website || "");
  const urls = sampleRecords
    .map((r) => safeUrl(typeof r === "string" ? r : r?.url || r?.orderUrl || r?.sourceUrl || ""))
    .filter(Boolean);
  const adapters = new Set(
    sampleRecords
      .map((r) => (typeof r === "object" && r?.adapter ? String(r.adapter) : ""))
      .filter(Boolean)
  );

  let panelType = "";
  let billingBase = "";

  // Check explicit profile first if present
  if (profileOverride?.panelType && ["whmcs", "hostbill", "zjmf", "custom"].includes(profileOverride.panelType)) {
    panelType = profileOverride.panelType;
  }

  for (const u of urls) {
    let parsed;
    try {
      parsed = new URL(u);
    } catch {
      continue;
    }
    const fullLower = u.toLowerCase();
    const pathLower = parsed.pathname.toLowerCase();
    const searchLower = parsed.search.toLowerCase();

    if (
      searchLower.includes("cmd=cart") ||
      searchLower.includes("cmd=signup") ||
      searchLower.includes("cmd=affiliates") ||
      searchLower.startsWith("?/cart") ||
      fullLower.includes("index.php?/cart")
    ) {
      if (!panelType) panelType = "hostbill";
      if (!billingBase) billingBase = parsed.origin;
      break;
    }

    if (
      adapters.has("zlidc_product_wrap") ||
      (pathLower === "/cart" &&
        (searchLower.includes("action=configureproduct") || searchLower.includes("fid=")))
    ) {
      if (!panelType) panelType = "zjmf";
      if (!billingBase) billingBase = parsed.origin;
      break;
    }

    if (
      adapters.has("whmcs_group") ||
      adapters.has("whmcs_pid_watch") ||
      adapters.has("lagom_product_list") ||
      pathLower.endsWith("/cart.php") ||
      pathLower.endsWith("/register.php") ||
      pathLower.endsWith("/affiliates.php") ||
      searchLower.includes("rp=/store") ||
      searchLower.includes("rp=%2fstore") ||
      pathLower.includes("/index.php/store/") ||
      /\/store\/[a-z0-9_-]+/i.test(pathLower)
    ) {
      if (!panelType) panelType = "whmcs";
      if (!billingBase) billingBase = extractWhmcsBasePrefix(parsed);
    }
  }

  if (!billingBase) {
    const candidate = urls[0] || website;
    if (candidate) {
      try {
        const parsed = new URL(candidate);
        billingBase = panelType === "whmcs" ? extractWhmcsBasePrefix(parsed) : parsed.origin;
      } catch {
        billingBase = "";
      }
    }
  }

  if (!panelType) {
    panelType = "custom";
  }

  let defaultAffParam = "aff";
  let defaultRegisterUrl = website;
  let defaultPortalUrl = website;

  if (billingBase) {
    if (panelType === "whmcs") {
      defaultAffParam = "aff";
      defaultRegisterUrl = `${billingBase}/register.php`;
      defaultPortalUrl = `${billingBase}/affiliates.php`;
    } else if (panelType === "hostbill") {
      defaultAffParam = "affid";
      defaultRegisterUrl = `${billingBase}/?cmd=signup`;
      defaultPortalUrl = `${billingBase}/?cmd=affiliates`;
    } else if (panelType === "zjmf") {
      defaultAffParam = "aff";
      defaultRegisterUrl = `${billingBase}/register`;
      defaultPortalUrl = `${billingBase}/affiliates`;
    } else {
      defaultAffParam = "aff";
      defaultRegisterUrl = `${billingBase}/register`;
      defaultPortalUrl = `${billingBase}/affiliates`;
    }
  }

  const registerUrl = safeUrl(profileOverride?.registerUrl) || defaultRegisterUrl;
  const affiliatePortalUrl = safeUrl(profileOverride?.affiliatePortalUrl) || defaultPortalUrl;
  const affParam = String(profileOverride?.affParam || defaultAffParam).trim() || defaultAffParam;

  return {
    panelType,
    affParam,
    registerUrl,
    affiliatePortalUrl
  };
}

export function buildAffiliateTargets({
  providersList = providers,
  affiliateProfiles = AFFILIATE_PROFILES,
  affiliateOverrides = null,
  sources = null,
  productsPayload = null,
  projectRootDir = projectRoot
} = {}) {
  const resolvedSources =
    sources ??
    readJsonIfExists(join(projectRootDir, "apps/collector/config/sources.json"), []);
  const resolvedPayload =
    productsPayload ??
    readJsonIfExists(join(projectRootDir, "data/products.json"), { products: [] });
  const localOverrides =
    affiliateOverrides ??
    readJsonIfExists(join(projectRootDir, ".local/affiliate-overrides.json"), {});

  const recordsByProvider = new Map();
  const pushRecord = (providerId, rec) => {
    if (!providerId) return;
    if (!recordsByProvider.has(providerId)) {
      recordsByProvider.set(providerId, []);
    }
    recordsByProvider.get(providerId).push(rec);
  };

  if (Array.isArray(resolvedSources)) {
    for (const src of resolvedSources) {
      pushRecord(src?.providerId, { adapter: src?.adapter, url: src?.url });
    }
  }

  const skuStatsByProvider = new Map();
  const productList = Array.isArray(resolvedPayload?.products) ? resolvedPayload.products : [];
  for (const prod of productList) {
    const pid = prod?.providerId;
    if (!pid) continue;
    pushRecord(pid, {
      adapter: prod?.adapter,
      orderUrl: prod?.orderUrl,
      sourceUrl: prod?.sourceUrl
    });

    const stat = skuStatsByProvider.get(pid) || {
      totalSkus: 0,
      availableSkus: 0,
      residentialAvailableSkus: 0
    };
    stat.totalSkus += 1;
    if (prod.status === "available") {
      stat.availableSkus += 1;
      if (classifyProduct(prod).isResidential) {
        stat.residentialAvailableSkus += 1;
      }
    }
    skuStatsByProvider.set(pid, stat);
  }

  const targets = providersList.map((prov) => {
    const baseProfile = affiliateProfiles?.[prov.id] || {};
    const overrideProfile = localOverrides?.[prov.id] || {};
    const mergedProfile = { ...baseProfile, ...overrideProfile };

    const inferred = inferBillingPanelAndUrls(
      prov,
      recordsByProvider.get(prov.id) || [],
      mergedProfile
    );

    const skuStat = skuStatsByProvider.get(prov.id) || {
      totalSkus: 0,
      availableSkus: 0,
      residentialAvailableSkus: 0
    };

    const baseWeight = providerBaseWeight(prov.id);
    const availableBonus =
      Math.min(60, skuStat.availableSkus * 2) +
      (skuStat.residentialAvailableSkus > 0 ? 25 : 0);
    const priorityScore = baseWeight + availableBonus;

    const affId = String(mergedProfile.affId ?? "").trim();
    const affUrl = safeUrl(mergedProfile.affUrl ?? "");
    const promoCode = String(mergedProfile.promoCode ?? "").trim();
    const promoLabel = String(mergedProfile.promoLabel ?? "").trim();

    return {
      providerId: prov.id,
      name: prov.name,
      website: prov.website,
      panelType: inferred.panelType,
      affParam: inferred.affParam,
      registerUrl: inferred.registerUrl,
      affiliatePortalUrl: inferred.affiliatePortalUrl,
      affId,
      affUrl,
      promoCode,
      promoLabel,
      hasAff: Boolean(affId || affUrl),
      hasPromo: Boolean(promoCode),
      totalSkus: skuStat.totalSkus,
      availableSkus: skuStat.availableSkus,
      residentialAvailableSkus: skuStat.residentialAvailableSkus,
      baseWeight,
      availableBonus,
      priorityScore
    };
  });

  targets.sort((a, b) => {
    if (b.priorityScore !== a.priorityScore) return b.priorityScore - a.priorityScore;
    if (b.availableSkus !== a.availableSkus) return b.availableSkus - a.availableSkus;
    return a.providerId.localeCompare(b.providerId);
  });

  return targets.map((item, idx) => ({
    rank: idx + 1,
    ...item
  }));
}

export async function updateAffiliateCatalogEntry({
  catalogFile,
  providerId,
  affId,
  affParam,
  promoCode,
  promoLabel,
  affUrl
}) {
  const cleanId = String(providerId || "").trim();
  if (!cleanId) {
    throw new Error("providerId is required for --set");
  }
  const targetPath = resolve(catalogFile || join(projectRoot, ".local/affiliate-overrides.json"));

  if (/\.(?:m?js)$/i.test(targetPath)) {
    let existingMap = {};
    if (existsSync(targetPath)) {
      const modUrl = `${pathToFileURL(targetPath).href}?t=${Date.now()}`;
      const imported = await import(modUrl);
      existingMap = structuredClone(imported.AFFILIATE_PROFILES || imported.default || {});
    }
    const prev = existingMap[cleanId] || {};
    const nextEntry = { ...prev };
    if (affParam !== undefined) nextEntry.affParam = String(affParam).trim() || "aff";
    if (affId !== undefined) nextEntry.affId = String(affId).trim();
    if (affUrl !== undefined) nextEntry.affUrl = safeUrl(affUrl);
    if (promoCode !== undefined) nextEntry.promoCode = String(promoCode).trim();
    if (promoLabel !== undefined) nextEntry.promoLabel = String(promoLabel).trim();
    existingMap[cleanId] = nextEntry;

    let updatedSource;
    if (existsSync(targetPath)) {
      const rawContent = readFileSync(targetPath, "utf8");
      const markerRe = /(export\s+const\s+AFFILIATE_PROFILES\s*=\s*)\{[\s\S]*?\n\};/;
      if (markerRe.test(rawContent)) {
        updatedSource = rawContent.replace(
          markerRe,
          `$1${JSON.stringify(existingMap, null, 2)};`
        );
      } else {
        updatedSource = `export const AFFILIATE_PROFILES = ${JSON.stringify(existingMap, null, 2)};\n`;
      }
    } else {
      updatedSource = `export const AFFILIATE_PROFILES = ${JSON.stringify(existingMap, null, 2)};\n`;
    }
    writeAtomicFile(targetPath, updatedSource);
    return { targetPath, entry: nextEntry };
  }

  const jsonMap = readJsonIfExists(targetPath, {}) || {};
  const prev = jsonMap[cleanId] || {};
  const nextEntry = {
    ...prev,
    ...(affParam !== undefined ? { affParam: String(affParam).trim() || "aff" } : {}),
    ...(affId !== undefined ? { affId: String(affId).trim() } : {}),
    ...(affUrl !== undefined ? { affUrl: safeUrl(affUrl) } : {}),
    ...(promoCode !== undefined ? { promoCode: String(promoCode).trim() } : {}),
    ...(promoLabel !== undefined ? { promoLabel: String(promoLabel).trim() } : {}),
    updatedAt: new Date().toISOString()
  };
  jsonMap[cleanId] = nextEntry;
  writeAtomicFile(targetPath, `${JSON.stringify(jsonMap, null, 2)}\n`);
  return { targetPath, entry: nextEntry };
}

function loadOrCreateVaultCredentials(vaultPath, providerId, { email, phone }) {
  const vault = readJsonIfExists(vaultPath, { schemaVersion: 1, providers: {} }) || {
    schemaVersion: 1,
    providers: {}
  };
  if (!vault.providers || typeof vault.providers !== "object") {
    vault.providers = {};
  }
  const existing = vault.providers[providerId] || {};
  const password = existing.password || generateVaultPassword(20);
  const entry = {
    ...existing,
    providerId,
    email,
    password,
    phone: phone || "",
    updatedAt: new Date().toISOString()
  };
  vault.providers[providerId] = entry;
  writeAtomicFile(vaultPath, `${JSON.stringify(vault, null, 2)}\n`, 0o600);
  return { vault, entry };
}

function saveVaultAffiliateResult(vaultPath, providerId, extracted) {
  const vault = readJsonIfExists(vaultPath, { schemaVersion: 1, providers: {} }) || {
    schemaVersion: 1,
    providers: {}
  };
  if (!vault.providers || typeof vault.providers !== "object") {
    vault.providers = {};
  }
  vault.providers[providerId] = {
    ...(vault.providers[providerId] || {}),
    providerId,
    affId: extracted.affId || "",
    affParam: extracted.affParam || "aff",
    affUrl: extracted.affUrl || "",
    capturedAt: new Date().toISOString()
  };
  writeAtomicFile(vaultPath, `${JSON.stringify(vault, null, 2)}\n`, 0o600);
}

export function parseAffiliateCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    mode: "scan",
    providerId: "",
    outPath: join(projectRoot, ".local/affiliate-targets.json"),
    catalogFile: join(projectRoot, ".local/affiliate-overrides.json"),
    vaultPath: join(projectRoot, ".local/affiliate-vault.json"),
    affId: undefined,
    affParam: undefined,
    promoCode: undefined,
    promoLabel: undefined,
    email: "haorenjie1997@gmail.com",
    usePlusAlias: true,
    phone: "18600744988",
    allowPhone: false,
    limit: 40
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--scan" || arg === "--list") {
      opts.mode = "scan";
    } else if (arg === "--set" && argv[i + 1]) {
      opts.mode = "set";
      opts.providerId = argv[++i];
    } else if (arg === "--assist") {
      opts.mode = "assist";
      if (argv[i + 1] && !argv[i + 1].startsWith("--")) {
        opts.providerId = argv[++i];
      }
    } else if (arg === "--aff" && argv[i + 1] !== undefined) {
      opts.affId = argv[++i];
    } else if (arg === "--param" && argv[i + 1]) {
      opts.affParam = argv[++i];
    } else if (arg === "--promo" && argv[i + 1] !== undefined) {
      opts.promoCode = argv[++i];
    } else if (arg === "--label" && argv[i + 1] !== undefined) {
      opts.promoLabel = argv[++i];
    } else if (arg === "--catalog-file" && argv[i + 1]) {
      opts.catalogFile = resolve(argv[++i]);
    } else if (arg === "--out" && argv[i + 1]) {
      opts.outPath = resolve(argv[++i]);
    } else if (arg === "--email" && argv[i + 1]) {
      opts.email = argv[++i];
    } else if (arg === "--use-plus-alias") {
      opts.usePlusAlias = true;
    } else if (arg === "--no-plus-alias") {
      opts.usePlusAlias = false;
    } else if (arg === "--phone" && argv[i + 1] !== undefined) {
      opts.phone = argv[++i];
    } else if (arg === "--allow-phone") {
      opts.allowPhone = true;
    } else if (arg === "--limit" && argv[i + 1]) {
      opts.limit = Math.max(1, Number(argv[++i]) || 40);
    }
  }
  return opts;
}

function printRankedTable(targets, limit = 40) {
  const configuredCount = targets.filter((t) => t.hasAff).length;
  const promoCount = targets.filter((t) => t.hasPromo).length;
  console.log(
    `[affiliate-helper] Audited ${targets.length} providers | active aff: ${configuredCount} | promo codes: ${promoCount}`
  );
  console.log(
    "Rank | Provider ID        | Panel    | Stock | Score | Status     | Portal URL"
  );
  console.log("-".repeat(96));
  for (const row of targets.slice(0, limit)) {
    const status = row.hasAff
      ? `AFF:${row.affId || "url"}`
      : row.hasPromo
        ? `PROMO`
        : "PENDING";
    console.log(
      `${String(row.rank).padStart(4)} | ${row.providerId.padEnd(18).slice(0, 18)} | ${row.panelType.padEnd(8)} | ${String(row.availableSkus).padStart(5)} | ${String(row.priorityScore).padStart(5)} | ${status.padEnd(10).slice(0, 10)} | ${row.affiliatePortalUrl}`
    );
  }
  if (targets.length > limit) {
    console.log(`... (${targets.length - limit} more providers written to JSON target manifest)`);
  }
}

async function launchHeadedBrowser(chromium) {
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (existsSync(macChrome)) {
    return chromium.launch({ headless: false, executablePath: macChrome });
  }
  try {
    return await chromium.launch({ headless: false, channel: "chrome" });
  } catch {
    return chromium.launch({ headless: false });
  }
}

async function safeFillFirstMatching(page, selectors, value) {
  if (!value) return false;
  for (const selector of selectors) {
    try {
      const locator = page.locator(selector).first();
      if ((await locator.count()) > 0 && (await locator.isVisible())) {
        await locator.fill(value);
        return true;
      }
    } catch {
      // Ignore non-interactable candidate fields
    }
  }
  return false;
}

async function runInteractiveAssist(opts, targets) {
  const candidate = opts.providerId
    ? targets.find((t) => t.providerId === opts.providerId)
    : targets.find((t) => !t.hasAff);

  if (!candidate) {
    console.log("[affiliate-helper] No matching target provider found.");
    return;
  }

  const registrationEmail = opts.usePlusAlias
    ? generatePlusEmail(opts.email, candidate.providerId)
    : opts.email;
  const phoneToFill = opts.allowPhone ? String(opts.phone || "").trim() : "";

  const { entry } = loadOrCreateVaultCredentials(opts.vaultPath, candidate.providerId, {
    email: registrationEmail,
    phone: phoneToFill
  });

  console.log(`\n[affiliate-helper] Assisting provider: ${candidate.name} (${candidate.providerId})`);
  console.log(`  Panel Type   : ${candidate.panelType}`);
  console.log(`  Register URL : ${candidate.registerUrl}`);
  console.log(`  Portal URL   : ${candidate.affiliatePortalUrl}`);
  console.log(`  Email        : ${registrationEmail}`);
  console.log(`  Phone Policy : ${opts.allowPhone ? "allowed (--allow-phone)" : "BLANK (privacy protected)"}`);
  console.log(`  Vault File   : ${opts.vaultPath} (0600)\n`);

  const { chromium } = await import("playwright-core");
  const browser = await launchHeadedBrowser(chromium);
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await page.goto(candidate.registerUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });

    // Pre-fill standard registration fields ONLY; NEVER submit or touch CAPTCHA / Turnstile!
    await safeFillFirstMatching(
      page,
      ['input[name="firstname"]', '#inputFirstName', 'input[name="first_name"]'],
      "Renjie"
    );
    await safeFillFirstMatching(
      page,
      ['input[name="lastname"]', '#inputLastName', 'input[name="last_name"]'],
      "Hao"
    );
    await safeFillFirstMatching(
      page,
      ['input[name="email"]', '#inputEmail', 'input[type="email"]'],
      entry.email
    );
    await safeFillFirstMatching(
      page,
      ['input[name="password"]', '#inputNewPassword1', 'input[type="password"]'],
      entry.password
    );
    await safeFillFirstMatching(
      page,
      ['input[name="password2"]', '#inputNewPassword2', 'input[name="password_confirmation"]'],
      entry.password
    );
    await safeFillFirstMatching(
      page,
      ['input[name="address1"]', '#inputAddress1'],
      "100 Market Street"
    );
    await safeFillFirstMatching(
      page,
      ['input[name="city"]', '#inputCity'],
      "San Francisco"
    );
    await safeFillFirstMatching(
      page,
      ['input[name="postcode"]', '#inputPostcode'],
      "94105"
    );
    if (opts.allowPhone && phoneToFill) {
      await safeFillFirstMatching(
        page,
        ['input[name="phonenumber"]', '#inputPhone', 'input[type="tel"]'],
        phoneToFill
      );
    }

    console.log("=========================================================================");
    console.log("MANUAL HUMAN VERIFICATION STEP (CAPTCHA / EMAIL OTP NEVER AUTO-BYPASSED):");
    console.log("1. Complete any CAPTCHA / Turnstile, submit registration, and verify OTP.");
    console.log(`2. Open & activate the affiliate portal: ${candidate.affiliatePortalUrl}`);
    console.log("3. Once the referral link (?aff=... or ?affid=...) is visible, press ENTER.");
    console.log("=========================================================================");
    await rl.question("Press ENTER when affiliate portal is open and activated > ");

    let html = await page.content();
    let extracted = extractAffiliateIdFromHtml(html, page.url());
    if (!extracted.found && candidate.affiliatePortalUrl && page.url() !== candidate.affiliatePortalUrl) {
      await page.goto(candidate.affiliatePortalUrl, {
        waitUntil: "domcontentloaded",
        timeout: 30_000
      });
      await rl.question(
        "Navigated to affiliatePortalUrl. Activate if needed, then press ENTER to extract > "
      );
      html = await page.content();
      extracted = extractAffiliateIdFromHtml(html, page.url());
    }

    if (extracted.found) {
      saveVaultAffiliateResult(opts.vaultPath, candidate.providerId, extracted);
      await updateAffiliateCatalogEntry({
        catalogFile: opts.catalogFile,
        providerId: candidate.providerId,
        affId: extracted.affId,
        affParam: extracted.affParam,
        affUrl: extracted.affUrl
      });
      console.log(
        `[affiliate-helper] Extracted ${extracted.affParam}=${extracted.affId} (${extracted.affUrl}) and saved to vault + overrides!`
      );
    } else {
      console.log(
        "[affiliate-helper] Could not auto-detect ?aff= / ?affid= on current page. Use --set manually if custom."
      );
    }
  } finally {
    rl.close();
    await browser.close();
  }
}

export async function runAffiliateCli(argv = process.argv.slice(2)) {
  const opts = parseAffiliateCliArgs(argv);
  if (opts.mode === "set") {
    const result = await updateAffiliateCatalogEntry({
      catalogFile: opts.catalogFile,
      providerId: opts.providerId,
      affId: opts.affId,
      affParam: opts.affParam,
      promoCode: opts.promoCode,
      promoLabel: opts.promoLabel
    });
    console.log(
      `[affiliate-helper] Updated ${opts.providerId} in ${result.targetPath}: ${JSON.stringify(result.entry)}`
    );
    return result;
  }

  const targets = buildAffiliateTargets();
  writeAtomicFile(
    opts.outPath,
    `${JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        totalProviders: targets.length,
        targets
      },
      null,
      2
    )}\n`
  );

  if (opts.mode === "assist") {
    await runInteractiveAssist(opts, targets);
    return targets;
  }

  printRankedTable(targets, opts.limit);
  console.log(`[affiliate-helper] Wrote ${targets.length} targets to ${opts.outPath}`);
  return targets;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runAffiliateCli().catch((err) => {
    console.error(`[affiliate-helper] Fatal error: ${err?.message || err}`);
    process.exitCode = 1;
  });
}
