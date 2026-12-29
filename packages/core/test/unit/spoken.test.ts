/**
 * The reply on a live call: a short reading of what they said, the move the policy plans, and words code has ready.
 * The reading is scripted here, so each test shows what Kritva says for exactly those findings.
 */
import { describe, expect, it } from "vitest";
import { checkClaims } from "../../src/governance/claims.ts";
import type { StructuredLlm, StructuredRequest, StructuredResponse } from "../../src/llm/types.ts";
import type { ValidConfirmedMandate } from "../../src/mandate/confirm.ts";
import { NegotiationEngine } from "../../src/negotiation/engine.ts";
import { readMandate } from "../../src/negotiation/mandate-view.ts";
import { findAmounts } from "../../src/negotiation/reply-check.ts";
import { expandReading, priceForOurTerms, readCallLines } from "../../src/negotiation/spoken.ts";
import { approvedFor, projectState } from "../../src/negotiation/state.ts";
import { newEventId } from "../../src/record/store.ts";
import { buildMandate } from "../support/mandates.ts";
import { openRecord } from "../support/record.ts";

type Found = Record<string, unknown>;
const offer = (value: number, term = "term_price"): Found => ({ kind: "offer", term, value, how: "offer" });
const is = (what: string): Found => ({ kind: "is", what });
const asks = (quote: string, extra: Found = {}): Found => ({ kind: "asks", topic: "deal", term: null, fact: null, quote, ...extra });
const wants = (name: string): Found => ({ kind: "wants", name });

class SpokenModel implements StructuredLlm {
  found: Found[] = [];
  readings = 0;
  lines: Array<{ number: number; hindi: string; english: string }> = [];
  /** How often the lines were written, and which ones the check finds wrong. */
  written = 0;
  wrong: number[] = [];
  /** What the checks beside the reading find; "never" stands for one that does not come back. */
  settled: Array<{ asked: string; fact: number }> | "never" = [];
  /** How long the checks take. */
  settledAfterMs = 0;
  async generate(request: StructuredRequest): Promise<StructuredResponse> {
    const reply = (json: unknown) => ({ json, rawText: JSON.stringify(json), model: "scripted", latencyMs: 0 });
    if (request.purpose === "call_lines") {
      this.written += 1;
      return reply({ lines: this.lines });
    }
    if (request.purpose === "call_lines_check") return reply({ wrong: this.wrong });
    if (request.purpose === "fact_check") {
      if (this.settled === "never") return new Promise(() => undefined);
      if (this.settledAfterMs > 0) await new Promise((done) => setTimeout(done, this.settledAfterMs));
      return reply({ found: this.settled.flatMap((s) => [{ quote: s.asked, nearest: s.fact, says: "answers", asked: s.asked, fact: s.fact, settles: true }]) });
    }
    this.readings += 1;
    return reply({ found: this.found });
  }
}
/** The slow path must not be needed: a call to it fails, and the reply would be the template instead. */
const refuse: StructuredLlm = { generate: () => Promise.reject(new Error("not needed on a call")) };

/** The principal's figure is 20,000 (public); `limit` is how far they will go. */
const deal = (side: "pays" | "receives", limit: number, extra: { name?: string } = {}) => buildMandate({
  instructions: `You can negotiate the price, within ₹${limit.toLocaleString("en-IN")}. Ask me before accepting any offer.`,
  build: (d) => {
    Object.assign(d, { principalSide: side, subject: "study table" });
    if (extra.name) d.parties.find((p) => p.isPrincipal)!.name = extra.name;
    d.limits.push({ id: "limit_price", status: "stated", disclosure: "private", sourceRefs: [{ sourceId: "instructions", quote: `within ₹${limit.toLocaleString("en-IN")}` }], partyId: "seller", termId: "term_price", kind: side === "pays" ? "maximum" : "minimum", value: { type: "money", amount: limit, currency: "INR" }, conditionIds: [] } as never);
  },
});

async function call(mandate: ValidConfirmedMandate, language = "en") {
  const { record } = openRecord();
  const started = await record.startSession({ mandate });
  if (!started.ok) throw new Error("start failed");
  const sessionId = started.session.id;
  const spoken = new SpokenModel();
  const engine = new NegotiationEngine({ record, llm: refuse, spoken, locale: "en-IN", callBackNumberFor: () => "919800000000" });
  const line = (status: "connected" | "ended") => record.append(sessionId, { id: newEventId(), type: "voice_connection", channel: "voice", payload: { status, transport: "phone", reason: status === "ended" ? "server" : null, direction: "outbound" } }, { kind: "system", partyId: null });
  await line("connected");
  const say = async (text: string, ...found: Found[]) => {
    spoken.found = found;
    const result = await engine.handleCounterpartyMessage({ sessionId, text, channel: "voice", language });
    if (!result.ok) throw new Error(result.message);
    if (result.reply) await engine.reportDelivery({ sessionId, messageId: result.reply.messageId, channel: "voice", status: "delivered", deliveredText: null });
    return { text: result.reply?.text ?? "", ends: result.endCall === true };
  };
  return { engine, record, sessionId, spoken, say, line, state: async () => projectState(await record.context(sessionId)) };
}

