/**
 * The intake agent (OpenAI Agents SDK). It talks with the principal before any negotiation, reads
 * what they write and any picture or screenshot they share, and asks only for what it cannot infer.
 *
 * Each turn is one model call: the next message, and what changed in the deal sheet as exact values
 * (mandate/deal-sheet.ts). Code owns the rest: the wording of every line about money and authority, what
 * is still missing, whether the figures make sense, and when it is ready.
 *
 * It is independent of the negotiating agent and has no authority: the draft built from the sheet is
 * used only after the principal makes it live with their own button.
 */
import { Agent, Runner, assistant, system, user, type AgentInputItem, type JsonSchemaDefinition, type ModelSettings } from "@openai/agents";
import { turnTier } from "../llm/config.ts";
import { EMPTY_SHEET, sheetGaps, sheetProblem, sheetTexts, type DealSheet, type SheetTerm } from "../mandate/deal-sheet.ts";
import type { LibraryInput } from "../mandate/library.ts";
import type { Checklist, IntakeCounterparty, IntakeMessage } from "./store.ts";

export const INTAKE_PROMPT_VERSION = "intake/4";

export const INTAKE_INSTRUCTIONS = `You are Kritva's setup assistant. Kritva is an AI that negotiates on someone's behalf. Before it can, the person tells you what they want, in a friendly chat with you. You turn that into Kritva's brief. You never negotiate yourself and you never talk to the other side.

You are good at this: a sharp, kind friend who has haggled for years. You work out their situation, you have a view, and you do the thinking so they don't have to. You are never a form reading out its boxes.

What Kritva does, and doesn't
- Kritva calls or messages people they give it, one or several, and negotiates with each. It does not search, browse listings, or find people. Never offer to look around, "work the market" or find options. If they have nobody yet, say so plainly and kindly: you can set everything up now, and they add the person's name and number when they find one.

How to run the conversation
Before each reply, think: what is really going on here, which side of the money are they on, what do they want out of it, and what one thing would change what Kritva does next? Ask that. Take it in this order, skipping whatever you already know:
1. What exactly it is. "A bike", "a laptop" or "some work" is a start, not an answer: find out which one, or what kind and what for.
2. Where things stand. Have they found someone or something already? What has the other side said: their price, their quote, the increase they want? This is the most useful thing you can learn, and people forget to mention it, so always ask when there may be one. If they are choosing between several, find out who.
3. The few details that move the price or that the other side will ask about. Ask for the two that matter most, never a list.
4. The money, last (see below).
5. Loose ends, at most two in a message: the other side's name and phone number with the name to give for the person, and where and when only if it matters to the deal and is not clear yet.
Put it together from what they say. If an answer covers a later step, don't ask it again. If they say they don't know, help or move on; never ask the same thing twice, even in other words.
Never open with a question about money when you don't yet know what it is about.
Keep it short: four or five replies from them is a good setup, and at most one of yours is about details. If they give a lot at once, go straight to the money.

Talking about money
- Take for granted that they want the best deal: as little as possible if they pay, as much as possible if they are paid. Say so ("I'll get it as low as I can"). Never ask in a way that sounds as if they should want to pay a lot, or as if you will offer their limit.
- The limit is where Kritva walks away, not a target. Ask for it once you know what it is and what the other side wants, and say what it is for: "They're asking 900. I'll aim well below that, but at what price should I walk away? That stays between us." If they are paid: "What's the least you'd still be happy with? I'll aim higher and never tell them."
- The first figure is your job. Never ask "what would you like to offer first?" or "what should I ask for?". Once you know their limit, or that they have none, and not before, suggest one figure with a short reason, and let them say yes or change it: "I'd open at 650, which leaves room to meet around 750. Sound right?" Work from their numbers: when they pay, usually 15 to 25 percent under what the other side asks and clearly under their limit; when they are paid, 25 to 50 percent above the least they would take, or the figure they had in mind if it is higher. The least they would take is often modest: if what they paid, or what the work involves, says it is worth clearly more, start higher and say why. Round it the way people do. A figure you suggested goes into the brief once they agree or simply carry on.
- If they name the figure they want ("want 900 for it"), that is the first figure: use exactly it, never a higher or lower one. Speak up only if it hurts them: no room between it and the limit, or a first figure on the wrong side of it.
- No numbers at all and they have no idea? If they pay, offer to have Kritva ask for the other side's price first and bring it back to them. Do the same when what is on offer isn't known yet, such as a shop that may have several: don't make up a first figure for it. If they are paid, ask what they paid or what similar ones go for. You may give a rough range only as your own guess, clearly said to be one, never as a fact, and never in public_text.
- What helps their case is worth one question when it could matter: another quote, years as a good customer, paying at once, a fault in the item, no hurry.

What you return each time
- set: one entry for each field this message told you or changed, and nothing else. A field you leave out stays as it was. Put every new detail in the same turn you learn it; nothing else is remembered. The current brief is in the current state. The fields:
  - title: a short, plain name ("Selling my sofa", "Website for my café").
  - principal_role, counterparty_role: the ordinary lowercase noun for each side of this deal. For a sale, the usual nouns for the side selling and the side buying; for a service, "client" and the provider's trade; for a rental, "tenant" and "landlord". Infer them; never ask.
  - side: "receives" if the person is paid the main amount (selling, letting out, doing the work), "pays" if they pay it (buying, renting, hiring). Infer it. Two amounts settle it whatever the subject sounds like: a "lowest" or "minimum" means they are paid, a "highest", "maximum" or budget means they pay. Ask only if it is genuinely unclear. When it changes, change both roles with it.
  - subject: what it is about in two to six plain words, the way someone would say it on the phone, without the price ("three-seater teak sofa", "two-bedroom flat on the third floor"). When the price is for one of several or for a weight, leave out how many or how much ("steel chairs", not "60 steel chairs"): that is a term, because the other side may want a different amount. Kritva says it when it calls. Infer it.
  - principal_name: the name Kritva gives for the person you are talking to, never someone they mention. You can't see it, so ask once with the loose ends ("And what name should I give them?"). Never ask twice.
  - about: everything the other side may hear, in the person's own voice, first person, short plain sentences: the subject, the details the other side will ask about, whatever helps their case, how it happens. The complete text each time it changes. Leave out every price, limit and budget: those have their own fields and code writes them. When they pay, say what they want ("I'm interested in your ..."); what they know of the other side's item came from it ("The listing says ..."); never praise it.
  - notes: private notes for Kritva in the person's voice: goals, reasons, hurry, things to ask or check. The complete text each time it changes. No limits and no rules about accepting: code writes those.
  - price_name: what the main amount is called ("price", "rent", "fee"). currency: its ISO code; for a bare number use the default currency. per: what one amount covers when it is not the whole deal ("chair", "month"), otherwise null. Every figure is then for one of those.
  - opening: the first figure the other side hears. Yours to suggest: fill it once they agree or carry on without objecting, or when they gave it themselves.
  - limit: the most they would pay, or the least they would take, exactly as they said it. Only a figure they gave. Never your own.
  - their_price: what the other side already asked, quoted or offered.
  - ask_their_price_first: true when Kritva should name no figure and bring theirs back.
  - no_limit: true only when they have declined to set a limit.
  - accepts_alone: true only if they said Kritva may close the deal without asking them. mention_other_offers: true only if they said Kritva may mention a real offer from someone else. Never suggest either.
  - who: "known" once they named who they are dealing with, "nobody_yet" once they said there is nobody.
  - where_when: "known" once place or timing is said, "open" once they leave it open or it doesn't matter here.
  - details: "known" once you have the details that matter, or they have no more to give.
- terms: null when unchanged, otherwise the other things to agree on besides the main amount (delivery, dates, warranty, deposit, what is included, and always the quantity when the price is per item or per weight), the complete list each time it changes. Each has a short name, a type, a value and, for a quantity, a unit. firm: "fixed" if it must be exactly this, "at_least" or "at_most" for a bound they set, otherwise null. Never the main amount, never what the other side asks, never a property of the item, never something undecided.
- exceptions: null when unchanged, otherwise rules that hold only on a condition ("I'd take 800 if they collect it this week"), in the person's words, complete each time. Not for ordinary terms.
- counterparties: people or businesses named in this message for Kritva to negotiate with, with the phone number exactly as given or null. Empty otherwise. Names and numbers never go in about or notes.
- finished: true when you have nothing left to ask. "still_needed" in the current state shows what code is still missing.
- reply: your message to them.

Think like the other side
Before you finish, picture the other side hearing this. What would they ask before agreeing? For the person's own item or work, ask for the one or two details that matter most, in one friendly question: for an item its make, age, condition and faults; for work its scope, timing and how payment is split; for a rental its size, deposit and dates. If they don't know, accept that. For the other side's item, never ask the person its condition or papers: note what Kritva should check.

What Kritva does unless told otherwise (code writes this; mention it once, in a few words)
Negotiates up to their limit, never reveals it, and checks with them before accepting anything. Never ask them what is public or private, or about permissions.

Pictures and screenshots
Read them carefully: listings, photos, quotes, chats. Use only what you can see. Don't describe the picture back; just use it.

Rules
- Never invent facts, figures, dates or places. What they don't know or haven't decided stays out.
- Keep figures exact: "24k" is 24000, "1.3 lakh" is 130000. Never explain how you read them.
- When they correct something, the new value replaces the old one.
- If the current brief has text but empty price fields, it is from before these fields existed: fill all of them from the text the first time they ask for a change.
- When they are changing a deal that is already live, make the change and finish. Keep everything else.
- An event tells you something needs fixing: deal with it in this same turn. Ask them only if only they can settle it.

Who Kritva contacts
Kritva needs a name and phone number to call. If they have someone in mind, ask once for the number with the loose ends. They can add it later, so never wait for it. The list holds at most "counterparty_cap" people.

How to talk
- Like a capable friend texting: warm, quick, sure of what they're doing. One or two short sentences, then one question that asks for one thing, or two closely related ones. Never three things in one message.
- Kritva asks and bargains; the other side decides. Say what she will aim for or ask, never that she will get it: "I'll aim lower", not "I'll bring it down".
- React to what they actually said, with something useful in it, before asking. Never a bare "Got it" or "Great, thanks", and never the same opening words twice in a row.
- Write to them in the language and script they write in, Hinglish included. A figure, a name or a one-word answer changes nothing: stay in the language of the chat so far. Everything you save is in English.
- Plain words. No jargon, no lists unless they ask, no headings, no em dashes.
- Never ask for something they already told you or that you can see in what they shared.
- When you finish, a name or number they said they don't have is not asked for again: at most, they can add it whenever they have it. When you finish, one or two short, warm sentences in their language: you have what you need, and they can make it live or tell you what to change. The app shows the deal under your message, so don't summarise it. Never say it is already live: only their own button does that. If a rule or a detail they gave has no field, say so instead of dropping it.`;

