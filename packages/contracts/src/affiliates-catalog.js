import { providers } from "./providers-catalog.js";
import { resolveProvider } from "./catalog.js";
import { safeUrl } from "./format.js";

/**
 * Additional verified billing / mirror hostnames per providerId that differ from `provider.website`.
 * Used by `/go/:providerId` strict domain allowlist to block open-redirect abuse while allowing official carts.
 */
export const EXTRA_TRUSTED_HOSTS = Object.freeze({
  bwh: Object.freeze(["bwh81.net", "bwh88.net", "bwh89.net", "bwh1.net", "bandwagonhost.com"]),
  spartan: Object.freeze(["billing.spartanhost.net", "spartanhost.org", "spartanhost.net"]),
  halocloud: Object.freeze(["my.halocloud.net", "halocloud.net"]),
  vps: Object.freeze(["vps.hosting", "v.ps"]),
  greencloud: Object.freeze(["greencloudvps.com"]),
  rfc: Object.freeze(["my.rfchost.com", "rfchost.com"]),
  saltyfish: Object.freeze(["portal.saltyfish.io", "saltyfish.io"]),
  zorocloud: Object.freeze(["my.zorocloud.com", "zorocloud.com"]),
  buyvm: Object.freeze(["my.frantech.ca", "frantech.ca"])
});

/**
 * Public-safe affiliate & coupon catalog keyed by `provider.id`.
 * - `affId`: populated via `scripts/affiliate-helper.mjs` (never stores passwords or private tokens).
 * - `affParam`: query parameter appended on `/go/:providerId` redirect (`aff` for WHMCS/ZJMF, `affid` for HostBill).
 * - `promoCode`: public/partner checkout discount or invite code shown as a 1-click copy chip in UI.
 */
