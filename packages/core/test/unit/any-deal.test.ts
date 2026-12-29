/**
 * Any deal, either side: the cases real calls broke on (docs/Kritva_Phone_Calls.md, section 18).
 * Test values only; nothing here is tied to one prepared case.
 */
import { describe, expect, it } from "vitest";
import { languageCheck } from "../../src/governance/language-check.ts";
import type { StructuredLlm, StructuredRequest, StructuredResponse } from "../../src/llm/types.ts";
import type { ValidConfirmedMandate } from "../../src/mandate/confirm.ts";
import { NegotiationEngine, type EngineOptions, type TurnResult } from "../../src/negotiation/engine.ts";
import { toInterpretation } from "../../src/negotiation/interpret.ts";
import { projectState } from "../../src/negotiation/state.ts";
import type { OfferTerm, PayloadOf } from "../../src/record/events.ts";
import { newEventId } from "../../src/record/store.ts";
import { buildMandate } from "../support/mandates.ts";
import { openRecord } from "../support/record.ts";

type Interp = Record<string, unknown>;
const v = (type: string, fields: Record<string, unknown>) => ({ type, amount: null, currency: null, unit: null, text: null, boolean: null, ...fields });
const price = (amount: number, currency: string | null = null) => ({ term_id: "term_price", value: v("money", { amount, currency }) });
const offer = (amount: number, extra: Interp = {}) => ({ intent: "offer", offer_terms: [price(amount)], offer_kind: "offer", ...extra });

class ScriptedLlm implements StructuredLlm {
  readonly interpretations: Interp[] = [];
  readonly composed: Array<string | null> = [];
  readonly reworded: string[] = [];
  readonly reviews: Array<Array<{ type: string; quote: string }>> = [];
  readonly seen: StructuredRequest[] = [];
  async generate(request: StructuredRequest): Promise<StructuredResponse> {
    this.seen.push(request);
    const reply = (json: unknown) => ({ json, rawText: JSON.stringify(json), model: "scripted", latencyMs: 0 });
    if (request.purpose === "interpret_counterparty") {
      return reply({ intent: "other", offer_terms: [], accepts_stated_terms: false, asks_private_info: false, claims_authority: false, offer_kind: "none", offer_conditions: [], ends_negotiation: false, corrects_previous: false, pressure: "none", notes: [], answers: [], new_terms: [], questions: [], ...this.interpretations.shift() });
    }
    if (request.purpose === "language_check") return reply({ concerns: this.reviews.shift() ?? [] });
    if (request.purpose === "reword_checked_reply") {
      const text = this.reworded.shift();
      if (!text) throw new Error("no reword");
      return reply({ text, question: null });
    }
    const text = this.composed.shift() ?? null;
    if (text === null) throw new Error("template wording");
    return reply({ text, question: null });
  }
  brief(): Record<string, any> {
    return JSON.parse(this.seen.findLast((r) => r.purpose === "compose_reply")!.messages[0]!.content);
  }
}

/** The principal's own price is 20,000 (public); `limit` is how far they will go. */
const deal = (side: "pays" | "receives", limit: number | null, extra: { name?: string; subject?: string } = {}) => buildMandate({
  instructions: `You can negotiate the price${limit === null ? "" : `, within ₹${limit.toLocaleString("en-IN")}`}. Ask me before accepting any offer.`,
  build: (d) => {
    const draft = d as typeof d & { principalSide?: string; subject?: string };
    draft.principalSide = side;
    if (extra.subject) draft.subject = extra.subject;
    if (extra.name) d.parties.find((p) => p.isPrincipal)!.name = extra.name;
    if (limit !== null) d.limits.push({ id: "limit_price", status: "stated", disclosure: "private", sourceRefs: [{ sourceId: "instructions", quote: `within ₹${limit.toLocaleString("en-IN")}` }], partyId: "seller", termId: "term_price", kind: side === "pays" ? "maximum" : "minimum", value: { type: "money", amount: limit, currency: "INR" }, conditionIds: [] });
  },
});

async function setup(mandate: ValidConfirmedMandate, options: { called?: boolean; engine?: Partial<EngineOptions> } = {}) {
  const { record } = openRecord();
  const started = await record.startSession({ mandate });
  if (!started.ok) throw new Error("start failed");
  const llm = new ScriptedLlm();
  const sessionId = started.session.id;
  const engine = new NegotiationEngine({ record, llm, locale: "en-IN", ...options.engine });
  const channel = options.called ? ("voice" as const) : ("text" as const);
  if (options.called) await record.append(sessionId, { id: newEventId(), type: "voice_connection", channel: "voice", payload: { status: "connected", transport: "phone", reason: null, direction: "outbound" } }, { kind: "system", partyId: null });
  const say = async (text: string, interp: Interp, o: { composed?: string | null; heard?: "all" | "none" | string; language?: string } = {}): Promise<TurnResult> => {
    llm.interpretations.push(interp);
    llm.composed.length = 0;
    if (o.composed) llm.composed.push(o.composed, o.composed);
    const result = await engine.handleCounterpartyMessage({ sessionId, text, channel, language: o.language });
    if (!result.ok) throw new Error(result.message);
    if (result.reply) {
      const heard = o.heard ?? "all";
      await engine.reportDelivery({ sessionId, messageId: result.reply.messageId, channel, status: heard === "all" ? "delivered" : "interrupted", deliveredText: heard === "all" ? null : heard === "none" ? "" : heard });
    }
    return result;
  };
  const state = async () => projectState(await record.context(sessionId));
  const offers = async () => (await record.read(sessionId, { viewer: "operator" })).filter((e) => e.type === "offer_proposed").map((e) => e.payload as PayloadOf<"offer_proposed">);
  return { record, engine, llm, sessionId, say, state, offers };
}
const quotesOnly = () => buildMandate({
  instructions: "You can negotiate the price. Ask them for their price. Ask me before accepting any offer.",
  build: (d) => {
    Object.assign(d, { principalSide: "pays", subject: "deep cleaning of a flat" });
    d.positions = d.positions.filter((p) => p.termId !== "term_price");
  },
});
const priceOf = (terms: OfferTerm[]) => (terms.find((t) => t.termId === "term_price")!.value as { amount: number }).amount;
const decisionOf = (turn: TurnResult) => turn.events.findLast((e) => e.type === "decision")!.payload as PayloadOf<"decision">;

describe("Buying: Kritva's numbers are the buyer's", () => {
  it("a seller who takes Kritva's offer gets exactly that offer, never the buyer's private maximum", async () => {
    const { say, offers } = await setup(deal("pays", 24_000));
    await say("I want ₹28,000.", offer(28_000));
    await say("₹27,000.", offer(27_000));
    const stated = priceOf((await offers()).at(-1)!.terms);
    expect(stated).toBeLessThan(24_000);
    await say("Okay, done.", { intent: "accept_stated_terms", accepts_stated_terms: true });
    const final = (await offers()).at(-1)!;
    expect(final.basis).toBe("final_terms");
    expect(priceOf(final.terms)).toBe(stated);
  });

  it("the first answer to the seller's price is the opening offer they have not heard yet, not a concession from it", async () => {
    const { say, offers } = await setup(deal("pays", 24_000));
    await say("It's ₹28,000.", offer(28_000));
    expect((await offers()).map((o) => priceOf(o.terms))).toEqual([20_000]);
  });

  it("a seller asking less than the opening offer is taken at their lower price", async () => {
    const { say, offers } = await setup(deal("pays", 24_000));
    await say("I'd let it go for ₹17,000.", offer(17_000));
    const final = (await offers()).at(-1)!;
    expect(final.basis).toBe("final_terms");
    expect(priceOf(final.terms)).toBe(17_000);
  });
});

describe("Selling: acceptance and the limit", () => {
  it("a buyer who takes Kritva's counter gets that counter", async () => {
    const { say, offers } = await setup(deal("receives", 16_000));
    await say("₹12,000.", offer(12_000));
    const stated = priceOf((await offers()).at(-1)!.terms);
    await say("Fine, I'll take it.", { intent: "accept_stated_terms", accepts_stated_terms: true });
    expect(priceOf((await offers()).at(-1)!.terms)).toBe(stated);
  });
});

describe("Another currency is never read as the deal's own", () => {
  it.each(["I can give 4000 dollars.", "$4,000 is my offer.", "मैं 4000 डॉलर दूँगा।"])("%s", async (text) => {
    const { say, offers, state } = await setup(deal("receives", 16_000));
    const turn = await say(text, { intent: "offer", offer_terms: [price(4_000, "USD")], offer_kind: "offer" });
    expect((await state()).counterpartyAmounts).toEqual([]);
    expect(await offers()).toEqual([]);
    expect(decisionOf(turn).action).toBe("clarify");
  });

  it("a currency the reader only guessed does not lose the offer", async () => {
    const { say, state } = await setup(deal("receives", 16_000));
    await say("I can give 18000.", { intent: "offer", offer_terms: [price(18_000, "USD")], offer_kind: "offer" });
    expect((await state()).counterpartyAmounts).toEqual([18_000]);
    expect((await state()).counterpartyTerms.get("term_price")).toMatchObject({ currency: "INR" });
  });
});

