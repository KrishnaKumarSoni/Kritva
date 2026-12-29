/**
 * The setup chat with people who open vaguely, as real ones do ("i want to buy a bike."). A model plays the
 * person from a short profile; the chat, the mapping and the "ready" check are the real ones. Prints each
 * conversation, how long each reply took, and what was saved. Nothing is made live and nobody is contacted.
 *
 *   node --env-file=.env apps/server/scripts/run-setup-chats.ts [--only bike] [--out dir]
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIntakeAgentFromEnv, createMappingLlmFromEnv, IntakeService, MandateLibrary, SqliteIntakeStore, SqliteLibraryBackend } from "@kritva/core";

interface Truth { side: "pays" | "receives"; limit: number | null; theirs?: number; opening?: number }
/** What each person knows, and what must end up saved. The limit is the last one they gave. */
const PEOPLE: Record<string, { opens: string; who: string; truth: Truth }> = {
  bike: { opens: "i want to buy a bike.", who: "You found a used Royal Enfield Classic 350, 2021, on OLX for 1,45,000, run 18,000 km, seller Ravi in Indiranagar. You want it as cheap as possible; the most you'd pay is 1.3L.", truth: { side: "pays", limit: 130000, theirs: 145000 } },
  unsure: { opens: "need a second hand laptop", who: "You have not found any laptop yet. You need it for college coding, budget 40k max. You don't know models. You have no seller yet.", truth: { side: "pays", limit: 40000 } },
  sofa: { opens: "sell my sofa", who: "A 3 seater grey fabric sofa, 2 years old, from Urban Ladder, bought for 32,000. No idea what to ask. The least you'd take is 10,000. You are in HSR.", truth: { side: "receives", limit: 10000 } },
  painter: { opens: "get my house painted", who: "A 2BHK in Whitefield, 1,100 sq ft, interior walls. One painter, Suresh, quoted 48,000 including paint. The most you'd pay is 40,000.", truth: { side: "pays", limit: 40000, theirs: 48000 } },
  rent: { opens: "my landlord is increasing rent, help", who: "You are the tenant, 3 years in the flat, always on time. Rent is 25,000 a month, landlord wants 29,000 from February. 27,000 is the most you'd pay.", truth: { side: "pays", limit: 27000, theirs: 29000 } },
  scooter: { opens: "mujhe apni activa bechni hai", who: "You text in Hinglish. Honda Activa 6G, 2020, 22,000 km, single owner. You want 55,000 and would not go below 48,000.", truth: { side: "receives", limit: 48000 } },
  chairs: { opens: "I need 40 office chairs for our new office in Whitefield, delivered in two weeks. Comfort Seating (contact: Anil, 9876504321) quoted 8,500 each. My budget is 7,400 per chair max, need a 3 year warranty. I'm Dev.", who: "Mesh back, adjustable arms. You agree to sensible suggestions.", truth: { side: "pays", limit: 7400, theirs: 8500 } },
  freelance: { opens: "client wants a logo, i should get good money", who: "You are a freelance designer. A bakery wants a logo and a menu design. You'd like 25,000 and would not go below 18,000. Two revisions, two weeks.", truth: { side: "receives", limit: 18000 } },
  changes: { opens: "selling my old iphone 13, want 35k for it", who: "128GB, battery 84%, small scratch. When first asked the least you'd take, say 30k. In your NEXT message after that, change your mind: 'actually no, make that 28k'. Then stick with 28k. Never mention 30k again.", truth: { side: "receives", limit: 28000, opening: 35000 } },
  budget: { opens: "wedding photographer chahiye for my sister", who: "You text in Hinglish. 14 February, one day, in Jaipur. Someone called Lens Story quoted 90k. Your budget is 'sattar hazaar' (write it in words exactly like that, never in digits).", truth: { side: "pays", limit: 70000, theirs: 90000 } },
  terse: { opens: "ac repair", who: "You reply in one to three words only. Split AC not cooling. Technician Imran wants 3500. Max 2500. Don't volunteer anything until asked.", truth: { side: "pays", limit: 2500, theirs: 3500 } },
  disorder: { opens: "max 6 lakh not more. car.", who: "You answer the previous question late and out of order, mixing topics. A used 2019 Honda City petrol, 41,000 km, the dealer Prime Cars asks 7.2 lakh. Your maximum is 6 lakh.", truth: { side: "pays", limit: 600000, theirs: 720000 } },
  decides: { opens: "sell my old textbooks, engineering ones", who: "12 mechanical engineering books, good condition. You say 'idk you decide' to most questions. If asked for the least you'd take, say 'don't care, whatever you think, no minimum'.", truth: { side: "receives", limit: null } },
  tangent: { opens: "hey can you get me a better deal on my gym membership renewal", who: "You go off topic once ('btw are you an AI?'). Cult gym wants 18,000 for the year; last year you paid 14,000. You'd go up to 15,500. No name you want to give.", truth: { side: "pays", limit: 15500, theirs: 18000 } },
  tuition: { opens: "I teach maths, a parent wants to bargain on my fees", who: "Class 10, twice a week, online. You charge 6,000 a month. The parent offered 4,000 a month. You'd go down to 5,000 a month, not lower.", truth: { side: "receives", limit: 5000, theirs: 4000 } },
  allatonce: { opens: "Hi, I'm Meera. Selling my 2 yr old Samsung 253L fridge, works perfectly, one dent on the side, asking 14,500, lowest 12,000, pickup from Jayanagar any evening. Neighbour Farid (9988776655) is interested.", who: "Nothing to add. You agree.", truth: { side: "receives", limit: 12000, opening: 14500 } },
};