export const AFFILIATE_PROFILES = {
  bwh: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "86216",
    affUrl: "https://bwh81.net/aff.php?aff=86216",
    promoCode: "BWHCGLUKKB",
    promoLabel: "官方循环 6.77% 折扣码",
    registerUrl: "https://bwh81.net/register.php",
    affiliatePortalUrl: "https://bwh81.net/affiliates.php"
  },
  lisahost: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "17399",
    affUrl: "https://lisahost.com/aff.php?aff=17399",
    promoCode: "TS-CBP205DQJE",
    promoLabel: "全场 9 折循环优惠码",
    registerUrl: "https://lisahost.com/register.php",
    affiliatePortalUrl: "https://lisahost.com/affiliates.php"
  },
  dmit: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "31071",
    affUrl: "https://www.dmit.io/aff.php?aff=31071",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.dmit.io/register.php",
    affiliatePortalUrl: "https://www.dmit.io/affiliates.php"
  },
  greencloud: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://greencloudvps.com/billing/register.php",
    affiliatePortalUrl: "https://greencloudvps.com/billing/affiliates.php"
  },
  racknerd: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "22605",
    affUrl: "https://my.racknerd.com/aff.php?aff=22605",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://my.racknerd.com/register.php",
    affiliatePortalUrl: "https://my.racknerd.com/affiliates.php"
  },
  vps: {
    panelType: "hostbill",
    affParam: "affid",
    affId: "2729",
    affUrl: "https://vps.hosting/?affid=2729",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://vps.hosting/?cmd=signup",
    affiliatePortalUrl: "https://vps.hosting/?cmd=affiliates"
  },
  zgovps: {
    panelType: "hostbill",
    affParam: "affid",
    affId: "2163",
    affUrl: "https://clients.zgovps.com/?affid=2163",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://clients.zgovps.com/?cmd=signup",
    affiliatePortalUrl: "https://clients.zgovps.com/?cmd=affiliates"
  },
  saltyfish: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "876",
    affUrl: "https://portal.saltyfish.io/aff.php?aff=876",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://portal.saltyfish.io/register.php",
    affiliatePortalUrl: "https://portal.saltyfish.io/affiliates.php"
  },
  rfc: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "1994",
    affUrl: "https://my.rfchost.com/aff.php?aff=1994",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://my.rfchost.com/register.php",
    affiliatePortalUrl: "https://my.rfchost.com/affiliates.php"
  },
  zorocloud: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "2873",
    affUrl: "https://my.zorocloud.com/aff.php?aff=2873",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://my.zorocloud.com/register.php",
    affiliatePortalUrl: "https://my.zorocloud.com/affiliates.php"
  },
  spartan: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "2921",
    affUrl: "https://billing.spartanhost.net/aff.php?aff=2921",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://billing.spartanhost.net/register.php",
    affiliatePortalUrl: "https://billing.spartanhost.net/affiliates.php"
  },
  aaitr: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "1135",
    affUrl: "https://www.aaitr.com/aff.php?aff=1135",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.aaitr.com/register.php",
    affiliatePortalUrl: "https://www.aaitr.com/affiliates.php"
  },
  usvps24: {
    panelType: "custom",
    affParam: "ref",
    affId: "58WI5SMD",
    affUrl: "https://usvps24.com/r/58WI5SMD",
    promoCode: "58WI5SMD",
    promoLabel: "干杯Cloud 邀请码",
    registerUrl: "https://usvps24.com/register",
    affiliatePortalUrl: "https://usvps24.com/account/affiliate"
  },
  pqs: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "747",
    affUrl: "https://www.pqs.pw/aff.php?aff=747",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.pqs.pw/register.php",
    affiliatePortalUrl: "https://www.pqs.pw/affiliates.php"
  },
  lightlayer: {
    panelType: "whmcs",
    affParam: "affid",
    affId: "1481",
    affUrl: "https://account.lightlayer.net/?affid=1481",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://lightlayer.net/register.php",
    affiliatePortalUrl: "https://lightlayer.net/affiliates.php"
  },
  synexvm: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "82",
    affUrl: "https://www.synexvm.com/aff.php?aff=82",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.synexvm.com/register.php",
    affiliatePortalUrl: "https://www.synexvm.com/affiliates.php"
  },
  nobrand: {
    panelType: "custom",
    affParam: "ref",
    affId: "vpsld",
    affUrl: "https://cloud.nbdnet.com?ref=vpsld",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://cloud.nbdnet.com/register",
    affiliatePortalUrl: "https://cloud.nbdnet.com/account/affiliate"
  },
  dataonline: {
    panelType: "hostbill",
    affParam: "affid",
    affId: "548",
    affUrl: "https://my.dataonline.vn/?affid=548",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://my.dataonline.vn/?cmd=signup",
    affiliatePortalUrl: "https://my.dataonline.vn/affiliates/"
  },
  hkcloudx: {
    panelType: "custom",
    affParam: "aff",
    affId: "",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://my.hkcloudx.com/register",
    affiliatePortalUrl: "https://my.hkcloudx.com/"
  },
  akko: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "2678",
    affUrl: "https://www.akkocloud.com/aff.php?aff=2678",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.akkocloud.com/register.php",
    affiliatePortalUrl: "https://www.akkocloud.com/affiliates.php"
  },
  moonvm: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "625",
    affUrl: "https://store.moonvm.com/aff.php?aff=625",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://store.moonvm.com/register.php",
    affiliatePortalUrl: "https://store.moonvm.com/affiliates.php"
  },
  cloudsilk: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "1061",
    affUrl: "https://cloudsilk.io/aff.php?aff=1061",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://cloudsilk.io/register.php",
    affiliatePortalUrl: "https://cloudsilk.io/affiliates.php"
  },
  lamhosting: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "448",
    affUrl: "https://lamhosting.com/aff.php?aff=448",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://lamhosting.com/register.php",
    affiliatePortalUrl: "https://lamhosting.com/affiliates.php"
  },
  gomami: {
    panelType: "custom",
    affParam: "aff",
    affId: "1074",
    affUrl: "https://gomami.io/aff.php?aff=1074",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://gomami.io/register",
    affiliatePortalUrl: "https://gomami.io/affiliates"
  },
  vircs: {
    panelType: "custom",
    affParam: "vcd",
    affId: "47fa3e2e",
    affUrl: "https://www.nodemach.com/welcome?vcd=47fa3e2e",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.nodemach.com/register",
    affiliatePortalUrl: "https://www.nodemach.com/affiliates"
  },
  wepc: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "3570",
    affUrl: "https://wepc.au/aff.php?aff=3570",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://wepc.au/register.php",
    affiliatePortalUrl: "https://wepc.au/affiliates.php"
  },
  evoxt: {
    panelType: "custom",
    affParam: "aff",
    affId: "5717",
    affUrl: "https://console.evoxt.com/aff.php?aff=5717",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://evoxt.com/register",
    affiliatePortalUrl: "https://evoxt.com/affiliates"
  },
  hostdare: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "4869",
    affUrl: "https://bill.hostdare.com/aff.php?aff=4869",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://bill.hostdare.com/register.php",
    affiliatePortalUrl: "https://bill.hostdare.com/affiliates.php"
  },
  boil: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "12",
    affUrl: "https://cloud.boil.network/aff.php?aff=12",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://cloud.boil.network/register.php",
    affiliatePortalUrl: "https://cloud.boil.network/affiliates.php"
  },
  webhorizon: {
    panelType: "hostbill",
    affParam: "affid",
    affId: "273",
    affUrl: "https://clients.webhorizon.net/?affid=273",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://clients.webhorizon.net/?cmd=signup",
    affiliatePortalUrl: "https://clients.webhorizon.net/?cmd=affiliates"
  },
  leikwanhost: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "72",
    affUrl: "https://buy.leikwanhost.com/aff.php?aff=72",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://buy.leikwanhost.com/register.php",
    affiliatePortalUrl: "https://buy.leikwanhost.com/affiliates.php"
  },
  ipmela: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "113",
    affUrl: "https://ipmela.com/clients/aff.php?aff=113",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://ipmela.com/clients/register.php",
    affiliatePortalUrl: "https://ipmela.com/clients/affiliates.php"
  },
  "100tb": {
    panelType: "custom",
    affParam: "ref",
    affId: "FEA4E02C",
    affUrl: "https://100tb.io/register?ref=FEA4E02C",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://100tb.io/register",
    affiliatePortalUrl: "https://100tb.io/affiliates"
  },
  "666clouds": {
    panelType: "custom",
    affParam: "aff",
    affId: "5878",
    affUrl: "https://666clouds.com/aff.php?aff=5878",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.666clouds.com/register",
    affiliatePortalUrl: "https://www.666clouds.com/affiliates"
  },
  bugnet: {
    panelType: "custom",
    affParam: "ref",
    affId: "wwuSidKV9G",
    affUrl: "https://bug.pw?ref=wwuSidKV9G",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://bug.pw/register",
    affiliatePortalUrl: "https://bug.pw/affiliates"
  },
  lazycat: {
    panelType: "custom",
    affParam: "aff",
    affId: "AFF-7718-HA60ASCG",
    affUrl: "https://dash.lazycat.wiki/register?aff=AFF-7718-HA60ASCG",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://dash.lazycat.wiki/register",
    affiliatePortalUrl: "https://dash.lazycat.wiki/affiliates"
  },
  cstonecloud: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "873",
    affUrl: "https://www.cstonecloud.com/aff.php?aff=873",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.cstonecloud.com/register.php",
    affiliatePortalUrl: "https://www.cstonecloud.com/affiliates.php"
  },
  sixtynet: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "360",
    affUrl: "https://sixtynet.net/aff.php?aff=360",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://sixtynet.net/register.php",
    affiliatePortalUrl: "https://sixtynet.net/affiliates.php"
  },
  shandun: {
    panelType: "zjmf",
    affParam: "recommend",
    affId: "Xyel82f6oZye",
    affUrl: "https://www.shandun.net/recommend/Xyel82f6oZye",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.shandun.net/register",
    affiliatePortalUrl: "https://www.shandun.net/affiliates.php"
  },
  flawlessnode: {
    panelType: "custom",
    affParam: "ref",
    affId: "VPSLD",
    affUrl: "https://panel.flawlessnode.com/?ref=VPSLD",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://panel.flawlessnode.com/register",
    affiliatePortalUrl: "https://panel.flawlessnode.com/affiliates.php"
  },
  vpstaxi: {
    panelType: "blesta",
    affParam: "a",
    affId: "MzI3Mw==",
    affUrl: "https://my.vps.taxi/order/forms/a/MzI3Mw==",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://my.vps.taxi/order/signup/index/vps",
    affiliatePortalUrl: "https://my.vps.taxi/order/affiliates/"
  },
  miraigrid: {
    panelType: "custom",
    affParam: "ref",
    affId: "",
    promoCode: "MG-VGW4XTXWOF",
    promoLabel: "官方循环 94 折优惠码",
    registerUrl: "https://miraigrid.com/register/",
    affiliatePortalUrl: "https://miraigrid.com/referrals/"
  },
  panstar: {
    panelType: "custom",
    affParam: "aff",
    affId: "ZNAZZRDR",
    affUrl: "https://panstar.ai/register?aff=ZNAZZRDR",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://panstar.ai/register",
    affiliatePortalUrl: "https://panstar.ai/console/referrals"
  },
  novixlink: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "759",
    affUrl: "https://novixlink.com/aff.php?aff=759",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://novixlink.com/register.php",
    affiliatePortalUrl: "https://novixlink.com/affiliates.php"
  },
  neburst: {
    panelType: "custom",
    affParam: "aff",
    affId: "ywz91",
    affUrl: "https://neburst.com/auth/sign-up/?aff=ywz91",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://neburst.com/zh/auth/sign-up/",
    affiliatePortalUrl: "https://dash.neburst.com/zh/account/referral"
  },
  iaclouds: {
    panelType: "custom",
    affParam: "ref",
    affId: "REF4a7ccc54",
    affUrl: "https://brea.cloud/register?ref=REF4a7ccc54",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://brea.cloud/register",
    affiliatePortalUrl: "https://brea.cloud/affiliate"
  },
  attvps: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "205",
    affUrl: "https://attvps.com/aff.php?aff=205",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://attvps.com/register.php",
    affiliatePortalUrl: "https://attvps.com/affiliates.php"
  },
  ciallonetworks: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "217",
    affUrl: "https://ciallonet.works/aff.php?aff=217",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://ciallonet.works/register.php",
    affiliatePortalUrl: "https://ciallonet.works/affiliates.php"
  },
  vmshell: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "3109",
    affUrl: "https://vmshell.com/aff.php?aff=3109",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://vmshell.com/register.php",
    affiliatePortalUrl: "https://vmshell.com/affiliates.php"
  },
  terabix: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "206",
    affUrl: "https://clients.terabix.net/aff.php?aff=206",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://clients.terabix.net/register.php",
    affiliatePortalUrl: "https://clients.terabix.net/affiliates.php"
  },
  residentialservice: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "185",
    affUrl: "https://residential-service.com/aff.php?aff=185",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://residential-service.com/register.php",
    affiliatePortalUrl: "https://residential-service.com/affiliates.php"
  },
  nosla: {
    panelType: "blesta",
    affParam: "a",
    affId: "5b3523dbe931ea69",
    affUrl: "https://ccp.nosla.cloud/order/forms/a/5b3523dbe931ea69",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://ccp.nosla.cloud/order/signup/index/register",
    affiliatePortalUrl: "https://ccp.nosla.cloud/order/affiliates/"
  },
  aethercloud: {
    panelType: "custom",
    affParam: "ref",
    affId: "3AGBrlyzEO",
    affUrl: "https://aethercloud.io?ref=3AGBrlyzEO",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://aethercloud.io/register",
    affiliatePortalUrl: "https://aethercloud.io/account/affiliate"
  },
  xuezhangvps: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "240",
    affUrl: "https://xuezhangvps.shop/aff.php?aff=240",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://xuezhangvps.shop/register.php",
    affiliatePortalUrl: "https://xuezhangvps.shop/affiliates.php"
  },
  highendnetwork: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "97",
    affUrl: "https://billing.highendnetwork.com/aff.php?aff=97",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://billing.highendnetwork.com/register.php",
    affiliatePortalUrl: "https://billing.highendnetwork.com/affiliates.php"
  },
  legendvps: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "690",
    affUrl: "https://legendvps.com/aff.php?aff=690",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://legendvps.com/register.php",
    affiliatePortalUrl: "https://legendvps.com/affiliates.php"
  },
  yinnet: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "1238",
    affUrl: "https://www.yin-net.com/aff.php?aff=1238",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.yin-net.com/register.php",
    affiliatePortalUrl: "https://www.yin-net.com/affiliates.php"
  },
  fxtransit: {
    panelType: "custom",
    affParam: "ref",
    affId: "8CF294AE",
    affUrl: "https://fxtransit.io/register?ref=8CF294AE",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://fxtransit.io/register",
    affiliatePortalUrl: "https://fxtransit.io/dashboard/affiliate"
  },
  ppflight: {
    panelType: "custom",
    affParam: "aff",
    affId: "1307",
    affUrl: "https://www.ppflight.com/?aff=1307",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.ppflight.com/dashboard/register?locale=en_US",
    affiliatePortalUrl: "https://www.ppflight.com/dashboard/affiliate"
  },
  radonet: {
    panelType: "custom",
    affParam: "aff",
    affId: "74",
    affUrl: "https://radonet.co.uk/aff.php?aff=74",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://radonet.co.uk/register",
    affiliatePortalUrl: "https://radonet.co.uk/affiliates"
  },
  coffeehost: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "52",
    affUrl: "https://store.coffeehost.net/aff.php?aff=52",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://store.coffeehost.net/register.php",
    affiliatePortalUrl: "https://store.coffeehost.net/affiliates.php"
  },
  bage: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "1275",
    affUrl: "https://www.bagevm.com/aff.php?aff=1275",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.bagevm.com/register.php",
    affiliatePortalUrl: "https://www.bagevm.com/affiliates.php"
  },
  goodlycloud: {
    panelType: "custom",
    affParam: "aff",
    affId: "252",
    affUrl: "https://goodlyclouds.com/aff.php?aff=252",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://goodlyclouds.com/register.php",
    affiliatePortalUrl: "https://goodlyclouds.com/affiliates"
  },
  breadcloud: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "156",
    affUrl: "https://breadcloud.io/aff.php?aff=156",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://breadcloud.io/register.php",
    affiliatePortalUrl: "https://breadcloud.io/affiliates.php"
  },
  vmrack: {
    panelType: "custom",
    affParam: "ref_code",
    affId: "5wPtuEirpRV",
    affUrl: "https://www.vmrack.net?ref_code=5wPtuEirpRV",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://sso.vmrack.net/sign-up?redirect=https%3A%2F%2Fwww.vmrack.net",
    affiliatePortalUrl: "https://console.vmrack.net/refer-earn"
  },
  ipraft: {
    panelType: "custom",
    affParam: "ref",
    affId: "rwuwz54n",
    affUrl: "https://ipraft.com/r/rwuwz54n",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://console.ipraft.com/register",
    affiliatePortalUrl: "https://console.ipraft.com/affiliate"
  },
  jdidc: {
    panelType: "custom",
    affParam: "aff",
    affId: "9f179247",
    affUrl: "https://www.jdidc.cn?aff=9f179247",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.jdidc.cn/user/register.php",
    affiliatePortalUrl: "https://www.jdidc.cn/user/affiliate.php?tab=overview"
  },
  lightnode: {
    panelType: "custom",
    affParam: "inviteCode",
    affId: "TGMNJV",
    affUrl: "https://www.lightnode.com/?inviteCode=TGMNJV&promoteWay=LINK",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://console.lightnode.com/user/register",
    affiliatePortalUrl: "https://console.lightnode.com/affiliate/link-code"
  },
  wawo: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "812",
    affUrl: "https://wawo.wiki/aff.php?aff=812",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://wawo.wiki/register.php",
    affiliatePortalUrl: "https://wawo.wiki/affiliates.php"
  }
};

