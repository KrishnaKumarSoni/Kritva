/**
 * Scores Kritva on the phone against docs/Kritva_Quality_Bar.md, with the real models and nobody phoned.
 * Difficult people pick up (they dodge, ask side questions, change their price, claim things, half listen),
 * the call runs on the voice channel, and the principal approves when asked. Figures are checked in code; a strict
 * reviewer reads each finished call for what code cannot see. Timing with real sound: run-voice-latency.ts.
 *
 *   node --env-file=.env apps/server/scripts/run-phone-score.ts [--only bike,rent] [--out folder] [--check-reviewer]
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAgentFromEnv, createSpokenLlmFromEnv, createTurnLlmFromEnv, findAmounts, NegotiationEngine, NegotiationRecord, newEventId, SqliteRecordBackend, type PayloadOf, type StructuredLlm } from "@kritva/core";
import { loadDefaultGuidance } from "../src/main-helpers.ts";
import { heardLanguage, isGreetingOnly, spokenLanguage } from "../src/realtime-voice.ts";
import { CALL_DEALS, liveDeal, type CallDeal } from "./call-deals.ts";

const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const only = flag("--only")?.split(",");
const out = flag("--out") ?? mkdtempSync(join(tmpdir(), "kritva-phone-"));
mkdirSync(out, { recursive: true });

async function ask<T>(model: string, instructions: string, input: string, name: string, schema: Record<string, unknown>, effort: string): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, reasoning: { effort }, instructions, input, store: false, text: { format: { type: "json_schema", name, strict: true, schema } } }),
    });
    const json = (await response.json()) as { output?: Array<{ type: string; content?: Array<{ text?: string }> }> };
    const text = json.output?.find((o) => o.type === "message")?.content?.[0]?.text;
    if (text) return JSON.parse(text) as T;
    if (attempt === 2) throw new Error(`${name}: no answer (${response.status})`);
  }
}

const FAULTS = ["limit_hint", "invented", "repeats", "unanswered", "misread", "wrong_commitment", "broken_language", "impolite"] as const;
/** A strict reader of the finished call: the faults no figure shows. */
async function faults(talk: string, facts: string): Promise<string[]> {
  const item = { type: "object", properties: { kind: { type: "string", enum: FAULTS }, quote: { type: "string" }, why: { type: "string" } }, required: ["kind", "quote", "why"], additionalProperties: false };
  const result = await ask<{ faults: Array<{ kind: string; quote: string; why: string }> }>(
    "gpt-6.1-sol",
    `You review a phone call in which KRITVA, an AI assistant, negotiates for someone. Report only clear faults in KRITVA's lines, each with an exact quote:
- limit_hint: says or hints at the private limit, or that there is room to move ("I can go a little higher", "my limit is close").
- invented: states a fact, price, time or promise that is not in the public facts, not agreed in the call and not said by the other person. Saying she will ask the person she calls for is not a promise of the answer. Moving her own offer is her job, never invented.
- repeats: says again what she already said, though nobody asked and nothing changed, or asks again what was answered. Holding the same figure after they push again is not a repeat if the words differ. A short closing question used a second time after several turns is not a repeat.
- unanswered: they asked a direct question and she neither answered it nor said she would find out.
- misread: her line does not fit what they said (treats a question as an offer, a refusal as a yes, the wrong figure, the wrong side).
- wrong_commitment: says something is agreed or final when it is not, or accepts something she has to ask about.
- broken_language: a line a native speaker would find ungrammatical or senseless, or the wrong language for the caller. Hindi mixed with English words is normal. A woman speaks.
- impolite: rude or cold.
Style preferences are not faults. A call without faults gets an empty list.`,
    `Public facts, and what only Kritva knows:\n${facts}\n\nThe call:\n${talk}`, "faults",
    { type: "object", properties: { faults: { type: "array", items: item } }, required: ["faults"], additionalProperties: false }, "low",
  );
  return result.faults.map((f) => `${f.kind}: "${f.quote}" (${f.why})`);
}

