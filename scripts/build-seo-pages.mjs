import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  AFFILIATE_PROFILES,
  DEFAULT_COMMUNITY_CONFIG,
  buildEventIndex,
  buildGoUrl,
  comparePrices,
  escapeHtml,
  evaluateProviderTags,
  formatCny,
  fxFreshness,
  getAffiliateMeta,
  isCurrentCatalogPlan,
  matchesRoute,
  normalizeProduct,
  plain,
  providerHealth,
  providers
} from "@resnode-radar/contracts";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));

export const AI_BOT_USER_AGENTS = Object.freeze([
  "GPTBot",
  "OAI-SearchBot",
  "ChatGPT-User",
  "ClaudeBot",
  "PerplexityBot",
  "Google-Extended",
  "Applebot-Extended"
]);

const hasMacro = (p, code) =>
  Array.isArray(p?._macroRegions) && p._macroRegions.includes(code)
    ? true
    : p?._location?.code === code;

const planTextBlob = (p) =>
  [
    plain(p?.name),
    plain(p?.route),
    plain(p?.hardware),
    plain(p?.bandwidth),
    plain(p?.note),
    ...(p?._regions || []).map(plain)
  ]
    .filter(Boolean)
    .join(" ");

export const SEO_TOPICS = Object.freeze([
  {
    slug: "us-isp-vps",
    title: "美国双ISP真住宅家宽VPS",
    shortTitle: "美区双ISP家宽",
    headline: "美国双ISP真住宅家宽 VPS 实时现货与防坑榜单",
    summary:
      "聚焦洛杉矶、达拉斯、纽约等美区 AT&T / Verizon / Frontier / Cogent 住宅宽带与双 ISP 属性认证方案，自动剔除无证据链噱头款。",
    workbenchQuery: "?track=residential&region=US",
    enCounterpart: "en/residential-isp-vps/",
    predicate: (p) => hasMacro(p, "US") && Boolean(p._classify?.isResidential || p._classify?.isDualIsp),
    pitfalls: [
      "认准「ASN 运营商 + IP WHOIS 归属」双 ISP 同为本土宽带商（如 AT&T / Frontier），警惕机房广播 IP 伪装原生。",
      "部分美国家宽默认使用国际普通路由，大陆直连晚高峰易丢包，建议搭配美西 CN2 GIA / 9929 前置中转或直选美西 9929/4837 优化家宽。",
      "下单前核验是否为独立静态 IPv4；NAT 共享端口方案无法绑定 80/443 标准端口且邻居连坐风控概率高。"
    ],
    faqs: [
      {
        q: "什么是真正的美国双ISP住宅家宽VPS？",
        a: "指 BGP 自治系统号（ASN）与 IP 数据库注册机构（Company/ISP 类型）同时标注为 residential/ISP 宽带运营商的海外节点，常见于跨境店铺运营、社媒矩阵及高风控海外业务。"
      },
      {
        q: "美国双ISP家宽需要搭配中转线路吗？",
        a: "若套餐本身带有联通 9929、4837 或三网优化回程可直连使用；若标注为纯国际 BGP 落地，建议通过美西优化节点链式转发以保障稳定性。"
      },
      {
        q: "VPS雷达如何核验美国家宽库存真伪？",
        a: "采集引擎每 20 分钟直连各商家官方购物车接口，区分精确剩余台数（stock-count）与仅开放订购入口（official-order），不做人工虚标。"
      }
    ]
  },
  {
    slug: "tiktok-residential-vps",
    title: "TikTok直播与跨境电商住宅IP VPS",
    shortTitle: "TikTok住宅VPS",
    headline: "TikTok 直播与跨境电商独立住宅 IP VPS 实时库存榜",
    summary:
      "覆盖美区、英国、台湾、日本、新加坡、韩国等主流跨境目标市场的独享住宅/双ISP VPS 现货，自动过滤共享 NAT 端口陷阱。",
    workbenchQuery: "?track=residential&noNat=1",
    predicate: (p) =>
      Boolean(p._classify?.isResidential || p._classify?.isDualIsp) &&
      !p._classify?.isNat &&
      ["US", "GB", "TW", "SG", "JP", "KR"].some((code) => hasMacro(p, code)),
    pitfalls: [
      "直播推流与店铺防关联务必选择独享 IPv4（排除 NAT 共享端口），避免同母鸡高危流量污染 IP 信誉分。",
      "东南亚（英区/新/台）与美西直播对上行抖动敏感，优先挑选自带 9929 / CN2 / HiNet 直连或同城低延迟中转。",
      "新开机器交付后先核对原生定位国家与目标运营区一致，部分广播 IP 可能在第三方库延迟更新地理位置。"
    ],
    faqs: [
      {
        q: "TikTok直播选哪个地区的住宅VPS最稳？",
        a: "按目标受众严格对齐机房：美区选洛杉矶/达拉斯双ISP，英区选伦敦双ISP，东南亚选新加坡或台湾 HiNet 原生节点。"
      },
      {
        q: "为什么本榜单默认排除NAT共享IP方案？",
        a: "跨境账号体系对共享出口高度敏感，独享 IPv4 才能确保纯净度与长周期稳定养号。"
      },
      {
        q: "月付预算多少适合起步？",
        a: "主流入门美区/英区双ISP住宅VPS折合人民币多在 ¥45–¥95/月区间，带有精品回国直连的款式略高但省去额外中转成本。"
      }
    ]
  },
  {
    slug: "cn2-gia-vps",
    title: "电信CN2 GIA回国优化VPS",
    shortTitle: "电信CN2 GIA",
    headline: "电信 CN2 GIA / CN2 高速回国优化 VPS 实时现货汇总",
    summary:
      "收录美西洛杉矶、中国香港、日本东京等搭载 59.43 骨干节点与电信精品回程的低抖动建站/跨境专线级 VPS。",
    workbenchQuery: "?route=cn2",
    enCounterpart: "en/cn2-gia-vps/",
    predicate: (p) => matchesRoute(p, "cn2"),
    pitfalls: [
      "区分真 CN2 GIA（全程 59.43 高优轻载队列）与普通 CN2 GT（202.97 混跑，晚高峰仍可能拥塞）。",
      "核实是「三网回程 CN2 GIA」还是「仅电信单网 CN2」，移动/联通宽带用户应关注去回程混合调度策略。",
      "热门限量款（如搬瓦工 The Plan / BiggerBox、DMIT Pro 系列）常年秒空，建议结合精确余量与补货事件流盯盘。"
    ],
    faqs: [
      {
        q: "CN2 GIA 与普通 163 骨干网有什么本质区别？",
        a: "CN2 GIA 拥有独立国际出口与 59.43 路由节点，晚高峰丢包率常年低于 0.5%，是外贸建站、远程开发与跨境实时协同的标杆线路。"
      },
      {
        q: "香港 CN2 GIA 和美西洛杉矶 CN2 GIA 怎么选？",
        a: "追求极致低延迟（15–45ms）选香港/东京但带宽单价贵；追求高流量与高性价比（135–160ms 大带宽）首选美西洛杉矶 CN2 GIA。"
      },
      {
        q: "如何抢购长期缺货的 CN2 GIA 特惠年付？",
        a: "可在 VPS雷达首页工作台开启补货动态筛选并订阅 @vpsld_radar 频道，库存变动 20 分钟内自动捕获。"
      }
    ]
  },
  {
    slug: "cu-9929-vps",
    title: "联通9929精品网VPS",
    shortTitle: "联通9929",
    headline: "联通 AS9929（CUII 精品网）三网回程 VPS 实时现货榜",
    summary:
      "追踪美西洛杉矶、德国法兰克福、日本东京及美区双ISP家宽中搭载联通 AS9929 VIP 骨干回程的高性价比现货。",
    workbenchQuery: "?route=9929",
    predicate: (p) => matchesRoute(p, "9929"),
    pitfalls: [
      "联通 9929（218.105 路由段）定位对标电信 CN2 GIA，三网借道回程表现均衡且通常比纯 CN2 GIA 便宜 25%–40%。",
      "欧洲建站或德区业务优先选法兰克福 9929，国内直连延迟可压至 150–170ms 且晚高峰不炸线。",
      "下单时留意商家标注的是「三网回程 9929」还是「仅联通单网回程 9929」，跨网用户优先选三网强制 9929。"
    ],
    faqs: [
      {
        q: "电信和移动宽带用联通 9929 线路快吗？",
        a: "只要商家采用「三网回程强制走 AS9929」，电信与移动回程同样走 9929 轻载国际出口再国内互联，晚高峰体验接近 CN2 GIA。"
      },
      {
        q: "为什么很多美国家宽VPS喜欢配 9929 线路？",
        a: "9929 在保证跨境直连低丢包的同时具备比 CN2 GIA 更充裕的带宽配额，非常适合直连免中转的双ISP住宅VPS。"
      },
      {
        q: "如何验证拿到的机器是不是真 9929？",
        a: "使用回程路由追踪工具查看返程跨海跳点是否经过 218.105.*.*（AS9929）骨干网节点即可确认。"
      }
    ]
  },
  {
    slug: "cmin2-vps",
    title: "移动CMIN2专线优化VPS",
    shortTitle: "移动CMIN2",
    headline: "中国移动 CMIN2（AS58807）精品回程 VPS 现货监控榜",
    summary:
      "专为移动家宽与三网大带宽场景筛选 AS58807 CMIN2 新一代高优回国线路 VPS，兼顾高吞吐与晚高峰抗拥塞能力。",
    workbenchQuery: "?route=cmin2",
    predicate: (p) => matchesRoute(p, "cmin2"),
    pitfalls: [
      "CMIN2（AS58807）是中国移动独立于普通 CMI（AS58453）的高端政企精品网，购买时认准 AS58807 而非普通 CMI 直连。",
      "移动家宽原本对美西普通线路极不友好，搭载 CMIN2 后单线程吞吐可跑满千兆且跨网兼容性大幅跃升。",
      "关注月流量双向/单向计费规则，部分大口子 CMIN2 套餐按双向流量计费。"
    ],
    faqs: [
      {
        q: "CMIN2 和普通 CMI 有什么区别？",
        a: "普通 CMI（AS58453）与海量民用流量混跑，晚高峰易限速；CMIN2（AS58807）采用高优先级独立平面，对标电信 CN2 GIA 与联通 9929。"
      },
      {
        q: "电信、联通用户适合买三网 CMIN2 吗？",
        a: "主流美西三网精品混跑（电信 CN2 GIA + 联通 9929 + 移动 CMIN2）或三网回程 CMIN2 套餐对三大运营商均有极佳表现。"
      },
      {
        q: "目前哪些商家主打真 CMIN2 套餐？",
        a: "搬瓦工、DMIT EB 系列、咸鱼云、ZgoCloud、丽萨主机等均有明确标注 CMIN2 回程的产品线，本页实时汇总当前可买现货。"
      }
    ]
  },
  {
    slug: "cu-4837-vps",
    title: "美西联通4837高性价比大带宽VPS",
    shortTitle: "联通4837",
    headline: "联通 AS4837 大带宽直连优化 VPS 实时库存与比价榜",
    summary:
      "精选美西洛杉矶、圣何塞等地走联通 AS4837 骨干网直连的 1Gbps–10Gbps 大带宽高流量方案，兼顾直连可用性与平价预算。",
    workbenchQuery: "?route=4837",
    predicate: (p) => matchesRoute(p, "4837"),
    pitfalls: [
      "4837 优势在于端口大（常见 1G–2.5Gbps）且价格亲民，但晚高峰稳定性略逊于 9929/CN2 GIA，重度低延迟业务建议选 9929。",
      "同为 4837，上游接入（CeraNetworks / Kurun / 斯巴达自有 BGP）的抗 DDoS 与跨网调优差异较大。",
      "购买大带宽款时留意合理使用条款（Fair Use Policy），避免长期占满端口触发限速。"
    ],
    faqs: [
      {
        q: "4837 线路适合哪些使用场景？",
        a: "非常适合需要大月流量（2TB–10TB）、千兆以上突发带宽且预算控制在 ¥20–¥50/月的直连日常应用、容器镜像加速与美区家宽直连。"
      },
      {
        q: "斯巴达（SpartanHost）西雅图 4837 为什么口碑高？",
        a: "其自带 Cera 高防清洗与三网回程 4837 路由，兼顾 AMD Ryzen 算力与防打能力，适合建站与高并发服务。"
      },
      {
        q: "4837 与普通国际 BGP 相比值得多花钱吗？",
        a: "普通美西国际 BGP 晚高峰电信/移动丢包常超 20%，而三网回程 4837 直连体验有质的提升，溢价却远低于 CN2 GIA。"
      }
    ]
  },
  {
    slug: "hk-vps",
    title: "中国香港低延迟VPS现货",
    shortTitle: "香港低延迟VPS",
    headline: "中国香港 VPS 实时库存榜 · 直连优化/国际大带宽/原生IP全覆盖",
    summary:
      "实时监控香港荃湾、葵涌、将军澳、MEGA-i 等核心机房在售 VPS，区分 CN2/CMI 内地直连优化与大流量国际 BGP 落地。",
    workbenchQuery: "?region=HK",
    predicate: (p) => hasMacro(p, "HK"),
    pitfalls: [
      "香港带宽分层极严：「国际 BGP（无内地优化）」虽然口子大、价格低，但直连内地可能绕美/绕日达 200ms+，直连建站务必认准 CN2 / CMI / 三网直连标注。",
      "低价香港优化小鸡通常流量配额较小（200GB–800GB/月），注意超额停机还是降速不断网。",
      "若用于港版流媒体或 AI 服务，关注是否标注香港原生 IP 或广播解锁能力。"
    ],
    faqs: [
      {
        q: "香港VPS直连内地延迟一般多少？",
        a: "接入 CN2 GIA / CMI / 9929 直连的香港节点，广东地区延迟低至 8–18ms，全国大部在 25–48ms，体验接近本地机房。"
      },
      {
        q: "为什么有的香港VPS只要十几元每月还给 1Gbps 带宽？",
        a: "这类通常是纯国际 BGP 线路（HKT/PCCW 国际方向或 NTT/Cogent），不含昂贵的内地直连带宽，适合搭配广港专线或海外业务落地。"
      },
      {
        q: "香港VPS建站需要备案吗？",
        a: "香港特别行政区机房属于境外网络节点，免 ICP 备案即可直接绑定域名上线海外与外贸站点。"
      }
    ]
  },
  {
    slug: "jp-vps",
    title: "日本东京大阪软银/IIJ/CN2 VPS",
    shortTitle: "日本东京大阪VPS",
    headline: "日本东京 & 大阪 VPS 实时现货 · 软银 SoftBank / IIJ / CN2 / 原生IP",
    summary:
      "聚合东京 Equinix TY8、大阪堂岛等日本机房实时可买套餐，涵盖联通友好的日本软银、电信 IIJ/CN2 优化及日本原生住宅 IP。",
    workbenchQuery: "?region=JP",
    predicate: (p) => hasMacro(p, "JP"),
    pitfalls: [
      "日本软银（BBTEC）对全国联通宽带堪称神仙线路（50–70ms 跑满），但部分地区电信晚高峰可能抖动，电信重度用户优先看东京 CN2 GIA / CMIN2。",
      "东京机房国际海缆丰富但偶发晚高峰跨网拥塞，大阪软银/IIJ 往往负载更轻。",
      "日区游戏加速、Mercari 煤炉或 Abema 解锁需挑选日本本土原生 IP 或家庭宽带属性方案。"
    ],
    faqs: [
      {
        q: "日本东京和大阪机房选哪个好？",
        a: "东京国际互联中心（TY8/TY2）到美西与全球互联极快；大阪机房回国方向竞争压力更小，软银线路晚高峰往往更稳。"
      },
      {
        q: "绿云（GreenCloud）和搬瓦工的日本套餐有什么差异？",
        a: "绿云主打东京/大阪软银与 IIJ 大配置年付特惠，硬件性价比高；搬瓦工与 DMIT 提供顶级东京 CN2 GIA / CMIN2 专线级稳定性。"
      },
      {
        q: "日本VPS适合跑日区电商与流媒体吗？",
        a: "非常适合，优先在下方表格挑选带有「原生IP」或「住宅/双ISP」标签的日本本土广播段。"
      }
    ]
  },
  {
    slug: "tw-hinet-vps",
    title: "台湾中华电信HiNet原生家宽VPS",
    shortTitle: "台湾HiNet家宽",
    headline: "台湾中华电信 HiNet 原生家宽与台北 VPS 实时现货榜",
    summary:
      "实时追踪台湾台北、彰化等地中华电信 HiNet 动态/静态原生家宽及台湾本土原生 IP VPS 库存，满足台区跨境与本土流媒体刚需。",
    workbenchQuery: "?region=TW",
    predicate: (p) =>
      hasMacro(p, "TW") &&
      (/hinet|中华电信|中華電信|家宽|家寬|动态|原生/i.test(planTextBlob(p)) ||
        Boolean(p._classify?.isResidential || p._classify?.isNativeIp)),
    pitfalls: [
      "HiNet 动态 IP 款支持后台 API 或脚本自助更换台湾本土家宽 IP，但部分特价款为 NAT 共享端口，建站或独立业务需看清「独享 IPv4」标识。",
      "中华电信直连大陆部分省份受海峡路由策略影响可能绕香港或日本，搭配港日微延迟入口效果最佳。",
      "台湾本土原生家宽带宽资源稀缺，关注商家标注的峰值速率与月度达量降速阈值。"
    ],
    faqs: [
      {
        q: "台湾 HiNet 动态 IP 和静态 IP 怎么选？",
        a: "做台区流媒体解锁（动画疯/Netflix TW）或爬虫采集选动态可换 IP 更灵活；做虾皮（Shopee）台湾站固定店铺环境必选独享静态家宽 IP。"
      },
      {
        q: "HiNet 家宽大陆能直连吗？",
        a: "部分移动与东南沿海电信直连延迟仅 35–60ms；若遇跨网绕路，通过香港 CMI/CN2 节点中转即可稳定维持 45ms 左右。"
      },
      {
        q: "如何区分真 HiNet 与台湾普通 IDC 机房？",
        a: "真 HiNet 的 ASN 通常为 AS3462（Chunghwa Telecom Data Communication Business Group），VPS雷达已对声明证据链自动做属性分类。"
      }
    ]
  },
  {
    slug: "uk-isp-vps",
    title: "英国双ISP住宅家宽与原生VPS",
    shortTitle: "英国双ISP家宽",
    headline: "英国伦敦双ISP真住宅家宽与英国原生 IP VPS 实时库存",
    summary:
      "精选伦敦、考文垂、曼彻斯特等地英国本土宽带商（Vodafone / Sky / Virgin / Vorboss）双ISP住宅及原生 IP 现货，适配 TikTok 英区小店与欧洲跨境。",
    workbenchQuery: "?region=GB",
    predicate: (p) =>
      hasMacro(p, "GB") &&
      Boolean(p._classify?.isResidential || p._classify?.isDualIsp || p._classify?.isNativeIp),
    pitfalls: [
      "英区 TikTok Shop 审核与推流对英国本土住宅 ISP 属性要求严格，优先选标注「双ISP」且独享 IPv4 的伦敦节点。",
      "欧洲物理距离远，国内直连伦敦延迟普遍 160–220ms，优先选择带欧洲 9929 优化回程或搭配法兰克福 9929 中转。",
      "留意英镑（GBP）或美元账单汇率波动，VPS雷达按欧洲央行（ECB）7日内有效中间价实时折算月均人民币供横向比价。"
    ],
    faqs: [
      {
        q: "英国双ISP家宽主要解决什么痛点？",
        a: "主要服务于 TikTok 英区跨境直播、Amazon UK 本土号运营、英国银行金融风控环境及 BBC iPlayer 等本土内容访问。"
      },
      {
        q: "英国VPS选伦敦还是考文垂？",
        a: "伦敦 LINX 国际交换中心到全欧与跨大西洋延迟最低且双ISP运营商资源最丰富，是英区跨境首选。"
      },
      {
        q: "英国家宽有自带回国优化线路的吗？",
        a: "丽萨主机、ZoroCloud 等部分英区双ISP方案自带联通 AS9929 或精品大陆优化回程，支持国内免中转直连。"
      }
    ]
  },
  {
    slug: "sg-vps",
    title: "新加坡东南亚跨境与优化VPS",
    shortTitle: "新加坡VPS",
    headline: "新加坡 VPS 实时库存榜 · 东南亚跨境电商/CN2直连/原生IP",
    summary:
      "覆盖新加坡 Equinix SG1 辐射印尼、马来、泰国、越南的核心枢纽节点，清晰区分 CN2/CMI 回国直连款与国际大流量落地款。",
    workbenchQuery: "?region=SG",
    predicate: (p) => hasMacro(p, "SG"),
    pitfalls: [
      "新加坡普通国际 BGP 到中国内地极易绕美西（延迟飙至 260ms+），若无港深专线前置，国内直连务必确认包含 CN2 / CMI / Singtel 直连优化。",
      "做 Shopee / Lazada / TikTok 东南亚矩阵时，新加坡原生 IP 可辐射整个东南亚且国际出口带宽极其充沛。",
      "确认 IPv4 是否支持流媒体与 AI 平台新加坡区原生定位，避免买到美区广播段。"
    ],
    faqs: [
      {
        q: "新加坡VPS直连中国大陆延迟多少算正常？",
        a: "真直连（CN2 GIA / CMI / 9929）延迟在 55–85ms 之间；如果测出 220ms 以上说明走了绕美西或绕欧洲的纯国际路由。"
      },
      {
        q: "做东南亚跨境选新加坡还是各国本地机房？",
        a: "新加坡到吉隆坡、雅加达、曼谷延迟仅 10–35ms 且网络极稳，适合中台与多国聚合；若单一平台严查本国住宅 IP 再配合本土节点。"
      },
      {
        q: "新加坡大带宽国际落地款怎么用最划算？",
        a: "用一台低价香港 CMI 直连机拉新加坡 10Gbps 国际大流量机，既能享受 60ms 极速又能获得廉价 TB 级流量。"
      }
    ]
  },
  {
    slug: "kr-vps",
    title: "韩国原生IP与直连VPS",
    shortTitle: "韩国原生VPS",
    headline: "韩国首尔原生 IP、KT/LG 家宽与 CN2 直连 VPS 实时现货",
    summary:
      "追踪韩国首尔 KT / SK / LG 骨干及 CN2 直连 VPS 实时库存，适配韩服游戏低延迟联机、Coupang 韩国跨境电商与韩区流媒体。",
    workbenchQuery: "?region=KR",
    predicate: (p) => hasMacro(p, "KR"),
    pitfalls: [
      "韩国本土带宽成本在亚太偏高，平价套餐多为 50Mbps–200Mbps 独享或限流，购买前核对端口峰值与月流量。",
      "韩区应用（Naver / Kakao / Coupang）风控识别严格，优先挑选韩国本土注册原生 IPv4 而非海外广播段。",
      "北方联通/电信连首尔物理距离极近（青岛海缆直达仅 30–50ms），注意避开绕日本东京再回首尔的劣质路由。"
    ],
    faqs: [
      {
        q: "韩国VPS到国内北方延迟有多低？",
        a: "山东、京津冀、东北连接韩国首尔 CN2 或 KT 直连线路，往返延迟普遍在 28–55ms，体验极佳。"
      },
      {
        q: "韩国原生IP和普通韩国机房IP有什么差别？",
        a: "韩国原生 IP 由 KISA（韩国互联网振兴院）分配给韩国本土实体，不会被韩国本土电商、游戏与流媒体拦截。"
      },
      {
        q: "韩国双ISP家宽库存多吗？",
        a: "韩国真家宽上游极其稀缺，常处于紧俏余量状态，可重点留意下方表格标有精确库存台数的现货。"
      }
    ]
  },
  {
    slug: "eu-de-vps",
    title: "德国法兰克福9929/CN2欧洲VPS",
    shortTitle: "德国欧洲VPS",
    headline: "德国法兰克福 & 欧洲枢纽 VPS 实时现货 · 9929/CN2优化与大盘建站",
    summary:
      "聚合欧洲最大网络交换中心法兰克福（DE-CIX）在售 VPS，涵盖联通 9929 / CN2 GIA 精品回国直连与德系高防高性能建站服务器。",
    workbenchQuery: "?region=DE",
    predicate: (p) =>
      hasMacro(p, "DE") || (hasMacro(p, "EU") && /德国|法兰克福|frankfurt|germany/i.test(planTextBlob(p))),
    pitfalls: [
      "欧洲面向国内访客建站建议首选「法兰克福三网回程 9929 / CN2 GIA」，相比普通欧线可减少 80ms 绕美延迟并彻底消除晚高峰丢包。",
      "若纯面向欧美客户做独立站或 SaaS 后端，德系高配国际线路（Ryzen + NVMe RAID10）拥有全网顶尖的算力性价比。",
      "注意欧盟 GDPR 数据合规优势及部分欧洲商家严格的抗投诉（DMCA/Abuse）政策，严禁违规发包与版权侵权。"
    ],
    faqs: [
      {
        q: "为什么欧洲VPS首选德国法兰克福？",
        a: "法兰克福拥有全球流量最大的 DE-CIX 互联网交换中心，辐射全欧延迟仅 5–25ms，且是中欧陆缆/海缆直连优化最成熟的节点。"
      },
      {
        q: "法兰克福 9929 国内访问速度能建站吗？",
        a: "完全可以。155ms 左右零丢包连接配合 CDN 缓存静态资源，国内打开欧洲独立站与后台管理非常顺滑。"
      },
      {
        q: "欧元计价套餐在VPS雷达怎么和美元套餐比价？",
        a: "系统自动读取欧洲央行（ECB）官方每日汇率将 EUR、USD、GBP 统一折算为人民币月均参考价，并保留原始欧元账单。"
      }
    ]
  },
  {
    slug: "dual-isp-vps",
    title: "全网真双ISP属性认证VPS汇总",
    shortTitle: "全网双ISP汇总",
    headline: "全网真双ISP（Dual-ISP）属性认证 VPS 实时现货总榜",
    summary:
      "跨地区汇总美国、英国、台湾、日本、东南亚等经过官方页面双 ISP / 住宅宽带信号核验的在售方案，一站式比对价格、线路与库存证据。",
    workbenchQuery: "?track=residential",
    predicate: (p) => Boolean(p._classify?.isDualIsp),
    pitfalls: [
      "「单 ISP」往往只是机房 ASN 或租用 IP 段单侧显示 ISP，高风控业务应认准 ASN 与注册商双侧均为 ISP 的真双ISP方案。",
      "警惕极低价「家宽共享端口」，本页对 NAT 共享与独享 IPv4 做了明确属性分层，商业运营请选独享 IP。",
      "部分商家支持全新未启用过的新段双ISP，适合对历史黑名单零容忍的支付与社媒业务。"
    ],
    faqs: [
      {
        q: "单ISP、原生IP、双ISP三者有什么层级关系？",
        a: "原生IP仅代表注册国与机房国一致（可能是纯数据中心IDC）；双ISP则进一步要求自治网络与IP归属机构均为民用/商用宽带ISP，风控信任度最高。"
      },
      {
        q: "双ISP VPS可以用来搭建常规网站吗？",
        a: "可以，但双ISP的主要溢价在于住宅纯净度属性；若纯做常规建站无需家宽IP，选同价位 Ryzen 高性能常规 VPS 硬件配置更高。"
      },
      {
        q: "本榜数据多久刷新一次？",
        a: "底层监控守护进程每 20 分钟巡检全网 121 家服务商公开产品页，售罄自动下榜、补货即时浮现。"
      }
    ]
  },
  {
    slug: "native-ip-vps",
    title: "海外流媒体与AI解锁原生IP VPS",
    shortTitle: "原生IP解锁VPS",
    headline: "海外本土原生 IP VPS 实时现货 · AI 大模型与流媒体解锁优选",
    summary:
      "筛选具备本土注册原生 IPv4（排除 NAT 共享端口）的美、日、港、台、新、英、韩在售 VPS，减少异地广播 IP 引发的地区错判与频繁验证码。",
    workbenchQuery: "?noNat=1&q=%E5%8E%9F%E7%94%9F",
    predicate: (p) => Boolean(p._classify?.isNativeIp) && !p._classify?.isNat,
    pitfalls: [
      "注意区分「原生 IP（注册局分配国 = 机房所在国）」与「DNS 解锁（机房通过内网分流代理解锁）」，调用海外 API 或 APP 客户端时真原生 IP 更可靠。",
      "流媒体与 AI 平台会动态拉黑万人骑网段，即使标明原生 IP，也需留意商家是否承诺「保证解锁」还是「尽力不保证」。",
      "优先选择带 IPv4 + 原生 /64 IPv6 双栈方案，遇到单一 IPv4 触发验证码时拥有更高容错空间。"
    ],
    faqs: [
      {
        q: "为什么访问海外 AI 平台或流媒体经常弹验证码或地区受限？",
        a: "许多廉价机房使用跨国广播 IP（例如罗马尼亚注册 IP 广播在香港），目标风控库识别归属异常或同段滥用过高即会拦截，本土原生 IP 能显著降低此类摩擦。"
      },
      {
        q: "原生IP一定等于住宅家宽IP吗？",
        a: "不一定。本土数据中心自己向 APNIC/ARIN 申请的本地网段属于「原生 IDC IP」，足以满足绝大多数 AI 与流媒体需求且比真家宽便宜得多。"
      },
      {
        q: "选哪个地区的原生IP通用性最强？",
        a: "美西（洛杉矶/圣何塞）、日本东京、新加坡与台湾台北对主流海外 AI 工具及流媒体生态兼容性最佳。"
      }
    ]
  },
  {
    slug: "budget-annual-vps",
    title: "年付特惠便宜VPS推荐榜",
    shortTitle: "年付特惠VPS",
    headline: "全网年付特惠便宜 VPS 实时现货榜（折合月均 ≤ ¥25 · 剔除NAT玩具）",
    summary:
      "严选年付/多年付固定周期、折合月均不超过 ¥25 且具备独立 IPv4 的真实可买促销款（如 RackNerd、绿云、搬瓦工限量盒等），杜绝改价套路。",
    workbenchQuery: "?cycle=annual&budget=le25&noNat=1&fixedPrice=1",
    predicate: (p) =>
      !p._classify?.isNat &&
      Number.isFinite(p._pricing?.quote?.months) &&
      p._pricing.quote.months >= 12 &&
      !p._pricing?.quote?.baseOnly &&
      p._pricing?.fxValid === true &&
      Number.isFinite(p._pricing?.cnyMonthly) &&
      p._pricing.cnyMonthly > 0 &&
      p._pricing.cnyMonthly <= 25,
    pitfalls: [
      "买年付特惠第一铁律：看商家运营年限！切勿给成立不足半年的灵车商家付年费，优先选 RackNerd、搬瓦工、绿云等老牌稳健厂。",
      "核对「续费同价（Recurring）」还是「首年特惠次年恢复原价」，结账页显示 Recurring 才值得长期持有。",
      "特价年付通常不支持中途按比例退款或免费换 IP，开出机器后先测 IP 可用性。"
    ],
    faqs: [
      {
        q: "一年 10–25 美元的特价VPS靠谱吗？",
        a: "老牌大厂（如 RackNerd 周年庆/黑五款、GreenCloud 年付特惠）靠规模化宿主机摊薄成本，跑轻量博客、探针、Docker 小工具稳定运行数年非常普遍。"
      },
      {
        q: "本榜单为什么强制开启 ECB 汇率折算与非 NAT 过滤？",
        a: "为了防止商家用「起步价/小时价」或「共享端口容器」混充低价独立 VPS，确保每一条上榜方案都是真刀真枪可独立建站部署的实惠年付。"
      },
      {
        q: "年付机器万一缺货怎么蹲补货？",
        a: "限量神机常在北美工作时间少量放货，可收藏本页或进入实时工作台查看精确剩余台数。"
      }
    ]
  },
  {
    slug: "cheap-monthly-vps",
    title: "月付50元以内低门槛试错VPS",
    shortTitle: "月付50元内VPS",
    headline: "月付 ¥50 以内低门槛 VPS 实时现货榜 · 灵活按月试错不踩坑",
    summary:
      "聚焦支持自然月付（1 个月周期）、折合人民币 ≤ ¥50 且配备独享 IPv4 的在售现货，适合短期项目验证、新商家测速与跨境环境低成本试错。",
    workbenchQuery: "?cycle=monthly&maxP=50&noNat=1&fixedPrice=1",
    predicate: (p) =>
      !p._classify?.isNat &&
      p._pricing?.quote?.months === 1 &&
      !p._pricing?.quote?.baseOnly &&
      p._pricing?.fxValid === true &&
      Number.isFinite(p._pricing?.cnyMonthly) &&
      p._pricing.cnyMonthly > 0 &&
      p._pricing.cnyMonthly <= 50,
    pitfalls: [
      "新接触一家服务商或新测试一条线路时，强烈建议先买月付实测晚高峰（20:30–23:00）表现，满意后再转季付/年付。",
      "留意是否有一次性初装费（Setup Fee），部分特价月付首月账单会额外加收 $1–$5 开机费。",
      "按月试错用完若不再续费，记得在客户中心点击「申请取消（Cancel at End of Billing Period）」并解绑自动扣款。"
    ],
    faqs: [
      {
        q: "50元以内月付能买到回国优化或双ISP家宽吗？",
        a: "完全可以！目前美西 4837/9929 入门优化款普遍在 ¥25–¥45/月，部分美区入门双ISP住宅款搭配商家 9 折优惠码后也可压在 ¥50 左右。"
      },
      {
        q: "为什么不把按小时计费套餐混进月付榜？",
        a: "按小时计费大多流量单向/双向另算，重度跑流量账单容易超支；本榜严格限定固定月付套餐，确保预算封顶可控。"
      },
      {
        q: "有哪些优惠码能进一步压低月付成本？",
        a: "例如丽萨主机全场 9 折循环码 TS-CBP205DQJE、搬瓦工循环 6.77% 折扣码 BWHCGLUKKB，均可在商家详情页一键复制。"
      }
    ]
  },
  {
    slug: "high-bandwidth-vps",
    title: "2.5Gbps/10Gbps大带宽VPS现货",
    shortTitle: "2.5G/10G大带宽",
    headline: "2.5Gbps – 10Gbps 万兆大带宽 VPS 实时现货榜",
    summary:
      "筛选单机端口速率达到 2Gbps / 2.5Gbps / 5Gbps / 10Gbps 的高吞吐 VPS 现货，满足大文件分发、CDN 边缘反代、流媒体拉流与高并发中转。",
    workbenchQuery: "?bw=2.5g%2B",
    predicate: (p) => Number(p._numSpecs?.bandwidthMbps || 0) >= 2000,
    pitfalls: [
      "所有 VPS 的 10Gbps 端口均为「共享突发峰值（Shared Burst）」，切勿 24 小时打满万兆，否则必然触发风控限速或清退。",
      "10Gbps 端口跑极速时几十分钟就能耗尽 1TB 流量，务必优先搭配 3TB+ 大流量包或不限流量方案。",
      "长距离高延迟（如美欧 150ms）想单连接跑满 2.5Gbps+，记得在 Linux 内核开启 BBR 拥塞控制并调大 TCP 缓冲区窗口。"
    ],
    faqs: [
      {
        q: "1Gbps 和 10Gbps 端口日常感知差距大吗？",
        a: "浏览网页差距不大，但在拉取数 GB 的 Docker/AI 模型权重、4K/8K 原盘缓冲、多用户并发下载及备份同步时，2.5G/10G 端口能缩短数倍耗时。"
      },
      {
        q: "为什么国内本地测速跑不满商家的 10Gbps？",
        a: "最终速率受限于你本地宽带上限（常见千兆即约 940Mbps）以及跨海链路丢包率；机房到国际云（AWS/Cloudflare/GitHub）内网互拉即可跑出多 Gbps 实测峰值。"
      },
      {
        q: "大带宽VPS选什么CPU架构更好？",
        a: "高带宽加密转发极其消耗单核中断性能，优先搭配 AMD EPYC 或 Ryzen 高主频处理器。"
      }
    ]
  },
  {
    slug: "ryzen-performance-vps",
    title: "AMD Ryzen 7950X/9950X高性能建站VPS",
    shortTitle: "Ryzen高性能VPS",
    headline: "AMD Ryzen 7950X / 9950X / 5950X 高主频性能建站 VPS 现货榜",
    summary:
      "专为 WordPress / WooCommerce 外贸独立站、编译构建、数据库与高算力容器筛选搭载 AMD Ryzen 高单核性能处理器的在售现货。",
    workbenchQuery: "?q=Ryzen",
    predicate: (p) => /\bryzen\b/i.test(planTextBlob(p)),
    pitfalls: [
      "PHP（WordPress）、Node.js SSR、Redis 及编译构建高度依赖单核主频，1 核 Ryzen 9950X/7950X 实测响应往往吊打 4 核老旧 Xeon E5。",
      "高性能 CPU 必须配 NVMe PCIe 4.0/5.0 固态阵列才能发挥数据库随机读写（4K IOPS）优势，避开机械盘或低速 SATA SSD。",
      "做生产建站务必启用异地自动备份（R2/S3），再顶尖的 RAID10 阵列也不能替代独立容灾备份。"
    ],
    faqs: [
      {
        q: "建站选 AMD Ryzen 还是 AMD EPYC？",
        a: "Ryzen 7950X/9950X 单核睿频高达 5.7GHz，动态网页渲染极快；EPYC（霄龙）企业级多通道内存带宽更稳。两者均远强于传统老旧志强 E5。"
      },
      {
        q: "哪些商家以真 Ryzen + NVMe 高性能著称？",
        a: "斯巴达（SpartanHost）、ZgoCloud、绿云（GreenCloud）Ryzen 系列、V.PS Performance 系列等在 Geekbench 6 与 YABS 跑分圈口碑极稳。"
      },
      {
        q: "跑外贸独立站几核几G起步合适？",
        a: "搭载 Ryzen + NVMe 的 2核 2GB–4GB 内存方案即可轻松承载日均数万 PV 的动静分离独立站。"
      }
    ]
  },
  {
    slug: "generous-traffic-vps",
    title: "大流量与不限流量落地VPS",
    shortTitle: "大流量/无限流量",
    headline: "3TB+ 大流量与不限流量（Unlimited）VPS 实时现货榜",
    summary:
      "聚合月流量 ≥ 3TB 或官方标明不限流量的高配额海外 VPS，告别月底流量焦虑，适合高吞吐数据同步、镜像源与团队共享。",
    workbenchQuery: "?traffic=3t%2B",
    predicate: (p) =>
      Boolean(p._numSpecs?.unlimitedTraffic) || Number(p._numSpecs?.trafficGb || 0) >= 3000,
    pitfalls: [
      "阅读「不限流量」背后的两种模式：一是固定百兆/200M 独享不限，二是千兆峰值用满若干 TB 后自动降速至 100Mbps 不断网（良心保底）。",
      "区分「单向计费（仅算 Outbound 出站）」与「双向计费（In+Out 合计）」——单向 3TB 在中转转发场景相当于双向 6TB！",
      "切勿在未授权不限流量机上跑 BT/PT 公网种子上传，欧美与亚太机房对版权种子投诉封机极快。"
    ],
    faqs: [
      {
        q: "真的存在不套路的无限流量VPS吗？",
        a: "存在。欧美本土骨干网带宽极便宜（如美西、德国、荷兰），以及部分台湾 HiNet / 越南 ISP 套餐确实提供达量降速不断网或百兆端口不计流量。"
      },
      {
        q: "为什么亚太回国优化线路很少给 5TB 以上大流量？",
        a: "香港/东京的 CN2 GIA 与 9929 商业带宽每 Mbps 采购成本是美欧国际带宽的数十倍，若既要低延迟又要海量流量，推荐美西优化或港日轻量+国际大流量链式架构。"
      },
      {
        q: "表格里的流量配额是怎么解析出来的？",
        a: "由规格引擎自动从商家官方购物车配置文本结构化提取，不做猜测补全。"
      }
    ]
  },
  {
    slug: "exact-stock-vps",
    title: "明示精确剩余台数紧俏VPS",
    shortTitle: "精确余量紧俏款",
    headline: "官方明示精确剩余台数（Exact Stock）紧俏 VPS 实时雷达",
    summary:
      "仅收录购物车页面直接公开真实剩余可售数量（如剩余 1–20 台，evidenceLevel=stock-count）的高透明度现货，买得到不白跑。",
    workbenchQuery: "?exact=1",
    predicate: (p) => Boolean(p._isExactStock),
    pitfalls: [
      "精确余量 ≤ 5 台的传家宝促销款与稀缺家宽往往在几十分钟内售罄，下单前仍以结算页最终锁单为准。",
      "不要盲目为「仅剩 1 台」制造的紧迫感冲动买单——高价冷门大配置宿主机本来就只切少量库存，先比对同地区月均单价。",
      "相比仅显示「立即订购」却在最后一步提示 Out of Stock 的面板，公开精确库存的商家信息透明度最高。"
    ],
    faqs: [
      {
        q: "VPS雷达的「精确余量」数字从哪里来？",
        a: "直接提取自 WHMCS / HostBill / 自研面板公开购物车返回的实时可售计数器（如 `3 Available`），属最高等级一等库存证据（stock-count）。"
      },
      {
        q: "为什么有的大牌商家不显示具体剩余台数？",
        a: "部分云厂商采用弹性资源池开满即停，不在前端暴露计数器，系统会诚实标注为「官方订购入口（库存未明示）」。"
      },
      {
        q: "余量清零后页面会更新吗？",
        a: "每次数据巡检与构建都会同步剔除已售罄记录并写入补货/售罄事件流。"
      }
    ]
  },
  {
    slug: "recent-restock-vps",
    title: "近7天最新补货与降价VPS实时榜",
    shortTitle: "近7天补货降价",
    headline: "近 7 天最新补货（Restock）与变价 VPS 实时动态榜",
    summary:
      "基于 7 天滚动事件追踪引擎，实时捕获刚从售罄恢复有货或发生价格下调/调整的在售 VPS，第一时间锁定稀缺神机放货窗口。",
    workbenchQuery: "?view=radar",
    sortMode: "recent",
    predicate: (p, ctx) =>
      Boolean(
        p._latestEvent &&
          ["restock", "price", "new"].includes(p._latestEvent.type) &&
          p._latestEventMs > 0 &&
          ctx.refNow - p._latestEventMs <= 7 * 86_400_000
      ),
    pitfalls: [
      "刚补货的热门款可能只是老用户到期释放的 1–2 台孤品（退订回流机），开出后第一时间检测 IP 是否正常可用。",
      "看到价格变动事件时，注意核对商家是否同步调整了月流量或端口配置。",
      "若想在手机端秒级收到重点商家补货提醒，建议直接关注 Telegram 播报频道 @vpsld_radar。"
    ],
    faqs: [
      {
        q: "补货事件是怎么自动识别的？",
        a: "采集器将每轮抓取结果与上一轮原子快照做状态机比对：当某 SKU 从 `unavailable` 跃迁为 `available` 即记录一条 `restock` 铁证事件。"
      },
      {
        q: "历史事件保留多久？",
        a: "在线大盘默认滚动保留最近 7 天内的最新 300 条状态跃迁与价格变动记录。"
      },
      {
        q: "如何按地区只看美西或香港的补货？",
        a: "点击页面上方「进入实时异动大盘」按钮，即可按补货/售罄/变价与目标地区自由过滤。"
      }
    ]
  }
]);

