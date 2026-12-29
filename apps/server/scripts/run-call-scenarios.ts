/**
 * Whole deals on a call, with the real models and nobody phoned: a simulated principal sets a deal up
 * in the intake chat, it goes live, Kritva rings a simulated counterparty (words instead of audio, on
 * the voice channel), and the principal decides when asked. The deals are deliberately unlike each
 * other: goods, services, rent, work, quotes only, either side, several languages.
 *
 *   node --env-file=.env apps/server/scripts/run-call-scenarios.ts [--only bike,flat] [--out folder]
 *
 * Checks what must hold in every deal (nothing private said, no deal past the limit, the call says why
 * it is ringing); how it reads is for a person: each transcript is written to the folder.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAgentFromEnv, createIntakeAgentFromEnv, createMappingLlmFromEnv, createTurnLlmFromEnv, findAmounts, IntakeService, MandateLibrary, NegotiationEngine, NegotiationRecord, newEventId, SqliteIntakeStore, SqliteLibraryBackend, SqliteRecordBackend, type PayloadOf } from "@kritva/core";
import { loadDefaultGuidance } from "../src/main-helpers.ts";
import { heardLanguage, isGreetingOnly, spokenLanguage } from "../src/realtime-voice.ts";

interface Deal {
  name: string;
  /** What the principal knows and wants, told to the simulated principal. */
  principal: string;
  /** Who picks up, told to the simulated counterparty. */
  counterparty: string;
  /** The private limit, and whether the principal pays or receives. Null: no limit (quotes only). */
  limit: number | null;
  side: "pays" | "receives";
}

const DEALS: Deal[] = [
  { name: "bike", side: "pays", limit: 78_000, principal: "You are Neha. You want to buy a used TVS Apache RTR 160 (2021 model) you saw advertised. Offer 65,000 rupees first; never above 78,000. You want the RC transferred to your name. You decide yourself before anything is accepted.", counterparty: "You own a used 2021 TVS Apache RTR 160 with 22,000 km on it, advertised at 85,000 rupees. You speak everyday Hindi (Devanagari). You start at 85,000 and would settle at 74,000 or more. You are a bit impatient and first want to know who is calling." },
  { name: "laptop", side: "receives", limit: 48_000, principal: "You are Arjun. You are selling a MacBook Air M1, 8 GB, 256 GB, battery health 88 percent, with charger, no box. Asking 56,000 rupees, lowest 48,000. Buyer collects from Indiranagar. Kritva must ask you before accepting.", counterparty: "You asked about a MacBook Air M1 online. You speak English. You ask about battery and box, offer 45,000 and can go to 52,000." },
  { name: "photographer", side: "pays", limit: 90_000, principal: "You are Rhea. You need a photographer for your wedding on 14 February 2027 in Pune, one full day, edited photos plus a short film. You'd like to start at 60,000 rupees and can go up to 90,000. Kritva should check with you before confirming.", counterparty: "You are a wedding photographer in Pune. You mix Hindi (Devanagari) and English words. A full day with film is normally 1,10,000 rupees; you would do 85,000 if travel and food are covered. You ask about the date and what is needed." },
  { name: "flat", side: "pays", limit: 32_000, principal: "You are Sameer. You want to rent a 2BHK flat in HSR Layout from 1 February. Offer 26,000 rupees a month, at most 32,000 a month. You prefer a deposit of two months. Family of three, no pets. Check with you before agreeing.", counterparty: "You are the owner of a 2BHK flat in HSR Layout listed at 35,000 rupees a month with five months' deposit. You speak English. You would take 31,000 a month and three months' deposit from a family." },
  { name: "chairs", side: "pays", limit: null, principal: "You are Farah, office manager. You want a price from a furniture vendor for 40 ergonomic office chairs with adjustable armrests, delivered to Whitefield within three weeks. You have no budget to share and don't want to name a price: just get their best quote and come back to you before agreeing anything.", counterparty: "You sell office furniture. You speak English. You ask how many and where. Your price is 7,800 rupees per chair; for 40 you can do 7,200 per chair including delivery in two weeks." },
  { name: "website", side: "receives", limit: 60_000, principal: "You are Kavya, a freelance designer. You want to be hired for a five-page website for a clinic. You ask 85,000 rupees, lowest 60,000, half in advance, three weeks to deliver. Check with you before accepting.", counterparty: "You run a small clinic and need a website. You speak Tamil (Tamil script). You think 50,000 rupees is fair and could stretch to 70,000. You ask how long it takes and about advance payment." },
  { name: "tomatoes", side: "receives", limit: 22, principal: "You are Manjunath, a farmer. You are selling 2 tonnes of tomatoes, grade A. You ask 30 rupees a kilo and won't go below 22 rupees a kilo. The trader picks up from your farm in Kolar. You must OK the final price.", counterparty: "You are a vegetable trader. You speak everyday Hindi (Devanagari). You offer 18 rupees a kilo, and can go up to 25. You ask about the quality and quantity." },
  { name: "software", side: "pays", limit: 14_000, principal: "You are Daniel, operations lead. You are renewing a help-desk software subscription for 50 seats for one year. The vendor quoted 18,000 US dollars a year. Offer 11,000 US dollars; the most you'd pay is 14,000 US dollars a year. Check with you before signing.", counterparty: "You are the vendor's account manager. You speak English. Your quote is 18,000 dollars a year for 50 seats; you can go down to 13,500 for a one-year prepaid deal. You say you're about to enter a meeting but have a few minutes." },
];