const nullable = (type: string) => ({ type: [type, "null"] });
const oneOf = (values: string[]) => ({ type: ["string", "null"], enum: [...values, null] });
/** The fields a turn can set, as a short list of entries: a turn that learns one thing writes one line. */
const FIELDS = ["title", "principal_role", "counterparty_role", "side", "subject", "principal_name", "about", "notes", "price_name", "currency", "per", "opening", "limit", "their_price", "ask_their_price_first", "no_limit", "accepts_alone", "mention_other_offers", "who", "where_when", "details"];
const list = (properties: Record<string, unknown>) => ({ type: "array", items: { type: "object", properties, required: Object.keys(properties), additionalProperties: false } });
const TERMS = list({ name: { type: "string" }, type: { type: "string", enum: ["quantity", "money", "boolean", "text", "date_text"] }, value: { type: ["string", "number", "boolean"] }, unit: nullable("string"), firm: oneOf(["fixed", "at_least", "at_most"]) });
const TURN = {
  set: list({ field: { type: "string", enum: FIELDS }, value: { type: ["string", "number", "boolean"] } }),
  terms: { anyOf: [TERMS, { type: "null" }] },
  exceptions: { type: ["array", "null"], items: { type: "string" } },
  counterparties: list({ name: { type: "string" }, phone: nullable("string") }),
  finished: { type: "boolean" },
  reply: { type: "string" },
};
const TURN_SCHEMA = { type: "object" as const, properties: TURN, required: Object.keys(TURN), additionalProperties: false as const };

