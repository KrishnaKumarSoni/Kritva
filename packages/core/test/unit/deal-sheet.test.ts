/** The deal sheet: figures saved as exact values reach the draft unchanged, and code decides what is missing. */
import { describe, expect, it } from "vitest";
import { EMPTY_SHEET, MandateLibrary, SqliteLibraryBackend, blockers, draftFromSheet, sheetGaps, sheetProblem, sheetTexts, type DealSheet } from "../../src/index.ts";
import { applyChanges, checklistOf, EMPTY_CHECKLIST, EMPTY_FIELDS, figuresIn, IntakeService, SqliteIntakeStore, turnProblem } from "../../src/intake/index.ts";
import { withSheetPrice } from "../../src/mandate/deal-sheet.ts";
import { confirmMandate } from "../../src/mandate/confirm.ts";
import { readMandate } from "../../src/negotiation/mandate-view.ts";
import { validateDraft } from "../../src/schema/validate.ts";

const chairs: DealSheet = {
  ...EMPTY_SHEET, about: "I need mesh-back office chairs for our new office.", currency: "INR", per: "chair", opening: 6500, limit: 7400, theirs: 8500, who: "known", whereWhen: "known", details: "known",
  terms: [{ name: "delivery", type: "date_text", value: "within two weeks", unit: null, firm: null }, { name: "warranty", type: "quantity", value: 3, unit: "years", firm: "at_least" }, { name: "number of chairs", type: "quantity", value: 40, unit: "chairs", firm: null }],
};
const draftOf = (sheet: DealSheet, side: "pays" | "receives" = "pays") => draftFromSheet(sheet, { caseId: "chairs", principalRole: "client", counterpartyRole: "supplier", principalName: "Dev", subject: "office chairs", side, ...sheetTexts(sheet, side) });
const viewOf = (sheet: DealSheet, side: "pays" | "receives" = "pays") => {
  const checked = validateDraft(draftOf(sheet, side));
  if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
  expect(blockers(checked.draft)).toEqual([]);
  const confirmed = confirmMandate(checked.draft, { confirmedBy: "principal", acknowledgedIssueIds: [] });
  if (!confirmed.ok) throw new Error(JSON.stringify(confirmed.errors));
  return readMandate(confirmed.mandate);
};

describe("a draft from the sheet", () => {
  it("carries every figure unchanged and can go live", () => {
    const view = viewOf(chairs);
    expect(view.negotiable).toMatchObject({ opening: 6500, limit: 7400, direction: "down", canConcede: true, currency: "INR" });
    expect(view.acceptRequiresApproval).toBe(true);
    expect(view.defaultPackage).toHaveLength(4);
    // Their price is known, but it is never another price to agree on.
    expect([...view.terms.values()].filter((t) => t.valueType === "money")).toHaveLength(1);
    expect(view.publicFacts.join(" ")).not.toMatch(/7,?400|8,?500/);
  });
  it("never writes the limit or their price in the public text", () => {
    const { publicText, privateText } = sheetTexts(chairs, "pays");
    expect(publicText).toContain("I can offer ₹6,500 per chair.");
    expect(publicText).not.toMatch(/7,400|8,500/);
    expect(privateText).toContain("Don't go above ₹7,400 per chair.");
  });
  it("works for someone who is paid, for no limit, and for asking their price first", () => {
    expect(viewOf({ ...chairs, opening: 9000, limit: 8000, theirs: 7000, terms: [] }, "receives").negotiable).toMatchObject({ opening: 9000, limit: 8000, direction: "up", canConcede: true });
    expect(viewOf({ ...chairs, limit: null, noLimit: true }).negotiable).toMatchObject({ opening: 6500, limit: 6500, canConcede: false });
    const first = viewOf({ ...chairs, opening: null, askTheirsFirst: true });
    expect(first.unpriced).toMatchObject({ termId: "term_price" });
    expect(first.privateAmounts).toContain(7400);
  });
  it("keeps a rule that holds on a condition, tied to the sheet's own price", () => {
    const sheet = { ...chairs, terms: [], exceptions: ["I'd pay ₹7,800 only if they deliver this week."] };
    const texts = sheetTexts(sheet, "pays");
    const plain = draftFromSheet(sheet, { caseId: "c", principalRole: "client", counterpartyRole: "supplier", principalName: null, subject: "chairs", side: "pays", ...texts });
    const quote = [{ sourceId: "private-instructions", quote: "I'd pay ₹7,800 only if they deliver this week." }];
    const mapped = structuredClone(plain);
    // The mapper read the price its own way, and wrongly.
    mapped.terms = [{ ...plain.terms[0]!, id: "term_mapped" }];
    mapped.positions = [{ ...plain.positions[0]!, id: "position_mapped", termId: "term_mapped", value: { type: "money", amount: 8500, currency: "INR" } }];
    mapped.conditions = [{ id: "condition_1", status: "stated", disclosure: "private", sourceRefs: quote, description: "They deliver this week", termId: null, operator: null, value: null }];
    mapped.limits = [{ ...plain.limits[0]!, id: "limit_mapped", termId: "term_mapped", sourceRefs: quote, value: { type: "money", amount: 7800, currency: "INR" }, conditionIds: ["condition_1"] }];
    mapped.permissions = [];
    const checked = validateDraft(withSheetPrice(mapped, sheet, "pays"));
    if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
    expect(checked.draft.positions.map((p) => p.value)).toEqual([{ type: "money", amount: 6500, currency: "INR" }]);
    expect(checked.draft.limits.map((l) => [l.termId, (l.value as { amount: number }).amount, l.conditionIds.length])).toEqual([["term_price", 7400, 0], ["term_price", 7800, 1]]);
  });
});