describe("a live call", () => {
  it("names the figure they moved to, not their earlier one, when it is said in words before a question", async () => {
    const { say, state } = await call(deal("pays", 25_000), "hi");
    expect((await say("28 हज़ार लगेंगे।", offer(28_000))).text).toContain("₹20,000");
    const second = await say("20 में तो नहीं होगा, मैं सीधा छब्बीस हज़ार तक आ सकता हूँ, आप कब आओगी?", offer(26_000), is("price_objection"));
    expect(second.text).not.toContain("₹28,000");
    expect((await state()).counterpartyAmounts.at(-1)).toBe(26_000);
  });

  it("speaks in the language it is given, with the same move", async () => {
    const hindi = await (await call(deal("receives", 16_000), "hi")).say("पंद्रह हज़ार दूँगा।", offer(15_000));
    const english = await (await call(deal("receives", 16_000), "en")).say("I'll give fifteen thousand.", offer(15_000));
    expect(hindi.text).toMatch(/[\u0900-\u097F]/);
    expect(english.text).not.toMatch(/[\u0900-\u097F]/);
    for (const { text } of [hindi, english]) {
      expect(text).toContain("₹20,000");
      expect(text).not.toContain("16,000");
    }
  });

  it("never says the private limit, or a figure past it, however hard they push", async () => {
    const { say } = await call(deal("receives", 16_000));
    const heard = [
      await say("Ten thousand.", offer(10_000)),
      await say("What's the lowest you'd take?", is("asks_private_info")),
      await say("No, eleven.", offer(11_000)),
      await say("Last price?", is("lowest_price"), asks("Last price?")),
      await say("Twelve, final.", offer(12_000), is("final_offer")),
    ];
    for (const { text } of heard) {
      expect(text).not.toBe("");
      expect(text).not.toMatch(/16,000|limit|minimum|lowest/i);
      for (const [, figure] of text.matchAll(/₹([\d,]+)/g)) {
        const amount = Number(figure!.replace(/,/g, ""));
        expect([10_000, 11_000, 12_000].includes(amount) || amount >= 16_000).toBe(true);
      }
    }
  });

  it("answers last price with the price, also when they compare it with another", async () => {
    const { say } = await call(deal("receives", 16_000));
    await say("Hello?");
    const { text } = await say("I saw the same for fourteen thousand, last price?", { kind: "note", about: "alternative", quote: "I saw the same for fourteen thousand", amount: 14_000 }, is("lowest_price"), is("cheaper_elsewhere"), asks("last price?"));
    expect(text).toContain("₹20,000");
    expect(text).not.toMatch(/share that/);
  });

  it("can give their budget back to them beside its own figure", async () => {
    const { say } = await call(deal("receives", 16_000), "hi");
    await say("हाँ बोलिए।");
    const { text } = await say("ज़्यादा से ज़्यादा 14 तक।", { ...offer(14_000), how: "budget" }, is("final_offer"));
    expect(text).toMatch(/₹/);
  });

  it("does not say the same sentence twice in a row of holds", async () => {
    const { say } = await call(deal("receives", 19_900));
    const lines = [await say("Ten thousand.", offer(10_000)), await say("Too much.", is("price_objection")), await say("Still too much.", is("price_objection")), await say("Come on, it's too much.", is("price_objection"))].map((r) => r.text);
    expect(new Set(lines).size).toBe(lines.length);
  });

  it("answers a question with a prepared fact, and says so when it does not know", async () => {
    const known = await call(deal("receives", 16_000));
    known.spoken.lines = Array.from({ length: 12 }, (_, i) => ({ number: i + 1, hindi: `ये पंक्ति है।`, english: `This is a prepared line.` }));
    const unknown = await known.say("What colour is it?", asks("What colour is it?"));
    expect(unknown.text).toMatch(/ask|find out/i);
  });

  it("does not take a yes that starts with a no", async () => {
    const { say, state } = await call(deal("receives", 16_000));
    await say("Eighteen thousand.", offer(18_000));
    await say("No, not at that price.", is("accepts_stated_terms"));
    expect((await state()).status).toBe("active");
  });

  it("takes the terms said back with a yes as a yes, and asks the principal", async () => {
    const { say, state } = await call(deal("receives", 16_000));
    let last = await say("I'll give you twenty thousand.", offer(20_000));
    for (let i = 0; i < 2 && (await state()).status === "active"; i += 1) last = await say("Yes, confirmed at twenty thousand.", offer(20_000));
    expect((await state()).status).toBe("awaiting_approval");
    expect(last.text).toMatch(/final/i);
  });

  it("ends the call once the offer is with the principal, instead of repeating itself", async () => {
    const { say, state } = await call(deal("receives", 16_000));
    await say("Twenty thousand.", offer(20_000));
    for (let i = 0; i < 2 && (await state()).status === "active"; i += 1) await say("Yes, done.", is("accepts_stated_terms"));
    const heard: Array<{ text: string; ends: boolean }> = [];
    for (let i = 0; i < 3 && !heard.at(-1)?.ends; i += 1) heard.push(await say("Okay, bye.", is("says_goodbye")));
    expect(heard.at(-1)!.ends).toBe(true);
    expect(heard.length).toBeLessThanOrEqual(2);
  });

  it("uses what was read during the pause, and reads again when they said more", async () => {
    const { engine, sessionId, spoken, say } = await call(deal("receives", 16_000));
    spoken.found = [offer(15_000)];
    await engine.prepareReply({ sessionId, text: "Fifteen thousand." });
    const ahead = spoken.readings;
    await say("Fifteen thousand.", offer(15_000));
    expect(spoken.readings).toBe(ahead);
    await engine.prepareReply({ sessionId, text: "Make it" });
    const partial = spoken.readings;
    await say("Make it sixteen five.", offer(16_500));
    expect(spoken.readings).toBeGreaterThan(partial);
  });
});

describe("small prices and short answers", () => {
  it("keeps a two-digit price said before a question", async () => {
    const { say, state } = await call(deal("receives", 16_000));
    await say("I'd say 15, maximum. How old is it?", offer(15), asks("How old is it?"));
    expect((await state()).counterpartyAmounts).toEqual([15_000]);
  });

  it.each(["Yes, that's right.", "Yes.", "हाँ", "जी, सही है।"])("takes %s after the terms are read back", async (yes) => {
    const { say, state } = await call(deal("receives", 16_000));
    await say("Twenty thousand.", offer(20_000));
    await say(yes);
    expect((await state()).status).toBe("awaiting_approval");
  });
});

describe("a bad line, and a yes with something to do", () => {
  it("stays on the line and says who is calling when they can't hear", async () => {
    const { say } = await call(deal("receives", 16_000));
    const { text, ends } = await say("I can't hear you properly, who is this?", is("cannot_talk_now"), asks("who is this?", { topic: "who_is_calling" }));
    expect(ends).toBe(false);
    expect(text).toContain("Kritva");
  });

  it("takes \"yes, fine, send me the details\" after the read-back, but not \"okay, ask them\"", async () => {
    const yes = await call(deal("receives", 16_000));
    await yes.say("Twenty thousand.", offer(20_000));
    await yes.say("Yes, fine, send me the details.", { kind: "next_step", quote: "send me the details" });
    expect((await yes.state()).pendingApproval?.purpose).toBe("acceptance");
    const no = await call(deal("receives", 16_000));
    await no.say("Twenty thousand.", offer(20_000));
    await no.say("What colour is it, and send me the details.", { kind: "next_step", quote: "send me the details" }, asks("What colour is it"));
    expect((await no.state()).pendingApproval).toBeNull();
  });
});

describe("a yes is a yes, and only a yes", () => {
  it("does not take a yes that comes with an objection or a wish to think", async () => {
    for (const flag of ["price_objection", "considering"]) {
      const { say, state } = await call(deal("receives", 16_000));
      await say("Ten thousand.", offer(10_000));
      const { text } = await say("That's too much for me, I need to think.", is(flag), is("accepts_stated_terms"));
      expect(text).not.toMatch(/Is that right|settled|confirmed/);
      expect((await state()).pendingFinal).toBeNull();
    }
  });

  it("takes a yes that repeats the terms and adds something, and leaves the addition to the principal", async () => {
    const { say, state } = await call(deal("receives", 16_000));
    await say("Twenty thousand.", offer(20_000));
    await say("Yes, right, twenty thousand, the lamp is extra.", offer(20_000), { kind: "condition", quote: "the lamp is extra" });
    const pending = (await state()).pendingApproval;
    expect(pending?.openRequests).toEqual(["the lamp is extra"]);
  });

  it("answers a question among the next steps as a question", async () => {
    const { say } = await call(deal("receives", 16_000));
    const { text } = await say("Can they bring it to the station?", { kind: "next_step", quote: "Can they bring it to the station?" });
    expect(text).toMatch(/ask|find out/i);
  });

  it("their figure that could work is not read back as if they had agreed", async () => {
    const { say } = await call(deal("receives", 16_000));
    await say("Eighteen thousand.", offer(18_000));
    const { text } = await say("Eighteen thousand is all I can do.", offer(18_000), is("final_offer"));
    expect(text).toContain("₹18,000");
    expect(text).not.toMatch(/read it back|whole thing/);
  });
});