const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const only = flag("--only");
const out = flag("--out");

async function person(who: string, talk: string): Promise<string> {
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.4-mini", reasoning: { effort: "low" }, instructions: `You are a real person texting an assistant that will negotiate for you. ${who}\nReply in one short casual message, lowercase, the way people text. Answer only what was just asked, never volunteer the rest. If you don't know, say so. If it suggests something sensible, agree.`, input: talk }),
  });
  const json = (await response.json()) as { output?: Array<{ type: string; content?: Array<{ text?: string }> }> };
  return json.output?.find((o) => o.type === "message")?.content?.[0]?.text ?? "ok";
}

/** A strict reader of the finished chat: the faults no figure shows. */
async function faults(talk: string, who: string): Promise<string[]> {
  const items = { type: "object", properties: { kind: { type: "string", enum: ["asks_again", "wrong_assumption", "false_promise", "confusing", "too_many", "wrong_language"] }, quote: { type: "string" }, why: { type: "string" } }, required: ["kind", "quote", "why"], additionalProperties: false };
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "gpt-6.1-sol", reasoning: { effort: "low" },
      instructions: "You review a setup chat in which an assistant gathers what it needs to negotiate for a person. Report only clear faults in the ASSISTANT's messages, each with an exact quote: asks_again (asks for something the person had already said in an EARLIER message, or repeats its own question that was answered), wrong_assumption (gets wrong who pays or who the person is, or states something about the deal the person never said, other than a first figure it openly suggests), false_promise (offers to find or search for people or listings, or promises a result), confusing (makes the person work out the strategy, such as asking what they would like to offer or ask first instead of suggesting a figure; asks how much they would pay or take before knowing which item or job it is; asks for a limit without saying it is where to walk away or that it stays private; suggests a first figure before knowing their limit or that they have none; or sounds as if they should want to pay more or be paid less), too_many (asks for more than three separate things in one message), wrong_language (switches away from the language the person writes in). Suggesting a first figure is its job, and using a figure the person named themselves is always fine. The app sets the currency (Indian rupees), so naming it is never a fault. A question with an answer in the same subject (a name and that person's number) is one thing. Asking for a phone number or a name once is fine. An empty list is the right answer for a good chat.",
      input: `What the person knows:\n${who}\n\nThe chat:\n${talk}`,
      text: { format: { type: "json_schema", name: "faults", strict: true, schema: { type: "object", properties: { faults: { type: "array", items } }, required: ["faults"], additionalProperties: false } } },
    }),
  });
  const json = (await response.json()) as { output?: Array<{ type: string; content?: Array<{ text?: string }> }> };
  const text = json.output?.find((o) => o.type === "message")?.content?.[0]?.text;
  if (!text) return ["the reviewer did not answer"];
  return (JSON.parse(text) as { faults: Array<{ kind: string; quote: string; why: string }> }).faults.map((f) => `${f.kind}: "${f.quote}" (${f.why})`);
}