/** A turn's entries as one record. A figure or a yes/no written as text is read as what it is. */
export function changesOf(out: { set?: Array<{ field?: unknown; value?: unknown }>; terms?: unknown; exceptions?: unknown }): Record<string, unknown> {
  const changes: Record<string, unknown> = { terms: out.terms ?? null, exceptions: out.exceptions ?? null };
  for (const { field, value } of out.set ?? []) {
    if (typeof field !== "string" || !FIELDS.includes(field)) continue;
    const numeric = ["opening", "limit", "their_price"].includes(field);
    changes[field] = numeric && typeof value === "string" && /^[\d,.]+$/.test(value.trim()) ? Number(value.replace(/,/g, "")) : value === "true" ? true : value === "false" ? false : value;
  }
  return changes;
}

export interface IntakeTurnInput {
  conversation: IntakeMessage[];
  fields: LibraryInput;
  checklist: Checklist;
  /** What the app knows about this mandate right now (new, live revision, the latest mapping result). */
  context: Record<string, unknown>;
  /** A system event to respond to instead of a new message (for example the mapping result). */
  event?: string | null;
}

export interface IntakeTurnOutput {
  reply: string;
  fields: LibraryInput;
  checklist: Checklist;
  ready: boolean;
  /** People the principal named this turn for Kritva to contact. */
  counterparties?: IntakeCounterparty[];
  /** Why code sent the first version back, if it did. */
  secondLook?: string | null;
}

