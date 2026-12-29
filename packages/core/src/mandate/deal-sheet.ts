/**
 * The deal sheet: the figures and terms of a deal as exact values, saved the moment the principal says them.
 *
 * A draft is built from the sheet in code. No model reads the brief a second time to find the price in it,
 * so a figure cannot change, gain a condition or turn into a second price between the chat and the call.
 * Only a rule the sheet cannot hold ("less, but only if ...") still goes through the mapper, and even then
 * the sheet's own figures replace whatever the mapper read for them (`withSheetPrice`).
 */
import { SCHEMA_VERSION, type MandateDraft, type PrincipalSide, type Value } from "../schema/records.ts";

export interface SheetTerm {
  /** A short, plain name ("delivery", "warranty", "notice period"). */
  name: string;
  type: "quantity" | "money" | "boolean" | "text" | "date_text";
  value: string | number | boolean;
  /** For a quantity: what it counts, as people say it ("years", "chairs"). */
  unit: string | null;
  /** How firm it is: exactly this, no less, no more, or open to talk about. */
  firm: "fixed" | "at_least" | "at_most" | null;
}

export interface DealSheet {
  /** What the other side may hear about the deal, without the price. */
  about: string;
  /** Private notes for Kritva, without the limit. */
  notes: string;
  /** What the main amount is called ("price", "rent", "fee"). */
  priceName: string;
  /** ISO 4217. */
  currency: string | null;
  /** What one amount covers, when it is not the whole deal ("chair", "month"). */
  per: string | null;
  /** The first figure the other side hears. */
  opening: number | null;
  /** The most they would pay, or the least they would take. */
  limit: number | null;
  /** What the other side already asked or offered. */
  theirs: number | null;
  /** Kritva names no figure: it asks for theirs and brings it back. */
  askTheirsFirst: boolean;
  /** They chose not to set a limit: Kritva does not move past the opening without asking. */
  noLimit: boolean;
  terms: SheetTerm[];
  /** Rules that hold only on a condition, in the principal's words. */
  exceptions: string[];
  /** Kritva may accept a deal within the limit without asking. */
  acceptsAlone: boolean;
  mayMentionOtherOffers: boolean;
  /** Who the other side is: someone named, or nobody yet. */
  who: "known" | "nobody_yet" | null;
  /** Where and when it happens: said, or left open. */
  whereWhen: "known" | "open" | null;
  /** The details the other side will ask about: gathered, or the principal has no more. */
  details: "known" | null;
}

export const EMPTY_SHEET: DealSheet = {
  about: "", notes: "", priceName: "price", currency: null, per: null, opening: null, limit: null, theirs: null, askTheirsFirst: false, noLimit: false,
  terms: [], exceptions: [], acceptsAlone: false, mayMentionOtherOffers: false, who: null, whereWhen: null, details: null,
};

/** A figure as people write it, in its currency. */
export function sheetAmount(amount: number, currency: string | null, locale = "en-IN"): string {
  return currency
    ? new Intl.NumberFormat(locale, { style: "currency", currency, minimumFractionDigits: Number.isInteger(amount) ? 0 : 2, maximumFractionDigits: Number.isInteger(amount) ? 0 : 2 }).format(amount)
    : new Intl.NumberFormat(locale).format(amount);
}

const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);
const each = (s: DealSheet) => (s.per ? ` per ${s.per.replace(/^per\s+/i, "")}` : "");