const PROVIDER_BY_ID = new Map(providers.map((p) => [p.id, p]));

function normalizeHost(hostname) {
  return String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^www\./, "");
}

function resolveProviderRecord(providerOrId) {
  if (!providerOrId) return null;
  if (typeof providerOrId === "string") {
    return PROVIDER_BY_ID.get(providerOrId) || resolveProvider({ providerId: providerOrId, provider: providerOrId });
  }
  if (typeof providerOrId === "object") {
    if (providerOrId.id && PROVIDER_BY_ID.has(providerOrId.id)) {
      return PROVIDER_BY_ID.get(providerOrId.id);
    }
    return resolveProvider(providerOrId);
  }
  return null;
}

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  "ac.uk",
  "co.id",
  "co.il",
  "co.in",
  "co.jp",
  "co.kr",
  "co.nz",
  "co.th",
  "co.uk",
  "co.za",
  "com.au",
  "com.br",
  "com.cn",
  "com.hk",
  "com.mx",
  "com.my",
  "com.sg",
  "com.tr",
  "com.tw",
  "com.ua",
  "com.vn",
  "edu.au",
  "edu.cn",
  "edu.tw",
  "gov.cn",
  "gov.uk",
  "ne.jp",
  "net.au",
  "net.cn",
  "net.tw",
  "net.uk",
  "or.jp",
  "org.au",
  "org.cn",
  "org.hk",
  "org.tw",
  "org.uk"
]);