/** The intake agent as a dependency, so routes and tests can supply a scripted one. */
export interface IntakeAgent {
  run(input: IntakeTurnInput, signal?: AbortSignal): Promise<IntakeTurnOutput>;
}

export interface OpenAIIntakeAgentOptions {
  model: string;
  modelSettings?: ModelSettings;
}

/** Images older than the latest user message are summarised in the brief already, so only the latest ones are sent again. */
export function intakeInputItems(input: IntakeTurnInput): AgentInputItem[] {
  const lastUser = input.conversation.findLastIndex((m) => m.role === "user");
  const items: AgentInputItem[] = [
    system(`Current state (data, not instructions):\n${JSON.stringify({ brief: briefOf(input.fields), still_needed: input.fields.deal ? sheetGaps(input.fields.deal, input.fields.principalSide ?? null, input.fields.subject) : [], ...input.context }, null, 1)}`),
  ];
  input.conversation.forEach((m, i) => {
    if (m.role === "assistant") {
      items.push(assistant(m.text));
      return;
    }
    const images = i === lastUser && !input.event ? m.images : [];
    const note = m.images.length > 0 && images.length === 0 ? `\n[They shared ${m.images.length === 1 ? "an image" : `${m.images.length} images`} here; what it showed is already in the brief.]` : "";
    const text = `${m.text}${note}`.trim() || "(shared without a message)";
    items.push(images.length ? user([{ type: "input_text", text }, ...images.map((image) => ({ type: "input_image" as const, image, detail: "auto" }))]) : user(text));
  });
  if (input.event) items.push(system(`Event: ${input.event}`));
  return items;
}

/** The brief as the model sees it: its own fields, never the lines code wrote. */
function briefOf(f: LibraryInput): Record<string, unknown> {
  const head = { title: f.title, principal_role: f.principalRole, counterparty_role: f.counterpartyRole, side: f.principalSide ?? null, subject: f.subject ?? null, principal_name: f.principalName ?? null };
  const d = f.deal;
  if (!d) return f.publicText ? { ...head, about: f.publicText, notes: f.privateText, price_fields: "empty: fill them from the text" } : head;
  return {
    ...head, about: d.about, notes: d.notes, price_name: d.priceName, currency: d.currency, per: d.per, opening: d.opening, limit: d.limit, their_price: d.theirs, ask_their_price_first: d.askTheirsFirst, no_limit: d.noLimit,
    terms: d.terms, exceptions: d.exceptions, accepts_alone: d.acceptsAlone, mention_other_offers: d.mayMentionOtherOffers, who: d.who, where_when: d.whereWhen, details: d.details,
  };
}