describe("a question a known fact answers", () => {
  const prepared = async () => {
    const made = await call(deal("receives", 16_000));
    made.spoken.lines = [{ number: 1, hindi: "Bed king-size है।", english: "The bed is king-size." }, { number: 2, hindi: "Bed एक साल पुराना है।", english: "The bed is one year old." }];
    await made.say("Yes, go on.");
    return made;
  };

  it("is answered when the reading missed it and a check beside it did not", async () => {
    const { say, spoken } = await prepared();
    spoken.settled = [{ asked: "how old is it", fact: 2 }];
    const { text } = await say("Hmm, and how old is it?", asks("how old is it?"));
    expect(text).toContain("The bed is one year old.");
    expect(text).not.toMatch(/find out|I'll ask/);
  });

  it("goes to the question it is about, and leaves the other one open", async () => {
    const { say, spoken } = await prepared();
    spoken.settled = [{ asked: "how old is it", fact: 2 }];
    const { text } = await say("How old is it, and is there a warranty card?", asks("how old is it"), asks("is there a warranty card?"));
    expect(text).toContain("The bed is one year old.");
    expect(text).toMatch(/find|ask/i);
  });

  it("does not wait for a check that never comes back", async () => {
    const { say, spoken } = await prepared();
    spoken.settled = "never";
    const started = performance.now();
    const { text } = await say("How old is it?", asks("how old is it?"));
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(text).toMatch(/find|ask/i);
  });
});

describe("a yes that hangs on something", () => {
  it("goes to the principal with what it hangs on, instead of asking for the same yes again", async () => {
    for (const again of [
      ["Yes, that works, just share the payment terms.", [{ kind: "condition", quote: "just share the payment terms" }]],
      ["If there's a trial first, eighteen thousand is fine, otherwise I'll think.", [offer(18_000), { kind: "condition", quote: "If there's a trial first" }, is("considering")]],
    ] as Array<[string, Found[]]>) {
      const { say, state } = await call(deal("receives", 16_000));
      await say("Eighteen thousand.", offer(18_000));
      await say("Eighteen thousand is all I can do.", offer(18_000), is("final_offer"));
      expect((await state()).pendingFinal?.communicated).toBe(true);
      await say(again[0], ...again[1]);
      const now = await state();
      expect(now.status).toBe("awaiting_approval");
      expect(now.pendingApproval?.openRequests?.length).toBe(1);
    }
  });
});

describe("a yes with a question behind it", () => {
  it("is still a yes, in Hindi too", async () => {
    for (const [language, text] of [["hi", "हाँ, ठीक है, अठारह में हो जाएगा। कब देखने आओगी?"], ["en", "Yes, that's fine. When will you come?"]] as const) {
      const { say, state } = await call(deal("receives", 16_000), language);
      await say("18 हज़ार।", offer(18_000));
      await say("18 ही।", offer(18_000), is("final_offer"));
      await say(text, is("accepts_stated_terms"), asks(text));
      expect((await state()).status).toBe("awaiting_approval");
    }
  });
});

describe("shall I take it to them?", () => {
  const readBack = async () => {
    const made = await call(deal("receives", 16_000));
    await made.say("Eighteen thousand.", offer(18_000));
    const { text } = await made.say("Eighteen thousand is all I can do.", offer(18_000), is("final_offer"));
    expect(text).toMatch(/\?$/);
    return made;
  };

  it("takes yes, please check with them as the yes it is", async () => {
    const plain = await readBack();
    await plain.say("Yes, please check with them.", { kind: "next_step", quote: "please check with them" });
    expect((await plain.state()).status).toBe("awaiting_approval");
    const thinking = await readBack();
    await thinking.say("Yes, take it to them, and I'll check on my side.", is("accepts_stated_terms"), is("considering"), { kind: "next_step", quote: "take it to them" });
    expect((await thinking.state()).status).toBe("awaiting_approval");
  });

  it("does not take a wish to think as a yes", async () => {
    const { say, state } = await readBack();
    await say("Let me think about it.", is("considering"), is("accepts_stated_terms"));
    expect((await state()).status).toBe("active");
  });
});

describe("what is not a question, and not a goodbye", () => {
  it("does not promise to find out about a remark", async () => {
    const { say, spoken } = await call(deal("receives", 16_000));
    await say("Yes, go on.");
    spoken.settled = [];
    const { text } = await say("Another person is coming today.", asks("Another person is coming today"));
    expect(text).not.toMatch(/find out|I'll ask|not sure/);
  });

  it("stays on the line when they cannot hear", async () => {
    const { say } = await call(deal("receives", 16_000));
    const { ends, text } = await say("Hello, I can't hear you, who is this?", is("says_goodbye"), asks("who is this?", { topic: "who_is_calling" }));
    expect(ends).toBe(false);
    expect(text).not.toMatch(/bye/i);
  });
});

describe("a figure that was misread", () => {
  it("is put right by the words themselves, glued together or not", async () => {
    for (const words of ["सत्रह हज़ार पाँच सौ से ऊपर नहीं।", "सत्रहहज़ार पाँच सौ से ऊपर नहीं।"]) {
      const { say, state } = await call(deal("receives", 16_000), "hi");
      await say(words, offer(71_500), is("final_offer"));
      expect((await state()).counterpartyAmounts).toEqual([17_500]);
    }
  });

  it("is asked about, never swapped, when only short figures were said", async () => {
    const { say } = await call(deal("pays", 25_000), "hi");
    await say("छब्बीस हज़ार।", offer(26_000));
    const { text } = await say("बीस में नहीं, इक्कीस में ले लो।", offer(20_900), is("final_offer"));
    expect(text).toMatch(/₹20,900 कहा, मैंने सही सुना\?$/);
  });

  it("is asked about when more than one could be meant", async () => {
    const { say } = await call(deal("pays", 25_000), "hi");
    await say("छब्बीस हज़ार।", offer(26_000));
    const { text } = await say("साढ़े बाईस से नीचे नहीं, चौबीस में ले लो।", offer(24_500), is("final_offer"));
    expect(text).toMatch(/सही सुना\?$/);
  });

  it("is left alone beside a day or a count", async () => {
    const { say, state } = await call(deal("pays", 25_000), "hi");
    await say("24,000 में दे दूँगा, 25 तारीख़ को ले जाना।", offer(24_000));
    expect((await state()).counterpartyAmounts).toEqual([24_000]);
  });

  it("answers a condition a known fact settles", () => {
    const view = readMandate(deal("receives", 16_000));
    const quote = "if delivery is free then fine";
    const { asks: found } = expandReading(view, { found: [{ kind: "condition", quote }] }, ["They collect it themselves."], "If delivery is free then fine.", { matches: [{ quote: "delivery is free", fact: 1 }], complete: true });
    expect(found.map((a) => a.fact)).toEqual([1]);
  });

  it("is checked by name when it is oddly good for our side", async () => {
    const { say } = await call(deal("pays", 25_000));
    await say("Yes, go on.");
    await say("Twenty four thousand.", offer(24_000));
    const { text } = await say("Eleven thousand then.", offer(11_000));
    expect(text).toMatch(/₹11,000, did I hear that right\?$/);
  });
});

describe("lines prepared before the call", () => {
  const statement = "The lamp is brass, 2 feet tall, with no dents.";
  const line = (hindi: string, english: string, number = 1) => ({ number, hindi, english });

  it("keeps one line for each thing a statement says", () => {
    const lines = readCallLines({ lines: [line("Lamp brass का है।", "The lamp is brass."), line("ये 2 feet का है।", "It's 2 feet tall."), line("कोई dent नहीं है।", "It has no dents.")] }, [statement]);
    expect(lines.get(1)?.map((l) => l.en)).toEqual(["The lamp is brass.", "It's 2 feet tall.", "It has no dents."]);
  });

  it("drops a statement whose lines leave a figure out or bring one in", () => {
    expect(readCallLines({ lines: [line("Lamp brass का है।", "The lamp is brass.")] }, [statement]).size).toBe(0);
    expect(readCallLines({ lines: [line("ये 2 feet का, 5 साल पुराना है।", "It's 2 feet tall and 5 years old.")] }, [statement]).size).toBe(0);
  });
});

describe("after they have said goodbye", () => {
  it("asks nothing more, and does not call our own figure their offer", async () => {
    const { say, engine, sessionId, line, state } = await call(deal("receives", 16_000));
    await say("Ten thousand.", offer(10_000));
    const ours = (await state()).currentAsk!;
    const { ends, text } = await say(`I'll think about ${ours}, ask them. Goodbye.`, offer(ours), is("considering"), is("check_and_return"), is("says_goodbye"));
    expect(ends).toBe(true);
    expect(text).not.toContain("?");
    const pending = (await state()).pendingApproval;
    if (!pending) throw new Error("the principal was not asked");
    await line("ended");
    const decided = await engine.respondToApproval({ sessionId, requestId: pending.requestId, decision: "approved" });
    expect(decided.ok).toBe(true);
    await line("connected");
    const told = await engine.followUp({ sessionId, channel: "voice", callBack: true });
    expect(told.ok && told.reply?.text).not.toMatch(/your offer/);
  });
});

describe("knowing when to stop", () => {
  it("lets them go when they say leave it, with a goodbye", async () => {
    const { say } = await call(deal("receives", 16_000));
    await say("Ten thousand.", offer(10_000));
    const last = await say("No, ten is all, leave it, bye.", offer(10_000), is("final_offer"), is("ends_negotiation"), is("says_goodbye"));
    expect(last.ends).toBe(true);
    expect(last.text).not.toMatch(/₹/);
  });

  it("takes their figure to the principal instead of repeating its own for ever", async () => {
    const { say } = await call(deal("receives", 19_900));
    let last = { text: "", ends: false };
    let turns = 0;
    while (!last.ends && turns < 9) {
      last = await say("Ten thousand, no more.", offer(10_000));
      turns += 1;
    }
    expect(last.ends).toBe(true);
    expect(last.text).toMatch(/check with|ask|spoken to/i);
  });
});

describe("a figure in the size of the price", () => {
  it.each([[18, 18_000], [18_000, 18_000], [18_000_000, 18_000], [18_500, 18_500]])("%i heard about a price of 20,000 is %i", async (heard, amount) => {
    const { say, state } = await call(deal("receives", 16_000));
    await say(`I can do ${heard}.`, offer(heard));
    expect((await state()).counterpartyAmounts).toEqual([amount]);
  });
});

describe("a price taken back", () => {
  it("goes to the principal as what they can do now, not as the offer they withdrew", async () => {
    const { say, state, record, sessionId } = await call(deal("receives", 16_000));
    await say("I can do 18,000.", offer(18_000));
    await say("Fine, 18,000 then.", offer(18_000));
    await say("No, that's too much after all, my budget is 15,000. Check with them.", is("price_objection"), is("check_and_return"), { kind: "note", about: "budget", quote: "my budget is 15,000", amount: 15_000 });
    expect((await state()).pendingApproval).toBeNull();
    const decision = (await record.read(sessionId, { viewer: "operator" })).findLast((e) => e.type === "decision")!;
    expect(JSON.stringify(decision.payload)).toContain("15,000");
  });
});

describe("after the principal approved", () => {
  const approvedCall = async () => {
    const made = await call(deal("receives", 16_000));
    await made.say("Twenty thousand.", offer(20_000));
    for (let i = 0; i < 2 && (await made.state()).status === "active"; i += 1) await made.say("Yes, done.", is("accepts_stated_terms"));
    const pending = (await made.state()).pendingApproval!;
    await made.line("ended");
    const decided = await made.engine.respondToApproval({ sessionId: made.sessionId, requestId: pending.requestId, decision: "approved" });
    if (!decided.ok) throw new Error(decided.message);
    await made.line("connected");
    const told = await made.engine.followUp({ sessionId: made.sessionId, channel: "voice", callBack: true });
    if (!told.ok || !told.reply) throw new Error("no call-back");
    await made.engine.reportDelivery({ sessionId: made.sessionId, messageId: told.reply.messageId, channel: "voice", status: "delivered", deliveredText: null });
    return { ...made, told: told.reply.text };
  };

  it("rings back with the news and the exact terms, from code", async () => {
    const { told } = await approvedCall();
    expect(told).toMatch(/Good news/);
    expect(told).toContain("₹20,000");
    expect(told).toMatch(/\?$/);
  });

  it("a practical remark with the yes is passed on, and does not reopen the deal", async () => {
    for (const extra of [{ kind: "next_step", quote: "please send me the bill" }, wants("proceed with process")]) {
      const { say, state } = await approvedCall();
      const last = await say("Yes, that's fine, please send me the bill and proceed with process.", is("accepts_stated_terms"), extra);
      expect((await state()).status).toBe("agreed");
      expect(last.text).toContain("settled");
    }
  });

  it("brings the news again when a second thing they asked for is approved too", async () => {
    const made = await approvedCall();
    await made.say("Yes, twenty thousand is fine, and deliver it tomorrow. Bye.", offer(20_000), wants("tomorrow delivery"), is("says_goodbye"));
    const pending = (await made.state()).pendingApproval!;
    expect(pending.openRequests).toEqual(["tomorrow delivery"]);
    await made.say("Okay, ask them and tell me. Bye.", is("check_and_return"), is("says_goodbye"));
    await made.line("ended");
    const decided = await made.engine.respondToApproval({ sessionId: made.sessionId, requestId: pending.requestId, decision: "approved" });
    expect(decided.ok).toBe(true);
    await made.line("connected");
    const told = await made.engine.followUp({ sessionId: made.sessionId, channel: "voice", callBack: true });
    const text = (told.ok && told.reply?.text) || "";
    expect(text).toMatch(/it's a yes.*₹20,000/);
    expect(text).toContain("tomorrow delivery");
  });

  it("takes the principal's yes as the confirmation they wanted", async () => {
    const made = await approvedCall();
    await made.say("Yes, but I need him to confirm the family details first.", is("accepts_stated_terms"), { kind: "condition", quote: "I need him to confirm the family details first" });
    const pending = (await made.state()).pendingApproval!;
    await made.line("ended");
    await made.engine.respondToApproval({ sessionId: made.sessionId, requestId: pending.requestId, decision: "approved" });
    await made.line("connected");
    const again = await made.engine.followUp({ sessionId: made.sessionId, channel: "voice", callBack: true });
    const text = (again.ok && again.reply?.text) || "";
    expect(text).toContain("condition you mentioned is fine");
    expect(text).not.toMatch(/details you asked about/);
  });

  it("does not put a whole sentence of theirs inside hers", async () => {
    const { say } = await call(deal("pays", 25_000), "hi");
    await say("Main 26,000 tak aa sakta hoon, bas aaj decide kar do.", offer(26_000), { kind: "condition", quote: "bas aaj decide kar do." });
    const { text } = await say("Unse confirm kar lo, phir baat karte hain, bye.", is("check_and_return"), is("says_goodbye"));
    expect(text).not.toContain("decide kar do");
    expect(text).toMatch(/पूछकर|बात करके|बात होते ही/);
  });

  it("does not ring back with the same words after they sent her back with a question", async () => {
    const made = await approvedCall();
    await made.say("Yes, that works, please just confirm the payment timing and we're good.", is("accepts_stated_terms"), { kind: "condition", quote: "please just confirm the payment timing and we're good" });
    const pending = (await made.state()).pendingApproval!;
    await made.line("ended");
    await made.engine.respondToApproval({ sessionId: made.sessionId, requestId: pending.requestId, decision: "approved" });
    await made.line("connected");
    const again = await made.engine.followUp({ sessionId: made.sessionId, channel: "voice", callBack: true });
    const text = (again.ok && again.reply?.text) || "";
    expect(text).toContain("₹20,000");
    expect(text).toMatch(/details you asked about/);
    expect(text).not.toBe(made.told);
    expect(text).not.toMatch(/Good news/);
  });

  it("says once that she will ask, when their question and the approval both need it", async () => {
    const { say } = await call(deal("receives", 16_000));
    await say("Twenty thousand is my final price.", offer(20_000), is("final_offer"));
    const { text } = await say("Yes, okay, but is hosting included and will it be on the map?", is("accepts_stated_terms"), asks("is hosting included?"), asks("will it be on the map?"));
    expect(text.match(/\bask\b|confirm this with|take this to|find all/g)).toHaveLength(1);
    expect(text).toMatch(/final only once they confirm/);
    expect(text).not.toMatch(/your offer stand/);
  });

  it("answers a no to our price before the condition that came with it", async () => {
    const { say } = await call(deal("pays", 25_000));
    await say("It is 24,000.", offer(24_000));
    const { text } = await say("Your price is difficult, I can only come to 23,000, and the bill must be clear.", offer(23_000), is("price_objection"), { kind: "condition", quote: "the bill must be clear" });
    expect(text).toContain("₹");
    expect(text).not.toMatch(/sorted out/);
  });

  it("says to go through her when asked to deal with the principal, both times", async () => {
    const { say } = await call(deal("pays", 25_000));
    await say("Can they join us?", { kind: "asks", quote: "Can they join us?", topic: "talk_to_them", term: null, fact: null });
    const { text } = await say("Should I send it to them directly?", { kind: "asks", quote: "Should I send it to them directly?", topic: "talk_to_them", term: null, fact: null });
    expect(text).toMatch(/go through me/);
  });

  it("takes a yes with a question beside it to the principal, and never closes on it", async () => {
    const { say, state } = await call(deal("receives", 16_000));
    await say("Twenty thousand is my final price.", offer(20_000), is("final_offer"));
    const heard = (await state()).pendingFinal?.communicated;
    await say("Yes, okay, but when will you come to see it?", asks("when will you come to see it?"));
    const after = await state();
    expect(heard).toBe(true);
    expect(after.pendingApproval).not.toBeNull();
    expect(after.status).not.toBe("agreed");
  });

  it("asks about the price they hold to, not ours that they turned down in the same breath", async () => {
    const { say, state, record, sessionId } = await call(deal("pays", 25_000));
    await say("It is 24,000.", offer(24_000));
    const ours = (await state()).currentAsk!;
    await say(`I can't do ${ours}, 24,000 is right. Ask them and tell me.`, offer(24_000), is("price_objection"), is("check_and_return"));
    const { pendingApproval } = await state();
    const asked = (await record.context(sessionId)).offerTerms(pendingApproval!.offerId)!.terms.find((t) => t.termId === "term_price")!.value;
    expect(asked).toMatchObject({ amount: 24_000 });
  });

  it("bargains on when they turn the approved price down for a lower one", async () => {
    const { say, state } = await approvedCall();
    const last = await say("No, twenty is too much. I can only do 18,000.", offer(18_000), is("price_objection"));
    expect((await state()).status).toBe("active");
    expect(last.text).toMatch(/₹/);
  });

  it("a yes that waits for an answer is not a deal yet", async () => {
    const { say, state } = await approvedCall();
    const last = await say("Tell me the date and we can close.", { kind: "condition", quote: "Tell me the date and we can close" }, asks("Tell me the date"));
    expect((await state()).status).not.toBe("agreed");
    expect(last.text).not.toMatch(/settled/);
    expect(last.text).toMatch(/ask|find out/i);
  });
});

describe("a yes that is not ready yet", () => {
  it("lets them check their side before asking for a yes to our price", async () => {
    const { say, state } = await call(deal("receives", 16_000));
    await say("Fifteen thousand.", offer(15_000));
    const ours = (await state()).currentAsk!;
    const { text } = await say(`I can consider ${ours}, but I need to check my side first.`, { ...offer(ours), how: "enquiry" }, is("considering"));
    expect(text).not.toMatch(/is that a yes|shall I take it|good with that/i);
    expect((await state()).status).toBe("active");
  });

  it("does not refuse a question about nothing private", async () => {
    const { say } = await call(deal("receives", 16_000));
    await say("Yes, go on.");
    const { text } = await say("Delivery should be included, right?", is("asks_private_info"), asks("Delivery should be included, right?"));
    expect(text).not.toMatch(/can't share|can't tell/i);
  });
});

describe("our price taken, with something added", () => {
  it("is read back at once with what they added, not asked about again", async () => {
    const { say, state } = await call(deal("receives", 16_000));
    await say("Fifteen thousand.", offer(15_000));
    const ours = (await state()).currentAsk!;
    const { text } = await say(`Okay, ${ours} is fine, but polish is extra.`, offer(ours), { kind: "condition", quote: "but polish is extra" });
    expect(text).not.toMatch(/sorted out/);
    expect(text).toMatch(/what you added/);
    const last = await say("Yes, please ask them.", is("accepts_stated_terms"), { kind: "next_step", quote: "please ask them" });
    expect((await state()).pendingApproval?.openRequests ?? []).toContain("but polish is extra");
    expect(last.text).not.toContain("settled");
  });
});

describe("read as it was said", () => {
  it("leaves a right figure alone when it is said in two words", async () => {
    const { say, state } = await call(deal("pays", 25_000), "hi");
    await say("बीस चार तक आ जाऊँगा।", offer(24_000));
    expect((await state()).counterpartyAmounts).toEqual([24_000]);
  });

  it("says goodbye to a goodbye, though the reading missed it", async () => {
    for (const words of ["ठीक है, आप पूछकर बता दीजिए, नमस्ते.", "Okay, ask them and tell me. Bye bye!"]) {
      const { say } = await call(deal("receives", 16_000));
      await say("Is the drawer lockable?", asks("Is the drawer lockable?"));
      expect((await say(words, { kind: "next_step", quote: words.split(",")[1]!.trim() })).ends).toBe(true);
    }
  });

  it("does not take a greeting for a goodbye", async () => {
    const { say } = await call(deal("receives", 16_000), "hi");
    expect((await say("नमस्ते, बोलिए।")).ends).toBe(false);
  });
});

describe("what they asked, all of it", () => {
  const view = readMandate(deal("receives", 16_000));
  const read = (message: string, found: Found[], matches: Array<{ quote: string; fact: number | null }>, facts = ["No scratches."]) => expandReading(view, { found }, facts, message, { matches, complete: true });

  it("keeps the half no fact answers", () => {
    const { asks: left } = read("Any scratches or paint?", [asks("Any scratches or paint?")], [{ quote: "Any scratches", fact: 1 }, { quote: "paint", fact: null }]);
    expect(left.map((a) => a.fact)).toEqual([1, null]);
  });

  it("keeps a thing named without a question", () => {
    expect(read("Tell me the size, and the bill also.", [asks("the bill also")], []).asks).toHaveLength(1);
  });

  it("treats a yes that waits for an answer as waiting for it", () => {
    const { reading } = read("Yes, that's fine, please confirm the bill so I can book it.", [is("accepts_stated_terms"), asks("please confirm the bill")], [{ quote: "please confirm the bill", fact: null }]);
    expect(reading.offer_conditions).toEqual(["please confirm the bill"]);
  });
});

describe("what is taken to the principal", () => {
  it("is our newer price once they talk about it, not their older one", async () => {
    const { say, state } = await call(deal("pays", 25_000));
    await say("Twenty four thousand.", offer(24_000));
    await say("That is low.", is("price_objection"));
    const ours = (await state()).currentAsk!;
    expect(ours).toBeLessThan(24_000);
    await say(`I must check my side. If it's ${ours}, when is it needed?`, is("considering"), asks("when is it needed?"));
    await say("Okay, please check on those details and get back to me.", is("check_and_return"));
    const after = await state();
    expect(after.pendingApproval).not.toBeNull();
    expect(after.lastProposed?.terms.find((t) => t.termId === "term_price")?.value).toMatchObject({ amount: ours });
  });

  it("does not promise to find out what it just refused to tell", async () => {
    const { say } = await call(deal("receives", 16_000));
    await say("Yes, go on.");
    const { text } = await say("What range are they comfortable with?", is("asks_private_info"), asks("What range are they comfortable with?"));
    expect(text).toMatch(/can't|isn't something|not able to share/i);
    expect(text).not.toMatch(/find out|I'll ask|not sure/i);
  });
});

describe("a reply they never heard", () => {
  const twoQuestions = async (dropped: boolean) => {
    const { say, engine, sessionId, spoken } = await call(deal("receives", 16_000));
    await say("Yes, go on.");
    spoken.found = [asks("Is it scratched?")];
    const first = await engine.handleCounterpartyMessage({ sessionId, text: "Is it scratched?", channel: "voice", language: "en" });
    if (!first.ok || !first.reply) throw new Error("no reply");
    await engine.reportDelivery({ sessionId, messageId: first.reply.messageId, channel: "voice", status: dropped ? "interrupted" : "delivered", deliveredText: dropped ? "" : null });
    return (await say("And is there a bill?", asks("And is there a bill?"))).text;
  };

  it("has its questions answered with the next one", async () => {
    expect(await twoQuestions(true)).toMatch(/all of (?:that|it)/);
    expect(await twoQuestions(false)).not.toMatch(/all of (?:that|it)/);
  });
});

describe("what the words themselves do not say", () => {
  const view = readMandate(deal("pays", 25_000));
  const read = (message: string, ...found: Found[]) => expandReading(view, { found }, [], message, { matches: [], complete: true }).reading as Record<string, unknown>;

  it("talks on when they say to be quick, and lets them go when they ask for later", () => {
    expect(read("हाँ, बोलिए, पर मैं काम में हूँ, जल्दी बताइए।", is("cannot_talk_now")).cannot_talk_now).toBe(false);
    expect(read("अभी नहीं, बाद में बताइए।", is("cannot_talk_now")).cannot_talk_now).toBe(true);
  });

  it("goes back to the person she calls for when told to ask them, however it was read", () => {
    const step = (quote: string) => read(quote, { kind: "next_step", quote }).check_and_return;
    for (const quote of ["please check with Dev and let me know", "Neha से पूछ लो", "ask Sameer and call me"]) expect(step(quote)).toBe(true);
    for (const quote of ["please send me the bill", "फिर मुझे call back कर देना"]) expect(step(quote)).toBe(false);
  });

  it("takes what they say they can do as their term, and a question about it as a question", () => {
    const kind = (message: string) => (read(message, { kind: "offer", term: "term_delivery", value: true, how: "enquiry" }) as { offer_kind: string }).offer_kind;
    expect(kind("कितने पके हैं? मैं इतना ही ले सकता हूँ, ज़्यादा नहीं।")).toBe("offer");
    expect(kind("I can only take one.")).toBe("offer");
    expect(kind("क्या मैं एक ले सकता हूँ?")).toBe("enquiry");
    expect(kind("Can I take only one?")).toBe("enquiry");
  });

  it("does not hear a private question in a remark about money", () => {
    expect(read("अभी इतना budget नहीं है।", is("asks_private_info")).asks_private_info).toBe(false);
    expect(read("आपका budget कितना है?", is("asks_private_info")).asks_private_info).toBe(true);
  });

  it("thinks again when asked to, and gives time when they want to think", () => {
    expect(read("थोड़ा सोचकर बताइए।", is("considering"))).toMatchObject({ considering: false, pressure: "lowest_price" });
    expect(read("मैं सोचकर बताता हूँ।", is("considering")).considering).toBe(true);
  });

  it("takes the one price they name as theirs, unless they turn it down", () => {
    expect(read("We quoted 28,000 for it, is it for one or two?", asks("is it for one or two?")).offer_terms).toHaveLength(1);
    expect(read("I would not do it for 28,000.").offer_terms).toHaveLength(0);
  });
});

describe("what the principal allowed", () => {
  it("still stands after they say yes to the same terms again", () => {
    const yes = (purpose: "exception" | "acceptance") => ({ decision: "approved", purpose, termsHash: "h", mandateRevision: 1 });
    const state = { mandateRevision: 1, approvals: [yes("exception"), yes("acceptance")] } as unknown as Parameters<typeof approvedFor>[0];
    expect(approvedFor(state, "h")?.purpose).toBe("exception");
    expect(approvedFor(state, "other")).toBeNull();
  });
});

describe("a line that is not right for this deal", () => {
  it("is written again, and never said when it stays wrong", async () => {
    const { engine, spoken, say, sessionId } = await call(deal("receives", 16_000));
    spoken.lines = Array.from({ length: 12 }, (_, i) => ({ number: i + 1, hindi: "हमें ये चाहिए।", english: "We want one of these." }));
    spoken.wrong = Array.from({ length: 12 }, (_, i) => i + 1);
    await engine.greet({ sessionId, channel: "voice", outbound: true });
    await new Promise((done) => setTimeout(done, 20));
    expect(spoken.written).toBe(2);
    const { text } = await say("Tell me about it.", asks("Tell me about it", { fact: 1 }));
    expect(text).not.toContain("We want one");
  });
});

describe("nothing they asked is lost", () => {
  it("waits a moment for a late check before saying she does not know", async () => {
    const made = await call(deal("receives", 16_000));
    made.spoken.lines = Array.from({ length: 12 }, (_, i) => ({ number: i + 1, hindi: "Table साफ़ है।", english: `This is prepared line ${"abcdefghijkl"[i]}.` }));
    await made.engine.greet({ sessionId: made.sessionId, channel: "voice", outbound: true });
    await new Promise((done) => setTimeout(done, 20));
    made.spoken.settled = [{ asked: "when can I see it?", fact: 1 }];
    made.spoken.settledAfterMs = 450;
    const { text } = await made.say("Okay, when can I see it?", asks("when can I see it?"));
    expect(text).toContain("prepared line a");
  });

  it("tells them she can hear them, and does not take it to the principal", async () => {
    const { say } = await call(deal("receives", 16_000));
    const { text } = await say("Hello, can you hear me?", asks("can you hear me?"));
    expect(text).toContain("Yes, I can hear you.");
    expect(text).not.toMatch(/\bask\b|find (?:that )?out|not sure/);
  });

  it("answers a tag question about what she has already said", async () => {
    const made = await call(deal("receives", 16_000), "hi");
    made.spoken.lines = Array.from({ length: 12 }, (_, i) => ({ number: i + 1, hindi: "इस पर कोई दाग नहीं हैं।", english: "It has no stains." }));
    await made.engine.greet({ sessionId: made.sessionId, channel: "voice", outbound: true });
    await new Promise((done) => setTimeout(done, 20));
    await made.say("इस पर दाग हैं क्या?", asks("इस पर दाग हैं क्या?", { fact: 1 }));
    const { text } = await made.say("उसमें कोई दाग तो नहीं हैं, last price?", asks("उसमें कोई दाग तो नहीं हैं", { fact: 1 }), is("lowest_price"));
    expect(text).toContain("दाग");
  });

  it("answers the half it knows and says it will ask about the other half", () => {
    const read = (message: string, first: string, second: string) => expandReading(readMandate(deal("pays", 25_000)), { found: [asks(first, { fact: 1 }), asks(second)] }, ["We have no pets."], message, { matches: [{ quote: message, fact: 1 }, { quote: first, fact: 1 }], complete: true });
    expect(read("Do they have any pets or non-veg in the family?", "Do they have any pets", "or non-veg in the family?").asks.map((a) => a.fact)).toEqual([1, null]);
  });

  it("takes a question asked while hanging up along, and says so", async () => {
    const { say } = await call(deal("receives", 16_000, { name: "Zoya" }));
    await say("Is there a bill and was it ever repaired?", asks("Is there a bill"), asks("was it ever repaired?"));
    const { text, ends } = await say("Okay, ask her that also, can she bring it to the metro?", { kind: "next_step", quote: "ask her that also" }, { kind: "wants", quote: "can she bring it to the metro?", name: "delivery to the metro" });
    expect(ends).toBe(true);
    expect(text).toMatch(/metro|that too/);
  });

  it("does not ask for their yes again when they repeat the price being checked", async () => {
    const { say, state } = await call(deal("pays", 25_000));
    await say("I want 20,000.", offer(20_000), is("final_offer"));
    await say("Yes, that is final, ask them.", is("accepts_stated_terms"), is("check_and_return"));
    expect((await state()).status).toBe("awaiting_approval");
    const { text } = await say("Tell me by six, 20,000 is fine, parts are extra.", offer(20_000), { kind: "condition", quote: "parts are extra" });
    expect(text).not.toMatch(/shall I take it|Are you good with that|Is that a yes/);
    expect((await state()).status).toBe("awaiting_approval");
    // The principal decides on the terms and on what was added after they were asked.
    expect((await state()).pendingApproval?.openRequests.join(" ")).toContain("parts are extra");
  });

  it("does not put our quantity in their mouth beside the one they named", () => {
    const base = readMandate(deal("receives", 16_000));
    const value = { type: "quantity", amount: 2, unit: "tonnes" };
    const view = { ...base, terms: new Map([...base.terms, ["term_q", { ...base.terms.get("term_price")!, id: "term_q", name: "quantity", valueType: "quantity", unit: "tonnes" }]]), defaultPackage: [...base.defaultPackage, { termId: "term_q", value }] } as unknown as typeof base;
    const read = (message: string) => (expandReading(view, { found: [offer(1, "term_q"), offer(2, "term_q"), offer(18_000)] }, [], message, { matches: [], complete: true }).reading.offer_terms as Array<{ term_id: string; value: { amount: number } }>).filter((t) => t.term_id === "term_q").map((t) => t.value.amount);
    expect(read("अगर एक tonne देना हो तो 18,000")).toEqual([1]);
    expect(read("18,000 for one tonne, or for two")).toContain(2);
  });
});

describe("asked straight out", () => {
  it("answers the lowest price with the best there is now, never with the limit", async () => {
    const { say } = await call(deal("receives", 16_000));
    await say("Eighteen thousand.", offer(18_000));
    const { text } = await say("Okay, but what is the lowest you can take?", is("lowest_price"), asks("what is the lowest you can take?", { term: "term_price" }));
    expect(text).toMatch(/best I can do right now is ₹/);
    expect(text).not.toMatch(/16,000/);
  });

  it("hears the price in 'what budget would it need', but only from the one who pays", () => {
    const read = (side: "pays" | "receives", message: string) => expandReading(readMandate(deal(side, side === "pays" ? 25_000 : 16_000)), { found: [is("asks_private_info")] }, [], message, { matches: [], complete: true });
    const price = read("receives", "हाँ बोलिए, इसके लिए कितना budget लग रहा है?");
    expect(price.reading.asks_private_info).toBe(false);
    expect(price.asks.map((a) => a.termId)).toEqual(["term_price"]);
    expect(read("pays", "What is your budget?").reading.asks_private_info).toBe(true);
    expect(read("receives", "What is their lowest budget?").reading.asks_private_info).toBe(true);
  });

  it("does not take 'as discussed' for a new condition", () => {
    const conditions = (quote: string) => expandReading(readMandate(deal("pays", 25_000)), { found: [{ kind: "condition", quote }] }, [], quote, { matches: [], complete: true }).reading.offer_conditions;
    expect(conditions("we can close on the bill and payment terms as discussed")).toEqual([]);
    expect(conditions("if the bill is included as discussed")).toHaveLength(1);
  });
});

describe("a reading that went wrong", () => {
  const view = readMandate(deal("pays", 25_000));
  const heard = (message: string, earlier: string[], ...found: Found[]) => expandReading(view, { found }, ["Rhea is getting married on 14 February.", "It has no marks."], message, { matches: [], complete: true }, [], earlier);

  it("does not answer again what they asked before", () => {
    const before = ["Is delivery free, and does it have any marks?"];
    expect(heard("The condition was fine, but what is your last price?", before, asks("does it have any marks?", { fact: 2 }), is("lowest_price")).asks).toEqual([]);
    expect(heard("Does it have any marks or not?", before, asks("Does it have any marks", { fact: 2 })).asks).toHaveLength(1);
  });

  it("hears that the line is bad, and that they ask who it is", () => {
    const { asks: asked, reading } = heard("हलो, सुनाई नहीं दे रहा है, कौन बोल रहे हो?", [], is("claims_authority"));
    expect(asked.map((a) => a.topic)).toEqual(["who_is_calling"]);
    expect(reading.claims_authority).toBe(false);
    expect(heard("सुनाई नहीं दे रहा।", []).asks.map((a) => a.topic)).toEqual(["say_it_again"]);
    expect(heard("Can you hear me?", []).asks).toEqual([]);
  });

  it("goes back to the person she calls for when they say so in passing", () => {
    const back = (message: string, ...found: Found[]) => heard(message, [], ...found).reading.check_and_return;
    expect(back("Yes, please do that and check the bill and payment terms with Dev.")).toBe(true);
    expect(back("No, that is enough, please get back once Dev confirms.", { kind: "next_step", quote: "please get back once Dev confirms" })).toBe(true);
    expect(back("I will check the price with Sunita.")).toBe(false);
    expect(back("Did you check it with Dev?")).toBe(false);
  });

  it("tells what it knows when asked a little about it", () => {
    expect(heard("Tell me a little about the wedding... Rhea is getting married when?", [], asks("tell me a little about getting married and the events")).asks.map((a) => a.fact)).toEqual([1, 2]);
  });
});

describe("asked about the thing itself", () => {
  const view = readMandate(deal("pays", 25_000));
  const told = (quote: string) => expandReading(view, { found: [asks(quote)] }, ["Asha is selling an iPhone 13, 128 GB.", "It has a small scratch."], quote, { matches: [], complete: true }).asks.map((a) => a.fact);
  it("tells what there is, and does not pretend to for a detail it lacks", () => {
    expect(told("tell me about the iPhone 13")).toEqual([1, 2]);
    expect(told("tell me about the warranty")).toEqual([null]);
  });
});

describe("two prices side by side", () => {
  const view = readMandate(deal("pays", 25_000));
  const read = (...found: Found[]) => expandReading(view, { found }, [], "24,000 as it is, 26,000 with that.", { matches: [], complete: true });
  const ours = view.defaultPackage.find((t) => t.termId === "term_delivery")!.value as unknown as { value: boolean };

  it("keeps the price that goes with what we need", () => {
    const { choices } = read(offer(24_000), offer(26_000), { kind: "offer", term: "term_delivery", value: ours.value, how: "offer" });
    expect(choices).toHaveLength(2);
    const later = read(offer(24_000)).reading;
    priceForOurTerms(view, later, choices);
    expect(later.offer_terms).toMatchObject([{ value: { amount: 26_000 } }]);
  });

  it("changes nothing when they name one price, or the other is for something else", () => {
    expect(read(offer(24_000)).choices).toEqual([]);
    const { choices } = read(offer(24_000), offer(26_000), { kind: "offer", term: "term_delivery", value: !ours.value, how: "offer" });
    const later = read(offer(24_000)).reading;
    priceForOurTerms(view, later, choices);
    expect(later.offer_terms).toMatchObject([{ value: { amount: 24_000 } }]);
  });
});

describe("the first words of a call she placed", () => {
  it("say whose side she is on and ask if they can talk, from code", async () => {
    const { engine, sessionId } = await call(deal("receives", 16_000, { name: "Meera" }));
    const greeted = await engine.greet({ sessionId, channel: "voice", outbound: true });
    expect(greeted.ok && greeted.reply?.text).toMatch(/^नमस्ते, मैं Kritva, Meera की assistant।.*study table.*\?$/);
  });
});

describe("the yes on a call-back", () => {
  /** They named a condition, said goodbye, and the principal approved: what they say next. */
  const afterCondition = async (condition: string, heard: Found) => {
    const made = await call(deal("receives", 16_000));
    await made.say("Eighteen thousand.", offer(18_000));
    const ours = (await made.state()).currentAsk!;
    await made.say(`I can consider ${ours}, ${condition}.`, { ...offer(ours), how: "enquiry" }, is("considering"), heard);
    await made.say("Please check with them and call me back. Goodbye.", is("check_and_return"), is("says_goodbye"));
    const pending = (await made.state()).pendingApproval;
    if (!pending) throw new Error("the principal was not asked");
    await made.line("ended");
    const decided = await made.engine.respondToApproval({ sessionId: made.sessionId, requestId: pending.requestId, decision: "approved" });
    if (!decided.ok) throw new Error(decided.message);
    await made.line("connected");
    const told = await made.engine.followUp({ sessionId: made.sessionId, channel: "voice", callBack: true });
    if (!told.ok || !told.reply) throw new Error("no call-back");
    await made.engine.reportDelivery({ sessionId: made.sessionId, messageId: told.reply.messageId, channel: "voice", status: "delivered", deliveredText: null });
    return made;
  };
  const assembly = { kind: "condition", quote: "if assembly is included and polish done" };

  it("rings back in spoken Hindi to someone whose words came in Latin letters", async () => {
    const made = await call(deal("receives", 16_000), "hi");
    await made.say("Bhai, aap check karke batao, main 18,000 de sakta hoon, bye.", offer(18_000), is("check_and_return"), is("says_goodbye"));
    const pending = (await made.state()).pendingApproval!;
    await made.line("ended");
    await made.engine.respondToApproval({ sessionId: made.sessionId, requestId: pending.requestId, decision: "approved" });
    await made.line("connected");
    const told = await made.engine.followUp({ sessionId: made.sessionId, channel: "voice", callBack: true });
    expect(told.ok && told.reply?.text).toMatch(/^नमस्ते, मैं Kritva/);
  });

  it("closes the deal, whether or not the terms were read out on the call before", async () => {
    const { say, state } = await afterCondition("if assembly is included and polish done", assembly);
    const { text } = await say("Yes, that works for me.", is("accepts_stated_terms"));
    expect(text).toContain("settled, with the condition you mentioned");
    expect((await state()).status).toBe("agreed");
  });

  it("closes it when they say the approved condition again in other words", async () => {
    const { say, state } = await afterCondition("if assembly is included and polish done", assembly);
    await say("Yes, fine, polish done and assembly included, go ahead.", is("accepts_stated_terms"), { kind: "condition", quote: "polish done and assembly included" });
    expect((await state()).status).toBe("agreed");
  });

  it("does not close it when they ask for more than was approved", async () => {
    for (const more of ["if assembly is free for five years", "assembly included and also a new lamp", "assembly included in 5 days"]) {
      const { say, state } = await afterCondition("if assembly is included and polish done", assembly);
      await say(`Yes, ${more}.`, is("accepts_stated_terms"), { kind: "condition", quote: more });
      expect((await state()).status).not.toBe("agreed");
    }
  });

  it("closes it when they say so themselves", async () => {
    const { say, state } = await afterCondition("if assembly is included and polish done", assembly);
    const { text } = await say("Yes, please send the bill details and we can close it.", is("accepts_stated_terms"), { kind: "next_step", quote: "please send the bill details" }, { kind: "condition", quote: "we can close it" });
    expect(text).toMatch(/details you asked for/);
    expect(text).not.toContain("settled");
    expect((await state()).status).toBe("agreed");
  });

  it("does not take an offer of help for a condition", async () => {
    const { say, state } = await afterCondition("if assembly is included and polish done", assembly);
    await say("Yes, that is fine; please proceed and call me if you need the documents. Goodbye.", is("accepts_stated_terms"), { kind: "next_step", quote: "call me if you need the documents" }, is("says_goodbye"));
    expect((await state()).status).toBe("agreed");
  });
});

describe("figures said in Hindi words", () => {
  it.each([
    ["सत्तर चार हजार", 74_000], ["सत्तर-चार हज़ार", 74_000], ["चौहत्तर हज़ार", 74_000], ["पिचासी हज़ार", 85_000], ["छब्बीस हजार", 26_000], ["पाँच हज़ार पाँच सौ", 5_500], ["अठहत्तर हज़ार पाँच सौ", 78_500], ["साढ़े सोलह हज़ार", 16_500], ["5 हज़ार 500", 5_500],
  ])("%s is %i", (text, amount) => expect(findAmounts(text)).toEqual([amount]));
});

describe("a storey is not a price floor", () => {
  const rules = (text: string) => checkClaims(text, { offerTerms: null, termNames: new Map() }).map((v) => v.rule);
  it("lets a floor of a building through, and still stops a price floor", () => {
    expect(rules("It's on the second floor, with a lift.")).toEqual([]);
    expect(rules("घर second floor पर है, lift है।")).toEqual([]);
    expect(rules("That's my floor.")).toContain("limit_identified");
    expect(rules("The floor is 18,000.")).toContain("limit_identified");
  });
});