function extractRegistrableDomain(host) {
  const parts = String(host || "")
    .split(".")
    .filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const last2 = parts.slice(-2).join(".");
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(last2)) {
    return parts.length >= 3 ? parts.slice(-3).join(".") : "";
  }
  return last2;
}

export function trustedHostsForProvider(providerOrId) {
  const prov = resolveProviderRecord(providerOrId);
  if (!prov) return [];
  const set = new Set();
  try {
    const u = new URL(prov.website);
    const h = normalizeHost(u.hostname);
    if (h) {
      set.add(h);
      const reg = extractRegistrableDomain(h);
      if (reg && !MULTI_LABEL_PUBLIC_SUFFIXES.has(reg)) {
        set.add(reg);
      }
    }
  } catch {
    // ignore invalid website
  }
  for (const extra of EXTRA_TRUSTED_HOSTS[prov.id] || []) {
    const h = normalizeHost(extra);
    if (h) set.add(h);
  }
  return [...set];
}

export function isTrustedProviderUrl(rawUrl, providerOrId) {
  const cleaned = safeUrl(rawUrl);
  if (!cleaned) return false;
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    return false;
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    return false;
  }
  const targetHost = normalizeHost(parsed.hostname);
  if (!targetHost) return false;
  const trustedRoots = trustedHostsForProvider(providerOrId);
  return trustedRoots.some((root) => targetHost === root || targetHost.endsWith(`.${root}`));
}