describe("what code decides in the setup chat", () => {
  const start = applyChanges(EMPTY_FIELDS, { title: "Office chairs", principal_role: "client", counterparty_role: "supplier", subject: "office chairs", about: "I need 40 chairs.", side: "pays", their_price: 8500, limit: 7400, who: "known" });
  it("knows what is missing, and that nothing is", () => {
    expect(sheetGaps(start.deal!, "pays", start.subject)).toHaveLength(1);
    const done = applyChanges(start, { opening: 6500 });
    expect(sheetGaps(done.deal!, "pays", done.subject)).toEqual([]);
    expect(checklistOf(done)).toMatchObject({ limit: "known", opening: "known", authority: "assumed", logistics: "missing" });
  });
  it("the latest figure holds, and one choice clears the other", () => {
    const changed = applyChanges(applyChanges(start, { opening: 6500 }), { limit: 7000 });
    expect(changed.deal).toMatchObject({ opening: 6500, limit: 7000 });
    expect(applyChanges(changed, { ask_their_price_first: true }).deal).toMatchObject({ opening: null, askTheirsFirst: true });
    expect(applyChanges(changed, { no_limit: true }).deal).toMatchObject({ limit: null, noLimit: true });
    expect(applyChanges(changed, {}).deal).toEqual(changed.deal);
  });
  it("refuses figures that cannot be right, and a limit nobody gave", () => {
    expect(sheetProblem({ ...chairs, opening: 8000 }, "pays")).toMatch(/higher/);
    expect(sheetProblem({ ...chairs, opening: 7000 }, "receives")).toMatch(/lower/);
    const said = (text: string) => ({ conversation: [{ id: "1", role: "user" as const, text, images: [], at: "", card: null }], fields: EMPTY_FIELDS, checklist: checklistOf(EMPTY_FIELDS), context: {} });
    expect(turnProblem(said("they want 8500 each"), start, false, "What's the most you'd pay?")).toMatch(/never wrote/);
    expect(turnProblem(said("they want 8500, max 7.4k"), start, false, "Shall I open at 6,500?")).toBeNull();
    expect(turnProblem(said("they want 8500, max 7400"), start, true, "All set.")).toMatch(/still needed/);
  });
  it("reads figures the way people write them", () => {
    expect(figuresIn("1.45L")).toContain(145000);
    expect(figuresIn("24k max, not 7,400")).toEqual(expect.arrayContaining([24000, 7400]));
    expect(figuresIn("40 हज़ार")).toContain(40000);
  });
});

describe("finishing in the chat", () => {
  const complete = applyChanges(EMPTY_FIELDS, { title: "Office chairs", principal_role: "client", counterparty_role: "supplier", subject: "office chairs", about: "I need 40 chairs.", side: "pays", currency: "INR", opening: 6500, limit: 7400 });
  const chat = (fields: typeof complete) => {
    const mapper = { calls: 0 };
    const library = new MandateLibrary({ backend: new SqliteLibraryBackend(":memory:"), mappingLlm: { model: "none", generate: async () => { mapper.calls += 1; throw new Error("no mapper"); } } as never });
    const service = new IntakeService({ store: new SqliteIntakeStore(":memory:"), library, agent: { run: async () => ({ reply: "Sab taiyaar hai!", fields, checklist: { ...EMPTY_CHECKLIST }, ready: true }) } });
    return { service, library, mapper };
  };
  it("the ready card comes with the reply itself, with no second model and no second message", async () => {
    const { service, library, mapper } = chat(complete);
    const sent = await service.send(service.start().id, { text: "yes", images: [] });
    if (!sent.ok) throw new Error(sent.message);
    expect(sent.value.messages).toHaveLength(3);
    expect(sent.value.messages.at(-1)).toMatchObject({ text: "Sab taiyaar hai!", card: { kind: "ready", mode: "new", notes: [] } });
    expect(mapper.calls).toBe(0);
    const card = sent.value.messages.at(-1)!.card as { versionId: string; draftHash: string };
    const live = service.goLive(sent.value.id, card);
    if (!live.ok) throw new Error(live.message);
    expect(readMandate(live.value.mandate).negotiable).toMatchObject({ opening: 6500, limit: 7400 });
    expect(library.get(sent.value.mandateId!)?.state).toBe("live");
    // A change afterwards is an update to the same deal.
    const again = await service.send(sent.value.id, { text: "make it live again", images: [] });
    expect(again.ok && again.value.messages.at(-1)!.card).toMatchObject({ kind: "ready", mode: "update", mandateId: sent.value.mandateId });
  });
  it("a rule on a condition is left for the mapper, as before", async () => {
    const { service } = chat({ ...complete, deal: { ...complete.deal!, exceptions: ["I'd pay 7,800 only if they deliver this week."] } });
    const sent = await service.send(service.start().id, { text: "yes", images: [] });
    expect(sent.ok && [sent.value.readyToPrepare, sent.value.messages.at(-1)!.card]).toEqual([true, null]);
  });
});