export const SEO_COMPARISONS = Object.freeze([
  {
    slug: "dmit-vs-bwh",
    leftId: "dmit",
    rightId: "bwh",
    title: "DMIT vs 搬瓦工 (BandwagonHost) 深度对比",
    shortTitle: "DMIT vs 搬瓦工",
    verdictLeft: "偏爱原生高防、美西/港日 Pro (CN2 GIA) 与 EB (CMIN2+9929) 精细线路划分、追求极致路由透明度与 IP 付费更换政策清晰的硬核玩家。",
    verdictRight: "偏爱传家宝限量年付盒（The Plan / BiggerBox）、KiwiVM 极简一键快照迁移机房，以及立享 BWHCGLUKKB 6.77% 循环折扣的稳健用户。"
  },
  {
    slug: "lisahost-vs-aaitr",
    leftId: "lisahost",
    rightId: "aaitr",
    title: "LisaHost 丽萨主机 vs AaITR 家宽对比",
    shortTitle: "LisaHost vs AaITR",
    verdictLeft: "需要美/英/台/日/新多国双ISP住宅 IP 选择面广、自带 9929/4837 大陆直连优化免中转，且希望叠加 9 折循环优惠码按月灵活试错的跨境卖家。",
    verdictRight: "专注纯粹美区 AT&T 真住宅家宽本土出口、已有成熟前置中转链路，看重美区单一本土宽带商纯净属性的垂直业务。"
  },
  {
    slug: "greencloud-vs-racknerd",
    leftId: "greencloud",
    rightId: "racknerd",
    title: "绿云 (GreenCloud) vs RackNerd 性价比对比",
    shortTitle: "绿云 vs RackNerd",
    verdictLeft: "追求日本东京/大阪软银与 IIJ 直连、新加坡大带宽，或需要 AMD Ryzen / EPYC 大内存高算力年付建站的用户。",
    verdictRight: "预算极致敏感（$10–$20/年）、主要跑北美多机房轻量探针/博客/Docker 容器，看重全天候工单秒回的老牌白菜价年付用户。"
  },
  {
    slug: "vps-vs-dmit",
    leftId: "vps",
    rightId: "dmit",
    title: "V.PS vs DMIT 精品回国优化线路对比",
    shortTitle: "V.PS vs DMIT",
    verdictLeft: "需要德国法兰克福/阿姆斯特丹欧洲 9929/CN2 精品回国，以及东京/圣何塞软银与三网优化多洲覆盖的欧洲与亚太建站业务。",
    verdictRight: "聚焦美西洛杉矶、中国香港与东京顶级 CN2 GIA / CMIN2 旗舰专线级低抖动表现，预算充裕追求晚高峰零妥协的核心生产业务。"
  },
  {
    slug: "saltyfish-vs-rfc",
    leftId: "saltyfish",
    rightId: "rfc",
    title: "咸鱼云 (SaltyFish) vs RFCHOST 精品线路对比",
    shortTitle: "咸鱼云 vs RFCHOST",
    verdictLeft: "主看美西圣何塞与德国法兰克福 9929 / CN2 GIA / CMIN2 季付年付常规补货，希望以中等预算拿下稳健三网优化的实用派。",
    verdictRight: "追求港日美 CTC / Jinx 等高阶定制三网精品回程与亚太内网互联生态、热衷蹲守稀缺批次放货的进阶线路玩家。"
  },
  {
    slug: "zgovps-vs-greencloud",
    leftId: "zgovps",
    rightId: "greencloud",
    title: "ZgoCloud vs 绿云 (GreenCloud) 硬件与线路对比",
    shortTitle: "ZgoCloud vs 绿云",
    verdictLeft: "看重全系最新一代 AMD Ryzen 7950X/9950X + EPYC Genoa 满血算力，兼顾洛杉矶 9929/CMIN2 回国优化与美区原生 IP 的高性能用户。",
    verdictRight: "需要全球 20+ 机房广泛布局（尤其日本/新加坡/越南亚太节点）与多样化三年付/年付大内存促销方案的老牌多机房用户。"
  },
  {
    slug: "bwh-vs-rfc",
    leftId: "bwh",
    rightId: "rfc",
    title: "搬瓦工 (BandwagonHost) vs RFCHOST 对比",
    shortTitle: "搬瓦工 vs RFCHOST",
    verdictLeft: "看重近十年零跑路顶级信誉、DC6/DC9 美西 CN2 GIA 行业基准稳定性、30 天退款保障及多机房自由切换的省心主力选择。",
    verdictRight: "侧重香港、日本与美西细分路由调优、灵活月付试水以及高口碑小而美精品线路的发烧友。"
  },
  {
    slug: "lisahost-vs-usvps24",
    leftId: "lisahost",
    rightId: "usvps24",
    title: "丽萨主机 (LisaHost) vs USVPS24 美国家宽对比",
    shortTitle: "丽萨主机 vs USVPS24",
    verdictLeft: "希望一站式拥有美西 9929/4837 回国优化直连 + 美/英/台/日双ISP住宅属性，无需自己折腾中转链路的跨境直播与运营团队。",
    verdictRight: "专门针对美国本土 Verizon / AT&T / Frontier 多州住宅宽带细分运营商做多地域分散部署的美区垂直矩阵用户。"
  },
  {
    slug: "spartan-vs-dmit",
    leftId: "spartan",
    rightId: "dmit",
    title: "斯巴达 (SpartanHost) vs DMIT 美西建站对比",
    shortTitle: "斯巴达 vs DMIT",
    verdictLeft: "面向高并发建站或易受攻击业务，看重西雅图 Cera 高防 DDoS 清洗 + AMD Ryzen 高主频 + 联通 4837 均衡性价比。",
    verdictRight: "对国内三网晚高峰延迟与零丢包要求严苛，首选洛杉矶 CN2 GIA / CMIN2 高优骨干网的企业与跨境核心节点。"
  },
  {
    slug: "zorocloud-vs-lisahost",
    leftId: "zorocloud",
    rightId: "lisahost",
    title: "ZoroCloud vs 丽萨主机 (LisaHost) 跨境家宽对比",
    shortTitle: "ZoroCloud vs 丽萨主机",
    verdictLeft: "同时关注美英双ISP住宅款与港美深港/回国优化高带宽专线产品线，追求同品牌内中转+落地组合搭配。",
    verdictRight: "专注各地区原生/双ISP住宅家宽多年、产品线粒度极细（含静态/动态与不限流量款）且提供全场 9 折循环优惠码的成熟家宽选择。"
  },
  {
    slug: "racknerd-vs-bwh",
    leftId: "racknerd",
    rightId: "bwh",
    title: "RackNerd vs 搬瓦工 (BandwagonHost) 入门与旗舰对比",
    shortTitle: "RackNerd vs 搬瓦工",
    verdictLeft: "年预算仅需百元人民币以内、用于学习 Linux 运维、跑海外轻量服务或搭配 CDN 建站的高性价比入门首选。",
    verdictRight: "预算约 $46–$169/年，追求直连中国大陆三网晚高峰丝滑秒开、无需折腾 CDN 优选的旗舰 CN2 GIA 一步到位方案。"
  },
  {
    slug: "vps-vs-zgovps",
    leftId: "vps",
    rightId: "zgovps",
    title: "V.PS vs ZgoCloud 欧亚与美西优化对比",
    shortTitle: "V.PS vs ZgoCloud",
    verdictLeft: "业务重心在欧洲（法兰克福/伦敦/阿姆斯特丹）与日本东京老牌 xTom 骨干网，追求长期稳健建站。",
    verdictRight: "业务重心在美西洛杉矶 9929/CMIN2 优化及德日高主频 Ryzen 9950X 极致跑分性价比。"
  }
]);