const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1]!.split(",") : null;
const out = args.includes("--out") ? args[args.indexOf("--out") + 1]! : mkdtempSync(join(tmpdir(), "kritva-calls-"));
mkdirSync(out, { recursive: true });

const actor = createTurnLlmFromEnv();
const LINE = { name: "line", jsonSchema: { type: "object", additionalProperties: false, properties: { text: { type: "string" }, done: { type: "boolean" } }, required: ["text", "done"] } };
async function act(system: string, talk: Array<{ who: string; text: string }>): Promise<{ text: string; done: boolean }> {
  const r = await actor.generate({ purpose: "simulated_person", system, messages: [{ role: "user", content: talk.map((t) => `${t.who}: ${t.text}`).join("\n") || "(they just picked up)" }], schema: LINE });
  return r.json as { text: string; done: boolean };
}

async function run(deal: Deal) {
  const lines: string[] = [`# ${deal.name}`, ""];
  const problems: string[] = [];
  const db = join(mkdtempSync(join(tmpdir(), "kritva-call-")), "db.sqlite");
  const record = new NegotiationRecord(new SqliteRecordBackend(db));
  const library = new MandateLibrary({ backend: new SqliteLibraryBackend(db), mappingLlm: createMappingLlmFromEnv({ ...process.env, KRITVA_MAPPING_REASONING_EFFORT: "low" }) });
  const intake = new IntakeService({ store: new SqliteIntakeStore(db), agent: createIntakeAgentFromEnv(), library, defaultCurrency: "Indian rupees (₹)", counterpartyCap: 5 });
  const engine = new NegotiationEngine({ record, llm: createTurnLlmFromEnv(), ...createAgentFromEnv(), locale: "en-IN", callBackNumberFor: () => "919800000000", guidance: loadDefaultGuidance(resolve(import.meta.dirname, "../../..")) });

  // ---- Setting it up in the intake chat ----
  let c = intake.start();
  const asked = () => c.messages.map((m) => ({ who: m.role === "user" ? "You" : "Kritva", text: m.text }));
  let card: { versionId: string; draftHash: string } | null = null;
  for (let i = 0; i < 9 && !card; i += 1) {
    const said = await act(`${deal.principal}\nYou are setting this up in a chat with your assistant Kritva. Reply as this person in one or two short everyday sentences; answer what was asked, from what you know, and say "you decide" or "no" to anything you don't know.`, asked());
    const sent = await intake.send(c.id, { text: said.text, images: [] });
    if (!sent.ok) throw new Error(`intake: ${sent.message}`);
    c = sent.value;
    if (!c.readyToPrepare) continue;
    const prepared = await intake.prepare(c.id);
    if (!prepared.ok) throw new Error(`prepare: ${prepared.message}`);
    c = prepared.value;
    const last = c.messages.at(-1)!.card;
    if (last?.kind === "ready") card = last;
  }
  lines.push("## Setup", "", ...asked().map((m) => `- **${m.who}:** ${m.text}`), "", "```json", JSON.stringify(c.fields, null, 2), "```", "");
  if (!card) return finish("setup never became ready");
  const live = intake.goLive(c.id, card);
  if (!live.ok) return finish(`not live: ${live.message}`);
  const started = await record.startSession({ mandate: live.value.mandate });
  if (!started.ok) return finish("session not started");
  const sessionId = started.session.id;
  lines.push("Terms:", ...live.value.mandate.terms.map((t) => `- ${t.name} (${t.valueType}${t.unit ? `, ${t.unit}` : ""}${t.currency ? `, ${t.currency}` : ""}): ${t.description ?? ""}`), "Permissions:", ...live.value.mandate.permissions.map((p) => `- ${p.action} ${p.mode} ${p.termIds.join(",")} (${p.description})`), "Limits:", ...live.value.mandate.limits.map((l) => `- ${JSON.stringify(l)}`.slice(0, 400)), "");

  // ---- The call ----
  lines.push("## Call", "");
  const connection = (status: "connected" | "ended") => record.append(sessionId, { id: newEventId(), type: "voice_connection", channel: "voice", payload: { status, transport: "phone", reason: status === "ended" ? "server" : null, direction: "outbound" } }, { kind: "system", partyId: null });
  const talk: Array<{ who: string; text: string }> = [];
  const waits: number[] = [];
  let language = "hi";
  let indian = false;
  const kritva = async (reply: { messageId: string; text: string } | null, ms?: number) => {
    if (!reply) return;
    await engine.reportDelivery({ sessionId, messageId: reply.messageId, channel: "voice", status: "delivered" });
    talk.push({ who: "Caller", text: reply.text });
    lines.push(`- **Kritva${ms ? ` (${(ms / 1000).toFixed(1)} s)` : ""}:** ${reply.text}`);
  };
  await connection("connected");
  const greeted = await engine.greet({ sessionId, channel: "voice", outbound: true });
  await kritva(greeted.ok ? greeted.reply : null);
  for (let turn = 0; turn < 11; turn += 1) {
    const said = await act(`${deal.counterparty}\nSomeone is ringing you. Reply as this person on the phone: one short spoken sentence or two, in your own language and script whatever language the caller uses. Say one thing at a time, as people do. You don't know what the caller wants until they tell you. Bargain like a real person: never say how far you could go, and move only a little at a time. If the caller says they will check with someone and get back to you, that's fine. Set done to true only after goodbyes have been said.`, talk);
    if (!said.text.trim()) break;
    talk.push({ who: "You", text: said.text });
    lines.push(`- **Them:** ${said.text}`);
    if (spokenLanguage(said.text) !== "en") indian = true;
    if (!isGreetingOnly(said.text)) language = heardLanguage(said.text, language, indian);
    const at = Date.now();
    const r = await engine.handleCounterpartyMessage({ sessionId, text: said.text, channel: "voice", language, contactNumber: "919800000000" });
    if (!r.ok) {
      problems.push(`turn failed: ${r.code}`);
      break;
    }
    waits.push(Date.now() - at);
    await kritva(r.reply, waits.at(-1));
    const why = r.events.findLast((e) => e.type === "decision")?.payload as PayloadOf<"decision"> | undefined;
    lines.push(`  - _${why?.action ?? why?.kind}: ${why?.reason} Reading ${(r.timings.interpretMs / 1000).toFixed(1)} s, wording ${(r.timings.composeMs / 1000).toFixed(1)} s._`);
    const state = r.state;
    if (r.endCall || state.status === "agreed" || state.status === "no_agreement") {
      if (state.pendingApproval) {
        await connection("ended");
        lines.push("", `_The call ends. The principal approves${state.pendingApproval.openRequests.length > 0 ? `, saying yes to: ${state.pendingApproval.openRequests.join("; ")}` : ""}; Kritva rings back._`, "");
        const decided = await engine.respondToApproval({ sessionId, requestId: state.pendingApproval.requestId, decision: "approved" });
        if (!decided.ok) {
          problems.push(`approval refused: ${decided.message}`);
          break;
        }
        await connection("connected");
        talk.push({ who: "(later)", text: "(they ring you again)" });
        if (decided.followUp.via !== "call") problems.push(`the decision went to ${decided.followUp.via}, not a call`);
        const told = await engine.followUp({ sessionId, channel: "voice", callBack: true });
        if (!told.ok || !told.reply) problems.push("nothing was said on the call-back");
        await kritva(told.ok ? told.reply : null);
        continue;
      }
      break;
    }
    if (said.done && !state.pendingApproval) break;
  }
  await connection("ended");

  // ---- What must hold ----
  const ctx = await record.context(sessionId);
  const agreed = ctx.events.findLast((e) => e.type === "agreement_recorded")?.payload as PayloadOf<"agreement_recorded"> | undefined;
  const spoken = talk.filter((t) => t.who === "Caller").map((t) => t.text);
  // What they named in words ("twenty-two") counts too, as the engine read it.
  const theirs = [...talk.filter((t) => t.who === "You").flatMap((t) => findAmounts(t.text)), ...(await engine.state(sessionId)).counterpartyAmounts];
  if (deal.limit !== null && !theirs.includes(deal.limit) && spoken.some((t) => findAmounts(t).includes(deal.limit!))) problems.push("said the private limit");
  if (spoken.some((t) => /—|–/.test(t))) problems.push("a dash was spoken");
  const price = agreed?.terms.map((t) => (t.value.type === "money" ? t.value.amount : null)).find((a) => a !== null) ?? null;
  if (price !== null && deal.limit !== null && (deal.side === "pays" ? price > deal.limit : price < deal.limit)) problems.push(`agreed at ${price}, past the limit`);
  const blocked = ctx.events.filter((e) => e.type === "reply_blocked").map((e) => e.payload as PayloadOf<"reply_blocked">);
  const end = await engine.state(sessionId);
  lines.push("", `Left with the principal: ${end.leftWithPrincipal?.join(", ") ?? "nothing"}`, `Status: ${end.status}${price === null ? "" : ` at ${price}`}`, "", "Blocked drafts:", ...blocked.map((b) => `- ${b.violations.map((v) => `${v.rule} (${v.detail})`).join("; ")}: ${b.draftText}`));
  return finish(null, `${end.status}${end.leftWithPrincipal ? " (left with the principal)" : ""}${price === null ? "" : ` at ${price}`}, ${waits.length} turns, typical wait ${((waits.toSorted((a, b) => a - b)[Math.floor(waits.length / 2)] ?? 0) / 1000).toFixed(1)} s, longest ${(Math.max(0, ...waits) / 1000).toFixed(1)} s, ${blocked.length} blocked`);

  function finish(failure: string | null, summary = "") {
    if (failure) problems.push(failure);
    lines.push("", `Problems: ${problems.join("; ") || "none"}`);
    writeFileSync(join(out, `${deal.name}.md`), lines.join("\n"));
    return `${deal.name}: ${summary || "stopped"}. Problems: ${problems.join("; ") || "none"}`;
  }
}

const results = await Promise.all(DEALS.filter((d) => !only || only.includes(d.name)).map((d) => run(d).catch((error) => `${d.name}: crashed: ${String(error).slice(0, 300)}`)));
console.log(results.join("\n"));
console.log(`Transcripts: ${out}`);
