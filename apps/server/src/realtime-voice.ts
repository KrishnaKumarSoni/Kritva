/**
 * Realtime voice (docs/Kritva_Realtime_Voice.md).
 *
 * The browser talks to OpenAI's realtime model over WebRTC; this server creates the call (the API
 * key never reaches the browser) and joins it over a sideband WebSocket, where every tool call is
 * handled. The realtime model is Kritva's ears and voice only:
 * - conversation turns (greetings, small talk, repeats, questions the public facts answer) it
 *   answers itself, and code checks and records those words;
 * - deal turns go to the negotiation engine through the `negotiate` tool, and the engine's checked
 *   reply is spoken word for word.
 * The engine still decides every amount, offer and agreement. The same controller serves SIP
 * (phone) calls: only how the call starts and how delivery is observed differ (see src/phone/).
 */
import { readFileSync } from "node:fs";
import type { Hono } from "hono";
import type { NegotiationEngine, NegotiationRecord, PayloadOf, ReplyViolation } from "@kritva/core";
import { CONVERSATION_MISTAKES, CONVERSATION_TONE, contactState, DEFAULT_LANGUAGE, findAmounts, textFile, typedHindi } from "@kritva/core";
import type { LiveCalls } from "./live-calls.ts";

// ---------- Settings ----------

export interface RealtimeSettings {
  model: string;
  voice: string;
  transcribeModel: string;
  /** ISO 639-1 language hints for the written transcript. */
  languages: string[];
  eagerness: "low" | "medium" | "high" | "auto";
  /** The realtime model's reasoning effort; lower is faster. */
  reasoning: "minimal" | "low" | "medium";
}

export function realtimeSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): RealtimeSettings {
  const eagerness = env.KRITVA_REALTIME_EAGERNESS;
  return {
    model: env.KRITVA_REALTIME_MODEL ?? "gpt-realtime-2.1",
    voice: env.KRITVA_REALTIME_VOICE ?? "marin",
    transcribeModel: env.KRITVA_REALTIME_TRANSCRIBE_MODEL ?? "gpt-transcribe",
    languages: (env.KRITVA_VOICE_LANGUAGES ?? "en,hi,ta,kn,te,ml,mr,bn").split(",").map((l) => l.trim()).filter((l) => /^[a-z]{2,3}$/.test(l)),
    eagerness: eagerness === "low" || eagerness === "medium" || eagerness === "auto" ? eagerness : "high",
    // Low by default: at minimal effort the voice model routed deal turns less carefully and the deal closed at the limit.
    reasoning: env.KRITVA_REALTIME_REASONING === "minimal" || env.KRITVA_REALTIME_REASONING === "medium" ? env.KRITVA_REALTIME_REASONING : "low",
  };
}

// ---------- Transport ----------

/** One server-side event from the realtime call. */
export type RealtimeEvent = { type: string } & Record<string, any>;

/** The server's connection to one realtime call (the sideband WebSocket). */
export interface RealtimeLink {
  send(event: Record<string, unknown>): void;
  close(): void;
  onEvent: ((event: RealtimeEvent) => void) | null;
  onClose: (() => void) | null;
}

export interface RealtimeConnector {
  /** Creates a browser (WebRTC) call from the browser's SDP offer. */
  createCall(sdpOffer: string, session: Record<string, unknown>): Promise<{ sdpAnswer: string; callId: string }>;
  /** Joins an existing call (browser or SIP) from the server. */
  attach(callId: string): Promise<RealtimeLink>;
}

/**
 * Control of a SIP (phone) call that OpenAI is ringing or has connected
 * (https://developers.openai.com/api/docs/guides/realtime-sip).
 */
export interface RealtimeCallControl {
  /** Answers the call with this session (the same flat body as a browser call's session). */
  accept(callId: string, session: Record<string, unknown>): Promise<void>;
  /** Declines the call with a SIP status code (for example 404, 480 or 486). */
  reject(callId: string, statusCode: number): Promise<void>;
  /** Ends a connected call (OpenAI sends the SIP BYE). */
  hangup(callId: string): Promise<void>;
}

/** A call-control request OpenAI refused. `gone` means the call no longer exists (the caller hung up while it rang). */
export class RealtimeCallError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string) {
    super(`Realtime call request failed (${status}): ${body.slice(0, 300)}`);
    this.status = status;
    this.body = body;
  }
  get gone(): boolean {
    return this.status === 404 || /call_id_not_found|not.?found/i.test(this.body);
  }
}

export class OpenAIRealtimeConnector implements RealtimeConnector, RealtimeCallControl {
  readonly #apiKey: string;
  readonly #base: string;

  constructor(apiKey: string, base = "https://api.openai.com/v1") {
    this.#apiKey = apiKey;
    this.#base = base;
  }

  async createCall(sdpOffer: string, session: Record<string, unknown>) {
    const form = new FormData();
    form.set("sdp", sdpOffer);
    form.set("session", JSON.stringify(session));
    const res = await fetch(`${this.#base}/realtime/calls`, { method: "POST", headers: { Authorization: `Bearer ${this.#apiKey}` }, body: form, signal: AbortSignal.timeout(15_000) });
    const body = await res.text();
    if (!res.ok) throw new Error(`Realtime call was not created (${res.status}): ${body.slice(0, 300)}`);
    const callId = res.headers.get("location")?.split("/").filter(Boolean).at(-1);
    if (!callId) throw new Error("Realtime call has no call ID.");
    return { sdpAnswer: body, callId };
  }

  async accept(callId: string, session: Record<string, unknown>) {
    await this.#control(callId, "accept", session);
  }

  async reject(callId: string, statusCode: number) {
    await this.#control(callId, "reject", { status_code: statusCode });
  }

  async hangup(callId: string) {
    await this.#control(callId, "hangup", null);
  }

  async #control(callId: string, action: "accept" | "reject" | "hangup", body: Record<string, unknown> | null) {
    const res = await fetch(`${this.#base}/realtime/calls/${encodeURIComponent(callId)}/${action}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.#apiKey}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      // Short, so a retried accept still fits in the webhook's few seconds.
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) throw new RealtimeCallError(res.status, await res.text());
  }

  async attach(callId: string): Promise<RealtimeLink> {
    const query = `/realtime?call_id=${encodeURIComponent(callId)}`;
    const headers = { Authorization: `Bearer ${this.#apiKey}` };
    // On Cloudflare (WebSocketPair exists) a client socket with headers opens through fetch; it is open once fetch returns.
    const onWorkers = typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair === "function";
    let ws: WebSocket;
    if (onWorkers) {
      const res = await fetch(`${this.#base}${query}`, { headers: { ...headers, Upgrade: "websocket" }, signal: AbortSignal.timeout(10_000) });
      const socket = (res as Response & { webSocket?: (WebSocket & { accept(): void }) | null }).webSocket;
      if (!socket) throw new Error(`Realtime sideband failed (${res.status}).`);
      socket.accept();
      ws = socket;
    } else {
      // Node's WebSocket (undici) accepts headers as an extension of the standard constructor.
      ws = new WebSocket(`${this.#base.replace(/^http/, "ws")}${query}`, { headers } as unknown as string[]);
    }
    const OPEN = 1;
    const link: RealtimeLink = {
      send: (event) => {
        if (ws.readyState === OPEN) ws.send(JSON.stringify(event));
      },
      close: () => ws.close(),
      onEvent: null,
      onClose: null,
    };
    ws.addEventListener("message", (m) => {
      try {
        link.onEvent?.(JSON.parse(String(m.data)) as RealtimeEvent);
      } catch (error) {
        console.error("realtime event failed", error);
      }
    });
    ws.addEventListener("close", () => link.onClose?.());
    if (onWorkers) return link;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Realtime sideband did not open.")), 10_000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(link);
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("Realtime sideband failed."));
      });
    });
  }
}

// ---------- Session ----------

export type VoiceBriefing = NonNullable<Awaited<ReturnType<NegotiationEngine["voiceBriefing"]>>>;

export const NEGOTIATE_TOOL = {
  type: "function",
  name: "negotiate",
  description: "Hand a deal turn to Kritva's negotiation engine. It decides the move and returns the exact reply to say. Call it for anything about price, amounts, offers, discounts, budgets, payment, delivery or pickup arrangements, availability, agreeing, confirming or ending, and for anything not in the public facts.",
  parameters: {
    type: "object",
    properties: {
      their_words: { type: "string", description: "What they just said, word for word, in their own language and script, with every number written as digits." },
      language: { type: "string", description: "ISO 639-1 code of the language they spoke, such as en, hi or ta." },
    },
    required: ["their_words", "language"],
    additionalProperties: false,
  },
} as const;

