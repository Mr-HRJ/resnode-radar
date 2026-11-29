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
  const text = declared.replace(
    /\b(?:no|without|non)[\s-]+NAT\b|\bNAT\s*[:=]\s*(?:false|no|none|off|0)\b|(?:非|无|無|不支持)\s*NAT/gi,
    ""
  );
  return /(?:^|[^a-z])NAT(?:[^a-z]|$)|共享\s*(?:IPv?[46]?|端口)|(?:IPv?[46]?|端口)\s*共享|shared\s*(?:IPv?[46]?|ports?)\b|\bIPv?[46]?\s*:\s*shared\b/i.test(
    text
  );
}