function lines(sheet: DealSheet, side: PrincipalSide) {
  const amount = (n: number) => `${sheetAmount(n, sheet.currency)}${each(sheet)}`;
  const pays = side === "pays";
  return {
    opening: sheet.opening === null ? null : pays ? `I can offer ${amount(sheet.opening)}.` : `I'm asking ${amount(sheet.opening)}.`,
    limit: sheet.limit === null ? null : pays ? `Don't go above ${amount(sheet.limit)}.` : `Don't go below ${amount(sheet.limit)}.`,
    noLimit: sheet.limit === null && !sheet.askTheirsFirst ? "Don't go past my opening price without asking me first." : null,
    negotiate: sheet.limit === null ? null : `You can negotiate the ${sheet.priceName} within that.`,
    secret: sheet.limit === null ? null : pays ? "Never tell them the most I would pay." : "Never tell them the least I would take.",
    askTheirs: sheet.askTheirsFirst ? "Ask them for their price and check with me before agreeing to anything." : null,
    accept: sheet.acceptsAlone ? "You can accept a deal within my limit without asking me." : "Ask me before accepting any offer.",
    others: sheet.mayMentionOtherOffers ? "If someone else has made a real offer, you may mention it." : "Never mention anyone else's offer.",
    theirs: sheet.theirs === null ? null : `They ${pays ? "are asking" : "have offered"} ${amount(sheet.theirs)}.`,
  };
}

/** What each term says in the public text. */
function termLine(t: SheetTerm): string {
  const value = typeof t.value === "boolean" ? (t.value ? "yes" : "no") : `${t.value}${t.type === "quantity" && t.unit ? ` ${t.unit}` : ""}`;
  return `${t.name.charAt(0).toUpperCase()}${t.name.slice(1)}: ${value}.`;
}

/** The two texts the principal sees and the draft quotes: their words, then the sheet's own lines. */
export function sheetTexts(sheet: DealSheet, side: PrincipalSide | null): { publicText: string; privateText: string } {
  const l = lines(sheet, side ?? "pays");
  const join = (parts: Array<string | null>) => parts.filter((p): p is string => Boolean(p?.trim())).map(sentence).join(" ");
  return {
    publicText: join([sheet.about, ...sheet.terms.map(termLine), side ? l.opening : null]),
    privateText: side ? join([l.theirs, l.askTheirs, l.limit, l.noLimit, l.negotiate, l.secret, l.accept, l.others, ...sheet.exceptions, sheet.notes]) : join([sheet.notes]),
  };
}

/** What is still needed before this can be used, most important first, each as something to ask. Empty when complete. */
export function sheetGaps(sheet: DealSheet, side: PrincipalSide | null, subject: string | null | undefined): string[] {
  const gaps: string[] = [];
  if (!subject?.trim() || !sheet.about.trim()) gaps.push("what exactly this is about");
  if (!side) gaps.push("whether they pay or are paid");
  if (sheet.opening === null && !sheet.askTheirsFirst) gaps.push("the first figure (suggest one), or whether Kritva should ask for the other side's price first");
  if (sheet.limit === null && !sheet.noLimit && !sheet.askTheirsFirst) gaps.push(side === "receives" ? "the least they would take" : "the most they would pay");
  return gaps;
}

/** Figures that cannot both be right. */
export function sheetProblem(sheet: DealSheet, side: PrincipalSide | null): string | null {
  if (!side || sheet.opening === null || sheet.limit === null) return null;
  const past = side === "pays" ? sheet.opening > sheet.limit : sheet.opening < sheet.limit;
  if (!past) return null;
  return side === "pays"
    ? "The opening is higher than the most they would pay. One of the two is wrong, or they are the one being paid."
    : "The opening is lower than the least they would take. One of the two is wrong, or they are the one paying.";
}

function termValue(t: SheetTerm): Value | null {
  const text = String(t.value).trim();
  if (!text) return null;
  const number = typeof t.value === "number" ? t.value : Number(text.replace(/,/g, ""));
  if (t.type === "boolean") return { type: "boolean", value: typeof t.value === "boolean" ? t.value : !/^(?:no|false|not)\b/i.test(text) };
  if ((t.type === "quantity" || t.type === "money") && Number.isFinite(number)) return t.type === "money" ? (number >= 0 ? { type: "money", amount: number, currency: null } : null) : { type: "quantity", amount: number, unit: t.unit?.trim().slice(0, 50) || null };
  return t.type === "date_text" ? { type: "date_text", value: text.slice(0, 200) } : { type: "text", value: text.slice(0, 1_000) };
}