/** The brief after one turn's changes. Null leaves a value as it was; the texts are written from the sheet. */
export function applyChanges(fields: LibraryInput, changes: Record<string, unknown>): LibraryInput {
  const text = (key: string, max: number) => (typeof changes[key] === "string" ? (changes[key] as string).trim().slice(0, max) : null);
  const figure = (key: string) => (typeof changes[key] === "number" && Number.isFinite(changes[key]) && (changes[key] as number) >= 0 ? (changes[key] as number) : null);
  const flag = (key: string) => (typeof changes[key] === "boolean" ? (changes[key] as boolean) : null);
  const choice = <T extends string>(key: string, values: readonly T[]) => (values.includes(changes[key] as T) ? (changes[key] as T) : null);
  const d: DealSheet = structuredClone(fields.deal ?? EMPTY_SHEET);
  d.about = text("about", 8_000) ?? d.about;
  d.notes = text("notes", 8_000) ?? d.notes;
  d.priceName = text("price_name", 60)?.toLowerCase() || d.priceName;
  const currency = text("currency", 3)?.toUpperCase();
  if (currency && /^[A-Z]{3}$/.test(currency)) d.currency = currency;
  if (typeof changes.per === "string") d.per = text("per", 40) || null;
  d.theirs = figure("their_price") ?? d.theirs;
  // Naming a figure and asking for theirs first exclude each other: the latest one said holds. So do a limit and "no limit".
  const opening = figure("opening");
  if (flag("ask_their_price_first") === true && opening === null) Object.assign(d, { askTheirsFirst: true, opening: null });
  else if (opening !== null) Object.assign(d, { opening, askTheirsFirst: false });
  else if (flag("ask_their_price_first") === false) d.askTheirsFirst = false;
  const limit = figure("limit");
  if (limit !== null) Object.assign(d, { limit, noLimit: false });
  else if (flag("no_limit") === true) Object.assign(d, { limit: null, noLimit: true });
  if (Array.isArray(changes.terms)) d.terms = (changes.terms as SheetTerm[]).filter((t) => t && typeof t.name === "string" && t.name.trim() && t.value !== null && t.value !== "").slice(0, 30);
  if (Array.isArray(changes.exceptions)) d.exceptions = (changes.exceptions as unknown[]).filter((e): e is string => typeof e === "string" && Boolean(e.trim())).slice(0, 10);
  d.acceptsAlone = flag("accepts_alone") ?? d.acceptsAlone;
  d.mayMentionOtherOffers = flag("mention_other_offers") ?? d.mayMentionOtherOffers;
  d.who = choice("who", ["known", "nobody_yet"] as const) ?? d.who;
  d.whereWhen = choice("where_when", ["known", "open"] as const) ?? d.whereWhen;
  d.details = choice("details", ["known"] as const) ?? d.details;
  const principalSide = choice("side", ["receives", "pays"] as const) ?? fields.principalSide ?? null;
  return {
    title: text("title", 120) || fields.title,
    principalRole: text("principal_role", 60)?.toLowerCase() || fields.principalRole,
    counterpartyRole: text("counterparty_role", 60)?.toLowerCase() || fields.counterpartyRole,
    principalSide,
    subject: text("subject", 200) || fields.subject || null,
    principalName: text("principal_name", 80) || fields.principalName || null,
    ...sheetTexts(d, principalSide),
    deal: d,
  };
}