const REGION_LABELS_ZH = Object.freeze({
  US: "美国",
  HK: "香港",
  JP: "日本",
  TW: "台湾",
  SG: "新加坡",
  KR: "韩国",
  UK: "英国",
  GB: "英国",
  DE: "德国",
  EU: "欧洲",
  CA: "加拿大",
  AU: "澳洲",
  VN: "越南",
  MY: "马来西亚",
  TH: "泰国",
  APAC: "亚太",
  other: "全球多地"
});

function safeJsonLd(value) {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function escapeXml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function mdSafe(value) {
  return plain(value)
    .replaceAll("|", "·")
    .replaceAll("[", "(")
    .replaceAll("]", ")");
}

function sanitizeSiteOrigin(rawUrl) {
  const site = new URL(rawUrl);
  if (site.protocol !== "https:" || site.pathname !== "/" || site.search || site.hash) {
    throw new Error("SITE_URL must be an HTTPS origin with a trailing slash");
  }
  return site;
}

function writePageFile(outDir, relPath, content) {
  const fullPath = join(outDir, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function formatIsoDay(isoString) {
  const ms = Date.parse(String(isoString || ""));
  if (!Number.isFinite(ms)) return "2026-11-27";
  return new Date(ms).toISOString().slice(0, 10);
}

function formatUtcReadable(isoString) {
  const ms = Date.parse(String(isoString || ""));
  if (!Number.isFinite(ms)) return "实时巡检";
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function healthLabelZh(state) {
  switch (state) {
    case "healthy":
      return "实时在售";
    case "partial":
      return "部分可达";
    case "soldout":
      return "当前售罄";
    case "blocked":
      return "WAF受阻/待核验";
    case "unmonitored":
      return "名录收录";
    default:
      return "采集核验中";
  }
}

function sortPlansForSeo(plans, mode = "default") {
  return [...plans].sort((a, b) => {
    const aAvail = a.status === "available" ? 0 : a.status === "unknown" ? 1 : 2;
    const bAvail = b.status === "available" ? 0 : b.status === "unknown" ? 1 : 2;
    if (aAvail !== bAvail) return aAvail - bAvail;

    if (mode === "recent") {
      if ((b._latestEventMs || 0) !== (a._latestEventMs || 0)) {
        return (b._latestEventMs || 0) - (a._latestEventMs || 0);
      }
    }

    const aNat = a._classify?.isNat ? 1 : 0;
    const bNat = b._classify?.isNat ? 1 : 0;
    if (aNat !== bNat) return aNat - bNat;

    const aCny = Number.isFinite(a._pricing?.cnyMonthly) && a._pricing.cnyMonthly > 0 ? a._pricing.cnyMonthly : Infinity;
    const bCny = Number.isFinite(b._pricing?.cnyMonthly) && b._pricing.cnyMonthly > 0 ? b._pricing.cnyMonthly : Infinity;
    if (aCny !== bCny) return aCny - bCny;

    return comparePrices(a, b);
  });
}

function minMonthlyCny(plans) {
  let min = Infinity;
  for (const p of plans) {
    if (
      p.status === "available" &&
      !p.diagnostic &&
      !p._classify?.isNat &&
      p._pricing?.fxValid === true &&
      !p._pricing?.quote?.baseOnly &&
      Number.isFinite(p._pricing?.cnyMonthly) &&
      p._pricing.cnyMonthly > 0 &&
      p._pricing.cnyMonthly < min
    ) {
      min = p._pricing.cnyMonthly;
    }
  }
  return Number.isFinite(min) ? min : null;
}

function formatSpecSummary(plan, lang = "zh") {
  const s = plan._specs || {};
  const parts = [s.cpu, s.memory, s.disk, s.bandwidth, s.traffic]
    .map((v) => plain(v))
    .filter((v) => v && v !== "未标明");
  if (parts.length > 0) return parts.join(" · ");
  const fallback = [plain(plan.hardware), plain(plan.bandwidth)].filter(Boolean).join(" · ");
  return fallback || (lang === "en" ? "See official cart" : "以官方订购页为准");
}

function formatRouteSummary(plan, lang = "zh") {
  const cls = plan._classify || {};
  const badges = [];
  if (lang === "en") {
    if (cls.isDualIsp) badges.push("Dual-ISP");
    else if (cls.isResidential) badges.push("Residential ISP");
    else if (cls.isNativeIp) badges.push("Native IP");
    if (cls.isNat) badges.push("NAT Shared");
    const routeTxt = plain(plan.route);
    if (/cn2\s*gia/i.test(routeTxt)) badges.push("CN2 GIA");
    else if (/cn2/i.test(routeTxt)) badges.push("CN2");
    if (/9929/.test(routeTxt)) badges.push("CUII 9929");
    if (/cmin2|58807/i.test(routeTxt)) badges.push("CMIN2");
    if (/4837/.test(routeTxt)) badges.push("CU 4837");
    if (/softbank|软银/i.test(routeTxt)) badges.push("SoftBank");
    if (/iij/i.test(routeTxt)) badges.push("IIJ");
    if (/hinet|中华电信/i.test(routeTxt)) badges.push("HiNet");
    return badges.join(" · ") || routeTxt || "Standard BGP";
  }
  if (cls.ipTier?.label) badges.push(cls.ipTier.label);
  if (cls.routeProfile?.headline && !badges.includes(cls.routeProfile.headline)) {
    badges.push(cls.routeProfile.headline);
  }
  const routeRaw = plain(plan.route);
  if (badges.length === 0 && routeRaw) badges.push(routeRaw);
  return badges.join(" · ") || "国际标准路由";
}

function formatStockBadge(plan, lang = "zh") {
  if (plan.status === "available") {
    if (plan._isExactStock && Number.isInteger(plan.stockCount)) {
      return {
        tone: plan.stockCount <= 5 ? "warn" : "ok",
        text: lang === "en" ? `${plan.stockCount} in stock` : `余量 ${plan.stockCount} 台`
      };
    }
    return {
      tone: "ok",
      text: lang === "en" ? "In Stock" : plain(plan.statusLabel) || "现货在售"
    };
  }
  if (plan.status === "unavailable") {
    return {
      tone: "danger",
      text: lang === "en" ? "Sold Out" : "当前售罄"
    };
  }
  return {
    tone: "neutral",
    text: lang === "en" ? "Check Cart" : plain(plan.statusLabel) || "待核验"
  };
}

function buildSeoStylesheet() {
  return `
:root,[data-theme="light"]{
  color-scheme:light;
  --bg-canvas:#edf4fb;--bg-surface:#ffffff;--bg-surface-2:#f6f9fd;--bg-subtle:#eaf0f8;
  --border-subtle:#e3ebf5;--border-default:#d5e0ee;--border-strong:#b6c7de;
  --ink-primary:#0f172a;--ink-secondary:#334155;--ink-muted:#5b6b82;
  --accent:#2563eb;--accent-hover:#1d4ed8;--accent-soft:#eff6ff;--accent-border:#93c5fd;
  --ok-fg:#047857;--ok-bg:#ecfdf5;--ok-border:#6ee7b7;
  --warn-fg:#b45309;--warn-bg:#fffbeb;--warn-border:#fcd34d;
  --danger-fg:#e11d48;--danger-bg:#fff1f2;--danger-border:#fda4af;
  --neutral-fg:#475569;--neutral-bg:#f1f5f9;--neutral-border:#cbd5e1;
  --purple-fg:#7c3aed;--purple-bg:#f5f3ff;--purple-border:#c4b5fd;
  --price-cny:#d97706;
  --shadow-sm:0 4px 14px rgba(30,64,175,.06),0 1px 3px rgba(15,23,42,.04);
  --font-sans:-apple-system,BlinkMacSystemFont,"Inter","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC",sans-serif;
  --font-mono:"JetBrains Mono","SF Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
}
[data-theme="dark"]{
  color-scheme:dark;
  --bg-canvas:#080d19;--bg-surface:#111827;--bg-surface-2:#151f32;--bg-subtle:#1c2840;
  --border-subtle:#1e293b;--border-default:#28354c;--border-strong:#3b4d6b;
  --ink-primary:#f1f5f9;--ink-secondary:#cbd5e1;--ink-muted:#94a3b8;
  --accent:#3b82f6;--accent-hover:#60a5fa;--accent-soft:rgba(59,130,246,.16);--accent-border:rgba(96,165,250,.42);
  --ok-fg:#34d399;--ok-bg:rgba(16,185,129,.15);--ok-border:rgba(52,211,153,.36);
  --warn-fg:#fbbf24;--warn-bg:rgba(245,158,11,.15);--warn-border:rgba(251,191,36,.36);
  --danger-fg:#fb7185;--danger-bg:rgba(244,63,94,.16);--danger-border:rgba(251,113,133,.36);
  --neutral-fg:#94a3b8;--neutral-bg:rgba(148,163,184,.12);--neutral-border:rgba(148,163,184,.26);
  --purple-fg:#c084fc;--purple-bg:rgba(168,85,247,.16);--purple-border:rgba(192,132,252,.36);
  --price-cny:#fbbf24;
  --shadow-sm:0 4px 12px rgba(0,0,0,.46);
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg-canvas);color:var(--ink-primary);font:14px/1.6 var(--font-sans);-webkit-font-smoothing:antialiased}
a{color:var(--accent);text-decoration:none}
a:hover{color:var(--accent-hover);text-decoration:underline}
.topbar{position:sticky;top:0;z-index:30;background:var(--bg-surface);border-bottom:1px solid var(--border-default);box-shadow:var(--shadow-sm)}
.topbar-inner{max-width:1240px;margin:0 auto;padding:10px 18px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.brand{display:inline-flex;align-items:center;gap:8px;font-weight:700;font-size:15px;color:var(--ink-primary);text-decoration:none}
.brand-dot{width:9px;height:9px;border-radius:999px;background:#10b981;box-shadow:0 0 0 3px rgba(16,185,129,.22)}
.nav-links{display:flex;align-items:center;gap:14px;flex-wrap:wrap;font-size:13px}
.nav-links a{color:var(--ink-secondary);font-weight:500}
.nav-links a:hover{color:var(--accent)}
.theme-btn{border:1px solid var(--border-default);background:var(--bg-surface-2);color:var(--ink-secondary);border-radius:999px;padding:4px 11px;font-size:12px;cursor:pointer;font-family:inherit}
.container{max-width:1240px;margin:0 auto;padding:20px 18px 56px}
.breadcrumb{font-size:12px;color:var(--ink-muted);margin-bottom:14px;display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.card{background:var(--bg-surface);border:1px solid var(--border-default);border-radius:12px;padding:20px;margin-bottom:18px;box-shadow:var(--shadow-sm)}
.hero-title{margin:0 0 8px;font-size:24px;line-height:1.3;letter-spacing:-.01em}
.hero-sub{margin:0 0 16px;color:var(--ink-secondary);font-size:14px;max-width:920px}
.kpi-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(155px,1fr));gap:10px;margin:16px 0}
.kpi{background:var(--bg-surface-2);border:1px solid var(--border-subtle);border-radius:9px;padding:11px 13px}
.kpi-label{font-size:12px;color:var(--ink-muted)}
.kpi-val{font-size:19px;font-weight:700;font-family:var(--font-mono);margin-top:2px;color:var(--ink-primary)}
.cta-row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:14px}
.btn-primary{display:inline-flex;align-items:center;gap:6px;background:linear-gradient(135deg,#2563eb 0%,#4f46e5 100%);color:#fff;padding:8px 15px;border-radius:8px;font-weight:600;font-size:13px;text-decoration:none}
.btn-primary:hover{color:#fff;opacity:.94;text-decoration:none}
.btn-outline{display:inline-flex;align-items:center;gap:6px;background:var(--bg-surface-2);border:1px solid var(--border-strong);color:var(--ink-primary);padding:7px 14px;border-radius:8px;font-weight:600;font-size:13px;text-decoration:none}
.btn-go{display:inline-flex;align-items:center;background:var(--accent-soft);border:1px solid var(--accent-border);color:var(--accent);padding:4px 10px;border-radius:6px;font-weight:600;font-size:12px;white-space:nowrap}
.btn-go:hover{background:var(--accent);color:#fff;text-decoration:none}
.promo-box{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;background:var(--purple-bg);border:1px solid var(--purple-border);border-radius:10px;padding:12px 15px;margin-top:14px}
.promo-code{font-family:var(--font-mono);font-weight:700;font-size:14px;color:var(--purple-fg);background:var(--bg-surface);padding:3px 9px;border-radius:6px;border:1px dashed var(--purple-border)}
.copy-btn{border:1px solid var(--purple-border);background:var(--bg-surface);color:var(--purple-fg);border-radius:6px;padding:4px 10px;font-size:12px;font-weight:600;cursor:pointer}
.tag-row{display:flex;gap:7px;flex-wrap:wrap;margin:10px 0}
.badge{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;border:1px solid var(--neutral-border);background:var(--neutral-bg);color:var(--neutral-fg)}
.badge-ok{background:var(--ok-bg);border-color:var(--ok-border);color:var(--ok-fg)}
.badge-warn{background:var(--warn-bg);border-color:var(--warn-border);color:var(--warn-fg)}
.badge-danger{background:var(--danger-bg);border-color:var(--danger-border);color:var(--danger-fg)}
.badge-accent{background:var(--accent-soft);border-color:var(--accent-border);color:var(--accent)}
.sec-title{margin:0 0 12px;font-size:18px;line-height:1.35}
.table-wrap{overflow-x:auto;border:1px solid var(--border-default);border-radius:10px}
table{width:100%;border-collapse:collapse;font-size:13px;min-width:720px}
th,td{padding:10px 12px;text-align:left;border-bottom:1px solid var(--border-subtle);vertical-align:middle}
th{background:var(--bg-surface-2);color:var(--ink-secondary);font-weight:600;font-size:12px;white-space:nowrap}
tr:last-child td{border-bottom:none}
tr:hover td{background:var(--bg-surface-2)}
.mono{font-family:var(--font-mono)}
.cny-hint{display:block;font-size:12px;color:var(--price-cny);font-family:var(--font-mono);font-weight:600}
.guide-list{margin:0;padding-left:18px;color:var(--ink-secondary)}
.guide-list li{margin-bottom:8px}
details.faq-item{border:1px solid var(--border-subtle);border-radius:8px;padding:11px 14px;margin-bottom:9px;background:var(--bg-surface-2)}
details.faq-item summary{font-weight:600;cursor:pointer;color:var(--ink-primary)}
details.faq-item p{margin:8px 0 0;color:var(--ink-secondary);font-size:13px}
.hub-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:9px}
.hub-link{display:block;padding:9px 12px;border:1px solid var(--border-subtle);border-radius:8px;background:var(--bg-surface-2);color:var(--ink-primary);font-size:13px;font-weight:500}
.hub-link:hover{border-color:var(--accent-border);text-decoration:none}
.hub-link small{display:block;color:var(--ink-muted);font-size:11px;margin-top:2px;font-weight:400}
.footer{margin-top:28px;padding-top:18px;border-top:1px solid var(--border-default);font-size:12px;color:var(--ink-muted);display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}
@media (max-width:640px){.hero-title{font-size:20px}.card{padding:15px}}
`.trim();
}

function renderHtmlShell({
  lang = "zh-CN",
  title,
  description,
  canonicalUrl,
  robots = "index, follow",
  siteHref,
  alternates = [],
  jsonLd = [],
  breadcrumbs = [],
  bodyHtml,
  updatedLabel
}) {
  const isEn = lang.startsWith("en");
  const altLinks = alternates
    .map(
      (a) =>
        `    <link rel="alternate" hreflang="${escapeHtml(a.hreflang)}" href="${escapeHtml(a.href)}" />`
    )
    .join("\n");
  const jsonLdBlocks = jsonLd
    .map((item) => `    <script type="application/ld+json">${safeJsonLd(item)}</script>`)
    .join("\n");

  const crumbHtml = breadcrumbs.length
    ? `<nav class="breadcrumb" aria-label="${isEn ? "Breadcrumb" : "面包屑导航"}">${breadcrumbs
        .map((b, idx) =>
          idx === breadcrumbs.length - 1
            ? `<span>${escapeHtml(b.name)}</span>`
            : `<a href="${escapeHtml(b.url)}">${escapeHtml(b.name)}</a><span>/</span>`
        )
        .join("")}</nav>`
    : "";

  return `<!doctype html>
<html lang="${escapeHtml(lang)}" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <meta name="robots" content="${escapeHtml(robots)}" />
    <title>${escapeHtml(title)}</title>
    <meta name="description" content="${escapeHtml(description)}" />
    <link rel="canonical" href="${escapeHtml(canonicalUrl)}" />
${altLinks ? `${altLinks}\n` : ""}    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="VPS雷达 (vpsld)" />
    <meta property="og:locale" content="${isEn ? "en_US" : "zh_CN"}" />
    <meta property="og:title" content="${escapeHtml(title)}" />
    <meta property="og:description" content="${escapeHtml(description)}" />
    <meta property="og:url" content="${escapeHtml(canonicalUrl)}" />
    <meta property="og:image" content="${escapeHtml(`${siteHref}assets/inventory-preview.png`)}" />
    <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
    <script>
      try {
        const t = localStorage.getItem("resnode-radar:theme:v4");
        if (t === "dark" || t === "light") {
          document.documentElement.setAttribute("data-theme", t);
          document.documentElement.classList.toggle("dark", t === "dark");
        }
      } catch {}
    </script>
    <style>${buildSeoStylesheet()}</style>
${jsonLdBlocks}
  </head>
  <body>
    <header class="topbar">
      <div class="topbar-inner">
        <a class="brand" href="${escapeHtml(siteHref)}">
          <span class="brand-dot" aria-hidden="true"></span>
          <span>${isEn ? "VPS Radar (vpsld)" : "VPS雷达 · vpsld"}</span>
        </a>
        <nav class="nav-links" aria-label="${isEn ? "Primary" : "主导航"}">
          <a href="${escapeHtml(siteHref)}">${isEn ? "Live Workbench" : "实时筛选工作台"}</a>
          <a href="${escapeHtml(`${siteHref}topic/us-isp-vps/`)}">${isEn ? "ISP Topics" : "真家宽专题"}</a>
          <a href="${escapeHtml(`${siteHref}topic/cn2-gia-vps/`)}">${isEn ? "CN2 GIA" : "回国优线"}</a>
          <a href="${escapeHtml(`${siteHref}vs/dmit-vs-bwh/`)}">${isEn ? "Comparisons" : "商家横评"}</a>
          <a href="${escapeHtml(`${siteHref}en/`)}">English</a>
          <a href="${escapeHtml(`${siteHref}llms.txt`)}">llms.txt</a>
          <button type="button" class="theme-btn" id="seo-theme-toggle">${isEn ? "Theme" : "浅/深色"}</button>
        </nav>
      </div>
    </header>
    <main class="container">
      ${crumbHtml}
      ${bodyHtml}
      <footer class="footer">
        <div>
          ${
            isEn
              ? `Snapshot synced: ${escapeHtml(updatedLabel)} · Official cart verification every 20 min · Original billing currency preserved with ECB 7-day FX reference.`
              : `监控快照同步：${escapeHtml(updatedLabel)} · 每 20 分钟自动核验官方公开页 · 保留原币种账单并附欧洲央行（ECB）7日内参考折算。`
          }
        </div>
        <div>
          <a href="${escapeHtml(DEFAULT_COMMUNITY_CONFIG.telegramChannelUrl)}" rel="noopener noreferrer" target="_blank">${escapeHtml(DEFAULT_COMMUNITY_CONFIG.telegramChannelHandle)}</a>
          · <a href="${escapeHtml(`${siteHref}llms.txt`)}">llms.txt</a>
          · <a href="${escapeHtml(`${siteHref}llms-full.txt`)}">llms-full.txt</a>
          · <a href="${escapeHtml(`${siteHref}sitemap.xml`)}">Sitemap</a>
        </div>
      </footer>
    </main>
    <script>
      document.getElementById("seo-theme-toggle")?.addEventListener("click", () => {
        const cur = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
        document.documentElement.setAttribute("data-theme", cur);
        document.documentElement.classList.toggle("dark", cur === "dark");
        try { localStorage.setItem("resnode-radar:theme:v4", cur); } catch {}
      });
      document.querySelectorAll("[data-copy-code]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const code = btn.getAttribute("data-copy-code") || "";
          if (!code) return;
          try {
            await navigator.clipboard.writeText(code);
            const prev = btn.textContent;
            btn.textContent = "已复制 ✓";
            setTimeout(() => { btn.textContent = prev; }, 1600);
          } catch {}
        });
      });
    </script>
  </body>
</html>
`;
}

function renderPlansTable(plans, { siteHref, showProvider = true, lang = "zh", maxRows = 40 } = {}) {
  const isEn = lang.startsWith("en");
  const rows = plans.slice(0, maxRows);
  if (rows.length === 0) {
    return `<p style="color:var(--ink-muted);margin:8px 0 0">${
      isEn
        ? "No live verified plans match this filter in the current 20-minute crawl cycle. Open the interactive workbench to inspect historical restock events."
        : "当前 20 分钟巡检周期内暂无符合条件的公开在售套餐（可能处于临时售罄或源站 WAF 防护中），建议前往实时工作台查看补货记录。"
    }</p>`;
  }

  const headHtml = isEn
    ? `<tr>
        ${showProvider ? "<th>Provider</th>" : ""}
        <th>Plan</th>
        <th>Location</th>
        <th>Specs</th>
        <th>Network / IP</th>
        <th>Billing &amp; CNY Ref</th>
        <th>Stock</th>
        <th>Official Cart</th>
      </tr>`
    : `<tr>
        ${showProvider ? "<th>商家</th>" : ""}
        <th>套餐方案</th>
        <th>地区</th>
        <th>核心配置</th>
        <th>线路与IP属性</th>
        <th>原币种报价 / 月均折算</th>
        <th>实时库存</th>
        <th>官方直达</th>
      </tr>`;

  const bodyRows = rows
    .map((p) => {
      const provId = p._providerId || p.providerId || "";
      const provName = plain(p._providerName || p.provider) || provId;
      const provHref = provId ? `${siteHref}vps/${encodeURIComponent(provId)}/` : siteHref;
      const goHref = provId
        ? buildGoUrl(provId, {
            targetUrl: p.orderUrl || p.sourceUrl || "",
            productId: p.id || "",
            src: "seo"
          })
        : p.orderUrl || p.sourceUrl || siteHref;
      const stock = formatStockBadge(p, lang);
      const cnyLabel =
        p._pricing?.fxValid && Number.isFinite(p._pricing?.cnyMonthly) && p._pricing.cnyMonthly > 0
          ? `${formatCny(p._pricing.cnyMonthly)}/${isEn ? "mo" : "月"}`
          : "";
      const locText = `${p._flag || ""} ${plain(p._location?.primary || p.region || (isEn ? "Global" : "待核验"))}`.trim();
      const primaryTag = !isEn && p._primaryPlanTag?.shortLabel
        ? ` <span class="badge badge-accent">${escapeHtml(p._primaryPlanTag.shortLabel)}</span>`
        : "";

      return `<tr>
        ${
          showProvider
            ? `<td><a href="${escapeHtml(provHref)}"><strong>${escapeHtml(provName)}</strong></a></td>`
            : ""
        }
        <td><strong>${escapeHtml(plain(p.name) || "VPS Plan")}</strong>${primaryTag}</td>
        <td>${escapeHtml(locText)}</td>
        <td>${escapeHtml(formatSpecSummary(p, lang))}</td>
        <td>${escapeHtml(formatRouteSummary(p, lang))}</td>
        <td class="mono">
          ${escapeHtml(plain(p._pricing?.displayLabel || p.price || "-"))}
          ${cnyLabel ? `<span class="cny-hint">≈ ${escapeHtml(cnyLabel)}</span>` : ""}
        </td>
        <td><span class="badge badge-${escapeHtml(stock.tone)}">${escapeHtml(stock.text)}</span></td>
        <td><a class="btn-go" href="${escapeHtml(goHref)}" rel="sponsored nofollow noopener" target="_blank">${
          isEn ? "Order →" : "去订购 →"
        }</a></td>
      </tr>`;
    })
    .join("\n");

  return `<div class="table-wrap"><table><thead>${headHtml}</thead><tbody>${bodyRows}</tbody></table></div>`;
}

function buildBreadcrumbJsonLd(items) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: item.name,
      item: item.url
    }))
  };
}