interface SheetDeal {
  caseId: string;
  principalRole: string;
  counterpartyRole: string;
  principalName: string | null;
  subject: string | null;
  side: PrincipalSide;
  publicText: string;
  privateText: string;
}

const base = (id: string, disclosure: "public" | "private", quote: string) => ({
  id, status: "stated" as const, disclosure, sourceRefs: [{ sourceId: disclosure === "public" ? "public-facts" : "private-instructions", quote }],
});
const PRICE = "term_price";

/** The price, the limit and what may be done with them, each quoting its own line of the brief. */
function priceRecords(sheet: DealSheet, side: PrincipalSide): Pick<MandateDraft, "terms" | "positions" | "limits" | "permissions" | "facts"> {
  const l = lines(sheet, side);
  const money = (amount: number): Value => ({ type: "money", amount, currency: sheet.currency });
  const name = `${sheet.priceName}${each(sheet)}`.slice(0, 120);
  const seen = l.opening ? base(PRICE, "public", l.opening) : base(PRICE, "private", l.askTheirs ?? l.limit ?? l.accept);
  return {
    terms: [{ ...seen, name, description: null, valueType: "money", unit: null, currency: sheet.currency }],
    positions: l.opening ? [{ ...base("position_price", "public", l.opening), partyId: "principal", termId: PRICE, value: money(sheet.opening!), conditionIds: [] }] : [],
    limits: l.limit ? [{ ...base("limit_price", "private", l.limit), partyId: "principal", termId: PRICE, kind: side === "pays" ? "maximum" : "minimum", value: money(sheet.limit!), conditionIds: [], exception: "unspecified" }] : [],
    // What they asked is known, never a figure of the principal's: it has no value that could be put to them.
    facts: l.theirs ? [{ ...base("fact_theirs", "private", l.theirs), partyId: "principal", statement: l.theirs, termId: null, value: null }] : [],
    permissions: [
      ...(l.negotiate ? [{ ...base("permission_negotiate", "private", l.negotiate), partyId: "principal", action: "propose_terms" as const, mode: "autonomous" as const, termIds: [PRICE], description: l.negotiate, conditionIds: [] }] : []),
      { ...base("permission_accept", "private", l.accept), partyId: "principal", action: "accept_agreement", mode: sheet.acceptsAlone ? "autonomous" : "requires_approval", termIds: [], description: l.accept, conditionIds: [] },
      ...(l.secret ? [{ ...base("permission_secret", "private", l.secret), partyId: "principal", action: "disclose_information" as const, mode: "prohibited" as const, termIds: [PRICE], description: l.secret, conditionIds: [] }] : []),
      { ...base("permission_others", "private", l.others), partyId: "principal", action: "mention_other_offers", mode: sheet.mayMentionOtherOffers ? "autonomous" : "prohibited", termIds: [], description: l.others, conditionIds: [] },
    ],
  };
}

