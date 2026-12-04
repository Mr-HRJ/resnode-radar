// Shared-resource CPUs/bandwidth and words such as "native" do not prove shared IP delivery.
const FALSY_FEATURE_VALUE_RE = /^(?:false|no|none|off|0|否|无|無|不支持)$/i;
const NFKC_SAFE_NET_RE = /^[\x20-\x7e\u4e00-\u9fff·•—–¥€£]+$/;
const SHARED_IP_FAST_GUARD_RE = /nat|共享|shared|端口/i;
const NEGATED_NAT_STRIP_RE =
  /\b(?:no|without|non)[\s-]+NAT\b|\bNAT\s*[:=]\s*(?:false|no|none|off|0)\b|(?:非|无|無|不支持)\s*NAT/gi;
const SHARED_BW_STRIP_RE =
  /\d+(?:\.\d+)?\s*[KMGT]?(?:bps|bit(?:\/s)?)\s*[(（]\s*共享(?:端口|带宽|頻寬)?\s*[)）]|\b\d+(?:\.\d+)?\s*[KMGT]?(?:bps|bit(?:\/s)?)\s*Port\s*\(\s*Shared\s*\)|共享(?:带宽|頻寬|端口带宽|端口速率)|(?:带宽|頻寬)\s*共享/gi;
const SHARED_IP_EVIDENCE_RE =
  /(?:^|[^a-z])NAT(?:[^a-z]|$)|住宅共享|共享\s*(?:IPv?[46]?|端口)|(?:IPv?[46]?|端口)\s*共享|shared\s*(?:IPv?[46]?|ports?)\b|\bIPv?[46]?\s*:\s*shared\b|IPv4\s*入站[^/,\n|;]*端口|(?:包含|分配|提供|可用|限制|转发|映射|开放)\s*\d+\s*个?\s*(?:IPv4\s*)?(?:转发\s*)?端口|(?:^|[/|,;\s])(?:[2-9]|\d{2,})\s*个?\s*(?:IPv4\s*)?(?:转发\s*|可用\s*)?端口(?=$|[/|,;\s(])/i;

export function hasSharedIpEvidence(product) {
  const features = product?.features ?? product?.raw?.features;
  const featureTokens = Array.isArray(features)
    ? features
    : features && typeof features === "object"
      ? Object.entries(features).flatMap(([key, value]) => {
          if (value === false || value === null || value === undefined) return [];
          if (typeof value === "string" && FALSY_FEATURE_VALUE_RE.test(value.trim())) return [];
          return value === true ? [String(key)] : [`${key}: ${value}`];
        })
      : [features];

  const rawDeclared = [
    product?.name,
    product?.route,
    product?.ipType,
    product?.note,
    product?.hardware,
    product?.bandwidth,
    ...featureTokens
  ]
    .filter((value) => typeof value === "string" && value.length > 0)
    .join(" ");
  if (!rawDeclared) return false;
  const declared = NFKC_SAFE_NET_RE.test(rawDeclared) ? rawDeclared : rawDeclared.normalize("NFKC");
  if (!SHARED_IP_FAST_GUARD_RE.test(declared)) return false;
  const text = declared.replace(NEGATED_NAT_STRIP_RE, " ").replace(SHARED_BW_STRIP_RE, " ");
  return SHARED_IP_EVIDENCE_RE.test(text);
}