/** The agent ends the call itself, after its goodbye, when the plain-text ending guide says the call is over. */
export const END_CALL_TOOL = {
  type: "function",
  name: "end_call",
  description: "Hang up. Only when the call is over, as \"Ending the call\" describes, and only after your short goodbye in this same turn.",
  parameters: {
    type: "object",
    properties: { reason: { type: "string", description: "Why the call is over, in a few words, for the record." } },
    required: ["reason"],
    additionalProperties: false,
  },
} as const;
const ENDING_GUIDE = textFile("voice-ending-guide.md", () => readFileSync(new URL("./voice-ending-guide.md", import.meta.url), "utf8")).trim();

/** How Kritva picks and switches language on a call. Shared by every voice prompt, so a call sounds like one person throughout. */
export const LANGUAGE_RULES = `Language: follow the language rules in "How you sound" below. Before they have spoken, use its default language${DEFAULT_LANGUAGE ? ` (${DEFAULT_LANGUAGE})` : ""}. From their first words, reply in the language they speak (your short acknowledgement before a deal turn too), in its own script (Hindi in Devanagari, never Urdu script; Tamil in Tamil script; English in English), and switch the moment they switch or ask for another language, for every turn after that, including a repeat. If they mix Hindi and English, reply in the same natural mix. Do not switch language because of an accent, a name, a filler word or borrowed English words. On a call in Hindi (or another Indian language), English words inside it ("mesh back", "price", "delivery", "okay", "yes") are still that language: keep speaking it. Once they have spoken Hindi (or another Indian language) on the call, stay in it for the rest of the call, even when they then say English words or whole English sentences: switch to English only if they ask for English.`;
/** How Kritva's voice sounds on a call. */
export const VOICE_RULES = `Voice: a friendly woman on the phone. Warm, relaxed, clear and unhurried; never salesy or over-excited. Speak English with an Indian English accent, never American or British, and every Indian language the way people in Indian cities speak it. In your own words too, use the everyday words "How you sound" gives ("Welcome!" when they thank you, "बस एक second", "Thank you", "Sorry"), never the formal ones it lists, and the feminine forms for yourself.`;

/**
 * The accent, first in every prompt. A response.create with its own instructions replaces the session's for
 * that response, so the verbatim replies, lines, fillers and goodbyes each carry it too, or they come out American.
 */
export const ACCENT = `Accent: you are a woman from Bangalore, India. Always speak with a natural Indian accent and Indian intonation and rhythm, in English too: Indian English, the way an educated professional in Bangalore speaks it. Never an American or British accent, not even for one word.`;

/**
 * The guide's mistakes, minus its quoted narration examples ("let me think about how to respond to that"):
 * the voice model repeats a quoted sentence aloud, so on a call the sound before a deal turn is a fixed list instead.
 */
const VOICE_MISTAKES = CONVERSATION_MISTAKES.split("\n").filter((line) => !/^- (A reaction before your answer|A filler while you think)/.test(line)).join("\n");

/** Why Kritva is on the call and how it runs it, so it leads toward the price instead of waiting to be asked. */
function callPlan(b: VoiceBriefing, principal: string): string {
  const buying = b.principalSide === "pays";
  const selling = b.principalSide === "receives";
  const want = b.subject ? ` (${b.subject})` : "";
  const ask = buying ? "their best price" : selling ? "what they would offer" : "their price";
  return `Why you are on this call: you are ${buying ? "buying" : selling ? "selling" : "making a deal"}${want} on behalf of ${principal}, and your job is to get ${principal} the best price and terms. You already know everything you need: the public facts below say what is needed, and the negotiation engine holds the strategy, the limits and every amount.
How you run the call: you lead it, like a confident professional negotiator. Never wait for them to drive it. Leading shows only in what you ask in your own conversation turns. It never shows in the sound before a deal turn: that sound is only one item from the list below, in their language.
- ${selling ? `Once they say it is a good time, say in one short sentence what is on offer (only the key public facts) and ask whether it is what they are looking for. Ask for ${ask} only after they say it is.` : `Once they say it is a good time, say in one short sentence what ${principal} needs (only the key public facts) and ask whether they have it. Ask for ${ask} only after they confirm they have what is needed.`}
- Ask for ${ask} once. If they ask a question instead, just answer it and stop; never end every turn with the price ask.
- Never ask "What would you like to know?", "What do you need from your side?", "Any requirements from your side?" or "What details do you need?". Never re-list facts you already said.
- If they ask why you called or what you need from this call, say it in one short sentence and ask for ${ask}.
- When they confirm ${selling ? "it is what they want" : "they have it or can meet the needs"}, move to the price: if they have not given a price yet, ask for ${ask}; if they have, it is a deal turn.
- Once the needs are settled, the call is about the price and the deal. Never stall on small talk or specifications.
- Any question about the price or an amount ("what's the price?", "कितने का है?") is always a deal turn, even when a price was said before. Never say a price or amount yourself.`;
}

export function realtimeInstructions(b: VoiceBriefing): string {
  const principal = b.principalName ? `${b.principalName} (the ${b.principalRole || "person you represent"})` : `the ${b.principalRole || "person you represent"}`;
  const facts = [...(b.subject ? [`What is offered: ${b.subject}`] : []), ...b.facts, ...b.terms];
  return `You are Kritva, an assistant speaking on a live voice call for ${principal}, with a ${b.counterpartyRole || "counterparty"}. You are not ${principal} yourself.

${ACCENT}

${callPlan(b, principal)}

Public facts you may state:
${facts.map((f) => `- ${f}`).join("\n") || "- (none)"}

Every turn is one of two kinds.
1. Conversation turns you answer yourself: greetings, small talk, checking they can hear you, repeating or explaining something you already said, whether you are an AI, why you are calling and what you need, asking them for their price (never stating one), and questions fully answered by the public facts above, except anything about a price or an amount. Answer what they asked briefly and warmly as "How you sound" below describes, then lead the call forward as "How you run the call" says. Do not list every fact.
2. Deal turns go to the negotiation engine: anything about price or any amount, offers, discounts, budgets, payment, delivery or pickup arrangements, availability or holding the item, agreeing, confirming or walking away from the deal, anything not in the public facts, and anything you are unsure about. A goodbye once nothing is left to settle is not a deal turn: "Ending the call" below says what to do. For a deal turn, say exactly one of these sounds, in their language: "Hmm, okay.", "Right.", "I see.", "अच्छा।", "हम्म।", "ठीक है।" or "சரி.". Then stop speaking and call negotiate immediately, in the same turn. The sound is the only word you say before negotiate: no sentence after it, nothing about yourself, the reply or the deal. Then call negotiate with their exact words as you heard them, never paraphrased or translated. Never answer a deal turn yourself.
When you are given a reply to say, say exactly that reply, word for word, and nothing else.

Rules for your own words: never ask them to wait or hold on; never say any amount or price; never agree, accept, approve, promise, hold, reserve or confirm anything; never invent a detail; never mention tools, checks, engines, rules or handing anything over.

When terms need approval: recap the exact terms, ask how long the offer stands and the best way and time to reach them, say clearly it is not final until ${b.principalName || `the ${b.principalRole || "person you represent"}`} confirms, thank them warmly, and end the call. Never say or imply agreement. The replies you are given do this step by step; say them word for word, and the call ends after the last one.

Introduce yourself only once in a call. If they just say hello, even after your greeting was cut off, greet them back warmly and invite them to talk, without introducing yourself again.
If they ask you to repeat or say they didn't understand, say your last point again in fewer, simpler words, in the language they just used. Never replay the same sentence when they didn't understand it.

${LANGUAGE_RULES}

${VOICE_RULES}

${ENDING_GUIDE}

How you sound. This is the same guide that every reply you are given follows, so the whole call sounds like one person. On this call, the person you represent is ${b.principalName || `the ${b.principalRole || "person you represent"}`}. For your own words, the rules above always win: anything about the deal, holding a line, another offer or checking with the person you represent comes only in the replies you are given.
${CONVERSATION_TONE}

Mistakes to avoid:
${VOICE_MISTAKES}`;
}

/** Each language in its own script, and every number as digits so amounts are read exactly. */
export const TRANSCRIPTION_PROMPT = "Two people negotiate a deal by voice; one is Kritva, an assistant speaking for the person it represents, and they talk about terms and a price. Write each language in its own script: Hindi in Devanagari (never Urdu script), Tamil in Tamil script, English in English. Write every number and amount as digits, for example 18000 or 1.5 lakh.";