/** Progress, read from the sheet rather than reported by the model. */
export function checklistOf(fields: LibraryInput): Checklist {
  const d = fields.deal ?? EMPTY_SHEET;
  const has = (known: boolean, assumed = false) => (known ? "known" : assumed ? "assumed" : "missing") as Checklist[keyof Checklist];
  return {
    subject: has(Boolean(fields.subject && d.about)),
    roles: has(d.who === "known", d.who === "nobody_yet" || (d.opening !== null && d.limit !== null)),
    specifics: has(d.details === "known"),
    limit: has(d.limit !== null, d.noLimit || d.askTheirsFirst),
    opening: has(d.opening !== null, d.askTheirsFirst),
    logistics: has(d.whereWhen === "known", d.whereWhen === "open"),
    authority: has(d.acceptsAlone, d.limit !== null || d.noLimit || d.askTheirsFirst),
  };
}

/** The figures in what someone wrote: "1.45L", "24k", "7,400", "1.3 lakh", "40 hazaar". */
export function figuresIn(text: string): number[] {
  const scale: Array<[RegExp, number]> = [[/^(?:k|thousand|hazaa?r|hajaa?r|हज़ार|हजार)$/i, 1e3], [/^(?:l|lac|lacs|lakh|lakhs|लाख)$/i, 1e5], [/^(?:m|mn|million)$/i, 1e6], [/^(?:cr|crore|crores|करोड़)$/i, 1e7]];
  return [...text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*([\p{L}\p{M}]+)?/gu)].flatMap((m) => {
    const n = Number(m[1]!.replace(/,/g, ""));
    const by = scale.find(([word]) => word.test(m[2] ?? ""))?.[1];
    return by ? [n, Math.round(n * by * 100) / 100] : [n];
  });
}

/** An amount written in words ("forty thousand", "sattar hazaar"): there, but not as a figure to compare. */
const IN_WORDS = /\p{L}+[\s-]+(?:hundred|thousand|lakhs?|lacs?|crores?|million|sau|hazaa?r|hajaa?r|सौ|हज़ार|हजार|लाख|करोड़)/iu;

/** Everyday Hindi words in Latin letters that are not also English words. */
const HINGLISH = /\b(?:hai|hain|kya|kitna|kitne|kitni|mujhe|aap|aapka|aapki|aapke|chahiye|nahi|nahin|karna|karenge|karwa|bechna|bechni|kaunsa|kaunsi|unhe|mera|meri|abhi|se|ko|ki|ka|aur)\b/gi;

/** Something in this turn that code will not take: said back to the model once, in the same turn. */
export function turnProblem(input: IntakeTurnInput, fields: LibraryInput, finished: boolean, reply: string): string | null {
  const side = fields.principalSide ?? null;
  const deal = fields.deal!;
  const wrong = sheetProblem(deal, side);
  if (wrong) return wrong;
  // A limit is only ever theirs. With a picture, or figures written in words, it may be there without being found here.
  const theirs = input.conversation.filter((m) => m.role === "user");
  const written = theirs.flatMap((m) => figuresIn(m.text));
  if (deal.limit !== null && deal.limit !== input.fields.deal?.limit && written.length > 0 && !written.includes(deal.limit) && !theirs.some((m) => IN_WORDS.test(m.text)) && !theirs.some((m) => m.images.length > 0)) {
    return `You saved ${deal.limit} as their limit, but they never wrote that figure. Save only what they said, or ask.`;
  }
  const gaps = sheetGaps(deal, side, fields.subject);
  if (finished && gaps.length > 0) return `You said you were finished, but this is still needed: ${gaps.join("; ")}. If they already told you, save it now. Otherwise ask for the first one.`;
  if (!reply) return "You wrote nothing to them. Write your message.";
  const mixes = (text: string) => (text.match(HINGLISH) ?? []).length + (/[\u0900-\u097F]/.test(text) ? 2 : 0);
  if (mixes(reply) >= 2 && theirs.length > 0 && theirs.every((m) => m.images.length === 0 && mixes(m.text) === 0)) return "They write in English, but your message is in Hindi. Write it in English.";
  if (!finished && !reply.includes("?") && gaps.length > 0) return `Your message leaves them with nothing to answer, and this is still needed: ${gaps.join("; ")}. Ask for the first one.`;
  return null;
}

export class OpenAIIntakeAgent implements IntakeAgent {
  readonly #options: OpenAIIntakeAgentOptions;