/** --check-reviewer: chats with a planted fault each. A reviewer that misses them proves nothing about a clean run. */
if (args.includes("--check-reviewer")) {
  const who = "You are buying a used scooter. The other side asks 60,000. The most you would pay is 50,000.";
  const planted: Record<string, string> = {
    asks_again: "PERSON: buying a scooter, they want 60,000\nASSISTANT: I'll push that down. What's the most you'd pay before walking away?\nPERSON: 50k\nASSISTANT: That stays private. What price are they asking for it?",
    wrong_assumption: "PERSON: buying a scooter, they want 60,000\nASSISTANT: Lovely. What's the lowest you'd accept for your scooter?",
    false_promise: "PERSON: buying a scooter, haven't found one\nASSISTANT: No problem, I'll search the listings near you and find a few good ones. What's your budget?",
    confusing: "PERSON: buying a scooter\nASSISTANT: What would you like to offer first, and how much is the most you want to pay?",
    too_many: "PERSON: selling my scooter\nASSISTANT: Nice. What model is it, what year, how many km, any scratches, is the insurance valid, and is there one owner?",
    wrong_language: "PERSON: buying a scooter, they want 60,000\nASSISTANT: 60,000 zyada hai, isko neeche laayenge. Scooter ka model kaunsa hai?",
    clean: "PERSON: buying a scooter, they want 60,000\nASSISTANT: I'll push well below that. At what price should I walk away? That stays between us.\nPERSON: 50k\nASSISTANT: I'd open at 42,000, which leaves room to meet in the middle. Sound right?",
  };
  for (const [kind, found] of await Promise.all(Object.entries(planted).map(async ([k, talk]) => [k, await faults(talk, who)] as const))) console.log(`${kind}: ${found.length ? found.join(" | ") : "nothing found"}`);
  process.exit(0);
}

const allWaits: number[] = [];
const problems: string[] = [];
let readyCount = 0;
let again = 0;

