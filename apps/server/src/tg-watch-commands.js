import { DEFAULT_COMMUNITY_CONFIG, escapeHtml, monitorFreshness, plain, watchCode } from "@resnode-radar/contracts";
import { MAX_WATCHES_PER_CHAT, isBusyError } from "./tg-watch-store.js";

const MAX_CHOICES = 8;
const BUSY_RETRIES = 20;
const BUSY_WAIT_MS = 100;
const STATUS_TEXT = {
  available: "🟢 当前有货",
  unavailable: "🔴 当前售罄",
  unknown: "🟡 库存待核验"
};

/** `/w_<code>`, `/u_<code>` and `/start w_<code>` all name one plan directly. */
export function parseWatchCommand(command, argument) {
  const direct = command.match(/^([wu])_([0-9a-z]{1,12})$/);
  if (direct) return { action: direct[1] === "w" ? "add" : "remove", code: direct[2] };
  const start = command === "start" && argument.match(/^w_([0-9a-z]{1,12})$/i);
  if (start) return { action: "add", code: start[1].toLowerCase() };
  if (command === "watch") return argument ? { action: "find", query: argument } : { action: "list" };
  if (command === "watching") return { action: "list" };
  if (command === "unwatch") return /^(?:all|全部)$/i.test(argument) ? { action: "clear" } : { action: "list" };
  return null;
}

const chatQueues = new Map();

/** Commands of one chat run in the order they arrived, even when one has to load the inventory. */
export function inChatOrder(chatId, task) {
  const key = String(chatId);
  const run = (chatQueues.get(key) || Promise.resolve()).then(task, task);
  const settled = run.catch(() => {});
  chatQueues.set(key, settled);
  void settled.then(() => {
    if (chatQueues.get(key) === settled) chatQueues.delete(key);
  });
  return run;
}

// The collector writes to the same file. Wait for it without holding up other requests.
async function whenFree(work) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return work();
    } catch (err) {
      if (!isBusyError(err) || attempt >= BUSY_RETRIES) throw err;
      await new Promise((done) => setTimeout(done, BUSY_WAIT_MS));
    }
  }
}

const planLabel = (plan) => `[${plan._providerName}] ${plain(plan.name) || plan.id}`;

function listLines(watches, plans) {
  if (watches.length === 0) {
    return [
      "<b>🔔 你还没有订阅套餐</b>",
      "发送 <code>/watch 商家或型号</code> 查找，例如 <code>/watch dmit tiny</code>。",
      "也可以在网站的套餐详情里点「Telegram 提醒」。"
    ];
  }
  const listed = plans && new Set(plans.map((plan) => plan.id));
  return [
    `<b>🔔 已订阅 ${watches.length} / ${MAX_WATCHES_PER_CHAT} 款</b>`,
    ...watches.map((watch) => {
      const gone = listed && !listed.has(watch.productId) ? "\n⚠️ 当前目录中没有这款，可能已下架或更换编号" : "";
      return `\n${escapeHtml(watch.label)}${gone}\n取消：/u_${watchCode(watch.productId)}`;
    }),
    "\n全部取消：<code>/unwatch all</code>"
  ];
}

function stockText(plan, nowMs) {
  if (monitorFreshness(plan._stockAt, nowMs).stale) return STATUS_TEXT.unknown;
  return STATUS_TEXT[plan.status] || "🟡 商家页面暂时无法读取，恢复后才会提醒";
}

function addedLines(outcome, plan, nowMs) {
  if (outcome === "full") {
    return [
      `<b>最多订阅 ${MAX_WATCHES_PER_CHAT} 款</b>`,
      "发送 <code>/watching</code> 查看并取消不再需要的套餐。"
    ];
  }
  return [
    outcome === "exists" ? "<b>🔔 你已经订阅过这款</b>" : "<b>🔔 订阅成功</b>",
    `${escapeHtml(planLabel(plan))}\n${stockText(plan, nowMs)}`,
    "补货或降价时会私信你。采集每 20 分钟一轮，热门款可能在提醒前就已售罄。",
    `取消：/u_${watchCode(plan.id)}`
  ];
}