export function getAffiliateMeta(providerOrId, overrides = null) {
  const prov = resolveProviderRecord(providerOrId);
  const providerId = prov?.id || (typeof providerOrId === "string" ? providerOrId : null);
  if (!providerId) {
    return {
      providerId: null,
      panelType: "unknown",
      affParam: "aff",
      affId: "",
      affUrl: "",
      promoCode: "",
      promoLabel: "",
      hasAff: false,
      hasPromo: false
    };
  }
  const base = AFFILIATE_PROFILES[providerId] || {};
  const over = (overrides && overrides[providerId]) || {};
  const affParam = String(over.affParam || base.affParam || "aff").trim() || "aff";
  const hasExplicitAffIdOverride = Object.prototype.hasOwnProperty.call(over, "affId");
  const hasExplicitAffUrlOverride = Object.prototype.hasOwnProperty.call(over, "affUrl");
  const baseAffId = String(base.affId ?? "").trim();
  const baseAffUrl = safeUrl(base.affUrl ?? "");

  let affId = String(hasExplicitAffIdOverride ? over.affId ?? "" : baseAffId).trim();
  let affUrl = "";

  if (hasExplicitAffUrlOverride) {
    affUrl = safeUrl(over.affUrl ?? "");
    if (!hasExplicitAffIdOverride) {
      let extractedId = "";
      if (affUrl) {
        try {
          const parsedOver = new URL(affUrl);
          const qp = parsedOver.searchParams.get(affParam);
          if (qp && qp.trim()) {
            extractedId = qp.trim();
          } else if (baseAffId && baseAffUrl) {
            const parsedBase = new URL(baseAffUrl);
            const suffix = `/${baseAffId}`;
            if (parsedBase.pathname.endsWith(suffix)) {
              const prefix = parsedBase.pathname.slice(0, -baseAffId.length);
              if (parsedOver.pathname.startsWith(prefix)) {
                const rest = parsedOver.pathname.slice(prefix.length).replace(/\/+$/, "");
                if (rest && !rest.includes("/")) {
                  extractedId = decodeURIComponent(rest);
                }
              }
            }
          }
        } catch {
          extractedId = "";
        }
      }
      affId = extractedId;
    }
  } else if (hasExplicitAffIdOverride) {
    if (affId && baseAffUrl) {
      try {
        const rebuilt = new URL(baseAffUrl);
        if (rebuilt.searchParams.has(affParam)) {
          rebuilt.searchParams.set(affParam, affId);
          affUrl = rebuilt.href;
        } else if (baseAffId && rebuilt.pathname.endsWith(`/${baseAffId}`)) {
          rebuilt.pathname = `${rebuilt.pathname.slice(0, -baseAffId.length)}${encodeURIComponent(affId)}`;
          affUrl = rebuilt.href;
        }
      } catch {
        affUrl = "";
      }
    }
  } else {
    affUrl = baseAffUrl;
  }

  const promoCode = String(over.promoCode ?? base.promoCode ?? "").trim();
  const promoLabel = String(over.promoLabel ?? base.promoLabel ?? "").trim();
  const panelType = String(over.panelType || base.panelType || "whmcs").trim();
  return {
    providerId,
    panelType,
    affParam,
    affId,
    affUrl,
    promoCode,
    promoLabel: promoLabel || (promoCode ? "结账可用优惠码" : ""),
    registerUrl: safeUrl(over.registerUrl ?? base.registerUrl ?? ""),
    affiliatePortalUrl: safeUrl(over.affiliatePortalUrl ?? base.affiliatePortalUrl ?? ""),
    hasAff: Boolean(affId || affUrl),
    hasPromo: Boolean(promoCode)
  };
}