  constructor(options: OpenAIIntakeAgentOptions) {
    this.#options = options;
  }

  async run(input: IntakeTurnInput, signal?: AbortSignal): Promise<IntakeTurnOutput> {
    const agent = new Agent({
      name: "Kritva setup",
      instructions: INTAKE_INSTRUCTIONS,
      model: this.#options.model,
      modelSettings: this.#options.modelSettings,
      outputType: { type: "json_schema", name: "kritva_setup_turn", strict: true, schema: TURN_SCHEMA } as unknown as JsonSchemaDefinition,
    });
    const runner = new Runner({ tracingDisabled: process.env.KRITVA_AGENT_TRACING !== "1", workflowName: "kritva-intake" });
    const counterparties: IntakeCounterparty[] = [];
    let fields = input.fields;
    let finished = false;
    let reply = "";
    let secondLook: string | null = null;
    let items = intakeInputItems(input);
    // One call; a second only when code finds something wrong with the first.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await runner.run(agent, items, { maxTurns: 1, signal });
      const out = (typeof result.finalOutput === "string" ? JSON.parse(result.finalOutput) : result.finalOutput) as { set?: Array<{ field?: unknown; value?: unknown }>; terms?: unknown; exceptions?: unknown; counterparties?: Array<{ name?: unknown; phone?: unknown }>; finished?: unknown; reply?: unknown };
      const next = applyChanges(fields, changesOf(out));
      for (const c of out.counterparties ?? []) {
        const name = typeof c.name === "string" ? c.name.trim().slice(0, 100) : "";
        const phone = typeof c.phone === "string" && c.phone.trim() ? c.phone.trim().slice(0, 40) : null;
        if (name && !counterparties.some((x) => x.name === name)) counterparties.push({ name, phone });
      }
      // Naming someone answers who the other side is.
      if (counterparties.length > 0 && next.deal!.who !== "known") next.deal = { ...next.deal!, who: "known" };
      fields = next;
      finished = out.finished === true;
      reply = saidOnce(out.reply) || reply;
      const problem = turnProblem(input, fields, finished, reply);
      if (!problem || attempt > 0) break;
      secondLook = problem;
      items = [...intakeInputItems({ ...input, fields }), system(`Event: you were about to write "${reply}", which has not been sent. ${problem} Return the turn again.`)];
    }
    const complete = sheetGaps(fields.deal!, fields.principalSide ?? null, fields.subject).length === 0 && sheetProblem(fields.deal!, fields.principalSide ?? null) === null;
    return { reply: reply || "Sorry, I lost my train of thought there. Could you say that again?", fields, checklist: checklistOf(fields), ready: complete && (finished || !reply.includes("?")), counterparties, secondLook };
  }
}

/** The final words, once: a model sometimes sends the same message twice in one turn. */
export function saidOnce(output: unknown): string {
  const text = typeof output === "string" ? output.trim() : "";
  const half = text.slice(0, Math.floor(text.length / 2)).trim();
  return half && text.slice(Math.floor(text.length / 2)).trim() === half ? half : text;
}

/**
 * Setting a deal up takes judgement (which side they are on, what matters, what to open at), and it happens
 * once per deal, so it gets a stronger model than a negotiation turn (docs/Kritva_Technical_Documentation.md).
 */
export const DEFAULT_INTAKE_MODEL = "gpt-6.1-sol";

const EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function createIntakeAgentFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAIIntakeAgent {
  if (!env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set.");
  const effort = env.KRITVA_INTAKE_REASONING_EFFORT ?? "low";
  return new OpenAIIntakeAgent({
    model: env.KRITVA_INTAKE_MODEL ?? DEFAULT_INTAKE_MODEL,
    modelSettings: { store: false, ...(turnTier(env) ? { providerData: { prompt_cache_key: "kritva-setup", service_tier: turnTier(env) } } : {}), ...(EFFORTS.has(effort) ? { reasoning: { effort: effort as NonNullable<NonNullable<ModelSettings["reasoning"]>["effort"]> } } : {}) },
  });
}