async function replyLines(request, { chat, updateId, store, loadCatalogue, matchPlans, botUsername, now }) {
  if (chat.type !== "private") {
    const bot = String(botUsername || DEFAULT_COMMUNITY_CONFIG.telegramBotHandle).replace(/^@/, "");
    return [`订阅提醒只在私聊中使用，请打开 <a href="https://t.me/${escapeHtml(bot)}">@${escapeHtml(bot)}</a>。`];
  }
  if (!store) return ["订阅功能暂时不可用，请稍后再试。"];

  const list = () => whenFree(() => store.list(chat.id));
  const command = { updateId, nowMs: now() };
  const outdated = async () => ["这条指令已处理过，或晚于之后的操作送达。", ...listLines(await list())];
  const subscribe = async (plan) => {
    const outcome = await whenFree(() => store.subscribe(chat.id, plan.id, planLabel(plan), command));
    return outcome === "outdated" ? outdated() : addedLines(outcome, plan, now());
  };

  if (request.action === "clear") {
    const outcome = await whenFree(() => store.unsubscribeAll(chat.id, command));
    if (outcome === "outdated") return outdated();
    return outcome.kept === 0
      ? [`已取消全部订阅（${outcome.removed} 款）。`]
      : [`已取消 ${outcome.removed} 款。这条指令之后新订阅的 ${outcome.kept} 款保留：`, ...listLines(await list())];
  }
  if (request.action === "remove") {
    const removed = await whenFree(() => store.unsubscribe(chat.id, request.code, command));
    if (removed === "outdated") return outdated();
    return removed
      ? [`已取消：${escapeHtml(removed.label)}`]
      : ["没有找到这项订阅，可能已取消，或套餐换了编号。当前订阅：", ...listLines(await list())];
  }
  if (request.action === "list") {
    const watches = await list();
    // The list itself matters more than the hint about vanished plans.
    const catalogue = watches.length > 0 ? await loadCatalogue().catch(() => null) : null;
    return listLines(watches, catalogue?.products);
  }

  const { products, generatedAt } = await loadCatalogue();
  command.catalogMs = Date.parse(generatedAt);
  const plans = products.filter((plan) => plan._watchable);
  if (request.action === "add") {
    const plan = plans.find((item) => watchCode(item.id) === request.code);
    return plan
      ? subscribe(plan)
      : ["这款套餐已不在当前目录中，可能已下架或更换了编号。发送 <code>/watch 型号</code> 重新查找。"];
  }

  const matched = matchPlans(plans, request.query);
  if (matched.length === 0) {
    return ["没有找到匹配的套餐。换个商家名或型号试试，例如 <code>/watch bwh</code>。"];
  }
  if (matched.length === 1) return subscribe(matched[0]);
  // Sold-out plans are what people wait for, so they come first.
  const order = { unavailable: 0, unknown: 1, available: 2 };
  const choices = [...matched].sort((a, b) => (order[a.status] ?? 3) - (order[b.status] ?? 3)).slice(0, MAX_CHOICES);
  return [
    `<b>找到 ${matched.length} 款，点命令订阅</b>`,
    ...choices.map((plan) => `\n${escapeHtml(planLabel(plan))}\n${stockText(plan, now())} ｜ /w_${watchCode(plan.id)}`),
    ...(matched.length > choices.length ? ["\n结果较多，可加上机房或型号缩小范围。"] : [])
  ];
}

export async function replyToWatchCommand(request, context) {
  try {
    return (await replyLines(request, context)).join("\n");
  } catch (err) {
    if (!isBusyError(err)) throw err;
    return "系统正忙，这次没有改动你的订阅，请稍后再试。";
  }
}
