import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { blockers, principalSideOf, withoutEchoedPrice, withPrincipalSide } from "../../src/mandate/library.ts";
import { readMandate } from "../../src/negotiation/mandate-view.ts";

/**
 * Kritva negotiates the main amount (the price), whatever order the mandate lists its terms in,
 * and a minimum on another term (a buyer's warranty, a seller's notice period) never decides
 * which side the principal is on.
 */
const base = JSON.parse(readFileSync(new URL("../../../../cases/office-chairs-purchase/mandates/vendor.confirmed.json", import.meta.url), "utf8"));
const ref = (quote: string) => [{ sourceId: "public-facts", quote }];

function chairs(options: { side?: "pays" | "receives" | null; warrantyMinimum?: boolean; priceLimit?: "minimum" | "maximum" } = {}) {
  const m = structuredClone(base);
  if (options.side !== undefined) m.principalSide = options.side;
  // Intake often lists the quantity before the price.
  m.terms.unshift({ id: "term_t_quantity", status: "stated", disclosure: "public", sourceRefs: ref("We're buying 40 ergonomic office chairs"), name: "chair quantity", description: "Number of chairs.", valueType: "quantity", unit: "chairs", currency: null });
  m.positions.unshift({ id: "position_p_quantity", status: "stated", disclosure: "public", sourceRefs: ref("We're buying 40 ergonomic office chairs"), partyId: "principal", termId: "term_t_quantity", value: { type: "quantity", amount: 40, unit: "chairs" }, conditionIds: [] });
  if (options.warrantyMinimum) {
    m.terms.unshift({ id: "term_t_warranty", status: "stated", disclosure: "public", sourceRefs: ref("at least a 3-year warranty"), name: "warranty", description: "Warranty length.", valueType: "quantity", unit: "years", currency: null });
    m.positions.unshift({ id: "position_p_warranty", status: "stated", disclosure: "public", sourceRefs: ref("at least a 3-year warranty"), partyId: "principal", termId: "term_t_warranty", value: { type: "quantity", amount: 3, unit: "years" }, conditionIds: [] });
    m.limits.unshift({ id: "limit_l_warranty_min", status: "stated", disclosure: "public", sourceRefs: ref("at least a 3-year warranty"), partyId: "principal", termId: "term_t_warranty", kind: "minimum", value: { type: "quantity", amount: 3, unit: "years" }, conditionIds: [], exception: "unspecified" });
  }
  if (options.priceLimit) m.limits.find((l: { id: string }) => l.id === "limit_l_price_max").kind = options.priceLimit;
  return m;
}

describe("The main amount: Kritva negotiates the price, wherever the mandate lists it", () => {
  it("a buyer's quantity listed before the price never becomes the negotiated term", () => {
    const n = readMandate(chairs()).negotiable;
    expect(n).toMatchObject({ termId: "term_t_price_per_chair", direction: "down", opening: 6000, limit: 7500, canConcede: true });
  });

  it("a buyer's minimum warranty, listed first, leaves the price as the negotiated term", () => {
    const view = readMandate(chairs({ warrantyMinimum: true }));
    expect(view.negotiable).toMatchObject({ termId: "term_t_price_per_chair", direction: "down", limit: 7500 });
    expect(view.principalSide).toBe("pays");
  });

  it("a seller's quantity listed first leaves the price as the negotiated term, moving up", () => {
    const n = readMandate(chairs({ side: "receives", priceLimit: "minimum" })).negotiable;
    expect(n).toMatchObject({ termId: "term_t_price_per_chair", direction: "up", limit: 7500 });
  });
});