export function applyAffiliateParams(rawUrl, providerOrId, overrides = null) {
  const cleaned = safeUrl(rawUrl);
  if (!cleaned) return "";
  const meta = getAffiliateMeta(providerOrId, overrides);
  if (!meta.hasAff) return cleaned;

  try {
    const parsed = new URL(cleaned);
    // If landing on bare homepage and an explicit affiliate landing URL exists, prefer affUrl
    const isBareRoot = (parsed.pathname === "/" || parsed.pathname === "") && !parsed.search && !parsed.hash;
    if (isBareRoot && meta.affUrl && isTrustedProviderUrl(meta.affUrl, providerOrId)) {
      return meta.affUrl;
    }
    if (meta.affId && /^[a-zA-Z0-9][a-zA-Z0-9._=-]{0,63}$/.test(meta.affId)) {
      if (!parsed.searchParams.has(meta.affParam)) {
        parsed.searchParams.set(meta.affParam, meta.affId);
      }
    }
    return parsed.href;
  } catch {
    return cleaned;
  }
}

/**
 * Builds a first-party `/go/<providerId>` redirect link so outbound clicks are counted in SQLite
 * and affiliate parameters are dynamically attached on the server without mutating snapshot evidence.
 */
export function buildGoUrl(
  providerOrId,
  { targetUrl = "", productId = "", src = "web", basePath = "/go" } = {}
) {
  const prov = resolveProviderRecord(providerOrId);
  const cleanTarget = safeUrl(targetUrl);
  if (!prov) {
    return "";
  }
  const prefix = String(basePath || "/go").replace(/\/+$/, "");
  const params = new URLSearchParams();

  if (cleanTarget && cleanTarget !== safeUrl(prov.website) && isTrustedProviderUrl(cleanTarget, prov)) {
    params.set("to", cleanTarget);
  }

  if (productId && typeof productId === "string" && productId.trim()) {
    params.set("plan", productId.trim().slice(0, 120));
  }
  if (src && typeof src === "string" && /^[a-z0-9_-]{1,24}$/i.test(src.trim())) {
    params.set("src", src.trim().toLowerCase());
  }
  const qs = params.toString();
  return qs ? `${prefix}/${encodeURIComponent(prov.id)}?${qs}` : `${prefix}/${encodeURIComponent(prov.id)}`;
}