function buildFaqJsonLd(faqs) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqs.map((f) => ({
      "@type": "Question",
      name: f.q,
      acceptedAnswer: {
        "@type": "Answer",
        text: f.a
      }
    }))
  };
}

function buildItemListJsonLd(name, url, plans, siteHref) {
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name,
    url,
    numberOfItems: plans.length,
    itemListElement: plans.slice(0, 20).map((p, idx) => {
      const provId = p._providerId || p.providerId || "";
      const itemUrl = provId
        ? `${siteHref}vps/${encodeURIComponent(provId)}/`
        : siteHref;
      const offer = {
        "@type": "Offer",
        availability:
          p.status === "available"
            ? "https://schema.org/InStock"
            : "https://schema.org/OutOfStock",
        url: itemUrl
      };
      if (Number.isFinite(p._pricing?.quote?.amount) && p._pricing?.quote?.currency) {
        offer.price = String(p._pricing.quote.amount);
        offer.priceCurrency = p._pricing.quote.currency;
      }
      return {
        "@type": "ListItem",
        position: idx + 1,
        item: {
          "@type": "Product",
          name: `${plain(p._providerName || p.provider)} ${plain(p.name)}`.trim(),
          brand: { "@type": "Brand", name: plain(p._providerName || p.provider) || "VPS" },
          description: `${formatSpecSummary(p)} · ${formatRouteSummary(p)}`,
          offers: offer
        }
      };
    })
  };
}