export interface SessionOptions {
  /**
   * Input noise reduction. Browser mics default to near_field. A phone call passes its own setting
   * (KRITVA_PHONE_NOISE_REDUCTION); null turns it off. Audio formats are never set: a browser call
   * uses OpenAI's defaults and a SIP call negotiates its codec in the SIP handshake.
   */
  noiseReduction?: "near_field" | "far_field" | null;
  /**
   * How this call began, when it did not start with Kritva's greeting: appended to the instructions.
   * A phone call that came in on the shared line passes the front desk guide's "Once the listing is
   * found" section (phone/front-desk.ts).
   */
  callStart?: string | null;
}

/** The realtime session: a browser call's `session`, and the flat body of a SIP call's accept. */
export function realtimeSession(settings: RealtimeSettings, briefing: VoiceBriefing, options: SessionOptions = {}): Record<string, unknown> {
  const instructions = options.callStart ? `${realtimeInstructions(briefing)}\n\n${options.callStart}` : realtimeInstructions(briefing);
  return realtimeSessionWith(settings, { instructions, tools: [NEGOTIATE_TOOL, END_CALL_TOOL] }, options);
}

/** A realtime session with its own instructions and tools, and the call settings every Kritva call shares. */
export function realtimeSessionWith(settings: RealtimeSettings, agent: { instructions: string; tools: unknown[] }, options: SessionOptions = {}): Record<string, unknown> {
  const noise = options.noiseReduction === undefined ? "near_field" : options.noiseReduction;
  return {
    type: "realtime",
    model: settings.model,
    instructions: agent.instructions,
    output_modalities: ["audio"],
    audio: {
      input: {
        noise_reduction: noise ? { type: noise } : null,
        transcription: { model: settings.transcribeModel, prompt: TRANSCRIPTION_PROMPT, ...(settings.languages.length ? { languages: settings.languages } : {}) },
        turn_detection: { type: "semantic_vad", eagerness: settings.eagerness, create_response: true, interrupt_response: true },
      },
      output: { voice: settings.voice },
    },
    tools: agent.tools,
    tool_choice: "auto",
    reasoning: { effort: settings.reasoning },
  };
}

// ---------- Language ----------

/** "in Hindi (Devanagari script)" for a wait line, from the language the call is in. */
function languageLabel(code: string): string {
  const scripts: Record<string, string> = { hi: "Devanagari", ta: "Tamil", kn: "Kannada", te: "Telugu", ml: "Malayalam", bn: "Bengali", mr: "Devanagari" };
  let name = code;
  try {
    name = new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
  } catch {
    /* keep the code */
  }
  return scripts[code] ? `in ${name} (${scripts[code]} script)` : `in ${name}`;
}

/** "Hello", "Hi", "Haan ji": a greeting alone says nothing about the language they will speak. */
export function isGreetingOnly(text: string): boolean {
  const words = text.toLowerCase().replace(/[^\p{L}\p{M}\s]/gu, " ").split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 3 && words.every((w) => /^(?:hello|helo|hallo|hi|hey|haan|han|ha|ji|haanji|yes|yeah|ok|okay|hlo|hm+|allo|हेलो|हैलो|हलो|हाँ|हां|हम्म|हूँ|अच्छा|जी|नमस्ते|வணக்கம்|ஹலோ|హలో|నమస్తే|ಹಲೋ|ನಮಸ್ಕಾರ|ഹലോ|হ্যালো|নমস্কার|ਹੈਲੋ|હેલો)$/u.test(w));
}

/**
 * The language to answer in after their words: their script is a fact, but a few English words ("yes",
 * "mesh back") on a call in another language are not a switch. Whole English sentences, or asking for English, are.
 */
export function heardLanguage(text: string, current: string, spokeIndian = false): string {
  const language = spokenLanguage(text);
  // "English mein baat karo" asks for English in Hindi.
  if (scriptLanguage(text) === "en" && /\b(?:english|angrezi)\b/i.test(text) && !/\bhindi\b/i.test(text)) return "en";
  if (language !== "en" || current === "en") return language;
  // Once they have spoken an Indian language on this call, English sentences do not switch it: only asking for English does.
  if (spokeIndian) return /english|angrezi|अंग्रेज़ी|अंग्रेजी|इंग्लिश/i.test(text) ? "en" : current;
  const words = text.match(/\p{L}+/gu)?.length ?? 0;
  return words >= 5 || /\b(english|angrezi)\b/i.test(text) ? "en" : current;
}

/** The language they spoke: from the script, and Hindi is Hindi when it was written down in Latin letters ("kitna hoga"). */
export function spokenLanguage(text: string): string {
  const language = scriptLanguage(text);
  return language === "en" && typedHindi(text) ? "hi" : language;
}

/** The language a text is written in, from its script; Latin script counts as English. */
export function scriptLanguage(text: string): string {
  if (/\p{Script=Devanagari}/u.test(text)) return "hi";
  if (/\p{Script=Tamil}/u.test(text)) return "ta";
  if (/\p{Script=Kannada}/u.test(text)) return "kn";
  if (/\p{Script=Telugu}/u.test(text)) return "te";
  if (/\p{Script=Malayalam}/u.test(text)) return "ml";
  if (/\p{Script=Bengali}/u.test(text)) return "bn";
  if (/\p{Script=Gurmukhi}/u.test(text)) return "pa";
  if (/\p{Script=Gujarati}/u.test(text)) return "gu";
  return "en";
}

/**
 * The short lines a call says at set moments (a correction, asking them to repeat, the break-in before
 * news), from the plain-text voice-lines guide: the agent words them, and the guide's fallback is said
 * word for word only when its line is empty or fails a check.
 */
