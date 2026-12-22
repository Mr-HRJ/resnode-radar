import { describe, expect, it } from "vitest";
import { foldEventTape, spreadByProvider } from "../src/utils/event-tape.js";

const ev = (n, type, at, provider = "a") => ({ id: `${at}|${type}|${n}`, productId: `p${n}`, type, at, providerId: provider });

describe("event tape folding", () => {
  it("shows only the newest row of a product that keeps going in and out of stock", () => {
    const list = [ev(1, "restock", "04"), ev(1, "soldout", "03"), ev(2, "soldout", "03"), ev(1, "restock", "02"), ev(2, "restock", "01")];
    const rows = foldEventTape(list);
    expect(rows.map((r) => [r.ev.id, r.flips])).toEqual([["04|restock|1", 2], ["03|soldout|2", 0], ["01|restock|2", 0]]);
    // Filtering by type must not hide the instability.
    const restocks = foldEventTape(list.filter((e) => e.type === "restock"), { allEvents: list });
    expect(restocks.map((r) => [r.ev.id, r.flips])).toEqual([["04|restock|1", 2], ["01|restock|2", 0]]);
  });

  it("folds one provider's bulk change in a single run and can open it again", () => {
    const list = [...Array.from({ length: 6 }, (_, i) => ev(i, "restock", "05")), ev(9, "restock", "05", "b"), ev(1, "price", "04")];
    const rows = foldEventTape(list);
    expect(rows).toHaveLength(5);
    expect(rows[2].batch).toMatchObject({ hidden: 3, open: false });
    const open = foldEventTape(list, { expanded: new Set([rows[2].batch.key]) });
    expect(open).toHaveLength(8);
    expect(foldEventTape(list.slice(0, 4))).toHaveLength(4);
  });

  it("spreads short highlight lists across providers and still fills them", () => {
    const list = [ev(1, "restock", "9"), ev(2, "restock", "8"), ev(3, "restock", "7"), ev(4, "restock", "6", "b")];
    expect(spreadByProvider(list, 3, 1).map((e) => e.productId)).toEqual(["p1", "p4", "p2"]);
    expect(spreadByProvider(list, 6, 2)).toHaveLength(4);
  });
});