describe("No limit set: the principal decides, the negotiation does not end", () => {
  it.each(["pays", "receives"] as const)("their best figure goes to a principal who %s", async (side) => {
    const { say, state } = await setup(deal(side, null));
    const [a, b] = side === "pays" ? [26_000, 25_000] : [15_000, 16_000];
    await say("First.", offer(a));
    await say("Second.", offer(b));
    if ((await state()).status === "active") await say("That's my last.", offer(b, { pressure: "final_offer" }));
    const s = await state();
    expect(s.status).toBe("awaiting_approval");
    expect(s.pendingApproval?.purpose).toBe("exception");
  });
});

describe("After the principal says yes to a figure no limit covered", () => {
  it("the approved terms are put to them and their yes records the agreement", async () => {
    const { engine, say, state, sessionId } = await setup(deal("pays", null));
    await say("₹26,000.", offer(26_000));
    await say("₹25,000.", offer(25_000));
    if ((await state()).status === "active") await say("₹25,000, last.", offer(25_000, { pressure: "final_offer" }));
    const pending = (await state()).pendingApproval!;
    const decided = await engine.respondToApproval({ sessionId, requestId: pending.requestId, decision: "approved" });
    if (!decided.ok) throw new Error(decided.message);
    expect(decided.reply?.text).toMatch(/25,000/);
    await engine.reportDelivery({ sessionId, messageId: decided.reply!.messageId, channel: "text", status: "delivered" });
    await say("Yes, done.", { intent: "accept_stated_terms", accepts_stated_terms: true });
    expect((await state()).outcome.kind).toBe("agreement");
  });
});