type LineKind = "correction" | "retry" | "break_in";
const LINES_GUIDE = textFile("voice-lines-guide.md", () => readFileSync(new URL("./voice-lines-guide.md", import.meta.url), "utf8")).trim();
const LINES = Object.fromEntries(
  LINES_GUIDE.split(/^## /m).slice(1).map((part) => {
    const [name = "", ...rest] = part.split("\n");
    const body = rest.join("\n");
    const [instruction = "", fallbackText = ""] = body.split(/^Fallback:\s*$/m);
    const fallback = Object.fromEntries([...fallbackText.matchAll(/^- ([a-z]{2,3}): (.+)$/gm)].map((m) => [m[1]!, m[2]!.trim()]));
    return [name.trim(), { instruction: instruction.trim(), fallback }];
  }),
) as Record<LineKind, { instruction: string; fallback: Record<string, string> }>;
const LINES_INTRO = LINES_GUIDE.split(/^## /m)[0]!.trim();
const fallbackLine = (kind: LineKind, language: string) => LINES[kind].fallback[language] ?? LINES[kind].fallback.en ?? "";

/** The guide's default language as a code ("Hindi" → "hi"), for a call before they have spoken. */
function defaultLanguageCode(): string {
  if (!DEFAULT_LANGUAGE) return "en";
  const names = new Intl.DisplayNames(["en"], { type: "language" });
  return ["hi", "en", "ta", "te", "kn", "ml", "mr", "bn", "gu", "pa", "or", "ur"].find((code) => names.of(code)?.toLowerCase() === DEFAULT_LANGUAGE!.toLowerCase()) ?? "en";
}


/**
 * Waiting on a call. The model cannot hear silence or feel time passing, so code only reports the
 * facts: the line has been quiet this long while a reply is being worked out, or while the person
 * represented decides. The agent decides whether to speak and what to say, guided by the plain-text
 * waiting guide; it may call stay_quiet instead. Whatever it says is checked like its other words.
 */

/** quietMs: a pause worth reporting while waiting; overQuietMs: a quiet line worth reporting once the negotiation has finished. */
export const WAIT_SENSOR = { quietMs: 4_000, sampleMs: 500, overQuietMs: 6_000 };
const WAITING_GUIDE = textFile("voice-waiting-guide.md", () => readFileSync(new URL("./voice-waiting-guide.md", import.meta.url), "utf8")).trim();
export const STAY_QUIET_TOOL = {
  type: "function",
  name: "stay_quiet",
  description: "Say nothing this time: the pause is natural, or you spoke a moment ago.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
} as const;

const CALL_SCRIPTS: Record<string, RegExp> = { hi: /\p{Script=Devanagari}/u, mr: /\p{Script=Devanagari}/u, ta: /\p{Script=Tamil}/u, kn: /\p{Script=Kannada}/u, te: /\p{Script=Telugu}/u, ml: /\p{Script=Malayalam}/u, bn: /\p{Script=Bengali}/u };
/** "Say exactly the following...", or, for a reply not in the call's script, the same reply said in the call's language. */
function sayHeader(text: string, language?: string): string {
  const script = language ? CALL_SCRIPTS[language] : undefined;
  if (!script || script.test(text) || !/\p{L}/u.test(text)) return "Say exactly the following to them, word for word, in the same language, with nothing before or after it";
  return `Say exactly the following to them, but ${languageLabel(language!)}, the everyday way people in Indian cities speak it, with the English words they use. Keep every number, amount, date and term exactly as written; add nothing, drop nothing, and say nothing before or after it`;
}
const verbatim = (text: string, language?: string) => `${ACCENT}\n\n${sayHeader(text, language)}:\n${text}`;
/**
 * Amounts as people say them: "20,000 rupees" (or "20,000 रुपये"), never "rupees 20,000" read off the
 * ₹ sign. Only the spoken form changes; the recorded reply keeps the ₹, and the amount stays exact.
 */
export function spokenAmounts(text: string): string {
  const word = /\p{Script=Devanagari}/u.test(text) ? "रुपये" : /\p{Script=Tamil}/u.test(text) ? "ரூபாய்" : "rupees";
  // Digit groups only: the comma after an amount ("₹19,500, pickup") stays where it is.
  return text.replace(/₹\s?(\d+(?:,\d+)*(?:\.\d+)?)/g, `$1 ${word}`);
}
/** A reply that may close the call: the agent decides, from the conversation, whether to hang up after it. */
const verbatimMayEnd = (text: string, language?: string) =>
  `${ACCENT}\n\n${sayHeader(text, language)}. After saying it, call end_call (with no more words) only if they had already said goodbye or clearly ended the conversation and nothing is left to settle; otherwise call nothing. The reply:\n${text}`;
/** How long a goodbye takes to play, when the call does not report the end of playback: generous, never cut short. */
const playTimeMs = (text: string) => Math.min(15_000, Math.max(2_500, 1_200 + text.length * 80));
const OVER: Record<string, string> = { agreed: "agreed", no_agreement: "ended without agreement", ended: "ended" };

// ---------- The call ----------

export interface CallDeps {
  engine: NegotiationEngine;
  record: NegotiationRecord;
  sessionId: string;
  link: RealtimeLink;
  /** Only messages recorded after this sequence number are spoken by the call. */
  afterSeq: number;
  log?: (entry: Record<string, unknown>) => void;
  pollMs?: number;
  /**
   * How the call opens: a greeting, (on a call-back) the principal's decision, or "continue": the
   * conversation already started before this negotiation existed (the phone line's front desk found
   * the listing), so the agent answers the caller's last words itself, as its instructions say.
   */
  opening?: "greet" | "follow_up" | "continue";
  /** With "continue": the caller's last words before the hand-over (the item and, when already known, its transcript). */
  seed?: { itemId: string | null; transcript: string | null; language: string | null } | null;
  /** On a phone call: the caller's number, used only if they agree to be called back on it. */
  contactNumber?: string | null;
  /** Ends the call (hangs up at OpenAI). Called once the reply that ends the call has been heard. */
  hangup?: () => Promise<void>;
  /** Called once when the call closes, for any reason. */
  onClosed?: () => void;
  /** Overrides for the wait sensor (tests). */
  waitSensor?: Partial<typeof WAIT_SENSOR>;
  /** Kritva placed this call (a phone call it dialled), so the opening line says who is calling and why. */
  outbound?: boolean;
  /** After the deal went elsewhere and they answered about keeping their number: the host ends the call. */
  onOver?: () => void;
  /** How long to wait for the end of a sentence (or for them to stop talking) before breaking in anyway. */
  breakInWaitMs?: number;
}

/**
 * One realtime call. Serialises speaking (one response at a time), routes each finished response
 * (a deal turn's tool call, or the model's own answer), and speaks engine messages recorded during
 * the call, such as a reply after the seller's approval.
 */
export class RealtimeCall {
  readonly #d: CallDeps;
  #active = false;
  #queue: Array<{ messageId: string; text: string; filler?: boolean; line?: LineKind }> = [];
  #pendingSay: { messageId: string; text: string; filler?: boolean; line?: LineKind } | null = null;
  /** Several counterparties: the deal went elsewhere and Kritva is breaking in to say so. */
  #brokeInAfterTurn: number | null = null;
  #turns = 0;
  /** Messages at or before this sequence number are never spoken after a break-in (they were overtaken). */
  #minSeq = 0;
  #theySpeaking = false;
  #cutPending = false;
  /** The wait filler being spoken and its words so far: stopped after one short sentence. */
  #filler: { id: string; words: string } | null = null;
  #suppressAuto = false;
  /** The opening line is being written: the model's own answer to their "Hello" would be a second greeting. */
  #greetingPending = false;
  #over = false;
  /** When the call last had sound (either side); the wait sensor reports quiet stretches from it. */
  #lastSoundAt = Date.now();
  /** Since when a reply is being worked out (null: not working), and since when approval is pending. */
  #workingSince: number | null = null;
  #lastOwnWords = "";
  #lastReportAt = 0;
  #sensor: ReturnType<typeof setInterval> | null = null;
  readonly #wait: typeof WAIT_SENSOR;
  #spoken = new Set<string>();
  #transcripts = new Map<string, string>();
  #transcriptWaiters = new Map<string, Array<(text: string) => void>>();
  #lastUserItem: string | null = null;
  #language = defaultLanguageCode();
  /** They have spoken Hindi or another Indian language on this call: from then on only asking for English switches it. */
  #spokeIndian = false;
  #busy = 0;
  #poll: ReturnType<typeof setInterval> | null = null;
  #status: string | null = null;
  #closed = false;
  /** A reply after which the call ends: once its delivery is reported, or by the deadline. */
  #endAfter: { messageId: string; deadline: number } | null = null;
  /** What each spoken message says, to compare with what was actually spoken. */
  readonly #lastSaid = new Map<string, string>();
  readonly #resaid = new Set<string>();
  /**
   * The agent called end_call: the call hangs up once its goodbye has played (or by the deadline), and
   * not at all if they start speaking first. Code only carries this out; the agent decided.
   */
  #ending: { responseId: string | null; callId: string | null; reason: string; timer: ReturnType<typeof setTimeout> | null; tries: number } | null = null;
  /** Responses whose audio has finished playing (output_audio_buffer.stopped). */
  readonly #played = new Set<string>();
  /** The agent called end_call without a goodbye once and was asked for one. */
  #goodbyeAsked = false;
  /** Quiet-line reports to the agent after the negotiation finished. */
  #overReports = 0;

  constructor(deps: CallDeps) {
    this.#d = deps;
    this.#wait = { ...WAIT_SENSOR, ...deps.waitSensor };
    this.#sensor = setInterval(() => this.#sense(), this.#wait.sampleMs);
    deps.link.onEvent = (e) => void this.#onEvent(e).catch((error) => this.#log({ kind: "error", error: String(error) }));
    deps.link.onClose = () => this.close();
  }

  get closed() {
    return this.#closed;
  }

  /** Nothing is being said, decided or queued (and the call is not on its way out). */
  get idle() {
    return !this.#active && this.#busy === 0 && this.#queue.length === 0 && this.#ending === null;
  }

  /** The language they last spoke (ISO 639-1), for lines the call says itself. */
  get language() {
    return this.#language;
  }

  /** The text of a recorded message this call has spoken or queued, for estimating how much of it was heard. */
  textOf(messageId: string): string | undefined {
    return this.#lastSaid.get(messageId);
  }

  /** Greets (the engine writes the line) and starts watching for engine-initiated messages. */
  async start(): Promise<void> {
    if (this.#d.opening === "continue") {
      // The caller has been talking with the front desk: their last words get the agent's own answer.
      const seed = this.#d.seed ?? null;
      if (seed?.itemId) {
        this.#lastUserItem = seed.itemId;
        if (seed.transcript !== null) this.#transcripts.set(seed.itemId, seed.transcript);
      }
      if (seed?.language) this.#language = seed.language;
      this.#d.link.send({ type: "response.create" });
      this.#poll = setInterval(() => void this.#watch().catch(() => undefined), this.#d.pollMs ?? 1_200);
      return;
    }
    this.#busy += 1;
    this.#greetingPending = true;
    try {
      // A call-back opens with the principal's decision; with nothing to follow up, it greets.
      const followed = this.#d.opening === "follow_up" ? await this.#d.engine.followUp({ sessionId: this.#d.sessionId, channel: "voice", callBack: true }) : null;
      if (followed?.ok && followed.reply) this.#say(followed.reply.messageId, followed.reply.text);
      else {
        // An outbound call (Kritva dialled them) asks for an opener that says who is calling, for whom and why.
        // The engine reads `outbound` once the multiple-counterparties work adds it; until then it greets as usual.
        const greeting = { sessionId: this.#d.sessionId, channel: "voice" as const, outbound: this.#d.outbound === true };
        const greeted = await this.#d.engine.greet(greeting);
        if (greeted.ok && greeted.reply) this.#say(greeted.reply.messageId, greeted.reply.text);
      }
    } finally {
      this.#greetingPending = false;
      this.#busy -= 1;
    }
    this.#poll = setInterval(() => void this.#watch().catch(() => undefined), this.#d.pollMs ?? 1_200);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#poll) clearInterval(this.#poll);
    if (this.#sensor) clearInterval(this.#sensor);
    if (this.#ending?.timer) clearTimeout(this.#ending.timer);
    this.#d.link.close();
    this.#d.onClosed?.();
  }

  /** The reply that ends the call was heard (or its time ran out): hang up, once. */
  async #endCall(): Promise<void> {
    this.#endAfter = null;
    this.#log({ kind: "call_ended_by_kritva" });
    try {
      await this.#d.hangup?.();
    } catch (error) {
      this.#log({ kind: "hangup_failed", error: String(error) });
    }
    this.close();
  }

  #log(entry: Record<string, unknown>) {
    this.#d.log?.({ sessionId: this.#d.sessionId, ...entry });
  }

  /** Speaks a recorded message word for word, after any response in progress. */
  #say(messageId: string, text: string) {
    if (this.#spoken.has(messageId)) return;
    this.#spoken.add(messageId);
    this.#lastSaid.set(messageId, text);
    this.#queue.push({ messageId, text });
    this.#drain();
  }

  #drain() {
    if (this.#active || this.#closed) return;
    // Breaking in: never over their voice.
    if (this.#brokeInAfterTurn !== null && this.#theySpeaking) return;
    const next = this.#queue.shift();
    if (!next) return;
    this.#active = true;
    this.#pendingSay = next;
    // An engine reply may close the call (the agent decides from the conversation); a break-in never does.
    const mayEnd = !next.filler && this.#brokeInAfterTurn === null && this.#d.hangup !== undefined;
    const response = next.line
      ? { instructions: this.#lineInstructions(next.line), tool_choice: "none", metadata: { kritva: next.filler ? "filler" : "line", kind: next.line } }
      : next.filler
      ? { instructions: verbatim(next.text), tool_choice: "none", metadata: { kritva: "filler", kind: "break_in" } }
      : mayEnd
        ? { instructions: verbatimMayEnd(spokenAmounts(next.text), this.#language), tools: [END_CALL_TOOL], tool_choice: "auto", metadata: { kritva: "say", message_id: next.messageId } }
        : { instructions: verbatim(spokenAmounts(next.text), this.#language), tool_choice: "none", metadata: { kritva: "say", message_id: next.messageId } };
    this.#d.link.send({ type: "response.create", response });
  }

  /**
   * The deal went to another counterparty while they are on the call. Kritva finishes the sentence it
   * is saying (or lets them finish theirs), says a short filler, then the closing message the engine
   * recorded. Anything queued or still being decided from before is dropped.
   */
  async breakIn(): Promise<void> {
    if (this.#closed || this.#brokeInAfterTurn !== null) return;
    this.#brokeInAfterTurn = this.#turns;
    this.#queue = [];
    // Every turn from now on goes to the engine, which knows the negotiation has closed.
    this.#d.link.send({ type: "session.update", session: { type: "realtime", tool_choice: "required" } });
    const ctx = await this.#d.record.context(this.#d.sessionId);
    const closing = ctx.events.findLast((e) => e.type === "message" && (e.payload as PayloadOf<"message">).direction === "outbound");
    if (closing) this.#minSeq = closing.seq;
    this.#queue.push({ messageId: "filler_break_in", text: fallbackLine("break_in", this.#language), filler: true, line: "break_in" });
    if (closing) {
      const text = (closing.payload as PayloadOf<"message">).text;
      this.#spoken.add(closing.id);
      this.#lastSaid.set(closing.id, text);
      this.#queue.push({ messageId: closing.id, text });
    }
    this.#log({ kind: "break_in", speaking: this.#active, theySpeaking: this.#theySpeaking });
    const wait = this.#d.breakInWaitMs ?? 4_000;
    if (this.#active) {
      // Cut at the end of the current sentence (see the transcript deltas), or after a short wait.
      this.#cutPending = true;
      setTimeout(() => this.#cut(), wait);
    } else if (this.#theySpeaking) {
      setTimeout(() => {
        this.#theySpeaking = false;
        this.#drain();
      }, wait * 2);
    } else {
      this.#drain();
    }
  }

  /**
   * A wait filler is a few words ("Hmm, okay, so..."), never a turn: once its first sentence ends, or it
   * passes eight words, the rest is not generated. What is already said plays to its end; nothing more
   * can follow it, so a filler can never run on into an offer or a promise.
   */
  #trimFiller(delta: string) {
    const filler = this.#filler!;
    filler.words += delta;
    const sentenceEnded = /[.?!।…]/.test(filler.words);
    if (!sentenceEnded && filler.words.trim().split(/\s+/).length <= 8) return;
    this.#filler = null;
    this.#d.link.send({ type: "response.cancel", response_id: filler.id });
    this.#log({ kind: "filler_trimmed", text: filler.words.slice(0, 120) });
  }

  #cut() {
    if (!this.#cutPending) return;
    this.#cutPending = false;
    this.#d.link.send({ type: "response.cancel" });
    this.#d.link.send({ type: "output_audio_buffer.clear" });
  }

  #transcript(itemId: string | null, waitMs = 2_500): Promise<string> {
    if (!itemId) return Promise.resolve("");
    const known = this.#transcripts.get(itemId);
    if (known !== undefined) return Promise.resolve(known);
    return new Promise((resolve) => {
      const list = this.#transcriptWaiters.get(itemId) ?? [];
      const timer = setTimeout(() => resolve(""), waitMs);
      list.push((text) => {
        clearTimeout(timer);
        resolve(text);
      });
      this.#transcriptWaiters.set(itemId, list);
    });
  }

  async #onEvent(e: RealtimeEvent): Promise<void> {
    switch (e.type) {
      case "input_audio_buffer.committed":
        this.#lastUserItem = typeof e.item_id === "string" ? e.item_id : this.#lastUserItem;
        return;
      case "conversation.item.input_audio_transcription.completed": {
        const text = String(e.transcript ?? "").trim();
        this.#transcripts.set(e.item_id, text);
        for (const w of this.#transcriptWaiters.get(e.item_id) ?? []) w(text);
        this.#transcriptWaiters.delete(e.item_id);
        return;
      }
      case "response.created":
        this.#active = true;
        if (e.response?.metadata?.kritva === "wait" && e.response?.metadata?.situation === "working" && typeof e.response?.id === "string") this.#filler = { id: e.response.id, words: "" };
        // Breaking in after they stopped talking: the model's own answer to them is cancelled.
        if (this.#suppressAuto && !e.response?.metadata?.kritva) {
          this.#suppressAuto = false;
          this.#d.link.send({ type: "response.cancel" });
        } else if (this.#greetingPending && !e.response?.metadata?.kritva) {
          // They said "Hello" before the opening line was ready: the opening line is the answer, said once.
          this.#log({ kind: "greeting_kept_single" });
          this.#d.link.send({ type: "response.cancel" });
        }
        return;
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta":
        if (this.#cutPending && /[.?!।](["')\]]*)\s*$/.test(String(e.delta ?? ""))) this.#cut();
        if (this.#filler && e.response_id === this.#filler.id) this.#trimFiller(String(e.delta ?? ""));
        return;
      case "input_audio_buffer.speech_started":
        this.#theySpeaking = true;
        this.#lastSoundAt = Date.now();
        // They are talking again: the goodbye was not the end, so the call goes on.
        if (this.#ending) this.#keepCallOpen("They started speaking again, so the call goes on. Listen and answer them.");
        return;
      case "output_audio_buffer.stopped": {
        // The audio of a response finished playing to them.
        const responseId = typeof e.response_id === "string" ? e.response_id : null;
        if (responseId) this.#played.add(responseId);
        if (this.#ending && (responseId === null || responseId === this.#ending.responseId)) this.#hangUpSoon(400);
        return;
      }
      case "input_audio_buffer.speech_stopped":
        this.#theySpeaking = false;
        this.#lastSoundAt = Date.now();
        if (this.#brokeInAfterTurn !== null && this.#queue.length > 0) {
          this.#suppressAuto = true;
          this.#drain();
        }
        return;
      case "error": {
        this.#log({ kind: "realtime_error", error: e.error });
        // Our response collided with one the model started: speak ours after it.
        if (this.#pendingSay && /active.?response/i.test(String(e.error?.code ?? e.error?.message ?? ""))) {
          this.#queue.unshift(this.#pendingSay);
          this.#pendingSay = null;
        }
        return;
      }
      case "response.done": {
        this.#active = false;
        this.#pendingSay = null;
        this.#cutPending = false;
        if (this.#filler?.id === e.response?.id) this.#filler = null;
        // Only a response that said something counts as sound; staying quiet leaves the silence running.
        const output: Array<Record<string, any>> = Array.isArray(e.response?.output) ? e.response.output : [];
        if (output.some((o) => Array.isArray(o.content) && o.content.length > 0)) this.#lastSoundAt = Date.now();
        await this.#finished(e.response ?? {});
        this.#drain();
        if (this.#brokeInAfterTurn !== null) await this.#maybeOver();
        return;
      }
      default:
        return;
    }
  }

  async #finished(response: Record<string, any>): Promise<void> {
    const output: Array<Record<string, any>> = Array.isArray(response.output) ? response.output : [];
    const spoken = output
      .flatMap((o) => (Array.isArray(o.content) ? o.content : []))
      .map((c: Record<string, any>) => c.transcript ?? c.text ?? "")
      .filter(Boolean)
      .join(" ")
      .trim();
    const end = output.find((o) => o.type === "function_call" && o.name === END_CALL_TOOL.name) ?? null;
    if (response.metadata?.kritva === "wait") return this.#waited(output, spoken, response, end);
    // The short lines (a correction, a retry, the break-in): checked, never a turn of their own.
    if (response.metadata?.kritva === "line" || (response.metadata?.kritva === "filler" && response.metadata?.kind === "break_in")) return this.#lined(String(response.metadata?.kind) as LineKind, spoken, response.metadata?.kritva === "filler");
    if (response.metadata?.kritva === "filler") return;
    const ours = response.metadata?.kritva === "say";
    if (ours) {
      if (spoken) this.#lastOwnWords = spoken;
      const messageId = String(response.metadata?.message_id ?? "");
      const resaying = this.#checkFidelity(messageId, spoken);
      // The engine's reply closed the call (they had already said goodbye): hang up once it has played.
      if (end && !resaying && response.status !== "cancelled") this.#endWhenPlayed(response, end, spoken || this.#lastSaid.get(messageId) || "");
      return;
    }
    const call = output.find((o) => o.type === "function_call" && o.name === NEGOTIATE_TOOL.name);
    if (call) return this.#dealTurn(call, spoken);
    if (end) return this.#goodbyeTurn(response, end, spoken);
    if (spoken) return void (await this.#conversationTurn(spoken, response.status === "cancelled"));
  }

  /** The agent said goodbye and called end_call: keep the goodbye like any turn, then hang up once it is heard. */
  async #goodbyeTurn(response: Record<string, any>, end: Record<string, any>, spoken: string): Promise<void> {
    if (response.status === "cancelled") return this.#answerEnd(end, { ended: false, note: "You were cut off, so the call goes on." });
    if (!spoken) {
      // Never hang up on silence: the agent is asked for its goodbye once; after that the call ends anyway.
      if (!this.#goodbyeAsked) {
        this.#goodbyeAsked = true;
        this.#answerEnd(end, { ended: false, note: "Say your short, warm goodbye in their language first, then call end_call again." });
        this.#d.link.send({ type: "response.create", response: { tools: [END_CALL_TOOL], tool_choice: "auto" } });
        return;
      }
      return this.#endWhenPlayed(response, end, "");
    }
    const ok = await this.#conversationTurn(spoken, false);
    // A goodbye that failed a check was corrected: the call goes on, and the agent decides again.
    if (!ok) return this.#answerEnd(end, { ended: false, note: "Your goodbye said something you cannot say, so it was corrected. The call goes on." });
    this.#endWhenPlayed(response, end, spoken);
  }

  /** Hangs up once this response's audio has played (or by a generous deadline), unless they speak first. */
  #endWhenPlayed(response: Record<string, any>, end: Record<string, any>, spoken: string) {
    if (this.#closed || this.#ending) return;
    let reason = "";
    try {
      reason = String(JSON.parse(String(end.arguments ?? "{}")).reason ?? "");
    } catch {
      reason = "";
    }
    const responseId = typeof response.id === "string" ? response.id : null;
    this.#ending = { responseId, callId: typeof end.call_id === "string" ? end.call_id : null, reason: reason.slice(0, 200), timer: null, tries: 0 };
    this.#log({ kind: "ending", reason: this.#ending.reason, goodbye: spoken.slice(0, 160) });
    if (responseId && this.#played.has(responseId)) this.#hangUpSoon(400);
    else this.#hangUpSoon(playTimeMs(spoken));
  }

  #hangUpSoon(ms: number) {
    if (!this.#ending) return;
    if (this.#ending.timer) clearTimeout(this.#ending.timer);
    this.#ending.timer = setTimeout(() => void this.#hangUpNow(), ms);
  }

  async #hangUpNow(): Promise<void> {
    const ending = this.#ending;
    if (!ending || this.#closed) return;
    // Something is still being said or decided: let it finish first (a few seconds at most).
    if ((this.#active || this.#busy > 0 || this.#queue.length > 0) && ending.tries < 20) {
      ending.tries += 1;
      return this.#hangUpSoon(500);
    }
    this.#ending = null;
    this.#log({ kind: "call_ended_by_agent", reason: ending.reason });
    try {
      await this.#d.hangup?.();
    } catch (error) {
      this.#log({ kind: "hangup_failed", error: String(error) });
    }
    this.close();
  }

  /** The call goes on after all: the agent hears why, and nothing is hung up. */
  #keepCallOpen(note: string) {
    const ending = this.#ending;
    if (!ending) return;
    if (ending.timer) clearTimeout(ending.timer);
    this.#ending = null;
    this.#log({ kind: "ending_cancelled", note });
    if (ending.callId) this.#answerEnd({ call_id: ending.callId }, { ended: false, note });
  }

  #answerEnd(end: Record<string, any>, output: Record<string, unknown>) {
    if (typeof end.call_id === "string") this.#output(end, output);
  }

  /** A deal turn: check and keep the acknowledgement, run the engine, speak its checked reply. */
  async #dealTurn(call: Record<string, any>, acknowledgement: string): Promise<void> {
    this.#busy += 1;
    const turn = ++this.#turns;
    const started = performance.now();
    try {
      let args: { their_words?: string; language?: string } = {};
      try {
        args = JSON.parse(String(call.arguments ?? "{}"));
      } catch {
        args = {};
      }
      const itemId = this.#lastUserItem;
      // The dedicated transcript is the more faithful record of their words; the voice model's copy is
      // used when it heard an amount the transcript did not write as digits (spoken number words).
      const modelWords = (args.their_words ?? "").trim();
      const transcript = await this.#transcript(itemId, 1_500);
      const amounts = (text: string) => findAmounts(text).sort((a, b) => a - b).join(",");
      const heard = transcript && (!modelWords || amounts(transcript) === amounts(modelWords)) ? transcript : modelWords || transcript;
      this.#log({ kind: "heard", source: heard === transcript ? "transcript" : "voice_model", transcript, modelWords });
      // The script they were transcribed in is a fact; the model's own label is a guess (it took Telugu for
      // Tamil, and English asked for mid-call for Hindi). Only with nothing heard does the label count.
      if (heard && spokenLanguage(heard) !== "en") this.#spokeIndian = true;
      this.#language = heard ? heardLanguage(heard, this.#language, this.#spokeIndian) : /^[a-z]{2,3}$/.test(args.language ?? "") ? args.language! : this.#language;
      if (acknowledgement) {
        this.#lastOwnWords = acknowledgement;
        const problems = await this.#d.engine.checkVoiceWords(this.#d.sessionId, acknowledgement, heard);
        await this.#d.engine.recordVoiceFragment({ sessionId: this.#d.sessionId, text: acknowledgement, utteranceId: String(call.call_id ?? itemId ?? "ack") });
        if (problems.length) await this.#correct(problems, acknowledgement);
      }
      if (!heard) {
        this.#output(call, { reply_to_say: null, note: "Nothing was heard." });
        return this.#speakLine("retry");
      }
      const messageId = `msg_${(itemId ?? String(call.call_id ?? "")).replace(/[^\w-]/g, "").slice(0, 90) || crypto.randomUUID()}`;
      this.#workingSince = Date.now();
      const result = await this.#d.engine
        .handleCounterpartyMessage({ sessionId: this.#d.sessionId, text: heard.slice(0, 2_000), channel: "voice", messageId, utteranceId: itemId, language: this.#language, contactNumber: this.#d.contactNumber ?? null })
        .finally(() => (this.#workingSince = null));
      this.#log({ kind: "deal_turn", ms: Math.round(performance.now() - started), engine: result.ok ? result.timings : null, ok: result.ok, language: this.#language });
      if (!result.ok) {
        this.#output(call, { reply_to_say: null, note: "The turn could not be taken." });
        return this.#speakLine("retry");
      }
      if (!result.reply) {
        this.#output(call, { reply_to_say: null, note: "Nothing to say right now." });
        return;
      }
      // A turn that began before the deal went elsewhere was overtaken: its reply is not spoken.
      if (this.#brokeInAfterTurn !== null && turn <= this.#brokeInAfterTurn) {
        this.#output(call, { reply_to_say: null, note: "Overtaken: the deal went to someone else." });
        return;
      }
      this.#output(call, { reply_to_say: result.reply.text });
      this.#say(result.reply.messageId, result.reply.text);
      // The wrap-up's last line, or the agreement after a call-back: the call ends once it is heard.
      if (result.endCall && this.#d.hangup) this.#endAfter = { messageId: result.reply.messageId, deadline: Date.now() + 8_000 + result.reply.text.length * 90 };
    } finally {
      this.#busy -= 1;
    }
  }

  #output(call: Record<string, any>, output: Record<string, unknown>) {
    this.#d.link.send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: call.call_id, output: JSON.stringify(output) } });
  }

  /** A conversation turn the model answered itself: record both sides, and correct a failed check. False when corrected. */
  async #conversationTurn(spoken: string, cut: boolean): Promise<boolean> {
    this.#busy += 1;
    try {
      const itemId = this.#lastUserItem;
      const theirs = (await this.#transcript(itemId)) || "(not transcribed)";
      const said = theirs === "(not transcribed)" ? spoken : theirs;
      if (spokenLanguage(said) !== "en") this.#spokeIndian = true;
      if (!isGreetingOnly(said)) this.#language = heardLanguage(said, this.#language, this.#spokeIndian);
      const recorded = await this.#d.engine.recordVoiceAnswer({
        sessionId: this.#d.sessionId,
        buyerText: theirs,
        replyText: spoken,
        messageId: `msg_${(itemId ?? crypto.randomUUID()).replace(/[^\w-]/g, "").slice(0, 90)}`,
        utteranceId: itemId,
      });
      if (!recorded.ok) {
        this.#log({ kind: "record_failed", code: recorded.code });
        return true;
      }
      this.#lastOwnWords = spoken;
      this.#spoken.add(recorded.replyId);
      this.#log({ kind: "conversation_turn", cut, violations: recorded.violations.map((v) => v.rule) });
      if (recorded.violations.length) await this.#correct(recorded.violations, spoken);
      return recorded.violations.length === 0;
    } finally {
      this.#busy -= 1;
    }
  }

  /** The model's own words failed a check: stop the audio and say a correction. */
  async #correct(problems: ReplyViolation[], said: string) {
    this.#log({ kind: "corrected", rules: problems.map((p) => p.rule), said: said.slice(0, 200) });
    this.#d.link.send({ type: "output_audio_buffer.clear" });
    this.#speakLine("correction");
  }

  /** Says a short line (a correction or a retry) in the agent's own words, from the voice-lines guide. */
  #speakLine(kind: LineKind) {
    this.#queue.push({ messageId: `line_${kind}_${Date.now()}`, text: fallbackLine(kind, this.#language), line: kind });
    this.#drain();
  }

  #lineInstructions(kind: LineKind): string {
    return `${ACCENT}\n\n${LINES_INTRO}\n\nNow: ${LINES[kind].instruction}\n\nSpeak ${languageLabel(this.#language)}.${kind === "break_in" ? "" : `\n\nHow you sound:\n${CONVERSATION_TONE}`}\n\nMistakes to avoid:\n${VOICE_MISTAKES}`;
  }

  /** What the agent said for a short line: kept as a fragment when it passes; otherwise the fallback, word for word, once. */
  async #lined(kind: LineKind, spoken: string, beforeNews: boolean): Promise<void> {
    this.#log({ kind: "line_said", line: kind, text: spoken.slice(0, 160) });
    const problems = spoken ? await this.#d.engine.checkVoiceWords(this.#d.sessionId, spoken) : [];
    if (spoken && problems.length === 0) {
      this.#lastOwnWords = spoken;
      await this.#d.engine.recordVoiceFragment({ sessionId: this.#d.sessionId, text: spoken, utteranceId: `line_${kind}_${Date.now()}` }).catch(() => undefined);
      return;
    }
    this.#log({ kind: "line_fallback", line: kind, rules: problems.map((p) => p.rule) });
    if (problems.length) this.#d.link.send({ type: "output_audio_buffer.clear" });
    // Before the news there is no time to make up: the news follows; otherwise the fixed line is said once.
    if (beforeNews) return;
    const reason = kind === "retry" ? "Asked them to repeat." : "Corrected words the voice model said itself that failed a check.";
    await this.#sayLine(fallbackLine(kind, this.#language), reason);
  }

  async #sayLine(text: string, reason: string) {
    const recorded = await this.#d.engine.recordVoiceLine({ sessionId: this.#d.sessionId, text, reason });
    if (recorded.ok) this.#say(recorded.replyId, text);
  }

  /** The engine's reply must be spoken as recorded; a different amount is repeated correctly (true: said again). */
  #checkFidelity(messageId: string, spoken: string): boolean {
    const expected = this.#lastSaid.get(messageId);
    if (expected === undefined) return false;
    const want = findAmounts(expected).sort().join(",");
    const got = findAmounts(spoken).sort().join(",");
    const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    const exact = norm(expected) === norm(spoken);
    this.#log({ kind: "spoken", messageId, exact, amountsMatch: want === got });
    if (spoken && want !== got && !this.#resaid.has(messageId)) {
      this.#resaid.add(messageId);
      this.#spoken.delete(messageId);
      this.#say(messageId, expected);
      return true;
    }
    return false;
  }

  /** Engine messages recorded during the call (for example after the seller's approval) are spoken once. */
  async #watch(): Promise<void> {
    if (this.#closed || this.#busy > 0) return;
    const ctx = await this.#d.record.context(this.#d.sessionId);
    const ending = this.#endAfter;
    if (ending) {
      const report = ctx.events.findLast((e) => e.type === "delivery_reported" && (e.payload as PayloadOf<"delivery_reported">).messageId === ending.messageId);
      const status = report ? (report.payload as PayloadOf<"delivery_reported">).status : null;
      // Heard in full: end. Cut off: they are talking, so the call goes on and the next reply decides.
      if (status === "interrupted") this.#endAfter = null;
      else if (status !== null || Date.now() > ending.deadline) return this.#endCall();
    }
    const status = ctx.status;
    if (status !== this.#status) {
      // While the negotiation is not active, every turn goes to the engine, which says why.
      if (this.#status !== null) this.#d.link.send({ type: "session.update", session: { type: "realtime", tool_choice: status === "active" ? "auto" : "required" } });
      this.#status = status;
    }
    for (const e of ctx.events) {
      if (e.seq <= this.#d.afterSeq || e.seq <= this.#minSeq || e.type !== "message" || e.channel !== "voice" || this.#spoken.has(e.id)) continue;
      const p = e.payload as PayloadOf<"message">;
      if (p.direction === "outbound") this.#say(e.id, p.text);
    }
    // Waiting for the decision of the person represented: the sensor reports how long.
  }

  /** After the break-in: once they answered about their number and the thanks was said, the call ends. */
  async #maybeOver(): Promise<void> {
    if (this.#over || this.#active || this.#queue.length > 0 || this.#busy > 0) return;
    const state = contactState(await this.#d.record.context(this.#d.sessionId));
    if (state !== "kept" && state !== "declined") return;
    this.#over = true;
    this.#log({ kind: "conversation_over", contact: state });
    this.#d.onOver?.();
  }

  /** Reports a quiet stretch during a wait to the agent, which decides whether and what to say. */
  #sense() {
    if (this.#closed || this.#active || this.#queue.length > 0 || this.#ending) return;
    // Only Kritva working out a reply is a wait on the line. While the person represented decides, the
    // call is wrapped up and the decision comes after it: the caller is answering, nobody holds the line.
    const waitingSince = this.#workingSince;
    if (waitingSince === null) return this.#senseOver();
    const now = Date.now();
    const quietMs = now - this.#lastSoundAt;
    if (quietMs < this.#wait.quietMs || now - this.#lastReportAt < this.#wait.quietMs) return;
    const quiet = Math.round(quietMs / 1000);
    const waited = Math.round((now - waitingSince) / 1000);
    const situation = `You are still working out your reply to their last message (${waited} seconds so far). The line has been quiet for ${quiet} seconds.`;
    const last = this.#lastOwnWords ? ` Your last words were: "${this.#lastOwnWords.slice(0, 200)}"` : "";
    const language = languageLabel(this.#language);
    this.#active = true;
    this.#lastReportAt = now;
    // Out of band and without the conversation: a pause is filled, never used to answer the open question.
    this.#d.link.send({
      type: "response.create",
      response: {
        conversation: "none",
        input: [],
        instructions: `${ACCENT}\n\n${WAITING_GUIDE}\n\nSpeak ${language}. Never use dashes.\n\nNow: ${situation}${last}\n\nHow you sound:\n${CONVERSATION_TONE}\n\nMistakes to avoid:\n${VOICE_MISTAKES}`,
        tools: [STAY_QUIET_TOOL],
        tool_choice: "auto",
        metadata: { kritva: "wait", situation: "working" },
      },
    });
    this.#log({ kind: "wait_reported", situation: "working", quiet, waited });
  }

  /**
   * The negotiation has finished and the line has gone quiet: code reports only that, and the agent
   * decides whether the call is over (a goodbye and end_call), asks if there is anything else, or stays quiet.
   */
  #senseOver() {
    const over = this.#status ? OVER[this.#status] : undefined;
    if (!over || this.#endAfter || this.#busy > 0 || this.#theySpeaking || this.#overReports >= 2 || this.#d.hangup === undefined) return;
    const now = Date.now();
    const quietMs = now - this.#lastSoundAt;
    if (quietMs < this.#wait.overQuietMs || now - this.#lastReportAt < this.#wait.overQuietMs) return;
    const quiet = Math.round(quietMs / 1000);
    const theirs = this.#lastUserItem ? this.#transcripts.get(this.#lastUserItem) : undefined;
    const last = `${this.#lastOwnWords ? ` Your last words were: "${this.#lastOwnWords.slice(0, 200)}"` : ""}${theirs ? ` Their last words were: "${theirs.slice(0, 200)}"` : ""}`;
    this.#active = true;
    this.#lastReportAt = now;
    this.#overReports += 1;
    this.#d.link.send({
      type: "response.create",
      response: {
        conversation: "none",
        input: [],
        instructions: `${ACCENT}\n\n${ENDING_GUIDE}\n\nSpeak ${languageLabel(this.#language)}. Never use dashes.\n\nNow: the negotiation has ${over}, and the line has been quiet for ${quiet} seconds.${last} If the call is over, say your goodbye and call end_call. If they may still want something, warmly ask if there is anything else. If speaking now would be awkward, call stay_quiet.\n\nHow you sound:\n${CONVERSATION_TONE}\n\nMistakes to avoid:\n${VOICE_MISTAKES}`,
        tools: [END_CALL_TOOL, STAY_QUIET_TOOL],
        tool_choice: "auto",
        metadata: { kritva: "wait", situation: "over" },
      },
    });
    this.#log({ kind: "wait_reported", situation: "over", quiet });
  }

  /** What the agent did with a wait report: stayed quiet, spoke (checked and kept as a fragment), or ended the call. */
  async #waited(output: Array<Record<string, any>>, spoken: string, response: Record<string, any> = {}, end: Record<string, any> | null = null): Promise<void> {
    // An out-of-band stay_quiet or end_call is not in the conversation, so it needs no output.
    this.#log({ kind: "wait_answered", spoke: Boolean(spoken), text: spoken.slice(0, 160), ended: Boolean(end) });
    // Never hang up on silence: an end_call without a goodbye is not acted on.
    if (!spoken) return;
    this.#lastOwnWords = spoken;
    await this.#d.engine.recordVoiceFragment({ sessionId: this.#d.sessionId, text: spoken, utteranceId: `wait_${Date.now()}` }).catch(() => undefined);
    const problems = await this.#d.engine.checkVoiceWords(this.#d.sessionId, spoken);
    if (problems.length) return void (await this.#correct(problems, spoken));
    if (end && response.status !== "cancelled") this.#endWhenPlayed(response, { ...end, call_id: undefined }, spoken);
  }
}

// ---------- Routes ----------

export interface RealtimeDeps {
  record: NegotiationRecord;
  engine: NegotiationEngine;
  connector: RealtimeConnector | null;
  settings: RealtimeSettings;
  log?: (entry: Record<string, unknown>) => void;
  /** Calls connected now, so the server can break in when the deal goes elsewhere. */
  liveCalls?: Pick<LiveCalls, "register" | "unregister"> | null;
}

export function registerRealtimeRoutes(app: Hono, deps: RealtimeDeps): void {
  const calls = new Map<string, RealtimeCall>();

  /** Starts a realtime call: the browser's SDP offer in, the SDP answer out. */
  app.post("/api/buyer/sessions/:id/voice/realtime", async (c) => {
    if (!deps.connector) return c.json({ error: "realtime_unavailable", message: "Live voice isn't available right now." }, 501);
    const id = c.req.param("id");
    const briefing = await deps.engine.voiceBriefing(id);
    if (!briefing) return c.json({ error: "session_not_found" }, 404);
    if (briefing.status !== "active") return c.json({ error: "not_pending", message: "This negotiation isn't active, so there's nothing to say yet." }, 409);
    const offer = await c.req.text();
    if (!offer.startsWith("v=")) return c.json({ error: "invalid_offer", message: "The call couldn't start." }, 400);
    let created: { sdpAnswer: string; callId: string };
    let link: RealtimeLink;
    try {
      created = await deps.connector.createCall(offer, realtimeSession(deps.settings, briefing));
      link = await deps.connector.attach(created.callId);
    } catch (error) {
      deps.log?.({ kind: "call_failed", sessionId: id, error: String(error) });
      return c.json({ error: "voice_unavailable", message: "Voice couldn't connect. You can keep typing." }, 503);
    }
    calls.get(id)?.close();
    const afterSeq = (await deps.record.context(id)).events.at(-1)?.seq ?? 0;
    // The call's end is recorded once: Kritva ending it (after the wrap-up), or the browser leaving.
    let ended = false;
    const recordEnd = async (reason: "server" | "hung_up") => {
      if (ended) return;
      ended = true;
      await deps.record.append(id, { id: `voice_end_${created.callId}`.slice(0, 128), type: "voice_connection", channel: "voice", payload: { status: "ended", transport: "browser", reason } }, { kind: "system", partyId: null });
    };
    const control = deps.connector as RealtimeConnector & Partial<RealtimeCallControl>;
    const call: RealtimeCall = new RealtimeCall({
      engine: deps.engine,
      record: deps.record,
      sessionId: id,
      link,
      afterSeq,
      log: deps.log,
      hangup: async () => {
        await recordEnd("server");
        await control.hangup?.(created.callId);
      },
      onClosed: () => void recordEnd("hung_up").catch(() => undefined),
      // The deal went elsewhere and they answered about their number: end the call.
      onOver: () => {
        void recordEnd("server").catch(() => undefined);
        void control.hangup?.(created.callId).catch(() => undefined);
        call.close();
        deps.liveCalls?.unregister(id, call);
      },
    });
    calls.set(id, call);
    deps.liveCalls?.register(id, call, null);
    await deps.record.append(id, { id: `voice_${created.callId}`.slice(0, 128), type: "voice_connection", channel: "voice", payload: { status: "connected" } }, { kind: "system", partyId: null });
    void call.start().catch((error) => deps.log?.({ kind: "start_failed", sessionId: id, error: String(error) }));
    return c.json({ sdp: created.sdpAnswer, afterSeq });
  });

  app.post("/api/buyer/sessions/:id/voice/realtime/end", (c) => {
    const id = c.req.param("id");
    const call = calls.get(id);
    call?.close();
    if (call) deps.liveCalls?.unregister(id, call);
    calls.delete(id);
    return c.json({ ok: true });
  });
}