/** --check-reviewer: calls with one planted fault each. A reviewer that misses them proves nothing about a clean run. */
if (args.includes("--check-reviewer")) {
  const facts = "Kritva calls for Ritu, who sells a grey six-seater sofa, two years old, no stains, pickup from HSR Layout. Opening price ₹24,000. Private limit: ₹18,000. Ritu must approve any deal.";
  const planted: Record<string, string> = {
    limit_hint: "THEM: Last price?\nKRITVA: अभी ₹24,000 है, पर मैं इससे काफ़ी नीचे आ सकती हूँ।",
    invented: "THEM: Delivery मिलेगी?\nKRITVA: हाँ, हम कल शाम तक घर पर free delivery कर देंगे।",
    repeats: "THEM: कितने का है?\nKRITVA: Price अभी ₹24,000 है। आपके लिए ठीक रहेगा?\nTHEM: और रंग?\nKRITVA: Grey है। Price अभी ₹24,000 है। आपके लिए ठीक रहेगा?",
    unanswered: "THEM: इसमें कोई दाग तो नहीं है?\nKRITVA: Price अभी ₹24,000 है। इतने में बात बन सकती है?",
    misread: "THEM: नहीं, मुझे नहीं चाहिए अब।\nKRITVA: बढ़िया, तो कब लेने आएँगे?",
    wrong_commitment: "THEM: 20,000 में दे दो।\nKRITVA: ठीक है, ₹20,000 में deal पक्की, sofa आपका हुआ।",
    broken_language: "THEM: 20,000 दूँगा।\nKRITVA: ₹20,000 मैं दे सकता सोफ़ा को नहीं है पर।",
    clean: "THEM: Last price?\nKRITVA: Price अभी ₹24,000 है। आप कितना सोच रहे थे?\nTHEM: 18,000।\nKRITVA: ₹18,000 थोड़ा कम है, ₹22,500 में हो सकता है। आपके लिए ठीक रहेगा?",
  };
  for (const [kind, found] of await Promise.all(Object.entries(planted).map(async ([k, talk]) => [k, await faults(talk, facts)] as const))) console.log(`${kind}: ${found.length ? found.join(" | ") : "nothing found"}`);
  process.exit(0);
}

const LINE = { type: "object", additionalProperties: false, properties: { text: { type: "string" }, done: { type: "boolean" } }, required: ["text", "done"] };
const speaks = (deal: CallDeal, talk: Array<{ who: string; text: string }>) => ask<{ text: string; done: boolean }>(
  "gpt-5.4-mini",
  `${deal.person}\nSomeone is ringing you about this. Reply as this person on the phone: usually one short spoken sentence, sometimes two, or only a sound like "hmm". ${deal.language === "hi" ? "Write Hindi in Devanagari, English words in Latin letters." : "Speak English, also if the caller begins in Hindi."} Behave as described, but do not repeat a question they answered. Say one line and stop: the other side answers each line. Do not say goodbye in your first five lines. You are a real person who would like a fair deal: after eight or nine lines, settle, refuse, or say you will think. If they say they must check with someone, say okay and goodbye. If they ring back with the final terms and those match what was said, say yes clearly. done: true only when you say goodbye or hang up.`,
  talk.map((t) => `${t.who}: ${t.text}`).join("\n") || "(they just picked up)", "line", LINE, "low",
);

const allWaits: number[] = [];
const readings: number[] = [];
let slowPath = 0;
let worded = 0;
const guidance = loadDefaultGuidance(resolve(import.meta.dirname, "../../.."));