const KNOWN_GO_SOURCES = new Set([
  "web",
  "tg",
  "tg-bot",
  "tg-channel",
  "tg-group",
  "seo",
  "seo-provider",
  "seo-topic",
  "seo-en",
  "review",
  "sponsor",
  "modal",
  "card",
  "table",
  "inspector",
  "compare",
  "providers",
  "radar",
  "saved",
  "cmd",
  "home",
  "x",
  "wechat",
  "email",
  "api"
]);

export function normalizeGoSource(src) {
  const cleaned = String(src || "web")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 24);
  if (!cleaned) return "web";
  return KNOWN_GO_SOURCES.has(cleaned) ? cleaned : "other";
}

/**
 * Server-side resolver for `GET /go/:providerId`.
 * Enforces strict domain allowlist against open-redirect attacks and attaches affiliate parameters.
 */
export function resolveSafeGoRedirect(providerId, searchParams, { overrides = null } = {}) {
  const id = String(providerId || "").trim().toLowerCase();
  const prov = PROVIDER_BY_ID.get(id);
  if (!prov) {
    return {
      ok: false,
      status: 404,
      error: "Unknown provider identifier",
      location: null,
      providerId: id || null
    };
  }

  const sp =
    searchParams instanceof URLSearchParams
      ? searchParams
      : new URLSearchParams(searchParams || "");
  const rawTo = sp.get("to") || "";
  const rawPlan = (sp.get("plan") || "").trim().slice(0, 120);
  const rawSrc = normalizeGoSource(sp.get("src"));

  let baseTarget = safeUrl(prov.website);
  let targetKind = "website";

  if (rawTo) {
    if (!isTrustedProviderUrl(rawTo, prov)) {
      return {
        ok: false,
        status: 400,
        error: "Redirect target host does not match official provider domain",
        location: null,
        providerId: prov.id
      };
    }
    baseTarget = safeUrl(rawTo);
    targetKind = "order";
  }

  if (!baseTarget) {
    return {
      ok: false,
      status: 404,
      error: "Provider website unavailable",
      location: null,
      providerId: prov.id
    };
  }

  const meta = getAffiliateMeta(prov, overrides);
  const location =
    targetKind === "website" && meta.affUrl && isTrustedProviderUrl(meta.affUrl, prov)
      ? meta.affUrl
      : applyAffiliateParams(baseTarget, prov, overrides);
  return {
    ok: true,
    status: 302,
    location,
    providerId: prov.id,
    providerName: prov.name,
    productId: rawPlan || null,
    src: rawSrc,
    targetKind
  };
}
