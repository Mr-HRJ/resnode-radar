// Shared-resource CPUs/bandwidth and words such as "native" do not prove shared IP delivery.
const FALSY_FEATURE_VALUE_RE = /^(?:false|no|none|off|0|否|无|無|不支持)$/i;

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

  const declared = [
    product?.name,
    product?.route,
    product?.ipType,
    product?.note,
    product?.hardware,
    product?.bandwidth,
    ...featureTokens
  ]
    .filter((value) => typeof value === "string")
    .join(" ")
    .normalize("NFKC");
  const text = declared
    .replace(
      /\b(?:no|without|non)[\s-]+NAT\b|\bNAT\s*[:=]\s*(?:false|no|none|off|0)\b|(?:非|无|無|不支持)\s*NAT/gi,
      " "
    )
    .replace(
      /\d+(?:\.\d+)?\s*[KMGT]?(?:bps|bit(?:\/s)?)\s*[(（]\s*共享(?:端口|带宽|頻寬)?\s*[)）]|\b\d+(?:\.\d+)?\s*[KMGT]?(?:bps|bit(?:\/s)?)\s*Port\s*\(\s*Shared\s*\)|共享(?:带宽|頻寬|端口带宽|端口速率)|(?:带宽|頻寬)\s*共享/gi,
      " "
    );
  return /(?:^|[^a-z])NAT(?:[^a-z]|$)|住宅共享|共享\s*(?:IPv?[46]?|端口)|(?:IPv?[46]?|端口)\s*共享|shared\s*(?:IPv?[46]?|ports?)\b|\bIPv?[46]?\s*:\s*shared\b|IPv4\s*入站[^/,\n|;]*端口|(?:包含|分配|提供|可用|限制|转发|映射|开放)\s*\d+\s*个?\s*(?:IPv4\s*)?(?:转发\s*)?端口|(?:^|[/|,;\s])(?:[2-9]|\d{2,})\s*个?\s*(?:IPv4\s*)?(?:转发\s*|可用\s*)?端口(?=$|[/|,;\s(])/i.test(
    text
  );
}