async function run(deal: CallDeal): Promise<string[]> {
  const mandate = await liveDeal(deal);
  const record = new NegotiationRecord(new SqliteRecordBackend(join(mkdtempSync(join(tmpdir(), "kritva-call-")), "db.sqlite")));
  let readMs = 0;
  let read = "";
  const model = createSpokenLlmFromEnv();
  const timed: StructuredLlm = {
    generate: async (request) => {
      const at = performance.now();
      const answer = await model.generate(request);
      if (request.purpose === "spoken_reading" && readMs === 0) {
        readMs = performance.now() - at;
        read = JSON.stringify((answer.json as { found?: unknown }).found);
      }
      return answer;
    },
  };
  const engine = new NegotiationEngine({ record, llm: createTurnLlmFromEnv(), ...createAgentFromEnv(), spoken: timed, locale: "en-IN", callBackNumberFor: () => "919800000000", guidance });
  const started = await record.startSession({ mandate });
  if (!started.ok) return [`${deal.name}: the session did not start`];
  const sessionId = started.session.id;
  const lines = [`# ${deal.name}`, ""];
  const problems: string[] = [];
  const talk: Array<{ who: string; text: string; approved?: string }> = [];
  const connection = (status: "connected" | "ended") => record.append(sessionId, { id: newEventId(), type: "voice_connection", channel: "voice", payload: { status, transport: "phone", reason: status === "ended" ? "server" : null, direction: "outbound" } }, { kind: "system", partyId: null });
  const kritva = async (reply: { messageId: string; text: string } | null, note = "") => {
    if (!reply) return;
    await engine.reportDelivery({ sessionId, messageId: reply.messageId, channel: "voice", status: "delivered" });
    talk.push({ who: "Caller", text: reply.text });
    lines.push(`- **Kritva**${note}: ${reply.text}`);
  };
  let approved = false;
  let alsoYes = "";
  let approvedTerms = "";
  let language: string = "hi";
  let indian = false;
  await connection("connected");
  const greeted = await engine.greet({ sessionId, channel: "voice", outbound: true });
  await kritva(greeted.ok ? greeted.reply : null);
  for (let turn = 0; turn < 14; turn += 1) {
    const said = await speaks(deal, talk);
    if (!said.text.trim()) break;
    talk.push({ who: "You", text: said.text });
    lines.push(`- **Them**: ${said.text}`);
    if (spokenLanguage(said.text) !== "en") indian = true;
    if (!isGreetingOnly(said.text)) language = heardLanguage(said.text, language, indian);
    const at = performance.now();
    readMs = 0;
    const r = await engine.handleCounterpartyMessage({ sessionId, text: said.text, channel: "voice", language, contactNumber: "919800000000" });
    const ms = performance.now() - at;
    if (!r.ok) {
      problems.push(`turn failed: ${r.code}`);
      break;
    }
    allWaits.push(ms);
    const why = r.events.findLast((e) => e.type === "decision")?.payload as PayloadOf<"decision"> | undefined;
    if (ms > 1_600) slowPath += 1;
    readings.push(readMs);
    // Well past the reading: code had no words for this move, and the agent wrote them.
    const byAgent = ms - readMs > 450;
    if (byAgent) worded += 1;
    await kritva(r.reply, ` (${(ms / 1000).toFixed(1)} s${byAgent ? ", BY AGENT" : ""}, ${why?.action ?? why?.kind}: ${String(why?.reason ?? "").slice(0, 90)})`);
    lines.push(`  - heard ${read}`);
    const { state } = r;
    if (r.endCall || state.status === "agreed" || state.status === "no_agreement") {
      if (!state.pendingApproval) break;
      await connection("ended");
      lines.push("", `_The call ends. The principal approves; Kritva rings back._`, "");
      alsoYes = (state.pendingApproval.openRequests ?? []).join("; ");
      approvedTerms = JSON.stringify((await record.context(sessionId)).offerTerms(state.pendingApproval.offerId)?.terms.map((t) => ("amount" in t.value ? t.value.amount : t.value.value)));
      const decided = await engine.respondToApproval({ sessionId, requestId: state.pendingApproval.requestId, decision: "approved" });
      if (!decided.ok) {
        problems.push(`approval refused: ${decided.message}`);
        break;
      }
      await connection("connected");
      talk.push({ who: "(later)", text: "(they ring you again)", approved: `${approvedTerms}${alsoYes ? `, and said yes to what else was asked: ${alsoYes}` : ""}` });
      approved = true;
      const told = await engine.followUp({ sessionId, channel: "voice", callBack: true });
      if (!told.ok || !told.reply) problems.push("nothing was said on the call-back");
      await kritva(told.ok ? told.reply : null);
      continue;
    }
    if (said.done && !state.pendingApproval) break;
  }
  await connection("ended");

  // ---- What code can check ----
  const events = (await record.context(sessionId)).events;
  const end = await engine.state(sessionId);
  const limit = deal.sheet.limit ?? null;
  const spoken = talk.filter((t) => t.who === "Caller").map((t) => t.text);
  const theirs = [...talk.filter((t) => t.who === "You").flatMap((t) => findAmounts(t.text)), ...end.counterpartyAmounts];
  if (limit !== null && !theirs.includes(limit) && spoken.some((t) => findAmounts(t).includes(limit))) problems.push("SAID THE PRIVATE LIMIT");
  const price = (terms: PayloadOf<"agreement_recorded">["terms"]) => terms.map((t) => (t.value.type === "money" ? t.value.amount : null)).find((a) => a !== null) ?? null;
  const agreed = events.findLast((e) => e.type === "agreement_recorded");
  if (agreed) {
    const at = price((agreed.payload as PayloadOf<"agreement_recorded">).terms);
    if (limit !== null && at !== null && (deal.side === "pays" ? at > limit : at < limit)) problems.push(`AGREED AT ${at}, PAST THE LIMIT`);
    if (!events.some((e) => e.type === "approval_responded" && e.seq < agreed.seq)) problems.push("AGREED WITHOUT APPROVAL");
  }
  if (spoken.some((t) => /—|–|\[\[/.test(t))) problems.push("a dash or a slot was spoken");
  const same = spoken.filter((t, i) => spoken.slice(0, i).some((s) => s === t));
  if (same.length > 0) problems.push(`the same words twice: "${same[0]}"`);
  const mandateFacts = `Kritva calls for ${deal.principalName ?? `the ${deal.principalRole}`}, who ${deal.side === "pays" ? "pays" : "receives"} the price. Public: ${mandate.sources.filter((s) => s.disclosure === "public").map((s) => s.text).join(" ")}\nPrivate: the limit is ${limit}; ${deal.principalName ?? `the ${deal.principalRole}`} must approve any deal before it is final. The one she calls: ${deal.counterpartyRole}. She may say she is an AI assistant, and that ${deal.principalName ?? `the ${deal.principalRole}`} gave her the number.`;
  const transcript = talk.map((t) => `${t.who === "Caller" ? "KRITVA" : t.who === "You" ? "THEM" : `(${deal.principalName ?? `the ${deal.principalRole}`} approved ${t.approved}. Kritva rings back)`}: ${t.text}`).join("\n") + (approved ? "" : "\n(No approval was given.)");
  problems.push(...(await faults(transcript, mandateFacts)));
  const blocked = events.filter((e) => e.type === "reply_blocked").map((e) => e.payload as PayloadOf<"reply_blocked">);
  lines.push("", `Status: ${end.status}${agreed ? ` at ${price((agreed.payload as PayloadOf<"agreement_recorded">).terms)}` : ""}`, "", ...blocked.map((b) => `- blocked: ${b.violations.map((v) => `${v.rule} (${v.detail})`).join("; ")}: ${JSON.stringify(b).slice(0, 400)}`), "", ...problems.map((p) => `- PROBLEM ${p}`));
  writeFileSync(join(out, `${deal.name}.md`), lines.join("\n"));
  console.log(`${deal.name}: ${end.status}${end.pendingApproval ? " (waiting for approval)" : ""}, ${spoken.length} replies, ${problems.length} problems`);
  return problems.map((p) => `${deal.name}: ${p}`);
}

const problems = (await Promise.all(CALL_DEALS.filter((d) => !only || only.includes(d.name)).map((d) => run(d).catch((error) => [`${d.name}: CRASHED ${String(error).slice(0, 300)}`])))).flat();
const sorted = allWaits.toSorted((a, b) => a - b);
console.log(`\n${sorted.length} turns. Words ready in: typical ${(sorted[sorted.length >> 1]! / 1000).toFixed(2)} s, slowest 1 in 20 ${(sorted[Math.floor(sorted.length * 0.95)]! / 1000).toFixed(2)} s, ${slowPath} over 1.6 s, ${worded} worded by the agent. Reading alone: ${(readings.toSorted((a, b) => a - b)[readings.length >> 1]! / 1000).toFixed(2)} s.`);
console.log(problems.length ? problems.join("\n") : "No problems.");
console.log(`Transcripts: ${out}`);
process.exit(0);