describe("The principal's side is read from the price, not from other terms", () => {
  const draft = (m: Record<string, unknown>) => ({ ...m, approval: { status: "unapproved" as const } }) as never;

  it("a buyer's minimum warranty is not a conflict with paying", () => {
    const checked = withPrincipalSide(draft(chairs({ warrantyMinimum: true })), "pays");
    expect(checked.issues.some((i) => i.id === "issue_principal_side")).toBe(false);
  });

  it("a minimum on the price is still a conflict for a principal who pays", () => {
    const checked = withPrincipalSide(draft(chairs({ priceLimit: "minimum" })), "pays");
    expect(checked.issues.some((i) => i.id === "issue_principal_side")).toBe(true);
  });

  it("an opening price past the principal's own limit asks which side they are on, before anything else", () => {
    const m = chairs();
    m.positions.find((p: { termId: string }) => p.termId === "term_t_price_per_chair").value.amount = 8500;
    const checked = withPrincipalSide(draft(m), "pays");
    expect(checked.issues[0]).toMatchObject({ id: "issue_principal_side", kind: "conflict" });
    expect(checked.issues[0]!.message).toMatch(/paying, or being paid/);
  });

  it("a limit with no opening price stops it going live, unless they asked to hear the other side's price first", () => {
    const m = chairs();
    m.positions = m.positions.filter((p: { termId: string }) => p.termId !== "term_t_price_per_chair");
    expect(blockers(draft(m)).some((b) => b.startsWith("Clarify the opening price"))).toBe(true);
    m.sources.find((x: { disclosure: string }) => x.disclosure === "private").text += " Ask them for their price and check with me before agreeing to anything.";
    expect(blockers(draft(m)).some((b) => b.startsWith("Clarify the opening price"))).toBe(false);
  });

  it("an opening price inside or at the limit asks nothing", () => {
    for (const amount of [6000, 7500]) {
      const m = chairs();
      m.positions.find((p: { termId: string }) => p.termId === "term_t_price_per_chair").value.amount = amount;
      expect(withPrincipalSide(draft(m), "pays").issues.some((i) => i.id === "issue_principal_side")).toBe(false);
    }
  });

  it("with no stated side, the price maximum says paying even when a warranty minimum comes first", () => {
    expect(principalSideOf(chairs({ side: null, warrantyMinimum: true }))).toBe("pays");
  });
});

describe("The other side's own figure is never a second price", () => {
  const withAsking = (extra: (m: ReturnType<typeof chairs>) => void = () => undefined) => {
    const m = chairs();
    m.terms.push({ id: "term_t_asking", status: "stated", disclosure: "public", sourceRefs: ref("40 ergonomic office chairs"), name: "asking price", description: "What they ask.", valueType: "money", unit: null, currency: "INR" });
    m.facts.push({ id: "fact_asking", status: "stated", disclosure: "private", sourceRefs: ref("40 ergonomic office chairs"), text: "They ask 8,500.", partyId: null, termId: "term_t_asking", value: { type: "money", amount: 8500, currency: "INR" } });
    extra(m);
    return { ...m, targets: m.targets ?? [], preferences: m.preferences ?? [] } as never;
  };
  it("it leaves the terms and stays as a fact", () => {
    const d = withoutEchoedPrice(withAsking());
    expect(d.terms.map((t) => t.id)).not.toContain("term_t_asking");
    expect(d.terms.map((t) => t.id)).toContain("term_t_price_per_chair");
    expect(d.facts.find((f) => f.id === "fact_asking")).toMatchObject({ termId: null, value: { amount: 8500 } });
  });
  it("a price the principal set, or the only price there is, stays", () => {
    const set = withoutEchoedPrice(withAsking((m) => m.limits.push({ ...m.limits.find((l: { id: string }) => l.id === "limit_l_price_max"), id: "limit_own", termId: "term_t_asking" })));
    expect(set.terms.map((t) => t.id)).toContain("term_t_asking");
    const only = withoutEchoedPrice(withAsking((m) => { m.terms = m.terms.filter((t: { valueType: string; id: string }) => t.valueType !== "money" || t.id === "term_t_asking"); }));
    expect(only.terms.map((t) => t.id)).toContain("term_t_asking");
  });
});