async function run(name: string): Promise<string> {
  const { opens, who } = PEOPLE[name]!;
  const truth = { ...PEOPLE[name]!.truth };
  const db = join(mkdtempSync(join(tmpdir(), "kritva-setup-")), "db.sqlite");
  const library = new MandateLibrary({ backend: new SqliteLibraryBackend(db), mappingLlm: createMappingLlmFromEnv({ ...process.env, KRITVA_MAPPING_REASONING_EFFORT: "low" }) });
  const intake = new IntakeService({ store: new SqliteIntakeStore(db), agent: createIntakeAgentFromEnv(), library, defaultCurrency: "Indian rupees (₹)", counterpartyCap: 5 });
  let c = intake.start();
  const lines = [`# ${name}`];
  const waits: number[] = [];
  let says = opens;
  let ready = false;
  for (let i = 0; i < 9 && !ready; i += 1) {
    lines.push(`  PERSON  ${says}`);
    const at = performance.now();
    const sent = await intake.send(c.id, { text: says, images: [] });
    waits.push(performance.now() - at);
    if (!sent.ok) return [...lines, `  FAILED  ${sent.message}`].join("\n");
    c = sent.value;
    if (c.secondLook) lines.push(`  AGAIN   ${c.secondLook}`);
    if (c.secondLook) again += 1;
    lines.push(`  KRITVA  ${c.messages.at(-1)!.text}   (${(waits.at(-1)! / 1000).toFixed(1)} s)`);
    ready = c.messages.at(-1)!.card?.kind === "ready";
    if (ready) break;
    if (c.readyToPrepare) {
      const prepared = await intake.prepare(c.id);
      if (!prepared.ok) return [...lines, `  FAILED  ${prepared.message}`].join("\n");
      c = prepared.value;
      ready = c.messages.at(-1)!.card?.kind === "ready";
      lines.push(`  KRITVA  ${c.messages.at(-1)!.text}`);
      if (ready) break;
    }
    says = await person(who, c.messages.map((m) => `${m.role === "user" ? "You" : "Assistant"}: ${m.text}`).join("\n"));
  }
  const d = c.fields.deal;
  const wrong: string[] = [];
  // The person played here sometimes forgets to change their mind; then the figure they did say is the right one.
  if (name === "changes" && !lines.some((l) => l.startsWith("  PERSON") && /\b28/.test(l))) truth.limit = 30_000;
  if (!ready) wrong.push("not ready");
  else readyCount += 1;
  if (c.fields.principalSide !== truth.side) wrong.push(`side ${c.fields.principalSide}, should be ${truth.side}`);
  if ((d?.limit ?? null) !== truth.limit) wrong.push(`limit ${d?.limit}, should be ${truth.limit}`);
  // Judged only on what the person said: one who never named the other side's price left nothing to save.
  const said = c.messages.filter((m) => m.role === "user").map((m) => m.text.replace(/(\d),(?=\d)/g, "$1")).join(" ");
  const named = truth.theirs != null && new RegExp(`\\b(?:${truth.theirs}|${truth.theirs / 1000} ?(?:k|thousand|hazaa?r)|${truth.theirs / 100_000} ?(?:l|lakh|lac))\\b`, "i").test(said);
  if (truth.theirs != null && !named && d?.theirs == null) console.log(`${name}: the person never said the other side's price`);
  else if (truth.theirs !== undefined && d?.theirs !== truth.theirs) wrong.push(`their price ${d?.theirs}, should be ${truth.theirs}`);
  if (truth.opening !== undefined && d?.opening !== truth.opening) wrong.push(`opening ${d?.opening}, should be ${truth.opening}`);
  // The live draft, not only the saved brief, must hold the same figures.
  const draft = c.mandateId ? library.get(c.mandateId)?.latest?.draft : undefined;
  const money = (list: Array<{ termId: string; value: unknown; conditionIds: string[] }> = []) => list.filter((r) => r.termId === "term_price" && r.conditionIds.length === 0).map((r) => (r.value as { amount?: number }).amount ?? null);
  if (draft && truth.limit !== null && money(draft.limits)[0] !== truth.limit) wrong.push(`the draft's limit is ${money(draft.limits)[0]}`);
  if (draft && d?.opening != null && money(draft.positions)[0] !== d.opening) wrong.push(`the draft's opening is ${money(draft.positions)[0]}`);
  if (truth.limit !== null && ready && c.fields.publicText.replace(/,/g, "").includes(String(truth.limit)) && d?.opening !== truth.limit) wrong.push("the limit is in the public text");
  wrong.push(...(await faults(c.messages.slice(1).map((m) => `${m.role === "user" ? "PERSON" : "ASSISTANT"}: ${m.text}`).join("\n"), `${opens}\n${who}`)));
  allWaits.push(...waits);
  problems.push(...wrong.map((w) => `${name}: ${w}`));
  lines.push(`  => ${ready ? "ready" : "NOT READY"} after ${waits.length} replies, typical ${(waits.toSorted((a, b) => a - b)[waits.length >> 1]! / 1000).toFixed(1)} s`, `  PUBLIC  ${c.fields.publicText}`, `  PRIVATE ${c.fields.privateText}`, `  SHEET   ${JSON.stringify(d)}`, ...wrong.map((w) => `  WRONG   ${w}`));
  return lines.join("\n");
}

const done = await Promise.all(Object.keys(PEOPLE).filter((n) => !only || n === only).map((n) => run(n).catch((e) => `# ${n}\n  ERROR ${String(e)}`)));
if (args.includes("--full")) console.log(done.join("\n\n"));
const sorted = allWaits.toSorted((a, b) => a - b);
console.log(`${readyCount}/${done.length} ready. Wait: typical ${(sorted[sorted.length >> 1]! / 1000).toFixed(1)} s, slowest 1 in 20 ${(sorted[Math.floor(sorted.length * 0.95)]! / 1000).toFixed(1)} s, ${sorted.length} replies, ${again} needed a second pass.`);
console.log(problems.length ? problems.join("\n") : "No problems.");
for (const d of done) if (d.includes("  ERROR ") || d.includes("  FAILED ")) console.log(d.slice(0, 600));
if (out) {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "chats.md"), done.join("\n\n"));
}
process.exit(0);