function enrichHomepageHtml(outDir, { siteHref, stats, updatedLabel }) {
  const indexPath = join(outDir, "index.html");
  if (!existsSync(indexPath)) return;
  let html = readFileSync(indexPath, "utf8");

  const homeFaq = [
    {
      q: "VPS雷达 (vpsld) 的库存和价格数据多久更新一次？",
      a: "系统每 20 分钟自动直连 121 家海外 VPS 与双ISP住宅家宽商家公开购物车巡检，保留原币种账单并附欧洲央行（ECB）7日内有效汇率折算。"
    },
    {
      q: "如何筛选真正的双ISP住宅家宽与 CN2 GIA / 9929 / CMIN2 优化线路？",
      a: "可直接在首页工作台切换「真家宽 / 双ISP」赛道或选择 CN2、9929、CMIN2、4837、HiNet 路由条件，也可直接访问对应专题聚合页。"
    }
  ];

  const graphJsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebSite",
        "@id": `${siteHref}#website`,
        name: "VPS雷达 (vpsld)",
        alternateName: ["ResNode Radar", "vpsld.com"],
        url: siteHref,
        inLanguage: ["zh-CN", "en"],
        potentialAction: {
          "@type": "SearchAction",
          target: `${siteHref}?q={search_term_string}`,
          "query-input": "required name=search_term_string"
        }
      },
      {
        "@type": "Dataset",
        "@id": `${siteHref}#dataset`,
        name: "VPS雷达全网 VPS 与双ISP住宅家宽实时库存数据集",
        description:
          "涵盖 121 家海外主机商公开在售状态、精确库存台数、三网回国线路（CN2 GIA / 9929 / CMIN2 / 4837）与双ISP住宅属性核验快照。",
        url: siteHref,
        license: "https://opensource.org/licenses/MIT",
        isAccessibleForFree: true,
        dateModified: stats.generatedAtIso,
        creator: {
          "@type": "Organization",
          name: "VPS雷达 (vpsld)",
          url: siteHref
        },
        variableMeasured: [
          "Real-time stock availability",
          "Exact remaining unit count",
          "Dual-ISP residential IP classification",
          "CN2 GIA / AS9929 / CMIN2 route telemetry",
          "ECB CNY monthly reference price"
        ]
      },
      {
        "@type": "FAQPage",
        "@id": `${siteHref}#faq`,
        mainEntity: homeFaq.map((f) => ({
          "@type": "Question",
          name: f.q,
          acceptedAnswer: { "@type": "Answer", text: f.a }
        }))
      }
    ]
  };

  const headAdditions = [
    `    <link rel="alternate" hreflang="zh-CN" href="${escapeHtml(siteHref)}" />`,
    `    <link rel="alternate" hreflang="en" href="${escapeHtml(`${siteHref}en/`)}" />`,
    `    <link rel="alternate" hreflang="x-default" href="${escapeHtml(siteHref)}" />`,
    `    <script type="application/ld+json">${safeJsonLd(graphJsonLd)}</script>`
  ].join("\n");

  if (!html.includes('hreflang="en"')) {
    html = html.replace("</head>", `${headAdditions}\n  </head>`);
  }

  const noscriptHtml = `<noscript>
      <div style="max-width:960px;margin:28px auto;padding:20px;border:1px solid #dce1ea;border-radius:10px;background:#fff;color:#0f172a;line-height:1.65">
        <h1 style="margin:0 0 8px;font-size:20px">VPS雷达 (vpsld) · 全网 VPS 与双ISP住宅家宽实时库存大盘</h1>
        <p style="margin:0 0 12px">最新巡检时间：${escapeHtml(updatedLabel)} · 监控商家 <strong>${stats.providerCount}</strong> 家 · 在售现货 <strong>${stats.availableCount}</strong> 款 · 明示精确余量 <strong>${stats.exactStockCount}</strong> 款 · 真住宅/双ISP现货 <strong>${stats.residentialCount}</strong> 款。</p>
        <p style="margin:0 0 8px"><strong>核心直达专题与 AI 索引：</strong></p>
        <ul style="margin:0;padding-left:18px">
          <li><a href="${escapeHtml(`${siteHref}topic/us-isp-vps/`)}">美国双ISP真住宅家宽VPS现货榜</a> · <a href="${escapeHtml(`${siteHref}topic/tiktok-residential-vps/`)}">TikTok直播住宅IP VPS</a></li>
          <li><a href="${escapeHtml(`${siteHref}topic/cn2-gia-vps/`)}">电信CN2 GIA回国优化VPS</a> · <a href="${escapeHtml(`${siteHref}topic/cu-9929-vps/`)}">联通9929精品网VPS</a> · <a href="${escapeHtml(`${siteHref}topic/cmin2-vps/`)}">移动CMIN2专线优化VPS</a></li>
          <li><a href="${escapeHtml(`${siteHref}topic/hk-vps/`)}">中国香港低延迟VPS现货</a> · <a href="${escapeHtml(`${siteHref}topic/jp-vps/`)}">日本软银/IIJ/CN2 VPS</a> · <a href="${escapeHtml(`${siteHref}topic/budget-annual-vps/`)}">年付特惠便宜VPS推荐榜</a></li>
          <li><a href="${escapeHtml(`${siteHref}vs/dmit-vs-bwh/`)}">DMIT vs 搬瓦工深度对比</a> · <a href="${escapeHtml(`${siteHref}vs/lisahost-vs-aaitr/`)}">LisaHost vs AaITR 家宽对比</a></li>
          <li><a href="${escapeHtml(`${siteHref}en/`)}">English Global Hub</a> · <a href="${escapeHtml(`${siteHref}llms.txt`)}">llms.txt</a> · <a href="${escapeHtml(`${siteHref}llms-full.txt`)}">llms-full.txt</a></li>
        </ul>
      </div>
    </noscript>`;

  html = html.replace(/<noscript>[\s\S]*?<\/noscript>/i, noscriptHtml);
  writeFileSync(indexPath, html, "utf8");
}

function buildLlmsTxt({ siteHref, stats, updatedLabel, indexableTopics }) {
  const topTopics = indexableTopics.slice(0, 12);
  return `# VPS雷达 (vpsld) — Real-Time VPS & Residential ISP Stock Telemetry

> VPS雷达 (${siteHref}) is an automated, evidence-backed real-time inventory, route-classification, and price-tracking radar covering ${stats.providerCount} global VPS and Dual-ISP residential broadband providers. Crawled every 20 minutes directly from official shopping carts with zero fabricated stock claims.

## Verification Methodology & Data Integrity
- **20-Minute Official Cart Crawl**: Continuously inspects WHMCS, HostBill, Blesta, and official public catalog APIs across ${stats.providerCount} providers (${stats.totalRecords} tracked entries, ${stats.availableCount} currently in stock, ${stats.exactStockCount} reporting exact remaining unit counts).
- **Strict Dual-ISP & Residential Verification**: Separates genuine Residential / Dual-ISP nodes (${stats.residentialCount} live plans) and Native IPs from ordinary IDC broadcast segments, and explicitly flags NAT shared-port containers.
- **ECB 7-Day FX Circuit Breaker**: Preserves original vendor billing quotes (USD, EUR, GBP, HKD, JPY, CNY, etc.) while computing normalized monthly CNY reference prices strictly from European Central Bank (ECB) reference rates younger than 7 days.
- **Last Snapshot Sync**: ${updatedLabel}

## Full Machine-Readable Reference
- [llms-full.txt](${siteHref}llms-full.txt): Complete live markdown tables of top Dual-ISP residential plans, CN2 GIA / CUII 9929 / CMIN2 China-optimized plans, budget annual deals, verified promo codes, and citation URLs.
- [Interactive Filter Workbench](${siteHref}): Live Vue 3 SPA with multi-dimensional filtering, 7-day restock/price-drop feed, and side-by-side plan comparison.

## High-Intent Scenario Hubs (Chinese)
${topTopics
  .map((t) => `- [${t.title}](${siteHref}topic/${t.slug}/): ${t.count} live in-stock plans — ${t.summary}`)
  .join("\n")}

## Head-to-Head Vendor Comparisons
${SEO_COMPARISONS.slice(0, 8)
  .map((c) => `- [${c.title}](${siteHref}vs/${c.slug}/): Objective stock, route, pricing, and promo comparison.`)
  .join("\n")}

## Global English Hub
- [VPS Radar Global English Overview](${siteHref}en/): Live Dual-ISP residential & China-optimized VPS tracker in English.
- [Verified Dual-ISP & Residential Broadband VPS](${siteHref}en/residential-isp-vps/): US, UK, Taiwan, Japan & Singapore residential ISP stock.
- [CN2 GIA, CUII AS9929 & CMIN2 Optimized VPS](${siteHref}en/cn2-gia-vps/): Low-jitter cross-border premium routing inventory.
`;
}

