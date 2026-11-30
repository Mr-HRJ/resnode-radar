# Contracts Workspace Rules (`packages/contracts`)

- **Single Source of Truth:** Shared Zod schemas, v1↔v2 compact snapshot projections, and `affiliates-catalog.js` live here. Root `providers.js`, `pricing.js`, and `saved.js` are backward-compatible shims verified by `npm run check`—never break their public exports.
- **Lossless v1 ↔ v2 Equivalence:** Any schema or projection field change must pass `node --test packages/contracts/test/*.test.mjs` AND `npm run monitor:validate`.
- **Affiliate Redirect Safety:** Every activated affiliate entry in `affiliates-catalog.js` must enforce strict host/scheme allowlisting (no open redirects; allow valid Base64 `affId` `=` padding where vendor links use it).
- **Classification Rigor:** Keep residential/dual-ISP vs. datacenter-native IP, NAT shared port (`nat-shared`), mainland exclusion, and `baseOnly` starting-price exclusions exact across both store (7-dim) and deal (8-dim) tag evaluators.