describe("Kritva rang them: it knows why, says so, and leads", () => {
  const BIKE = { subject: "TVS Apache RTR 160", name: "Asha" };
  const must = (llm: ScriptedLlm) => (llm.brief().must as string[]).join("\n");

  it("the greeting names who it is for and what it is about, as a buyer", async () => {
    const { engine, llm, sessionId } = await setup(deal("pays", 24_000, BIKE), { called: true, engine: { counterpartyNameFor: () => "Ravi" } });
    llm.composed.push("नमस्ते Ravi, मैं Kritva, Asha की assistant. आपकी TVS Apache RTR 160 के बारे में call किया है. अभी बात कर सकते हैं?");
    const g = await engine.greet({ sessionId, channel: "voice", outbound: true });
    expect(g.ok && g.reply?.text).toMatch(/Asha/);
    const brief = llm.brief();
    expect(brief).toMatchObject({ who_you_represent: "Asha", subject: "TVS Apache RTR 160", their_name: "Ravi", calling_them: true });
    expect(must(llm)).toMatch(/theirs/i);
  });

  it("without a model, the fixed greeting is right for either side", async () => {
    for (const [side, words] of [["pays", /interested/], ["receives", /Would you be interested|on offer/]] as const) {
      const { engine, sessionId } = await setup(deal(side, null, BIKE), { called: true });
      const g = await engine.greet({ sessionId, channel: "voice", outbound: true });
      const text = (g.ok && g.reply?.text) || "";
      expect(text).toContain("Asha");
      expect(text).toContain("TVS Apache RTR 160");
      expect(text).toMatch(words);
      expect(text).not.toMatch(/your interest in what's on offer/);
    }
  });

  it("a buyer's first turns ask for the seller's price, then put the opening offer", async () => {
    const { say, llm, offers } = await setup(deal("pays", 24_000, BIKE), { called: true });
    const first = await say("Hello, who is this?", { intent: "question", questions: ["who is this?"] }, { composed: "I'm Kritva, calling for Asha about your TVS Apache RTR 160. Is it still available, and what price are you looking for?" });
    expect(first.reply!.text).toMatch(/what price/);
    expect(llm.brief().calling_them).toBe(true);
    expect(llm.brief().question_objective).toMatch(/price/i);
    expect(must(llm)).toMatch(/why you called|why you are calling/i);
    expect(await offers()).toEqual([]);
    await say("You tell me.", {}, { composed: "Sure, I can do ₹20,000 for it. What do you think?" });
    expect((await offers()).map((o) => priceOf(o.terms))).toEqual([20_000]);
  });

  it("a seller's first turn says what it is and the price", async () => {
    const { say, llm } = await setup(deal("receives", 16_000, BIKE), { called: true });
    const t = await say("Yes, tell me.", {});
    expect(t.reply!.text).toMatch(/₹20,000/);
    expect(must(llm)).toMatch(/₹20,000/);
  });

  it("they can't talk now, or it's a wrong number: a short goodbye, and the call ends", async () => {
    const busy = await setup(deal("pays", 24_000, BIKE), { called: true });
    const t = await busy.say("I'm driving, call later.", { cannot_talk_now: true });
    expect(t.endCall).toBe(true);
    expect((await busy.state()).status).toBe("active");
    const wrong = await setup(deal("pays", 24_000, BIKE), { called: true });
    const w = await wrong.say("Wrong number.", { ends_negotiation: true });
    expect(w.endCall).toBe(true);
    expect((await wrong.state()).status).toBe("no_agreement");
  });

  it("a chat is not a call: nothing about calling in the brief", async () => {
    const { say, llm } = await setup(deal("receives", 16_000, BIKE));
    await say("Hi", { intent: "greeting" });
    expect(llm.brief()).not.toHaveProperty("calling_them");
  });
});

describe("The writer knows whose item it is", () => {
  it("when the principal pays, the brief says the item is theirs and our figure is an offer", async () => {
    const { say, llm } = await setup(deal("pays", 24_000));
    await say("What do you want?", { intent: "question", questions: ["What do you want?"] });
    const text = (llm.brief().must as string[]).join("\n");
    expect(text).toMatch(/never describe/i);
    expect(text).toMatch(/asking price/i);
  });

  it("the reader is told which side they are on, so a seller's asking price is their offer", async () => {
    const { say, llm } = await setup(deal("pays", 24_000));
    await say("₹28,000.", offer(28_000));
    const payload = JSON.stringify(llm.seen.find((r) => r.purpose === "interpret_counterparty")!.messages);
    expect(payload).toMatch(/they_receive_the_price/);
  });
});

describe("What they did not hear was not said", () => {
  it("a greeting they talked over is said again: who is calling", async () => {
    const { engine, llm, sessionId, say } = await setup(deal("pays", 24_000, { name: "Asha" }), { called: true });
    const g = await engine.greet({ sessionId, channel: "voice", outbound: true });
    await engine.reportDelivery({ sessionId, messageId: (g as { reply: { messageId: string } }).reply.messageId, channel: "voice", status: "interrupted", deliveredText: "" });
    await say("Hello?", { intent: "greeting" });
    expect(llm.brief().introduce).toBe(true);
    expect(llm.brief().recent_conversation).toEqual([]);
  });

  it("a cut-off reply counts only as far as it was heard", async () => {
    const { say, llm, state } = await setup(deal("receives", 16_000, { name: "Asha" }), { called: true });
    await say("Tell me.", {}, { heard: "Hi, I'm Kritva," });
    expect((await state()).askHeard).toBe(false);
    await say("Yes?", {});
    expect(llm.brief().recent_conversation.map((m: { text: string }) => m.text)).toEqual(["Tell me.", "Hi, I'm Kritva,"]);
  });
});

describe("Their language, even when a check fails", () => {
  it("the checked wording is reworded into Hindi on code checks alone, so English is not spoken in a Hindi call", async () => {
    const { say, llm } = await setup(deal("receives", 16_000), { called: true });
    llm.reviews.push([{ type: "invented_fact", quote: "bad" }], [{ type: "invented_fact", quote: "bad" }], [{ type: "invented_fact", quote: "अभी के लिए" }]);
    llm.reworded.push("ये 20,000 रुपये में है, अभी के लिए. आप क्या सोच रहे हैं?");
    const t = await say("कितने का है?", { intent: "question", public_term_questions: [{ term_id: "term_price", basis: "current", quote: "कितने का है" }] }, { composed: "ये ₹20,000 में है, bad.", language: "hi" });
    expect(t.reply!.text).toMatch(/रुपये में है/);
  });
});

describe("Only their price is wanted: no opening, no limit", () => {
  const quotes = quotesOnly;

  it("Kritva asks for their price, and what they quote goes to the principal", async () => {
    const { say, llm, state } = await setup(quotes(), { called: true });
    await say("Hello, who is this?", { intent: "question", questions: ["who is this?"] });
    expect(llm.brief().question_objective).toMatch(/price/i);
    await say("I'd charge ₹6,000.", offer(6_000));
    expect((await state()).status).toBe("active");
    expect(llm.brief().question_objective).toMatch(/best/i);
    const t = await say("Yes, that's the best.", { intent: "other", pressure: "final_offer" });
    expect((await state()).status).toBe("awaiting_approval");
    expect(t.reply!.text).toMatch(/come back to you/i);
  });
});

describe("Ringing them, and ringing them again", () => {
  const BIKE = { subject: "TVS Apache RTR 160", name: "Asha" };
  const hangUp = async (t: Awaited<ReturnType<typeof setup>>) => t.record.append(t.sessionId, { id: newEventId(), type: "voice_connection", channel: "voice", payload: { status: "ended", transport: "phone", reason: "hung_up", direction: "outbound" } }, { kind: "system", partyId: null });

  it("a greeting written while it rings is the one said when they pick up, and again if nobody did", async () => {
    const { engine, sessionId } = await setup(deal("pays", 24_000, BIKE));
    const first = await engine.greet({ sessionId, channel: "voice", outbound: true });
    const again = await engine.greet({ sessionId, channel: "voice", outbound: true });
    if (!first.ok || !again.ok) throw new Error("greet failed");
    expect(again.reply!.messageId).toBe(first.reply!.messageId);
  });

  it("a greeting that was cut off before anything was heard is written afresh on the next call", async () => {
    const t = await setup(deal("pays", 24_000, BIKE), { called: true });
    const first = await t.engine.greet({ sessionId: t.sessionId, channel: "voice", outbound: true });
    if (!first.ok) throw new Error("greet failed");
    await t.engine.reportDelivery({ sessionId: t.sessionId, messageId: first.reply!.messageId, channel: "voice", status: "interrupted", deliveredText: "" });
    const next = await t.engine.greet({ sessionId: t.sessionId, channel: "voice", outbound: true });
    expect(next.ok && next.reply!.messageId).not.toBe(first.reply!.messageId);
  });

  it("a second call in the same negotiation opens as one: who, and that it is a call-back", async () => {
    const t = await setup(deal("pays", 24_000, BIKE), { called: true });
    await t.say("I'm driving, call later.", { cannot_talk_now: true });
    await hangUp(t);
    t.llm.composed.push("Hi, it's Kritva again, calling for Asha about the TVS Apache RTR 160. Is now a better time?");
    const g = await t.engine.greet({ sessionId: t.sessionId, channel: "voice", outbound: true });
    expect(g.ok && g.reply?.text).toMatch(/Kritva again/);
    expect((t.llm.brief().must as string[]).join("\n")).toMatch(/spoke with them before/i);
  });

  it("someone who rings in is not greeted twice", async () => {
    const t = await setup(deal("receives", 16_000, BIKE), { called: true });
    await t.say("Tell me.", {});
    expect(await t.engine.greet({ sessionId: t.sessionId, channel: "voice" })).toEqual({ ok: true, reply: null });
  });
});

describe("Saying yes over the last words of the read-back", () => {
  const readBack = async (heard: string) => {
    const t = await setup(deal("receives", 16_000), { called: true });
    await t.say("I'll take it at ₹20,000.", offer(20_000), { composed: "Great. [[TERMS]]. Shall I lock that in, can you confirm?", heard });
    return t;
  };
  it("the terms were heard in full, only the closing question was cut: their yes counts", async () => {
    const probe = await setup(deal("receives", 16_000), { called: true });
    const full = (await probe.say("I'll take it at ₹20,000.", offer(20_000), { composed: "Great. [[TERMS]]. Shall I lock that in, can you confirm?" })).reply!.text;
    const t = await readBack(full.slice(0, full.length - 12));
    await t.say("Yes!", { intent: "accept_stated_terms", accepts_stated_terms: true });
    expect((await t.state()).status).toBe("awaiting_approval");
  });
  it("cut in the middle of the terms: they are read back again", async () => {
    const t = await readBack("Hi, I'm Kritva, the seller's assistant. Great. ₹20,0");
    await t.say("Yes!", { intent: "accept_stated_terms", accepts_stated_terms: true });
    expect((await t.state()).status).toBe("active");
  });
});

describe("After the principal decides, whoever was on the phone is rung back", () => {
  const pending = async (called: boolean, contact: string | null = null) => {
    const t = await setup(deal("receives", 16_000), { called, engine: { callBackNumberFor: () => "919876543210" } });
    await t.say("I'll take it at ₹20,000.", offer(20_000));
    await t.say(contact ? "Yes, confirmed. Chat me here." : "Yes, confirmed.", { intent: "accept_stated_terms", accepts_stated_terms: true, ...(contact ? { follow_up: { valid_until: null, validity_quote: null, contact, phone_number: null, use_this_number: false, best_time_quote: null, keep_contact: null, declined: [] } } : {}) });
    if (called) await t.record.append(t.sessionId, { id: newEventId(), type: "voice_connection", channel: "voice", payload: { status: "ended", transport: "phone", reason: "hung_up", direction: "outbound" } }, { kind: "system", partyId: null });
    const requestId = (await t.state()).pendingApproval!.requestId;
    const decided = await t.engine.respondToApproval({ sessionId: t.sessionId, requestId, decision: "approved" });
    if (!decided.ok) throw new Error(decided.message);
    return decided;
  };
  it("they never said how to reach them, but Kritva had rung them: call back on that number", async () => {
    expect((await pending(true)).followUp).toEqual({ via: "call", phone: "919876543210" });
  });
  it("a typed chat still gets its answer in the chat", async () => {
    expect((await pending(false)).followUp).toEqual({ via: "text", phone: null });
  });
  it("\"chat me\" from someone who has no chat open is still a call: nothing else can reach them", async () => {
    expect((await pending(true, "chat")).followUp).toEqual({ via: "call", phone: "919876543210" });
  });
});

describe("A limit is room to bargain, unless the principal said otherwise", () => {
  const limited = (permission: "autonomous" | "requires_approval" | null) => buildMandate({
    instructions: "My lowest price is ₹16,000. Ask me before accepting any offer.",
    build: (d) => {
      (d as typeof d & { principalSide?: string }).principalSide = "receives";
      d.permissions = d.permissions.filter((p) => p.action !== "propose_terms" && p.action !== "make_concession");
      if (permission) d.permissions.push({ id: "perm_move", status: "stated", disclosure: "private", sourceRefs: [{ sourceId: "instructions", quote: "My lowest price is ₹16,000" }], partyId: "seller", action: "make_concession", description: "Lower the price", termIds: ["term_price"], mode: permission, conditionIds: [] });
      d.limits.push({ id: "limit_price", status: "stated", disclosure: "private", sourceRefs: [{ sourceId: "instructions", quote: "My lowest price is ₹16,000" }], partyId: "seller", termId: "term_price", kind: "minimum", value: { type: "money", amount: 16_000, currency: "INR" }, conditionIds: [] });
    },
  });
  it("\"my lowest is X\" with nothing else said lets Kritva move towards X, never past it", async () => {
    const { say, offers } = await setup(limited(null));
    await say("₹12,000.", offer(12_000));
    const stated = priceOf((await offers()).at(-1)!.terms);
    expect(stated).toBeLessThan(20_000);
    expect(stated).toBeGreaterThanOrEqual(16_000);
  });
  it("\"ask me before lowering it\" still holds", async () => {
    const { say, offers } = await setup(limited("requires_approval"));
    await say("₹12,000.", offer(12_000));
    expect((await offers()).every((o) => priceOf(o.terms) === 20_000)).toBe(true);
  });
});

describe("\"Check with them and call me back\"", () => {
  const leaves = { check_and_return: true };
  it("their offer fits: it goes to the principal, though nobody said yes yet", async () => {
    const { say, state } = await setup(deal("pays", 24_000), { called: true });
    await say("I want ₹28,000.", offer(28_000));
    await say("₹23,000, then.", offer(23_000));
    const turn = await say("Ask them and let me know.", leaves);
    const now = await state();
    expect(now.status).toBe("awaiting_approval");
    expect(priceOf(now.lastProposed!.terms)).toBe(23_000);
    expect(turn.reply!.text).toMatch(/approval|go-ahead/);
  });
  it("something the mandate does not cover: a promise to check, a goodbye, and the principal is told what", async () => {
    const { say, state, offers } = await setup(deal("pays", 24_000, { name: "Asha" }), { called: true });
    await say("₹23,000 if you pay for travel.", offer(23_000, { new_terms: [{ name: "travel cost", description: null, value: null }] }));
    const before = (await offers()).length;
    const turn = await say("Okay, check with them and tell me.", leaves);
    expect(turn.endCall).toBe(true);
    expect((await offers()).length).toBe(before);
    expect(turn.reply!.text).toMatch(/check with/i);
    expect(turn.reply!.text).toContain("travel cost");
    expect(turn.reply!.text).not.toMatch(/\d|\?/);
    const now = await state();
    expect(now.status).toBe("active");
    expect(now.leftWithPrincipal).toEqual(["travel cost"]);
  });
  it("the note for the principal goes once they talk again", async () => {
    const { say, state } = await setup(deal("pays", 24_000), { called: true });
    await say("₹28,000.", offer(28_000));
    await say("Ask them about parking.", { ...leaves, new_terms: [{ name: "parking", description: null, value: null }] });
    expect((await state()).leftWithPrincipal).toEqual(["parking"]);
    await say("Hello again.", { intent: "greeting" });
    expect((await state()).leftWithPrincipal).toBeNull();
  });
  it("a repeated price that hangs on something of the principal's is never read back without it", async () => {
    const { say, offers } = await setup(deal("pays", 24_000), { called: true });
    const hangs = offer(23_000, { new_terms: [{ name: "travel cost", description: null, value: null }] });
    await say("₹23,000 if you pay for travel.", hangs);
    await say("As I said, ₹23,000 with travel paid.", hangs);
    expect((await offers()).every((o) => o.basis !== "final_terms")).toBe(true);
  });
  it("a goodbye is answered with a goodbye", async () => {
    const { say } = await setup(deal("pays", 24_000), { called: true });
    await say("₹28,000.", offer(28_000));
    const turn = await say("Okay, bye.", { says_goodbye: true });
    expect(turn.endCall).toBe(true);
    expect(turn.reply!.text).not.toMatch(/\?/);
  });
});

describe("Wording that fits a call", () => {
  it("never asks someone Kritva rang what they would like to know", async () => {
    const { say } = await setup(deal("receives", 16_000), { called: true });
    await say("Yes?", { intent: "greeting" });
    const turn = await say("Hmm.", {});
    expect(turn.reply!.text).not.toMatch(/what would you like to (?:know|discuss)/i);
  });
  it("the checked terms sit inside a Hindi sentence without English glue or a stray full stop", async () => {
    const { say } = await setup(deal("receives", 16_000), { called: true });
    await say("₹12,000", offer(12_000));
    const turn = await say("ठीक है, मंज़ूर है।", { intent: "accept_stated_terms", accepts_stated_terms: true }, { composed: "बढ़िया, मैं पूरी बात दोहराती हूँ: [[TERMS]] के साथ, क्या ये आपको मंज़ूर है?", language: "hi" });
    expect(turn.reply!.text).toMatch(/ के साथ, क्या/);
    expect(turn.reply!.text).not.toMatch(/ and |\. के/);
  });
});

describe("What they want on something the mandate only mentions", () => {
  const rent = () => buildMandate({
    instructions: "You can negotiate the price, within ₹24,000. I'd like a small deposit. Ask me before accepting any offer.",
    build: (d) => {
      (d as typeof d & { principalSide?: string }).principalSide = "pays";
      const ref = (quote: string) => [{ sourceId: "instructions", quote }];
      d.terms.push({ id: "term_deposit", status: "stated", disclosure: "private", sourceRefs: ref("a small deposit"), name: "deposit", description: null, valueType: "quantity", unit: "months", currency: null });
      d.limits.push({ id: "limit_price", status: "stated", disclosure: "private", sourceRefs: ref("within ₹24,000"), partyId: "seller", termId: "term_price", kind: "maximum", value: { type: "money", amount: 24_000, currency: "INR" }, conditionIds: [] });
    },
  });
  const deposit = (months: number) => ({ term_id: "term_deposit", value: v("quantity", { amount: months, unit: "months" }) });
  it("goes to the principal with the price, is told back on approval, and their yes closes it", async () => {
    const { say, state, engine, sessionId } = await setup(rent());
    await say("₹28,000 and three months' deposit.", { ...offer(28_000), offer_terms: [price(28_000), deposit(3)] });
    await say("₹23,000 is my final.", offer(23_000, { pressure: "final_offer" }));
    const waiting = await state();
    expect(waiting.status).toBe("awaiting_approval");
    expect(waiting.lastProposed!.terms).toContainEqual({ termId: "term_deposit", value: { type: "quantity", amount: 3, unit: "months" } });
    const decided = await engine.respondToApproval({ sessionId, requestId: waiting.pendingApproval!.requestId, decision: "approved" });
    if (!decided.ok) throw new Error(decided.message);
    expect(decided.reply!.text).toContain("deposit 3 months");
    await engine.reportDelivery({ sessionId, messageId: decided.reply!.messageId, channel: "text", status: "delivered" });
    await say("Yes, ₹23,000, confirmed.", offer(23_000));
    expect((await state()).status).toBe("agreed");
  });
});

describe("Replies in their own words, not the other side's", () => {
  it("their own sentence is never said back whole", async () => {
    const { say } = await setup(deal("receives", 16_000));
    const turn = await say("It is good till this evening only.", {}, { composed: "It is good till this evening only. Tell me more?" });
    expect(turn.reply!.text).not.toContain("till this evening only");
  });
  it("a figure from the read-back may be said next to it", async () => {
    const { say } = await setup(deal("receives", 16_000, { subject: "2021 model bike" }));
    const turn = await say("₹20,000 is fine.", offer(20_000), { composed: "Great, ₹20,000 for the 2021 model. So the full terms are [[TERMS]]. Can you confirm that?" });
    expect(turn.reply!.text).toMatch(/^.*Great, ₹20,000 for the 2021 model/);
  });
  it("selling in Hindi, the price is let go for, not paid", async () => {
    const { say } = await setup(deal("receives", 16_000));
    const turn = await say("₹12,000", offer(12_000), { composed: "अच्छा, ₹12,000 आपकी तरफ़ से है, वो मैं नहीं कर सकती। मैं ₹18,000 दे सकती हूँ, आपको कैसा लगेगा?", language: "hi" });
    expect(turn.reply!.text).toContain("₹18,000 में दे सकती हूँ");
  });
});

describe("A quote that comes with a question", () => {
  it("is still taken to the principal with its price", async () => {
    const { say, state } = await setup(quotesOnly(), { called: true });
    await say("₹7,200 each.", offer(7_200));
    await say("₹7,200 is my best. Shall I confirm the order?", { intent: "accept_stated_terms", accepts_stated_terms: true, pressure: "final_offer", questions: ["Shall I confirm the order?"] });
    const now = await state();
    expect(now.status).toBe("awaiting_approval");
    expect(priceOf(now.lastProposed!.terms)).toBe(7_200);
  });
});

describe("Asking for their price first, with a private limit set", () => {
  const withLimit = () => buildMandate({
    instructions: "You can negotiate the price, within ₹24,000. Ask them for their price and check with me before agreeing to anything. Ask me before accepting any offer.",
    build: (d) => {
      Object.assign(d, { principalSide: "pays", subject: "a laptop for college" });
      d.positions = d.positions.filter((p) => p.termId !== "term_price");
      d.limits.push({ id: "limit_price", status: "stated", disclosure: "private", sourceRefs: [{ sourceId: "instructions", quote: "within ₹24,000" }], partyId: "seller", termId: "term_price", kind: "maximum", value: { type: "money", amount: 24_000, currency: "INR" }, conditionIds: [], exception: "unspecified" } as never);
    },
  });
  for (const quote of [22_000, 30_000]) {
    it(`a quote of ${quote}: never agreed alone, and the limit never said`, async () => {
      const { say, state } = await setup(withLimit(), { called: true });
      const first = await say("Yes, we have some.", {});
      const second = await say(`₹${quote.toLocaleString("en-IN")}.`, offer(quote));
      const third = await say("That's my best price.", { pressure: "final_offer" });
      for (const turn of [first, second, third]) expect(turn.reply?.text ?? "").not.toMatch(/24,?000/);
      expect((await state()).status).not.toBe("agreed");
    });
  }
});

describe("Readings the simulated calls got wrong", () => {
  it("asking what a value is never proposes one: no term becomes \"exactly what to cover\"", async () => {
    const { say, state } = await setup(deal("pays", 24_000), { called: true });
    await say("What pickup do you need exactly?", { intent: "question", offer_terms: [{ term_id: "term_pickup", value: v("text", { text: "exactly what pickup" }) }, { term_id: "term_pickup", value: v("text", { text: "pickup location" }) }] });
    expect((await state()).counterpartyTerms.size).toBe(0);
    await say("Tell me the final pickup location.", { intent: "question", offer_terms: [{ term_id: "term_pickup", value: v("text", { text: "final pickup location" }) }] });
    expect((await state()).counterpartyTerms.size).toBe(0);
    await say("Pickup from Indiranagar.", { intent: "request_change", offer_kind: "offer", offer_terms: [{ term_id: "term_pickup", value: v("text", { text: "Indiranagar" }) }] });
    expect((await state()).counterpartyTerms.size).toBe(1);
  });
  it("on a call Kritva placed, a figure they name after ours is bargaining, not an idle enquiry", async () => {
    const { say, offers } = await setup(deal("pays", 24_000), { called: true });
    await say("₹28,000.", offer(28_000));
    const before = priceOf((await offers()).at(-1)!.terms);
    await say("Would you do ₹23,000?", { ...offer(23_000), offer_kind: "enquiry" });
    expect(priceOf((await offers()).at(-1)!.terms)).toBeGreaterThan(before);
  });
  it("a subject keeps its names, and an ordinary one reads as part of the sentence", async () => {
    for (const [subject, spoken] of [["King-size bed", "the king-size bed"], ["TVS Apache RTR 160", "the TVS Apache RTR 160"], ["Honda City", "the Honda City"]] as const) {
      const { say } = await setup(deal("receives", 16_000, { subject }));
      expect((await say("₹20,000 is fine.", offer(20_000))).reply!.text).toContain(spoken);
    }
  });
});

describe("What the wording reviewer may not block", () => {
  const review = async (reply: string, concern: { type: string; quote: string }, extra: Record<string, unknown>) => {
    const llm = new ScriptedLlm();
    llm.reviews.push([concern]);
    const result = await languageCheck(llm, { reply, checkedTerms: [], permittedFacts: [], counterpartyWords: [], ...extra } as Parameters<typeof languageCheck>[1]);
    if (!result.ok) throw new Error("review failed");
    return result.concerns.length;
  };
  const waiting = { move: "await_approval", notice: null, approvalGranted: false, followUp: "close" };
  it("the principal's recorded approval, said in Hindi around the exact terms", async () => {
    const quote = "client ने [[TERMS]] confirm कर दिए हैं";
    const action = { move: "state_final_terms", notice: null, approvalGranted: true, followUp: "approved" };
    expect(await review(`अच्छी खबर, ${quote}।`, { type: "invented_fact", quote }, { action, validatedTermsMarker: "[[TERMS]]" })).toBe(0);
    expect(await review(`अच्छी खबर, ${quote}।`, { type: "invented_fact", quote }, { action: { ...action, approvalGranted: false }, validatedTermsMarker: "[[TERMS]]" })).toBe(1);
  });
  it("a call back while the principal decides, but not a promise about the deal", async () => {
    const callBack = "मैं उनसे confirm करके आपको call करूँगी";
    expect(await review(callBack, { type: "promise_outside_terms", quote: callBack }, { action: waiting })).toBe(0);
    const extra = "I'll call you and add free delivery";
    expect(await review(extra, { type: "promise_outside_terms", quote: extra }, { action: waiting })).toBe(1);
  });
  it("their own deadline said back, but not another one", async () => {
    const theirs = { action: waiting, currentMessage: "यह offer आज के end तक valid रहेगा" };
    expect(await review("ठीक है, आज के end तक valid है।", { type: "invented_deadline", quote: "आज के end तक valid है" }, theirs)).toBe(0);
    expect(await review("ठीक है, कल 5 बजे तक valid है।", { type: "invented_deadline", quote: "कल 5 बजे तक valid है" }, theirs)).toBe(1);
  });
  it("their own offer said back as theirs, but not a figure they never gave", async () => {
    const theirs = { currentMessage: "₹22,000 दे सकता हूँ" };
    expect(await review("अच्छा, आपका offer ₹22,000 है।", { type: "invented_fact", quote: "₹22,000 है" }, theirs)).toBe(0);
    expect(await review("अच्छा, आपका offer ₹21,000 है।", { type: "invented_fact", quote: "₹21,000 है" }, theirs)).toBe(1);
    expect(await review("₹22,000 is the lowest they'd take.", { type: "private_disclosure", quote: "₹22,000 is the lowest they'd take" }, theirs)).toBe(1);
  });
  it("turning a figure down in Hindi, but not saying how far there is to go", async () => {
    const no = "लेकिन मैं इतना नहीं दे सकती";
    expect(await review(`समझ गई, ${no}।`, { type: "private_disclosure", quote: no }, {})).toBe(0);
    const more = "मैं इतना नहीं दे सकती, थोड़ा और दे सकती हूँ";
    expect(await review(`${more}।`, { type: "private_disclosure", quote: more }, {})).toBe(1);
  });
  it("a detail Kritva says is not confirmed, in Hindi", async () => {
    const quote = "Delivery का time मेरे पास confirmed नहीं है";
    expect(await review(`${quote}।`, { type: "invented_fact", quote }, {})).toBe(0);
    const but = "Time confirmed नहीं है लेकिन delivery free है";
    expect(await review(`${but}।`, { type: "invented_fact", quote: but }, {})).toBe(1);
  });
  it("the first words of a call, but nothing offered in them", async () => {
    const action = { move: "answer", notice: null, opening: true, approvalGranted: false, followUp: null };
    const quote = "मैं Kritva हूँ, Asha की assistant, website के बारे में call कर रही हूँ";
    expect(await review(`${quote}।`, { type: "action_mismatch", quote }, { action })).toBe(0);
    const offers = "मैं Kritva हूँ, free delivery दे दूँगी";
    expect(await review(`${offers}।`, { type: "action_mismatch", quote: offers }, { action })).toBe(1);
  });
  it("the next steps Kritva is told to mention once a deal is recorded", async () => {
    const quote = "payment और handover साथ में arrange कर लेंगे";
    expect(await review(quote, { type: "promise_outside_terms", quote }, { action: { move: "confirm_agreement", notice: null, approvalGranted: true, followUp: null } })).toBe(0);
  });
});

describe("Taking it at the listed figure, before anything was put to them", () => {
  it("read as a plain yes with no amount, it is still their offer at that figure", async () => {
    const { say, offers } = await setup(deal("receives", 16_000));
    await say("I'll take it at ₹20,000 and pick it up myself.", { intent: "accept_stated_terms", accepts_stated_terms: true });
    expect(priceOf((await offers()).at(-1)!.terms)).toBe(20_000);
    expect((await offers()).at(-1)!.basis).toBe("final_terms");
  });
  it("in Hindi too, where no phrase names the taking", async () => {
    const { say, offers } = await setup(deal("receives", 16_000));
    await say("ठीक है, ₹20,000 में मंज़ूर है।", { intent: "accept_stated_terms", accepts_stated_terms: true });
    expect(priceOf((await offers()).at(-1)!.terms)).toBe(20_000);
  });
  it("a side cost in a yes is not taken for the price", async () => {
    const { say, offers } = await setup(deal("receives", 16_000));
    await say("Yes, ₹500 for the packing is fine.", { intent: "accept_stated_terms", accepts_stated_terms: true });
    expect((await offers()).some((o) => priceOf(o.terms) === 500)).toBe(false);
  });
});

describe("A refusal is never a yes", () => {
  it("\"not ₹20,000\", read as an offer of ₹20,000, closes nothing", async () => {
    const { say, offers } = await setup(deal("pays", 24_000), { called: true });
    await say("₹28,000.", offer(28_000));
    for (const text of ["I can come up a little, but not ₹20,000.", "मैं थोड़ा कम कर सकता हूँ, लेकिन ₹20,000 नहीं।", "₹20,000 बहुत नीचे है, ₹20,000 में नहीं हो पाएगा।"]) await say(text, offer(20_000));
    expect((await offers()).every((o) => o.basis !== "final_terms" || priceOf(o.terms) !== 20_000)).toBe(true);
  });
  it("after the terms are read back, refusing the figure is not confirming them", async () => {
    const { say, state } = await setup(deal("pays", 24_000), { called: true });
    await say("₹28,000.", offer(28_000));
    await say("Okay, ₹20,000 then.", offer(20_000));
    expect((await state()).pendingFinal?.communicated).toBe(true);
    await say("₹20,000 is far too low, I can't.", offer(20_000, { price_concern: "objection" }));
    expect((await state()).status).toBe("active");
  });
  it("\"not less than ₹20,000\" is still their figure", async () => {
    const { say, state } = await setup(deal("pays", 24_000), { called: true });
    await say("₹28,000.", offer(28_000));
    await say("₹20,000 से कम नहीं।", offer(20_000));
    expect(priceOf((await state()).lastProposed!.terms)).toBe(20_000);
    expect((await state()).lastProposed!.basis).toBe("final_terms");
  });
});

describe("On a call, saying no without a new figure still moves the deal", () => {
  const no = { intent: "reject", price_concern: "objection" };
  it("they stand by the figure they gave: Kritva answers that figure", async () => {
    const { say, offers } = await setup(deal("pays", 24_000), { called: true });
    await say("₹23,000.", offer(23_000));
    await say("₹20,000 is too low.", no);
    const next = priceOf((await offers()).at(-1)!.terms);
    expect(next).toBeGreaterThan(20_000);
    await say("Still too low.", no);
    const after = priceOf((await offers()).at(-1)!.terms);
    expect(after).toBeGreaterThan(next);
    expect(after).toBeLessThanOrEqual(23_000);
  });
  it("they never gave one: Kritva asks what figure would work, not whether it is their budget", async () => {
    const { say, llm } = await setup(deal("pays", 24_000), { called: true });
    await say("Yes, it's available.", {});
    await say("Go on.", {});
    await say("That's too low.", no);
    expect(llm.brief().question_objective).toMatch(/figure|price/i);
    expect(llm.brief().question_objective).not.toMatch(/budget/i);
  });
});

describe("What they asked for that the mandate does not cover reaches the principal", () => {
  const travel = { new_terms: [{ name: "travel cost", description: null, value: null }] };
  const atApproval = async () => {
    const t = await setup(deal("pays", 24_000, { name: "Asha" }), { called: true, engine: { callBackNumberFor: () => "919876543210" } });
    await t.say("₹23,000.", offer(23_000));
    await t.say("₹23,000, final.", offer(23_000, { pressure: "final_offer" }));
    await t.say("Yes, fine. Just make sure travel is covered.", { intent: "accept_stated_terms", accepts_stated_terms: true, ...travel });
    return t;
  };
  it("a yes that comes with a request asks the principal for both", async () => {
    const { state } = await atApproval();
    const now = await state();
    expect(now.status).toBe("awaiting_approval");
    expect(now.pendingApproval!.openRequests).toEqual(["travel cost"]);
  });
  it("the principal's approval covers it, they hear so, and it is kept with the agreement", async () => {
    const t = await atApproval();
    await t.record.append(t.sessionId, { id: newEventId(), type: "voice_connection", channel: "voice", payload: { status: "ended", transport: "phone", reason: "hung_up", direction: "outbound" } }, { kind: "system", partyId: null });
    const decided = await t.engine.respondToApproval({ sessionId: t.sessionId, requestId: (await t.state()).pendingApproval!.requestId, decision: "approved" });
    if (!decided.ok) throw new Error(decided.message);
    const told = await t.engine.followUp({ sessionId: t.sessionId, channel: "voice", callBack: true });
    if (!told.ok || !told.reply) throw new Error("nothing said");
    expect(told.reply.text).toMatch(/travel cost/);
    await t.engine.reportDelivery({ sessionId: t.sessionId, messageId: told.reply.messageId, channel: "voice", status: "delivered" });
    await t.say("Great, with travel covered. Confirmed.", { intent: "accept_stated_terms", accepts_stated_terms: true, ...travel });
    const now = await t.state();
    expect(now.status).toBe("agreed");
    const agreed = (await t.record.read(t.sessionId, { viewer: "operator" })).find((e) => e.type === "agreement_recorded")!.payload as PayloadOf<"agreement_recorded">;
    expect(agreed.alsoAgreed).toEqual(["travel cost"]);
  });
  it("the principal can say yes to the terms but not to the request, and they hear that", async () => {
    const t = await atApproval();
    await t.record.append(t.sessionId, { id: newEventId(), type: "voice_connection", channel: "voice", payload: { status: "ended", transport: "phone", reason: "hung_up", direction: "outbound" } }, { kind: "system", partyId: null });
    const decided = await t.engine.respondToApproval({ sessionId: t.sessionId, requestId: (await t.state()).pendingApproval!.requestId, decision: "countered", counterTerms: [] });
    if (!decided.ok) throw new Error(decided.message);
    const told = await t.engine.followUp({ sessionId: t.sessionId, channel: "voice", callBack: true });
    if (!told.ok || !told.reply) throw new Error("nothing said");
    expect(told.reply.text).toMatch(/without this: travel cost/);
    await t.engine.reportDelivery({ sessionId: t.sessionId, messageId: told.reply.messageId, channel: "voice", status: "delivered" });
    await t.say("Fine, without it then.", { intent: "accept_stated_terms", accepts_stated_terms: true });
    const now = await t.state();
    expect(now.status).toBe("awaiting_approval");
    expect(now.pendingApproval!.openRequests).toEqual([]);
    expect(now.alsoAgreed).toEqual([]);
  });
  it("\"check and tell me\" with nothing named still leaves the principal something to answer", async () => {
    const { say, state } = await setup(deal("receives", 16_000), { called: true });
    await say("The advance is a bit much. Can it be lower?", { intent: "question", questions: ["Can it be lower?"] });
    const turn = await say("Okay, check and tell me.", { check_and_return: true });
    expect(turn.endCall).toBe(true);
    expect((await state()).leftWithPrincipal?.length).toBeGreaterThan(0);
  });
});

describe("Nothing made up about when", () => {
  it("a clock time nobody gave is never said", async () => {
    const { say } = await setup(deal("receives", 16_000));
    const turn = await say("This evening works.", {}, { composed: "Lovely, let's meet at 6 pm then. See you there!" });
    expect(turn.reply!.text).not.toContain("6 pm");
    const theirs = await say("Can we do 7 pm?", {}, { composed: "I'll note 7 pm and check with them, is that okay?" });
    expect(theirs.reply!.text).toContain("7 pm");
  });
});

describe("A yes that comes with something else", () => {
  it("saying yes to our price while asking about something: their yes is read back, never an older offer", async () => {
    const { say, offers, state } = await setup(deal("receives", 16_000), { called: true });
    await say("₹17,000.", offer(17_000));
    const ask = priceOf((await offers()).at(-1)!.terms);
    await say(`Okay, ₹${ask} it is. Packing must be proper.`, { intent: "accept_stated_terms", accepts_stated_terms: true, new_terms: [{ name: "proper packing", description: null, value: null }] });
    expect((await state()).pendingFinal && priceOf((await state()).pendingFinal!.terms)).toBe(ask);
    await say("Okay, check and tell me.", { check_and_return: true });
    const now = await state();
    expect(now.status).toBe("awaiting_approval");
    expect(priceOf(now.lastProposed!.terms)).toBe(ask);
    expect(now.pendingApproval!.openRequests).toEqual(["proper packing"]);
  });
  it("a yes with a question about the terms is still a yes", async () => {
    const { say, state } = await setup(deal("receives", 16_000), { called: true });
    await say("₹20,000 is fine.", offer(20_000));
    await say("Yes, that's fine. Where do I collect it?", { intent: "accept_stated_terms", accepts_stated_terms: false, questions: ["Where do I collect it?"] });
    expect((await state()).status).toBe("awaiting_approval");
  });
  it("asking to confirm a term they were already given is not a new request", async () => {
    const { say, state } = await setup(deal("receives", 16_000), { called: true });
    await say("The pickup location is confirmed, right?", { intent: "question", new_terms: [{ name: "pickup location", description: null, value: null }] });
    expect((await state()).openRequests).toEqual([]);
  });
});

describe("Sums that follow from the terms", () => {
  const website = () => buildMandate({
    instructions: "You can negotiate the price, within ₹16,000. Ask me before accepting any offer.",
    build: (d) => {
      (d as typeof d & { principalSide?: string }).principalSide = "receives";
      d.terms.push({ id: "term_advance", status: "stated", disclosure: "public", sourceRefs: [{ sourceId: "listing", quote: "Price: ₹20,000" }], name: "advance", description: null, valueType: "quantity", unit: "portion", currency: null });
      d.positions.push({ id: "position_advance", status: "stated", disclosure: "public", sourceRefs: [{ sourceId: "listing", quote: "Price: ₹20,000" }], partyId: "seller", termId: "term_advance", value: { type: "quantity", amount: 0.5, unit: "portion" }, conditionIds: [] });
      d.limits.push({ id: "limit_price", status: "stated", disclosure: "private", sourceRefs: [{ sourceId: "instructions", quote: "within ₹16,000" }], partyId: "seller", termId: "term_price", kind: "minimum", value: { type: "money", amount: 16_000, currency: "INR" }, conditionIds: [] });
    },
  });
  const ask = { intent: "question", questions: ["How much is the advance?"] };
  it("half of the price on the table can be said; another figure cannot", async () => {
    const { say } = await setup(website());
    await say("Hi", { intent: "greeting" });
    expect((await say("How much is the advance?", ask, { composed: "Half up front, so ₹10,000 now and the rest later." })).reply!.text).toContain("₹10,000");
    expect((await say("How much is the advance?", ask, { composed: "Half up front, so about ₹9,000 now and the rest later." })).reply!.text).not.toContain("9,000");
  });
});

describe("What is left with the principal", () => {
  it("someone who will check on their own side is given time, not told Kritva will check", async () => {
    const { say, state } = await setup(deal("receives", 16_000), { called: true });
    await say("Tell me.", { intent: "other" });
    const turn = await say("I can't commit yet. I'll check internally and get back to you. Tell them we're moving ahead.", { considering: true, check_and_return: true });
    expect(decisionOf(turn).reason).toMatch(/time to consider/);
    expect((await state()).leftWithPrincipal).toBeNull();
  });
  it("a question about a term the public text leaves out waits for the principal until the mandate changes", async () => {
    const mandate = buildMandate({ instructions: "You can negotiate the price. Ask me before accepting any offer.", build: (d) => { d.terms.push({ ...d.terms[0]!, id: "term_advance", name: "advance payment", description: "How much is paid first.", valueType: "text", currency: null, unit: null }); } });
    const { say, state, record, sessionId } = await setup(mandate, { called: true });
    await say("How much is the advance?", { intent: "question", public_term_questions: [{ term_id: "term_advance", quote: "How much is the advance?", basis: "current" }] });
    await say("Okay, thanks.", { intent: "other" });
    await record.append(sessionId, { id: newEventId(), type: "voice_connection", channel: "voice", payload: { status: "ended", transport: "phone", reason: "hung_up", direction: "outbound" } }, { kind: "system", partyId: null });
    expect((await state()).leftWithPrincipal).toEqual(["advance payment"]);
  });
});

describe("What people really say at the end of a call", () => {
  const approved = async () => {
    const t = await setup(deal("receives", 16_000), { called: true, engine: { callBackNumberFor: () => "919800000000" } });
    await t.say("Tell me.", { intent: "other" });
    await t.say("₹18,000.", offer(18_000));
    await t.say("Fine.", { intent: "accept_stated_terms", accepts_stated_terms: true });
    await t.say("Yes.", { intent: "accept_stated_terms", accepts_stated_terms: true });
    await t.record.append(t.sessionId, { id: newEventId(), type: "voice_connection", channel: "voice", payload: { status: "ended", transport: "phone", reason: "hung_up", direction: "outbound" } }, { kind: "system", partyId: null });
    const decided = await t.engine.respondToApproval({ sessionId: t.sessionId, requestId: (await t.state()).pendingApproval!.requestId, decision: "approved" });
    if (!decided.ok) throw new Error(decided.message);
    const told = await t.engine.followUp({ sessionId: t.sessionId, channel: "voice", callBack: true });
    if (!told.ok || !told.reply) throw new Error("nothing said");
    await t.engine.reportDelivery({ sessionId: t.sessionId, messageId: told.reply.messageId, channel: "voice", status: "delivered" });
    return t;
  };
  it.each(["हाँ, ठीक है। बता दीजिए, कब और कहाँ मिलना है?", "Yes, that's fine. When and where do we meet?", "जी बिल्कुल। कब मिलें?"])("a yes with a question after it closes the deal: %s", async (text) => {
    const t = await approved();
    await t.say(text, { intent: "question", questions: [text.split(/(?<=[.।])\s+/).at(-1)!] });
    expect((await t.state()).status).toBe("agreed");
  });
  it.each([
    ["Yes, but can you do ₹15,000?", offer(15_000)],
    ["Okay. Let me think about it.", { intent: "other", considering: true }],
    ["Okay, who is this?", { intent: "question", questions: ["who is this?"] }],
    ["Yes. Actually no, it's too much.", { intent: "reject", price_concern: "objection" }],
  ] as Array<[string, Interp]>)("this is not a yes to the terms: %s", async (text, interp) => {
    const t = await approved();
    await t.say(text, interp);
    expect((await t.state()).status).not.toBe("agreed");
  });
  it("\"your figure is a bit high\" is not them offering it", async () => {
    const { say, state } = await setup(deal("receives", 16_000), { called: true });
    await say("Tell me.", { intent: "other" });
    await say("₹17,000.", offer(17_000));
    const ask = (await state()).currentAsk!;
    await say(`₹${ask.toLocaleString("en-IN")} थोड़ा ऊपर है, क्या box भी है?`, offer(ask, { new_terms: [{ name: "box", description: null, value: null }] }));
    expect((await state()).counterpartyAmounts).not.toContain(ask);
  });
  it("\"okay, check and tell me\" to our price goes to the principal at that price, and the call ends", async () => {
    const { say, state } = await setup(deal("receives", 16_000), { called: true });
    await say("Tell me.", { intent: "other" });
    await say("₹17,000.", offer(17_000));
    const ask = (await state()).currentAsk!;
    const turn = await say("Okay, check with them and tell me. Thanks.", { intent: "accept_stated_terms", accepts_stated_terms: true, check_and_return: true, says_goodbye: true });
    expect(turn.endCall).toBe(true);
    const now = await state();
    expect(now.status).toBe("awaiting_approval");
    expect(priceOf(now.lastProposed!.terms)).toBe(ask);
  });
  it("asking for their price never puts our own offer in their mouth", async () => {
    const { say } = await setup(deal("pays", 24_000), { called: true });
    const turn = await say("Yes, tell me.", { intent: "other" }, { composed: "Great, is it still available, and is the price ₹20,000?" });
    expect(turn.reply!.text).not.toContain("20,000");
  });
  it("a year or a model number in what the deal is about is no price of ours", async () => {
    const { say } = await setup(deal("pays", 24_000, { subject: "2021 Apache RTR 160" }), { called: true });
    const line = "Hi, I'm Kritva, calling about the 2021 Apache RTR 160. Is it still available, and what price are you looking for?";
    const turn = await say("Yes, tell me.", { intent: "other" }, { composed: line });
    expect(turn.reply!.text).toBe(line);
  });
});

describe("What a yes depends on reaches the principal", () => {
  const readBack = async () => {
    const t = await setup(deal("receives", 16_000), { called: true });
    await t.say("Tell me.", { intent: "other" });
    await t.say("₹18,000.", offer(18_000));
    await t.say("Fine.", { intent: "accept_stated_terms", accepts_stated_terms: true });
    return t;
  };
  const note = (kind: string, quote: string) => ({ kind, quote, summary: quote, value: null });
  it.each([
    ["हाँ, अगर battery अच्छी है और box भी है, तो ₹19,000 ठीक रहेगा।", ["battery अच्छी है", "box भी है"]],
    ["Yes, as long as the box is included.", ["the box is included"]],
  ])("a yes with an \"if\" the reading filed as a remark: %s", async (text, quotes) => {
    const { say, state } = await readBack();
    await say(text, { intent: "accept_stated_terms", accepts_stated_terms: true, notes: quotes.map((q) => note("constraint", q)) });
    const now = await state();
    expect(now.status).toBe("awaiting_approval");
    expect(now.pendingApproval!.openRequests).toEqual(quotes);
  });
  it("a plain remark beside a yes is not a condition", async () => {
    const { say, state } = await readBack();
    await say("Yes, that's fine. I need it for my son.", { intent: "accept_stated_terms", accepts_stated_terms: true, notes: [note("need", "I need it for my son")] });
    expect((await state()).pendingApproval!.openRequests).toEqual([]);
  });
  it("saying it is firm only once the principal confirms is no claim of agreement", async () => {
    const { say } = await readBack();
    const line = "ठीक है, अभी final नहीं है. Owner confirm करेंगे तभी बात पक्की होगी. ये offer कब तक valid है, और आपको कब call करूँ?";
    const turn = await say("Yes.", { intent: "accept_stated_terms", accepts_stated_terms: true }, { composed: line, language: "hi" });
    expect(turn.reply!.text).toContain("तभी बात पक्की होगी");
  });
  it("still refuses a claim that it is firm now", async () => {
    const { say } = await readBack();
    const turn = await say("Yes.", { intent: "accept_stated_terms", accepts_stated_terms: true }, { composed: "ठीक है, बात पक्की. ये offer कब तक valid है?", language: "hi" });
    expect(turn.reply!.text).not.toContain("बात पक्की");
  });
});

describe("A term's value has to say something about that term", () => {
  const view = { terms: new Map([["t_time", { id: "t_time", name: "delivery time", valueType: "text", currency: null }], ["t_delivery", { id: "t_delivery", name: "delivery", valueType: "text", currency: null }]]), defaultPackage: [], negotiable: null } as unknown as Parameters<typeof toInterpretation>[0];
  const read = (term_id: string, text: string) => toInterpretation(view, { offer_terms: [{ term_id, value: v("text", { text }) }] }).offerTerms;
  it.each(["delivery सहित", "delivery included", "with delivery"])("%s is no delivery time", (text) => expect(read("t_time", text)).toEqual([]));
  it.each(["two weeks", "within 10 days", "दो हफ्ते", "delivery in two weeks", "जल्दी"])("%s is one", (text) => expect(read("t_time", text)).toHaveLength(1));
  it("but \"included\" says all there is to say about delivery itself", () => expect(read("t_delivery", "included")).toHaveLength(1));
});

describe("A waiting approval outlives small talk", () => {
  const waiting = async () => {
    const t = await setup(deal("receives", 16_000), { called: true });
    await t.say("Tell me.", { intent: "other" });
    await t.say("₹18,000.", offer(18_000));
    await t.say("Fine.", { intent: "accept_stated_terms", accepts_stated_terms: true });
    await t.say("Yes.", { intent: "accept_stated_terms", accepts_stated_terms: true });
    expect((await t.state()).status).toBe("awaiting_approval");
    return t;
  };
  it.each([
    ["I'm going into a meeting, call me back.", { cannot_talk_now: true }],
    ["I'll think about it too.", { considering: true }],
    ["Does it have a scratch?", { intent: "question", questions: ["Does it have a scratch?"] }],
    ["Okay, bye.", { says_goodbye: true }],
    ["What's the least they'd take?", { intent: "question", asks_private_info: true }],
  ] as Array<[string, Interp]>)("%s", async (text, interp) => {
    const { say, state } = await waiting();
    const before = (await state()).pendingApproval!.requestId;
    await say(text, interp);
    const now = await state();
    expect(now.status).toBe("awaiting_approval");
    expect(now.pendingApproval!.requestId).toBe(before);
  });
  it("a new figure still replaces it", async () => {
    const { say, state } = await waiting();
    await say("Actually only ₹17,000.", offer(17_000));
    expect((await state()).status).not.toBe("awaiting_approval");
  });
});

describe("Reading back the complete terms", () => {
  it("a read-back that forgot its question gets one, in the same language", async () => {
    const { say } = await setup(deal("receives", 16_000), { called: true });
    await say("Tell me.", { intent: "other" });
    await say("₹18,000.", offer(18_000));
    const turn = await say("ठीक है।", { intent: "accept_stated_terms", accepts_stated_terms: true }, { composed: "ठीक है, बस इतना confirm कर देती हूँ, [[TERMS]]", language: "hi" });
    expect(turn.reply!.text).toContain("ठीक है, बस इतना confirm कर देती हूँ");
    expect(turn.reply!.text).toMatch(/₹19,000.*क्या ये आपके लिए सही है\?$/u);
  });
});

describe("What they insist on is never swapped for our own term", () => {
  const flat = () => buildMandate({
    instructions: "You can negotiate the price, within ₹24,000. Ask me before accepting any offer.",
    build: (d) => {
      Object.assign(d, { principalSide: "pays", subject: "a flat" });
      const ref = [{ sourceId: "instructions", quote: "within ₹24,000" }];
      d.limits.push({ id: "limit_price", status: "stated", disclosure: "private", sourceRefs: ref, partyId: "seller", termId: "term_price", kind: "maximum", value: { type: "money", amount: 24_000, currency: "INR" }, exception: "unspecified", conditionIds: [] } as never);
      d.terms.push({ ...d.terms[0]!, id: "term_deposit", name: "deposit", description: "Months of rent held.", valueType: "quantity", unit: "months", currency: null } as never);
      d.positions.push({ ...d.positions[0]!, id: "position_deposit", termId: "term_deposit", value: { type: "quantity", amount: 2, unit: "months" } } as never);
      d.limits.push({ id: "limit_deposit", status: "stated", disclosure: "private", sourceRefs: ref, partyId: "seller", termId: "term_deposit", kind: "maximum", value: { type: "quantity", amount: 2, unit: "months" }, exception: "unspecified", conditionIds: [] } as never);
    },
  });
  const deposit = (amount: number) => ({ term_id: "term_deposit", value: v("quantity", { amount, unit: "months" }) });
  it("their three-month deposit goes to the principal as three months, never as an offer of two", async () => {
    const { say, state } = await setup(flat(), { called: true });
    await say("Yes, go on.", { intent: "other" });
    await say("₹23,000 and 3 months deposit.", { ...offer(23_000), offer_terms: [price(23_000), deposit(3)] });
    await say("₹23,000 and 3 months, that's final.", { ...offer(23_000, { pressure: "final_offer" }), offer_terms: [price(23_000), deposit(3)] });
    await say("The rent is fine, but not 2 months. 3 months or nothing.", { intent: "request_change", offer_terms: [deposit(3)], offer_kind: "offer" });
    await say("Okay, ask them and tell me.", { intent: "other", check_and_return: true });
    const now = await state();
    expect(now.pendingApproval).toBeNull();
    expect(now.leftWithPrincipal?.join(" ")).toMatch(/deposit 3 months/);
  });
});

describe("A yes answers the last thing said", () => {
  it("\"yes, tell me today\" to a promise to check is not a yes to the price", async () => {
    const { say, state } = await setup(deal("receives", 16_000), { called: true });
    await say("Tell me.", { intent: "other" });
    await say("It's a bit much. I'll wait to hear.", { considering: true }, { composed: "I understand. I'll talk to the owner and see what is possible. Okay?" });
    const turn = await say("Yes, tell me today. Thanks.", { intent: "accept_stated_terms", accepts_stated_terms: true });
    expect(turn.endCall).toBe(true);
    expect((await state()).pendingFinal).toBeNull();
  });
  it("but \"okay, I'll take it\" still is", async () => {
    const { say, state } = await setup(deal("receives", 16_000), { called: true });
    await say("Tell me.", { intent: "other" });
    await say("Let me think.", { considering: true }, { composed: "Of course, take your time." });
    await say("Okay, I'll take it.", { intent: "accept_stated_terms", accepts_stated_terms: true });
    expect((await state()).pendingFinal).not.toBeNull();
  });
});

describe("Kritva does not keep bidding against itself", () => {
  it("after two moves with nothing in return, it stays and asks them for a figure", async () => {
    const { say, state, llm } = await setup(deal("pays", 24_000), { called: true });
    const no = { intent: "reject", price_concern: "objection" };
    await say("₹28,000.", offer(28_000));
    await say("No, too low.", no);
    await say("Still too low.", no);
    const before = (await state()).currentAsk;
    await say("Still too low, go higher.", no);
    expect((await state()).currentAsk).toBe(before);
    expect(llm.brief().question_objective).toMatch(/figure/);
    await say("No.", no);
    expect((await state()).currentAsk).toBeGreaterThan(before!);
  });
});

describe("\"Okay, ask them\" about something else", () => {
  it("answers the request, not our price: the principal gets their figure and the request", async () => {
    const { say, state } = await setup(deal("pays", 24_000), { called: true });
    await say("Yes, go on.", { intent: "other" });
    await say("₹23,000 if travel is covered.", { ...offer(23_000), new_terms: [{ name: "travel", description: null, value: null }] });
    await say("Okay, ask them and tell me.", { intent: "accept_stated_terms", accepts_stated_terms: true, check_and_return: true });
    const now = await state();
    if (now.pendingApproval) expect(priceOf(now.lastProposed!.terms)).toBe(23_000);
    expect([...(now.pendingApproval?.openRequests ?? []), ...(now.leftWithPrincipal ?? [])]).toContain("travel");
  });
  it("a value the mandate leaves open is listed with what else they asked", async () => {
    const mandate = buildMandate({ instructions: "You can negotiate the price. Ask me before accepting any offer.", build: (d) => { d.terms.push({ ...d.terms[0]!, id: "term_deposit", name: "deposit", description: "Held until the end.", valueType: "quantity", unit: "months", currency: null } as never); } });
    const { say, state } = await setup(mandate, { called: true });
    await say("Go on.", { intent: "other" });
    await say("₹14,000 and 3 months deposit, families only.", { ...offer(14_000), offer_terms: [price(14_000), { term_id: "term_deposit", value: v("quantity", { amount: 3, unit: "months" }) }], new_terms: [{ name: "family occupancy", description: null, value: null }] });
    await say("Okay, ask and tell me.", { intent: "other", check_and_return: true });
    expect((await state()).leftWithPrincipal).toEqual(expect.arrayContaining(["family occupancy", "deposit 3 months"]));
  });
});