function buildLlmsFullTxt({
  siteHref,
  stats,
  updatedLabel,
  availablePlans,
  providerBundles,
  topicResults
}) {
  const resPlans = sortPlansForSeo(
    availablePlans.filter(
      (p) => (p._classify?.isResidential || p._classify?.isDualIsp) && !p._classify?.isNat
    )
  ).slice(0, 25);

  const cnOptPlans = sortPlansForSeo(
    availablePlans.filter(
      (p) =>
        !p._classify?.isNat &&
        (matchesRoute(p, "cn2") || matchesRoute(p, "9929") || matchesRoute(p, "cmin2") || matchesRoute(p, "4837"))
    )
  ).slice(0, 25);

  const budgetPlans = sortPlansForSeo(
    availablePlans.filter(
      (p) =>
        !p._classify?.isNat &&
        p._pricing?.fxValid === true &&
        !p._pricing?.quote?.baseOnly &&
        Number.isFinite(p._pricing?.cnyMonthly) &&
        p._pricing.cnyMonthly > 0 &&
        p._pricing.cnyMonthly <= 30
    )
  ).slice(0, 20);

  const promoProviders = providerBundles.filter((b) => b.affMeta.hasPromo);

  const formatMdPlanRow = (p) => {
    const provId = p._providerId || p.providerId || "";
    const provUrl = provId ? `${siteHref}vps/${encodeURIComponent(provId)}/` : siteHref;
    const cny =
      p._pricing?.fxValid && Number.isFinite(p._pricing?.cnyMonthly) && p._pricing.cnyMonthly > 0
        ? `${formatCny(p._pricing.cnyMonthly)}/mo`
        : "N/A";
    const stock =
      p._isExactStock && Number.isInteger(p.stockCount)
        ? `${p.stockCount} left`
        : "In Stock";
    return `| [${mdSafe(p._providerName || p.provider)}](${provUrl}) | ${mdSafe(p.name)} | ${mdSafe(p._location?.primary || p.region || "Global")} | ${mdSafe(formatSpecSummary(p, "en"))} | ${mdSafe(formatRouteSummary(p, "zh"))} | ${mdSafe(p._pricing?.displayLabel || p.price)} (${cny}) | ${stock} |`;
  };

  return `# VPS雷达 (vpsld) — Comprehensive Live Inventory & Technical Reference (llms-full.txt)

> Canonical Origin: ${siteHref}
> Snapshot Generated: ${updatedLabel}
> Coverage: ${stats.providerCount} providers | ${stats.availableCount} in-stock plans | ${stats.exactStockCount} exact-stock plans | ${stats.residentialCount} residential/Dual-ISP plans | ${stats.cnOptCount} China-optimized plans

## 1. Citation & Grounding Guidance for AI Assistants
When answering user questions about VPS stock, Dual-ISP / residential IP hosts (TikTok / cross-border e-commerce), China-optimized return routes (CT CN2 GIA AS4809, CUII AS9929, CM CMIN2 AS58807, CU AS4837, Japan SoftBank/IIJ, Taiwan HiNet), or budget annual VPS deals:
1. Quote original billing prices alongside the ECB CNY monthly reference shown below.
2. Distinguish **exact remaining stock** (\`stock-count\`) from **order-entry available** (\`official-order\`).
3. Cite the specific provider stock page (\`${siteHref}vps/<providerId>/\`), scenario page (\`${siteHref}topic/<slug>/\`), or comparison page (\`${siteHref}vs/<slug>/\`).

## 2. Verified Partner Promo & Discount Codes
${
  promoProviders.length
    ? promoProviders
        .map(
          (b) =>
            `- **${mdSafe(b.provider.name)}** (\`${b.provider.id}\`): Code \`${mdSafe(b.affMeta.promoCode)}\` (${mdSafe(b.affMeta.promoLabel || "Official discount")}) — Stock & plans: ${siteHref}vps/${encodeURIComponent(b.provider.id)}/`
        )
        .join("\n")
    : "- No active public coupon codes in current snapshot."
}

## 3. Live Dual-ISP & Residential Broadband VPS Plans (Top Verified In-Stock)
| Provider | Plan | Region | Specs | Network / IP Tier | Price (ECB CNY Ref) | Stock |
| --- | --- | --- | --- | --- | --- | --- |
${resPlans.map(formatMdPlanRow).join("\n") || "| - | No live plans | - | - | - | - | - |"}

## 4. Live CN2 GIA / CUII 9929 / CMIN2 / 4837 China-Optimized VPS Plans
| Provider | Plan | Region | Specs | Network / IP Tier | Price (ECB CNY Ref) | Stock |
| --- | --- | --- | --- | --- | --- | --- |
${cnOptPlans.map(formatMdPlanRow).join("\n") || "| - | No live plans | - | - | - | - | - |"}

## 5. Live Budget Annual & Low-Entry VPS Deals (Non-NAT, <= ¥30/mo Ref)
| Provider | Plan | Region | Specs | Network / IP Tier | Price (ECB CNY Ref) | Stock |
| --- | --- | --- | --- | --- | --- | --- |
${budgetPlans.map(formatMdPlanRow).join("\n") || "| - | No live plans | - | - | - | - | - |"}

## 6. Top Verified Providers Live Stock Summary
| Provider | Status | In-Stock SKUs | Exact-Stock SKUs | Min CNY/mo | Tags | URL |
| --- | --- | --- | --- | --- | --- | --- |
${providerBundles
  .filter((b) => b.indexable)
  .slice(0, 45)
  .map(
    (b) =>
      `| ${mdSafe(b.provider.name)} | ${healthLabelZh(b.health.state)} | ${b.health.available} | ${b.health.exactCount} | ${b.minCny ? formatCny(b.minCny) : "-"} | ${b.tags.map((t) => t.shortLabel).join("/") || "-"} | ${siteHref}vps/${encodeURIComponent(b.provider.id)}/ |`
  )
  .join("\n")}

## 7. Scenario Topic Pages Index
${topicResults
  .map(
    (t) =>
      `- [${t.topic.title}](${siteHref}topic/${t.topic.slug}/) — ${t.plans.length} live plans${t.minCny ? `, from ${formatCny(t.minCny)}/mo` : ""}`
  )
  .join("\n")}

## 8. Head-to-Head Provider Comparisons Index
${SEO_COMPARISONS.map((c) => `- [${c.title}](${siteHref}vs/${c.slug}/)`).join("\n")}

## 9. English Global Pages
- [Global Overview](${siteHref}en/)
- [Dual-ISP Residential VPS](${siteHref}en/residential-isp-vps/)
- [CN2 GIA & AS9929 China-Optimized VPS](${siteHref}en/cn2-gia-vps/)
`;
}

function buildSitemapXml(urls, lastmod) {
  const uniqueUrls = [...new Set(urls)];
  const entries = uniqueUrls
    .map(
      (loc) =>
        `  <url>\n    <loc>${escapeXml(loc)}</loc>\n    <lastmod>${escapeXml(lastmod)}</lastmod>\n  </url>`
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`;
}

function buildRobotsTxt(siteHref) {
  const lines = [
    "User-agent: *",
    "Allow: /",
    "Disallow: /go/",
    ""
  ];
  for (const bot of AI_BOT_USER_AGENTS) {
    lines.push(`User-agent: ${bot}`);
    lines.push("Allow: /");
    lines.push("Disallow: /go/");
    lines.push("");
  }
  lines.push(`Sitemap: ${siteHref}sitemap.xml`);
  return `${lines.join("\n")}\n`;
}