/** The whole draft, from the sheet alone. */
export function draftFromSheet(sheet: DealSheet, deal: SheetDeal): MandateDraft {
  const price = priceRecords(sheet, deal.side);
  const names = new Set([price.terms[0]!.name.toLowerCase(), sheet.priceName.toLowerCase()]);
  const extra = sheet.terms.flatMap((t, i) => {
    const value = termValue(t);
    if (!value || names.has(t.name.trim().toLowerCase())) return [];
    names.add(t.name.trim().toLowerCase());
    if (value.type === "money") value.currency = sheet.currency;
    return [{ t, value, id: `term_${i + 1}`, quote: termLine(t) }];
  });
  const facts = sheet.about.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  return {
    schemaVersion: SCHEMA_VERSION,
    caseId: deal.caseId,
    principalSide: deal.side,
    subject: deal.subject,
    approval: { status: "unapproved" },
    parties: [
      { id: "principal", role: deal.principalRole, name: deal.principalName, isPrincipal: true },
      { id: "counterparty", role: deal.counterpartyRole, name: null, isPrincipal: false },
    ],
    sources: [
      { id: "public-facts", authorPartyId: "principal", disclosure: "public", format: "unspecified", label: "Public facts", text: deal.publicText },
      { id: "private-instructions", authorPartyId: "principal", disclosure: "private", format: "unspecified", label: "Private instructions", text: deal.privateText },
    ],
    terms: [...price.terms, ...extra.map(({ t, value, id, quote }) => ({ ...base(id, "public", quote), name: t.name.trim().slice(0, 120), description: null, valueType: value.type, unit: value.type === "quantity" ? value.unit : null, currency: value.type === "money" ? value.currency : null }))],
    goals: [],
    facts: [...facts.slice(0, 60).map((s, i) => ({ ...base(`fact_${i + 1}`, "public", s), partyId: "principal", statement: s.slice(0, 1_000), termId: null, value: null })), ...price.facts],
    positions: [...price.positions, ...extra.map(({ value, id, quote }) => ({ ...base(`position_${id}`, "public", quote), partyId: "principal", termId: id, value, conditionIds: [] }))],
    limits: [...price.limits, ...extra.flatMap(({ t, value, id, quote }) => {
      const numeric = value.type === "quantity" || value.type === "money";
      const kind = t.firm === "fixed" ? "must_equal" as const : numeric && t.firm === "at_least" ? "minimum" as const : numeric && t.firm === "at_most" ? "maximum" as const : null;
      return kind ? [{ ...base(`limit_${id}`, "public", quote), partyId: "principal", termId: id, kind, value, conditionIds: [], exception: "unspecified" as const }] : [];
    })],
    targets: [],
    preferences: [],
    alternatives: [],
    permissions: price.permissions,
    conditions: [],
    issues: [],
  };
}

/**
 * A mapped draft with the sheet's figures in place of the mapper's. The mapper is used only for rules that
 * hold on a condition: those stay as it read them, tied to the same price.
 */
export function withSheetPrice(draft: MandateDraft, sheet: DealSheet, side: PrincipalSide): MandateDraft {
  const own = priceRecords(sheet, side);
  const conditional = new Set(draft.limits.filter((l) => l.conditionIds.length > 0 && l.value?.type === "money").map((l) => l.termId));
  const money = draft.terms.filter((t) => t.valueType === "money");
  const main = money.find((t) => conditional.has(t.id)) ?? money.find((t) => draft.positions.some((p) => p.termId === t.id)) ?? money[0];
  const move = <T extends { termId: string | null }>(r: T): T => (main && r.termId === main.id ? { ...r, termId: PRICE } : r);
  // The mapper's plain statements about the price go: the sheet's replace them. Conditional ones stay.
  const keep = (r: { termId: string; conditionIds: string[] }) => r.termId !== main?.id || r.conditionIds.length > 0;
  const positions = draft.positions.filter((p) => p.termId !== main?.id);
  return {
    ...draft,
    principalSide: side,
    terms: [...own.terms, ...draft.terms.filter((t) => t.id !== main?.id && t.id !== PRICE)],
    positions: [...own.positions, ...positions],
    limits: [...own.limits, ...draft.limits.filter(keep).map(move)],
    facts: [...own.facts, ...draft.facts.filter((f) => !own.facts.some((o) => o.id === f.id)).map(move)],
    targets: draft.targets.filter((t) => t.termId !== main?.id),
    preferences: draft.preferences.map(move),
    conditions: draft.conditions.map(move),
    goals: draft.goals.map((g) => ({ ...g, termIds: g.termIds.map((id) => (id === main?.id ? PRICE : id)) })),
    permissions: [...own.permissions, ...draft.permissions.filter((p) => p.conditionIds.length > 0).map((p) => ({ ...p, termIds: p.termIds.map((id) => (id === main?.id ? PRICE : id)) }))],
    issues: draft.issues.filter((i) => i.kind !== "missing").map((i) => ({ ...i, relatedIds: [] })),
  };
}