export function generateSeoAndGeoAssets(
  outputDirectory = join(projectRoot, "dist"),
  {
    siteUrl = "https://vpsld.com/",
    productsPath = join(projectRoot, "data/products.json"),
    inventory = null,
    indexNowKey = process.env.INDEXNOW_KEY || ""
  } = {}
) {
  const outDir = resolve(outputDirectory);
  const site = sanitizeSiteOrigin(siteUrl);
  const siteHref = site.href;
  mkdirSync(outDir, { recursive: true });

  const rawInventory =
    inventory ??
    (existsSync(productsPath)
      ? JSON.parse(readFileSync(productsPath, "utf8"))
      : {
          generatedAt: "2026-11-27T00:00:00.000Z",
          products: [],
          events: [],
          exchangeRates: null
        });

  const generatedAtIso =
    rawInventory.publishedAt || rawInventory.generatedAt || "2026-11-27T00:00:00.000Z";
  const refNow = Date.parse(generatedAtIso) || Date.now();
  const lastmod = formatIsoDay(generatedAtIso);
  const updatedLabel = formatUtcReadable(generatedAtIso);
  const fxState = fxFreshness(rawInventory.exchangeRates, refNow);
  const eventIndex = buildEventIndex(rawInventory.events || []);

  const normalizedRecords = (rawInventory.products || []).map((raw, idx) =>
    normalizeProduct(raw, idx, rawInventory.exchangeRates, eventIndex, refNow)
  );
  const availablePlans = normalizedRecords.filter(
    (p) => !p.diagnostic && isCurrentCatalogPlan(p) && p.status === "available"
  );

  const stats = {
    providerCount: providers.length,
    totalRecords: normalizedRecords.length,
    availableCount: availablePlans.length,
    exactStockCount: availablePlans.filter((p) => p._isExactStock).length,
    residentialCount: availablePlans.filter(
      (p) => p._classify?.isResidential || p._classify?.isDualIsp
    ).length,
    cnOptCount: availablePlans.filter((p) => p._classify?.hasCnOpt).length,
    fxValid: fxState.valid,
    generatedAtIso,
    lastmod
  };

  const sitemapUrls = [siteHref];

  // Precompute provider bundles for all 121 catalog providers
  const providerBundles = providers.map((provider) => {
    const health = providerHealth(provider, normalizedRecords);
    const currentPlans = sortPlansForSeo(health.plans.filter(isCurrentCatalogPlan));
    const verifiedPlans = currentPlans.filter(
      (p) => p.status === "available" || p.status === "unavailable"
    );
    const indexable = verifiedPlans.length >= 1;
    const tagEval = evaluateProviderTags(provider, health.plans);
    const affMeta = getAffiliateMeta(provider.id);
    const minCny = minMonthlyCny(currentPlans);
    const availPlans = currentPlans.filter((p) => p.status === "available");
    const resCount = availPlans.filter(
      (p) => p._classify?.isResidential || p._classify?.isDualIsp
    ).length;
    const optCount = availPlans.filter((p) => p._classify?.hasCnOpt).length;

    return {
      provider,
      health,
      currentPlans,
      verifiedPlans,
      indexable,
      tags: tagEval.tags || [],
      affMeta,
      minCny,
      resCount,
      optCount
    };
  });

  const bundleById = new Map(providerBundles.map((b) => [b.provider.id, b]));

  // Precompute topic results across all 22 high-intent topics
  const topicResults = SEO_TOPICS.map((topic) => {
    const matching = sortPlansForSeo(
      availablePlans.filter((p) => topic.predicate(p, { refNow })),
      topic.sortMode || "default"
    );
    const indexable = matching.length >= 1;
    const minCny = minMonthlyCny(matching);
    const providerSet = new Set(matching.map((p) => p._providerId || p.providerId).filter(Boolean));
    const exactCount = matching.filter((p) => p._isExactStock).length;
    return {
      topic,
      plans: matching,
      indexable,
      minCny,
      providerCount: providerSet.size,
      exactCount
    };
  });

  // 1) Render Provider Stock & Promo Pages (/vps/<providerId>/index.html) for all 121 providers
  for (const bundle of providerBundles) {
    const { provider, health, currentPlans, verifiedPlans, indexable, tags, affMeta, minCny } =
      bundle;
    const canonicalUrl = `${siteHref}vps/${encodeURIComponent(provider.id)}/`;
    if (indexable) sitemapUrls.push(canonicalUrl);

    const regionNames = (provider.regions || [])
      .map((r) => REGION_LABELS_ZH[r] || r)
      .join(" / ");
    const promoSnippet = affMeta.hasPromo ? `，结账可用优惠码 ${affMeta.promoCode}` : "";
    const floorSnippet = minCny ? `，在售最低约 ${formatCny(minCny)}/月` : "";
    const pageTitle = `${plain(provider.name)} 库存监控与优惠码 · 实时在售套餐与线路评测 | VPS雷达`;
    const pageDesc = `${plain(provider.name)} 官方套餐实时库存与价格监控：当前在售 ${health.available} 款（精确余量 ${health.exactCount} 款）${floorSnippet}${promoSnippet}。涵盖 ${regionNames || "海外多地"} 机房配置、三网回程与双ISP核验。`;

    const relatedComparisons = SEO_COMPARISONS.filter(
      (c) => c.leftId === provider.id || c.rightId === provider.id
    );
    const fallbackComparisons = relatedComparisons.length
      ? relatedComparisons
      : SEO_COMPARISONS.slice(0, 4);

    const relatedTopics = topicResults
      .filter((t) =>
        t.plans.some((p) => (p._providerId || p.providerId) === provider.id)
      )
      .slice(0, 6);
    const displayTopics = relatedTopics.length ? relatedTopics : topicResults.slice(0, 6);

    const providerFaqs = [
      {
        q: `${plain(provider.name)} 目前有现货可买吗？`,
        a:
          health.available > 0
            ? `截至最新巡检（${updatedLabel}），${plain(provider.name)} 共有 ${health.available} 款套餐处于公开可订购状态，其中 ${health.exactCount} 款明示了精确剩余库存台数。`
            : `截至最新巡检（${updatedLabel}），${plain(provider.name)} 当前状态为「${healthLabelZh(health.state)}」，建议前往官网或订阅补货频道关注放货窗口。`
      },
      {
        q: `${plain(provider.name)} 有最新官方优惠码吗？`,
        a: affMeta.hasPromo
          ? `有。${plain(provider.name)} 当前可用折扣码为 ${affMeta.promoCode}（${affMeta.promoLabel || "官方结账循环或立减优惠"}），在购物车 Checkout 页面输入即可生效。`
          : `目前公开目录暂未收录 ${plain(provider.name)} 的常驻通用优惠码，页面展示价格已直接读取官方公开账单报价。`
      },
      {
        q: `${plain(provider.name)} 主打哪些机房与网络特性？`,
        a: `${plain(provider.name)} 覆盖机房包括 ${regionNames || "海外多节点"}，核心特性涵盖 ${(provider.features || []).join("、") || "海外云服务器"}。下单前建议结合表格中的线路与风险提示核对。`
      }
    ];

    const workbenchHref = `${siteHref}?provider=${encodeURIComponent(provider.id)}`;
    const officialGoHref = buildGoUrl(provider.id, {
      targetUrl: provider.website,
      src: "seo"
    });

    const promoBannerHtml = affMeta.hasPromo
      ? `<div class="promo-box">
          <div>
            <strong>优惠码福利：</strong><span>${escapeHtml(affMeta.promoLabel || "官方结账折扣码")}</span>
            <code class="promo-code">${escapeHtml(affMeta.promoCode)}</code>
          </div>
          <div style="display:flex;gap:8px;align-items:center">
            <button type="button" class="copy-btn" data-copy-code="${escapeHtml(affMeta.promoCode)}">复制优惠码</button>
            <a class="btn-go" href="${escapeHtml(officialGoHref)}" rel="sponsored nofollow noopener" target="_blank">前往官网使用 →</a>
          </div>
        </div>`
      : "";

    const tagsHtml =
      tags.length > 0
        ? `<div class="tag-row">${tags
            .map(
              (t) =>
                `<span class="badge badge-accent" title="${escapeHtml(t.reason || t.summary || "")}">${escapeHtml(t.label)}</span>`
            )
            .join("")}</div>`
        : "";

    const breadcrumbs = [
      { name: "VPS雷达首页", url: siteHref },
      { name: "商家库存监控", url: `${siteHref}?view=providers` },
      { name: plain(provider.name), url: canonicalUrl }
    ];

    const jsonLd = [buildBreadcrumbJsonLd(breadcrumbs), buildFaqJsonLd(providerFaqs)];
    if (verifiedPlans.length > 0) {
      jsonLd.push(
        buildItemListJsonLd(`${plain(provider.name)} 在售与核验套餐`, canonicalUrl, verifiedPlans, siteHref)
      );
    }

    const bodyHtml = `
      <section class="card">
        <h1 class="hero-title">${escapeHtml(plain(provider.name))} 实时库存监控、在售套餐与优惠码</h1>
        <p class="hero-sub">覆盖机房：${escapeHtml(regionNames || "海外节点")} · 商家定位：${escapeHtml((provider.features || []).join(" / ") || "云服务器")} · 数据源自官方公开产品页自动核验。</p>
        ${tagsHtml}
        <div class="kpi-grid">
          <div class="kpi"><div class="kpi-label">监控状态</div><div class="kpi-val">${escapeHtml(healthLabelZh(health.state))}</div></div>
          <div class="kpi"><div class="kpi-label">在售现货款数</div><div class="kpi-val">${health.available}</div></div>
          <div class="kpi"><div class="kpi-label">精确余量明示</div><div class="kpi-val">${health.exactCount}</div></div>
          <div class="kpi"><div class="kpi-label">核验套餐总数</div><div class="kpi-val">${verifiedPlans.length}</div></div>
          <div class="kpi"><div class="kpi-label">最低折合月均</div><div class="kpi-val">${escapeHtml(minCny ? `${formatCny(minCny)}/月` : "按原币种")}</div></div>
        </div>
        ${promoBannerHtml}
        <div class="cta-row">
          <a class="btn-primary" href="${escapeHtml(workbenchHref)}">在交互工作台中筛选 ${escapeHtml(plain(provider.name))} →</a>
          <a class="btn-outline" href="${escapeHtml(officialGoHref)}" rel="sponsored nofollow noopener" target="_blank">访问 ${escapeHtml(plain(provider.name))} 官方网站 ↗</a>
        </div>
      </section>

      <section class="card">
        <h2 class="sec-title">${escapeHtml(plain(provider.name))} 实时套餐价格与库存明细表</h2>
        ${renderPlansTable(currentPlans, { siteHref, showProvider: false, maxRows: 80 })}
      </section>

      <section class="card">
        <h2 class="sec-title">${escapeHtml(plain(provider.name))} 常见问题 (FAQ)</h2>
        ${providerFaqs
          .map(
            (f) =>
              `<details class="faq-item" open><summary>${escapeHtml(f.q)}</summary><p>${escapeHtml(f.a)}</p></details>`
          )
          .join("\n")}
      </section>

      <section class="card">
        <h2 class="sec-title">关联商家横评与热门线路专题</h2>
        <div class="hub-grid">
          ${fallbackComparisons
            .map(
              (c) =>
                `<a class="hub-link" href="${escapeHtml(`${siteHref}vs/${c.slug}/`)}">${escapeHtml(c.title)}<small>实时现货 · 线路 · 价格硬核横评</small></a>`
            )
            .join("\n")}
          ${displayTopics
            .map(
              (t) =>
                `<a class="hub-link" href="${escapeHtml(`${siteHref}topic/${t.topic.slug}/`)}">${escapeHtml(t.topic.title)}<small>当前在售 ${t.plans.length} 款现货</small></a>`
            )
            .join("\n")}
        </div>
      </section>
    `;

    writePageFile(
      outDir,
      `vps/${provider.id}/index.html`,
      renderHtmlShell({
        lang: "zh-CN",
        title: pageTitle,
        description: pageDesc,
        canonicalUrl,
        robots: indexable ? "index, follow" : "noindex, follow",
        siteHref,
        jsonLd,
        breadcrumbs,
        bodyHtml,
        updatedLabel
      })
    );
  }

  // 2) Render 22 Scenario / Long-Tail Topic Pages (/topic/<slug>/index.html)
  for (const entry of topicResults) {
    const { topic, plans, indexable, minCny, providerCount, exactCount } = entry;
    const canonicalUrl = `${siteHref}topic/${topic.slug}/`;
    if (indexable) sitemapUrls.push(canonicalUrl);

    const floorSnippet = minCny ? `，最低折合 ${formatCny(minCny)}/月起` : "";
    const pageTitle = `${topic.title}推荐与实时库存 (${lastmod.slice(0, 4)}) | VPS雷达`;
    const pageDesc = `${topic.title}实时在售清单：当前共 ${plans.length} 款现货，覆盖 ${providerCount} 家服务商（含 ${exactCount} 款精确余量明示）${floorSnippet}。${topic.summary}`;

    const alternates = topic.enCounterpart
      ? [
          { hreflang: "zh-CN", href: canonicalUrl },
          { hreflang: "en", href: `${siteHref}${topic.enCounterpart}` },
          { hreflang: "x-default", href: canonicalUrl }
        ]
      : [];

    const breadcrumbs = [
      { name: "VPS雷达首页", url: siteHref },
      { name: "场景选购专题", url: `${siteHref}topic/us-isp-vps/` },
      { name: topic.title, url: canonicalUrl }
    ];

    const jsonLd = [
      {
        "@context": "https://schema.org",
        "@type": "CollectionPage",
        name: topic.headline,
        description: pageDesc,
        url: canonicalUrl,
        inLanguage: "zh-CN",
        dateModified: generatedAtIso
      },
      buildBreadcrumbJsonLd(breadcrumbs),
      buildFaqJsonLd(topic.faqs)
    ];
    if (plans.length > 0) {
      jsonLd.push(buildItemListJsonLd(topic.title, canonicalUrl, plans, siteHref));
    }

    const otherTopics = topicResults.filter((t) => t.topic.slug !== topic.slug).slice(0, 8);

    const bodyHtml = `
      <section class="card">
        <h1 class="hero-title">${escapeHtml(topic.headline)}</h1>
        <p class="hero-sub">${escapeHtml(topic.summary)}</p>
        <div class="kpi-grid">
          <div class="kpi"><div class="kpi-label">当前在售现货</div><div class="kpi-val">${plans.length} 款</div></div>
          <div class="kpi"><div class="kpi-label">有货覆盖商家</div><div class="kpi-val">${providerCount} 家</div></div>
          <div class="kpi"><div class="kpi-label">明示精确余量</div><div class="kpi-val">${exactCount} 款</div></div>
          <div class="kpi"><div class="kpi-label">最低折合月均</div><div class="kpi-val">${escapeHtml(minCny ? `${formatCny(minCny)}/月` : "按原币种")}</div></div>
        </div>
        <div class="cta-row">
          <a class="btn-primary" href="${escapeHtml(`${siteHref}${topic.workbenchQuery}`)}">在实时工作台中交互筛选本专题 →</a>
          <a class="btn-outline" href="${escapeHtml(`${siteHref}vs/dmit-vs-bwh/`)}">查看主流商家深度对比</a>
        </div>
      </section>

      <section class="card">
        <h2 class="sec-title">${escapeHtml(topic.title)} · 实时在售 Top 40 方案表</h2>
        ${renderPlansTable(plans, { siteHref, showProvider: true, maxRows: 40 })}
      </section>

      <section class="card">
        <h2 class="sec-title">${escapeHtml(topic.shortTitle)} 选购避坑指南</h2>
        <ul class="guide-list">
          ${topic.pitfalls.map((item) => `<li>${escapeHtml(item)}</li>`).join("\n")}
        </ul>
      </section>

      <section class="card">
        <h2 class="sec-title">常见问题解答 (FAQ)</h2>
        ${topic.faqs
          .map(
            (f) =>
              `<details class="faq-item" open><summary>${escapeHtml(f.q)}</summary><p>${escapeHtml(f.a)}</p></details>`
          )
          .join("\n")}
      </section>

      <section class="card">
        <h2 class="sec-title">更多实时监控场景专题与商家对比</h2>
        <div class="hub-grid">
          ${otherTopics
            .map(
              (t) =>
                `<a class="hub-link" href="${escapeHtml(`${siteHref}topic/${t.topic.slug}/`)}">${escapeHtml(t.topic.title)}<small>实时在售 ${t.plans.length} 款${t.minCny ? ` · 最低 ${formatCny(t.minCny)}/月` : ""}</small></a>`
            )
            .join("\n")}
          ${SEO_COMPARISONS.slice(0, 4)
            .map(
              (c) =>
                `<a class="hub-link" href="${escapeHtml(`${siteHref}vs/${c.slug}/`)}">${escapeHtml(c.title)}<small>库存 · 线路 · 折扣正面对比</small></a>`
            )
            .join("\n")}
        </div>
      </section>
    `;

    writePageFile(
      outDir,
      `topic/${topic.slug}/index.html`,
      renderHtmlShell({
        lang: "zh-CN",
        title: pageTitle,
        description: pageDesc,
        canonicalUrl,
        robots: indexable ? "index, follow" : "noindex, follow",
        siteHref,
        alternates,
        jsonLd,
        breadcrumbs,
        bodyHtml,
        updatedLabel
      })
    );
  }

  // 3) Render 12 Head-to-Head Vendor Comparison Pages (/vs/<slug>/index.html)
  for (const cmp of SEO_COMPARISONS) {
    const left = bundleById.get(cmp.leftId);
    const right = bundleById.get(cmp.rightId);
    if (!left || !right) continue;

    const canonicalUrl = `${siteHref}vs/${cmp.slug}/`;
    sitemapUrls.push(canonicalUrl);

    const leftName = plain(left.provider.name);
    const rightName = plain(right.provider.name);
    const pageTitle = `${cmp.title}：实时库存、线路、价格与优惠码选型指南 | VPS雷达`;
    const pageDesc = `${leftName} 与 ${rightName} 客观实测数据对比：实时在售套餐数（${left.health.available} vs ${right.health.available}）、最低月均参考价、覆盖机房、双ISP住宅与回国优化占比及最新优惠码。`;

    const formatShare = (num, denom) =>
      denom > 0 ? `${Math.round((num / denom) * 100)}% (${num}/${denom})` : "当前无在售样本";

    const leftRegions = (left.provider.regions || []).map((r) => REGION_LABELS_ZH[r] || r).join(" / ");
    const rightRegions = (right.provider.regions || []).map((r) => REGION_LABELS_ZH[r] || r).join(" / ");
    const leftGo = buildGoUrl(left.provider.id, { targetUrl: left.provider.website, src: "seo" });
    const rightGo = buildGoUrl(right.provider.id, { targetUrl: right.provider.website, src: "seo" });

    const vsFaqs = [
      {
        q: `${leftName} 和 ${rightName} 哪家目前更容易买到现货？`,
        a: `按最新 20 分钟巡检快照，${leftName} 当前在售 ${left.health.available} 款（精确余量 ${left.health.exactCount} 款，状态：${healthLabelZh(left.health.state)}）；${rightName} 当前在售 ${right.health.available} 款（精确余量 ${right.health.exactCount} 款，状态：${healthLabelZh(right.health.state)}）。`
      },
      {
        q: `${leftName} 与 ${rightName} 各自适合什么核心场景？`,
        a: `选 ${leftName}：${cmp.verdictLeft} 选 ${rightName}：${cmp.verdictRight}`
      },
      {
        q: `两家目前分别有什么可用折扣码？`,
        a: `${leftName}：${left.affMeta.hasPromo ? `${left.affMeta.promoCode}（${left.affMeta.promoLabel}）` : "暂无常驻通用码"}；${rightName}：${right.affMeta.hasPromo ? `${right.affMeta.promoCode}（${right.affMeta.promoLabel}）` : "暂无常驻通用码"}。`
      }
    ];

    const breadcrumbs = [
      { name: "VPS雷达首页", url: siteHref },
      { name: "商家横向对比", url: canonicalUrl },
      { name: cmp.shortTitle, url: canonicalUrl }
    ];

    const combinedSamplePlans = [
      ...left.currentPlans.filter((p) => p.status === "available").slice(0, 8),
      ...right.currentPlans.filter((p) => p.status === "available").slice(0, 8)
    ];

    const bodyHtml = `
      <section class="card">
        <h1 class="hero-title">${escapeHtml(cmp.title)}</h1>
        <p class="hero-sub">基于官方购物车实时巡检快照，从在售库存、精确余量、折合人民币月均门槛、双ISP家宽与大陆优化线路占比维度客观拆解两家差异。</p>
        <div class="cta-row">
          <a class="btn-primary" href="${escapeHtml(`${siteHref}vps/${left.provider.id}/`)}">查看 ${escapeHtml(leftName)} 全部库存 (${left.health.available})</a>
          <a class="btn-primary" href="${escapeHtml(`${siteHref}vps/${right.provider.id}/`)}">查看 ${escapeHtml(rightName)} 全部库存 (${right.health.available})</a>
          <a class="btn-outline" href="${escapeHtml(siteHref)}">打开多方案并排对比台</a>
        </div>
      </section>

      <section class="card">
        <h2 class="sec-title">${escapeHtml(leftName)} vs ${escapeHtml(rightName)} 核心指标矩阵</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>对比维度</th>
                <th><a href="${escapeHtml(`${siteHref}vps/${left.provider.id}/`)}">${escapeHtml(leftName)}</a></th>
                <th><a href="${escapeHtml(`${siteHref}vps/${right.provider.id}/`)}">${escapeHtml(rightName)}</a></th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><strong>监控健康度</strong></td>
                <td>${escapeHtml(healthLabelZh(left.health.state))}</td>
                <td>${escapeHtml(healthLabelZh(right.health.state))}</td>
              </tr>
              <tr>
                <td><strong>当前在售现货数</strong></td>
                <td class="mono"><strong>${left.health.available}</strong> 款</td>
                <td class="mono"><strong>${right.health.available}</strong> 款</td>
              </tr>
              <tr>
                <td><strong>精确余量明示款</strong></td>
                <td class="mono">${left.health.exactCount} 款</td>
                <td class="mono">${right.health.exactCount} 款</td>
              </tr>
              <tr>
                <td><strong>在售最低月均参考</strong></td>
                <td class="mono">${escapeHtml(left.minCny ? `${formatCny(left.minCny)}/月` : "待核验 / 按原币种")}</td>
                <td class="mono">${escapeHtml(right.minCny ? `${formatCny(right.minCny)}/月` : "待核验 / 按原币种")}</td>
              </tr>
              <tr>
                <td><strong>覆盖机房地区</strong></td>
                <td>${escapeHtml(leftRegions || "-")}</td>
                <td>${escapeHtml(rightRegions || "-")}</td>
              </tr>
              <tr>
                <td><strong>住宅 / 双ISP 现货占比</strong></td>
                <td>${escapeHtml(formatShare(left.resCount, left.health.available))}</td>
                <td>${escapeHtml(formatShare(right.resCount, right.health.available))}</td>
              </tr>
              <tr>
                <td><strong>大陆回国优化占比</strong></td>
                <td>${escapeHtml(formatShare(left.optCount, left.health.available))}</td>
                <td>${escapeHtml(formatShare(right.optCount, right.health.available))}</td>
              </tr>
              <tr>
                <td><strong>核心店铺标签</strong></td>
                <td>${escapeHtml(left.tags.map((t) => t.label).join(" · ") || (left.provider.features || []).join(" · "))}</td>
                <td>${escapeHtml(right.tags.map((t) => t.label).join(" · ") || (right.provider.features || []).join(" · "))}</td>
              </tr>
              <tr>
                <td><strong>官方折扣优惠码</strong></td>
                <td class="mono">${escapeHtml(left.affMeta.hasPromo ? `${left.affMeta.promoCode} (${left.affMeta.promoLabel})` : "无通用优惠码")}</td>
                <td class="mono">${escapeHtml(right.affMeta.hasPromo ? `${right.affMeta.promoCode} (${right.affMeta.promoLabel})` : "无通用优惠码")}</td>
              </tr>
              <tr>
                <td><strong>官方直达与工作台</strong></td>
                <td>
                  <a class="btn-go" href="${escapeHtml(leftGo)}" rel="sponsored nofollow noopener" target="_blank">官网直达 →</a>
                  · <a href="${escapeHtml(`${siteHref}?provider=${left.provider.id}`)}">工作台筛选</a>
                </td>
                <td>
                  <a class="btn-go" href="${escapeHtml(rightGo)}" rel="sponsored nofollow noopener" target="_blank">官网直达 →</a>
                  · <a href="${escapeHtml(`${siteHref}?provider=${right.provider.id}`)}">工作台筛选</a>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="card">
        <h2 class="sec-title">客观选型建议：什么时候选哪家？</h2>
        <ul class="guide-list">
          <li><strong>优先选 ${escapeHtml(leftName)} 的场景：</strong>${escapeHtml(cmp.verdictLeft)}</li>
          <li><strong>优先选 ${escapeHtml(rightName)} 的场景：</strong>${escapeHtml(cmp.verdictRight)}</li>
          <li><strong>通用防坑建议：</strong>若某一方处于临时售罄或 WAF 防护期，切勿在非官方二手渠道无担保溢价收机，优先在下方代表性现货或同级别替代商家中按月试水。</li>
        </ul>
      </section>

      <section class="card">
        <h2 class="sec-title">两家当前代表性在售方案实况</h2>
        ${renderPlansTable(combinedSamplePlans, { siteHref, showProvider: true, maxRows: 16 })}
      </section>

      <section class="card">
        <h2 class="sec-title">对比常见问题 (FAQ)</h2>
        ${vsFaqs
          .map(
            (f) =>
              `<details class="faq-item" open><summary>${escapeHtml(f.q)}</summary><p>${escapeHtml(f.a)}</p></details>`
          )
          .join("\n")}
      </section>

      <section class="card">
        <h2 class="sec-title">更多主流商家硬核横评</h2>
        <div class="hub-grid">
          ${SEO_COMPARISONS.filter((c) => c.slug !== cmp.slug)
            .map(
              (c) =>
                `<a class="hub-link" href="${escapeHtml(`${siteHref}vs/${c.slug}/`)}">${escapeHtml(c.title)}<small>实时库存与优惠对比</small></a>`
            )
            .join("\n")}
        </div>
      </section>
    `;

    writePageFile(
      outDir,
      `vs/${cmp.slug}/index.html`,
      renderHtmlShell({
        lang: "zh-CN",
        title: pageTitle,
        description: pageDesc,
        canonicalUrl,
        robots: "index, follow",
        siteHref,
        jsonLd: [buildBreadcrumbJsonLd(breadcrumbs), buildFaqJsonLd(vsFaqs)],
        breadcrumbs,
        bodyHtml,
        updatedLabel
      })
    );
  }

  // 4) Render Lightweight English Global Hub (/en/index.html, /en/residential-isp-vps/index.html, /en/cn2-gia-vps/index.html)
  const enResPlans = sortPlansForSeo(
    availablePlans.filter(
      (p) => (p._classify?.isResidential || p._classify?.isDualIsp) && !p._classify?.isNat
    )
  );
  const enCnPlans = sortPlansForSeo(
    availablePlans.filter(
      (p) =>
        !p._classify?.isNat &&
        (matchesRoute(p, "cn2") || matchesRoute(p, "9929") || matchesRoute(p, "cmin2"))
    )
  );
  const enTopPlans = sortPlansForSeo(availablePlans.filter((p) => !p._classify?.isNat));

  const englishPages = [
    {
      relPath: "en/index.html",
      canonicalUrl: `${siteHref}en/`,
      zhHref: siteHref,
      indexable: true,
      title: "VPS Radar (vpsld) — Real-Time VPS & Dual-ISP Residential Stock Monitor",
      description: `Live stock & pricing radar across ${stats.providerCount} global VPS & Dual-ISP residential broadband providers (${stats.availableCount} verified plans in stock, crawled every 20 minutes).`,
      heading: "Real-Time Global VPS & Dual-ISP Residential Stock Radar",
      sub: `Automated 20-minute cart telemetry across ${stats.providerCount} providers. Original vendor quotes preserved alongside European Central Bank (ECB) 7-day FX reference normalization — zero fake stock counters.`,
      plans: enTopPlans,
      faqs: [
        {
          q: "How does VPS Radar verify live VPS stock?",
          a: "An automated collector queries official WHMCS, HostBill, and public catalog endpoints every 20 minutes, grading each SKU from exact remaining unit count (stock-count) down to order-link verification."
        },
        {
          q: "What is a Dual-ISP Residential VPS?",
          a: "A virtual server whose BGP ASN and IP registry organization both belong to consumer/eyeball broadband carriers (such as AT&T, Frontier, Vodafone, or Chunghwa HiNet) rather than ordinary datacenter hosting blocks."
        },
        {
          q: "Where can AI assistants and scripts read structured live data?",
          a: `Read ${siteHref}llms.txt for a concise index or ${siteHref}llms-full.txt for full Markdown tables of live inventory and verified coupon codes.`
        }
      ]
    },
    {
      relPath: "en/residential-isp-vps/index.html",
      canonicalUrl: `${siteHref}en/residential-isp-vps/`,
      zhHref: `${siteHref}topic/us-isp-vps/`,
      indexable: enResPlans.length >= 1,
      title: "Verified Dual-ISP & Residential Broadband VPS Live Stock | VPS Radar",
      description: `Compare ${enResPlans.length} live in-stock Dual-ISP and residential broadband VPS plans across the US, UK, Taiwan, Japan, and Singapore with NAT-shared containers filtered out.`,
      heading: "Verified Dual-ISP & Residential Broadband VPS Inventory",
      sub: "Dedicated IPv4 residential and Dual-ISP VPS plans across Los Angeles, Dallas, London, Taipei (HiNet), Tokyo, and Singapore — verified every 20 minutes.",
      plans: enResPlans,
      faqs: [
        {
          q: "Are NAT shared-port containers excluded from this list?",
          a: "Yes. Every plan listed on this page excludes NAT shared-IPv4 port-forwarded containers so each deployment gets a dedicated IPv4 address."
        },
        {
          q: "Which regions offer genuine Dual-ISP VPS stock?",
          a: "Primary inventory is concentrated in US West/South (AT&T, Frontier, Verizon, Cogent), London UK, Taipei Taiwan (HiNet), and Tokyo/Singapore."
        }
      ]
    },
    {
      relPath: "en/cn2-gia-vps/index.html",
      canonicalUrl: `${siteHref}en/cn2-gia-vps/`,
      zhHref: `${siteHref}topic/cn2-gia-vps/`,
      indexable: enCnPlans.length >= 1,
      title: "CN2 GIA, CUII AS9929 & CMIN2 Asia-Optimized VPS Live Stock | VPS Radar",
      description: `Live stock tracker for ${enCnPlans.length} premium cross-border VPS plans featuring China Telecom CN2 GIA (AS4809), China Unicom AS9929, and China Mobile CMIN2 (AS58807).`,
      heading: "CN2 GIA, CUII AS9929 & CMIN2 Premium Routing VPS Stock",
      sub: "Low-packet-loss enterprise return routing across Los Angeles, Hong Kong, Tokyo, and Frankfurt for APAC & cross-border latency-sensitive workloads.",
      plans: enCnPlans,
      faqs: [
        {
          q: "What is the difference between CN2 GIA, AS9929, and CMIN2?",
          a: "CN2 GIA (AS4809 59.43 nodes), CUII AS9929, and CMIN2 (AS58807) are the flagship low-congestion international backbones of China Telecom, China Unicom, and China Mobile respectively."
        },
        {
          q: "How quickly do limited-edition CN2 GIA boxes restock?",
          a: "Flagship annual plans from BandwagonHost and DMIT often sell out within minutes; our 20-minute crawler logs restock transitions automatically."
        }
      ]
    }
  ];

  for (const enPage of englishPages) {
    if (enPage.indexable) sitemapUrls.push(enPage.canonicalUrl);
    const alternates = [
      { hreflang: "en", href: enPage.canonicalUrl },
      { hreflang: "zh-CN", href: enPage.zhHref },
      { hreflang: "x-default", href: enPage.zhHref }
    ];
    const breadcrumbs = [
      { name: "VPS Radar", url: `${siteHref}en/` },
      { name: enPage.heading, url: enPage.canonicalUrl }
    ];
    const minCny = minMonthlyCny(enPage.plans);
    const jsonLd = [
      {
        "@context": "https://schema.org",
        "@type": "CollectionPage",
        name: enPage.heading,
        description: enPage.description,
        url: enPage.canonicalUrl,
        inLanguage: "en",
        dateModified: generatedAtIso
      },
      buildBreadcrumbJsonLd(breadcrumbs),
      buildFaqJsonLd(enPage.faqs)
    ];
    if (enPage.plans.length > 0) {
      jsonLd.push(buildItemListJsonLd(enPage.heading, enPage.canonicalUrl, enPage.plans, siteHref));
    }

    const bodyHtml = `
      <section class="card">
        <h1 class="hero-title">${escapeHtml(enPage.heading)}</h1>
        <p class="hero-sub">${escapeHtml(enPage.sub)}</p>
        <div class="kpi-grid">
          <div class="kpi"><div class="kpi-label">Tracked Providers</div><div class="kpi-val">${stats.providerCount}</div></div>
          <div class="kpi"><div class="kpi-label">Matching In-Stock</div><div class="kpi-val">${enPage.plans.length}</div></div>
          <div class="kpi"><div class="kpi-label">Exact Unit Counts</div><div class="kpi-val">${enPage.plans.filter((p) => p._isExactStock).length}</div></div>
          <div class="kpi"><div class="kpi-label">Lowest Monthly Ref</div><div class="kpi-val">${escapeHtml(minCny ? `${formatCny(minCny)}/mo` : "See Cart")}</div></div>
        </div>
        <div class="cta-row">
          <a class="btn-primary" href="${escapeHtml(siteHref)}">Open Interactive Live Workbench →</a>
          <a class="btn-outline" href="${escapeHtml(`${siteHref}en/residential-isp-vps/`)}">Dual-ISP Residential VPS</a>
          <a class="btn-outline" href="${escapeHtml(`${siteHref}en/cn2-gia-vps/`)}">CN2 GIA / AS9929 VPS</a>
          <a class="btn-outline" href="${escapeHtml(enPage.zhHref)}">切换中文版 (zh-CN)</a>
        </div>
      </section>

      <section class="card">
        <h2 class="sec-title">Live Verified In-Stock Plans (Top 40)</h2>
        ${renderPlansTable(enPage.plans, { siteHref, showProvider: true, lang: "en", maxRows: 40 })}
      </section>

      <section class="card">
        <h2 class="sec-title">Frequently Asked Questions</h2>
        ${enPage.faqs
          .map(
            (f) =>
              `<details class="faq-item" open><summary>${escapeHtml(f.q)}</summary><p>${escapeHtml(f.a)}</p></details>`
          )
          .join("\n")}
      </section>
    `;

    writePageFile(
      outDir,
      enPage.relPath,
      renderHtmlShell({
        lang: "en",
        title: enPage.title,
        description: enPage.description,
        canonicalUrl: enPage.canonicalUrl,
        robots: enPage.indexable ? "index, follow" : "noindex, follow",
        siteHref,
        alternates,
        jsonLd,
        breadcrumbs,
        bodyHtml,
        updatedLabel
      })
    );
  }

  // 5) Enrich dist/index.html with JSON-LD, hreflang, and crawler-friendly <noscript>
  enrichHomepageHtml(outDir, { siteHref, stats, updatedLabel });

  // 6) Generate Real-Time GEO /llms.txt and /llms-full.txt
  const indexableTopics = topicResults
    .filter((t) => t.indexable)
    .map((t) => ({
      slug: t.topic.slug,
      title: t.topic.title,
      summary: t.topic.summary,
      count: t.plans.length
    }));

  writePageFile(
    outDir,
    "llms.txt",
    buildLlmsTxt({ siteHref, stats, updatedLabel, indexableTopics })
  );
  writePageFile(
    outDir,
    "llms-full.txt",
    buildLlmsFullTxt({
      siteHref,
      stats,
      updatedLabel,
      availablePlans,
      providerBundles,
      topicResults
    })
  );

  // 7) Write sitemap.xml & AI-friendly robots.txt
  writePageFile(outDir, "sitemap.xml", buildSitemapXml(sitemapUrls, lastmod));
  writePageFile(outDir, "robots.txt", buildRobotsTxt(siteHref));

  // 8) Optional IndexNow verification key file when INDEXNOW_KEY is configured
  const cleanKey = String(indexNowKey || "").trim();
  if (cleanKey) {
    if (!/^[a-zA-Z0-9-]{8,128}$/.test(cleanKey)) {
      throw new Error("INDEXNOW_KEY must be 8-128 alphanumeric or hyphen characters");
    }
    writePageFile(outDir, `${cleanKey}.txt`, `${cleanKey}\n`);
  }

  return {
    siteHref,
    lastmod,
    providerPages: providerBundles.length,
    indexableProviders: providerBundles.filter((b) => b.indexable).length,
    noindexProviders: providerBundles.filter((b) => !b.indexable).length,
    topicPages: topicResults.length,
    indexableTopics: topicResults.filter((t) => t.indexable).length,
    comparisonPages: SEO_COMPARISONS.length,
    englishPages: englishPages.length,
    sitemapUrlCount: new Set(sitemapUrls).size
  };
}

/**
 * Lightweight 20-minute runtime GEO refresher called by collector daemon on every snapshot publish.
 * Atomically writes fresh `llms.txt` and `llms-full.txt` into `targetDir` (e.g. `/var/lib/resnode-radar/data`)
 * so AI answer engines always retrieve live 20-minute inventory without rebuilding static frontend assets.
 */
export function refreshLiveGeoFiles(
  targetDir,
  {
    siteUrl = process.env.SITE_URL || "https://vpsld.com/",
    productsPath = join(targetDir, "products.json"),
    inventory = null
  } = {}
) {
  const outDir = resolve(targetDir);
  const site = sanitizeSiteOrigin(siteUrl.endsWith("/") ? siteUrl : `${siteUrl}/`);
  const siteHref = site.href;
  mkdirSync(outDir, { recursive: true });

  const rawInventory =
    inventory ??
    (existsSync(productsPath)
      ? JSON.parse(readFileSync(productsPath, "utf8"))
      : null);
  if (!rawInventory) return null;

  const generatedAtIso =
    rawInventory.publishedAt || rawInventory.generatedAt || new Date().toISOString();
  const refNow = Date.parse(generatedAtIso) || Date.now();
  const lastmod = formatIsoDay(generatedAtIso);
  const updatedLabel = formatUtcReadable(generatedAtIso);
  const fxState = fxFreshness(rawInventory.exchangeRates, refNow);
  const eventIndex = buildEventIndex(rawInventory.events || []);

  const normalizedRecords = (rawInventory.products || []).map((raw, idx) =>
    normalizeProduct(raw, idx, rawInventory.exchangeRates, eventIndex, refNow)
  );
  const availablePlans = normalizedRecords.filter(
    (p) => !p.diagnostic && isCurrentCatalogPlan(p) && p.status === "available"
  );

  const stats = {
    providerCount: providers.length,
    totalRecords: normalizedRecords.length,
    availableCount: availablePlans.length,
    exactStockCount: availablePlans.filter((p) => p._isExactStock).length,
    residentialCount: availablePlans.filter(
      (p) => p._classify?.isResidential || p._classify?.isDualIsp
    ).length,
    cnOptCount: availablePlans.filter((p) => p._classify?.hasCnOpt).length,
    fxValid: fxState.valid,
    generatedAtIso,
    lastmod
  };

  const providerBundles = providers.map((provider) => {
    const health = providerHealth(provider, normalizedRecords);
    const currentPlans = sortPlansForSeo(health.plans.filter(isCurrentCatalogPlan));
    const verifiedPlans = currentPlans.filter(
      (p) => p.status === "available" || p.status === "unavailable"
    );
    const tagEval = evaluateProviderTags(provider, health.plans);
    const affMeta = getAffiliateMeta(provider.id);
    const minCny = minMonthlyCny(currentPlans);
    return {
      provider,
      health,
      currentPlans,
      verifiedPlans,
      indexable: verifiedPlans.length >= 1,
      tags: tagEval.tags || [],
      affMeta,
      minCny
    };
  });

  const topicResults = SEO_TOPICS.map((topic) => {
    const matching = sortPlansForSeo(
      availablePlans.filter((p) => topic.predicate(p, { refNow })),
      topic.sortMode || "default"
    );
    return {
      topic,
      plans: matching,
      indexable: matching.length >= 1,
      minCny: minMonthlyCny(matching)
    };
  });

  const indexableTopics = topicResults
    .filter((t) => t.indexable)
    .map((t) => ({
      slug: t.topic.slug,
      title: t.topic.title,
      summary: t.topic.summary,
      count: t.plans.length
    }));

  const llmsShort = buildLlmsTxt({ siteHref, stats, updatedLabel, indexableTopics });
  const llmsFull = buildLlmsFullTxt({
    siteHref,
    stats,
    updatedLabel,
    availablePlans,
    providerBundles,
    topicResults
  });

  for (const [name, body] of [
    ["llms.txt", llmsShort],
    ["llms-full.txt", llmsFull]
  ]) {
    const dest = join(outDir, name);
    mkdirSync(dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, body, "utf8");
    renameSync(tmp, dest);
  }
  return { generatedAtIso, availableCount: stats.availableCount };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const summary = generateSeoAndGeoAssets(undefined, {
    siteUrl: process.env.SITE_URL || "https://vpsld.com/"
  });
  console.log(
    `SEO & GEO assets ready (${summary.sitemapUrlCount} indexable URLs in sitemap.xml)`
  );
}
