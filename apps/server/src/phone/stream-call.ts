/**
 * One phone call over a Vobiz media stream, with Sarvam speech (docs/Kritva_Phone_Calls.md, section 17).
 *
 * Kritva runs the whole conversation through the negotiation engine, as a typed chat does:
 * - hearing: the caller's audio arrives as 20 ms PCM frames; a loudness detector finds each utterance,
 *   Sarvam transcribes it, and the text goes to engine.handleCounterpartyMessage (channel "voice");
 * - speaking: Kritva only ever speaks messages the engine recorded on the voice channel (its replies,
 *   the greeting, follow-ups after the principal decides, the call's own set lines), word for word,
 *   in Sarvam's voice. No model chooses words on the line, so nothing unchecked is ever said;
 * - delivery: a reply counts as heard once its audio has played (Vobiz's checkpoint, or the end of its
 *   playing time). If the caller talks over it, playback is cleared and the record gets the part heard;
 *   a "hello" or "हाँ" over it is not an interruption of the conversation, so it carries on;
 * - taking turns: what they say in pieces is answered once, in one reply to all of it. A reply waits
 *   while they speak, and one overtaken by new words before it started is dropped as never said;
 * - the end: silence, the time limit, the engine's "end the call", or the caller hanging up.
 *
 * Keeping the wait short: hearing starts in the pause itself, before it is long enough to be the end of
 * their turn, and so does reading what they said (engine.prepareReply); the voice is made as a stream, and is prepared while a reply is still being reviewed. A
 * prepared reply is played only if the engine records exactly those words.
 *
 * A slow turn gets a short thinking sound ("Hmm...", "अच्छा..."), as voice-waiting-guide.md asks: never
 * "one second" or "checking", varied from one pause to the next. It says nothing about the deal and is
 * not recorded, like a breath on the line.
 */
import { randomUUID } from "node:crypto";
import { DEFAULT_LANGUAGE, newEventId, type NegotiationEngine, type NegotiationRecord } from "@kritva/core";
import { fromBase64, pcmMs, rms16, sentences, toBase64, concat, VoiceStream } from "./audio.ts";
import type { PhoneSpeech } from "./sarvam.ts";
import { heardLanguage, isGreetingOnly, scriptLanguage, spokenLanguage } from "../realtime-voice.ts";
import type { EndReason } from "./phone-call.ts";

/** The WebSocket Vobiz opened, as the call sees it. */
export interface CallSocket {
  send(text: string): void;
  close(): void;
}

export interface StreamCallDeps {
  engine: NegotiationEngine;
  record: NegotiationRecord;
  sessionId: string;
  speech: PhoneSpeech;
  socket: CallSocket;
  direction: "inbound" | "outbound";
  settings: { idleMs: number; maxCallMs: number };
  /** The counterparty's number, used only if they agree to be called back on it. */
  contactNumber?: string | null;
  log?: (entry: Record<string, unknown>) => void;
  onConnected?: () => void;
  onEnded?: (reason: EndReason) => void;
  /** Tuning, for tests and noisy lines. */
  vad?: Partial<VadSettings>;
  /** How often the record is checked for new messages to speak. */
  pollMs?: number;
  /** Languages Kritva speaks on a call (ISO 639-1; KRITVA_VOICE_LANGUAGES). Speech detected as another is heard again as the call's language. */
  languages?: string[];
  /** A turn slower than this gets a thinking sound. */
  fillerAfterMs?: number;
}

interface VadSettings {
  /** Loudness that counts as speech. */
  threshold: number;
  /** Silence after which their words are heard, in case it is the end of their turn. */
  earlySilenceMs: number;
  /** Silence that ends an utterance, once its words are known and do not trail off. */
  endSilenceMs: number;
  /** Silence that ends it anyway: words not back yet, or a sentence left hanging ("और...", "but..."). */
  maxSilenceMs: number;
  /** Shorter sounds are noise. */
  minSpeechMs: number;
  /** Speech this long over Kritva's voice interrupts it. */
  bargeInMs: number;
  /** The same for the greeting: longer, since people say "Hello?" as they pick up. */
  greetingBargeInMs: number;
  /** Sound kept from before speech was noticed, so a first syllable is not clipped. */
  preRollMs: number;
  /** An utterance is cut here and handled, even if they keep talking. */
  maxUtteranceMs: number;
}

const VAD: VadSettings = { threshold: 450, earlySilenceMs: 140, endSilenceMs: 700, maxSilenceMs: 1_200, minSpeechMs: 150, bargeInMs: 350, greetingBargeInMs: 900, preRollMs: 240, maxUtteranceMs: 15_000 };
/** The line's own noise is the quietest moment of the last two seconds; speech is well above it. */
const NOISE_FRAMES = 100;
const ABOVE_NOISE = 2.5;
const MAX_THRESHOLD = 2_000;
/** Kritva's own voice echoes back on some lines, so speech must be louder while it plays. */
const ECHO_FACTOR = 1.5;
/** The longest a reply, or an answer to what they said, waits for them to finish speaking. */
const MAX_HOLD_MS = 8_000;
/** Speech this long that came back without words was missed, not noise. */
const MISSED_SPEECH_MS = 600;
/** Kritva's playback rate: 16-bit PCM at 8 kHz, a phone line's own. */
const PLAY_RATE = 8000;
/** Audio is sent in 40 ms pieces, so a barge-in clears quickly. */
const CHUNK_BYTES = (PLAY_RATE * 2 * 40) / 1000;
/** A turn slower than this gets a thinking sound. */
const FILLER_AFTER_MS = 1_300;
/** Until a streamed sentence is complete, its playing time is judged by its length. */
const MS_PER_CHAR = 70;
/** Words that leave a sentence open: whoever stops on one is still talking. */
const HANGING = /(?:^|\s)(?:and|but|so|or|if|because|the|a|an|to|for|with|of|my|um+|uh+|और|लेकिन|मगर|मतलब|अगर|क्योंकि|कि|या|तो अगर|மற்றும்|ஆனால்)[\s.,…।-]*$|(?:,|…|\.\.\.)\s*$/iu;
/** Kritva's own first words are awaited this long before a "Hello?". */
const OPENING_AFTER_MS = 1_200;

/** Thinking sounds for a slow turn, by language; the call never uses the same one twice in a row. */
const THINKING: Record<string, string[]> = { en: ["Hmm...", "Okay...", "Right, okay...", "Mm, I see..."], hi: ["Hmm...", "अच्छा...", "हाँ, okay...", "अच्छा, हम्म..."] };
const SORRY: Record<string, string> = { en: "Sorry, I didn't catch that. Could you say it again?", hi: "Sorry, मैं ठीक से सुन नहीं पाई। एक बार फिर से बोलिए?" };
const STILL_THERE: Record<string, string> = { en: "Hello? Are you still there?", hi: "Hello? आप line पर हैं?" };
const GOODBYE: Record<string, string> = { en: "I'll end the call for now. Call again whenever you like. Thank you!", hi: "अभी के लिए call रख रही हूँ। जब मन हो, फिर से call कर लीजिए। Thank you!" };
const TIME_UP: Record<string, string> = { en: "We've been talking for a while, so I'll end the call here. Call again any time. Thank you!", hi: "काफ़ी देर हो गई, तो call यहीं रखती हूँ। कभी भी दोबारा call कर लीजिए। Thank you!" };
const line = (lines: Record<string, string>, language: string) => lines[language] ?? lines.en!;

/** The thinking sounds as audio, made once for each voice and played at once after that. */
const SOUNDS = new WeakMap<PhoneSpeech, Map<string, Promise<Uint8Array>>>();

/** A message being played: its sentences, when each started, and whether it was heard. */
interface Playing {
  messageId: string | null;
  text: string;
  /** What they had already heard of it, when it carries on after a hum over it. */
  before: string;
  parts: Array<{ text: string; startAt: number; ms: number; complete: boolean }>;
  /** When the last of its audio will have played. */
  endsAt: number;
  /** All of its audio has been sent (more sentences may still be synthesising before that). */
  sent: boolean;
  settled: boolean;
  cancelled: boolean;
  /** The checkpoint sent after its audio. */
  checkpoint: string;
}

type Heard = Awaited<ReturnType<PhoneSpeech["transcribe"]>>;

/** A message they spoke over, until their words show whether it was an interruption. */
interface CutOff {
  messageId: string;
  text: string;
  heard: string;
}

export class StreamCall {
  readonly #d: StreamCallDeps;
  readonly #vad: VadSettings;
  #streamId: string | null = null;
  #inRate = PLAY_RATE;
  #ended = false;
  #language: string;
  /** Messages already spoken (or being spoken), so none is said twice. */
  readonly #spoken = new Set<string>();
  /** Messages after which the call hangs up, once heard. */
  readonly #endAfter = new Set<string>();
  #afterSeq = 0;
  #queue: Promise<void> = Promise.resolve();
  #playing: Playing | null = null;
  #playhead = 0;
  // Hearing
  #frames: Uint8Array[] = [];
  #speechMs = 0;
  #silenceMs = 0;
  #inSpeech = false;
  #bargeMs = 0;
  /** Quiet frames just before speech. */
  #preRoll: Uint8Array[] = [];
  /** Loudness of the last two seconds of frames. */
  #levels: number[] = [];
  /** Their words so far, being heard during a pause that may be the end of their turn. */
  #early: { heard: Promise<Heard | null>; result: Heard | null; done: boolean } | null = null;
  /** The voice of a reply still being reviewed. */
  #ahead: { text: string; voices: VoiceStream[] } | null = null;
  /** Utterances being transcribed, in order. */
  #ears: Promise<void> = Promise.resolve();
  #hearing = 0;
  /** Words heard and not yet given to the engine. */
  #words: string[] = [];
  #wordsSince = 0;
  #thinking = false;
  /** Kritva's last words were "could you say that again?": never twice in a row. */
  #askedAgain = false;
  /** The call has not said its first words yet: theirs wait. */
  #opening = true;
  // Speaking
  #greeting: string | null = null;
  #cutOff: CutOff | null = null;
  /** Replies to their words, which newer words can overtake. */
  readonly #replies = new Set<string>();
  /** Messages queued and not yet audible. */
  readonly #unsaid = new Set<string>();
  readonly #overtaken = new Set<string>();
  // Timers
  #poll: ReturnType<typeof setInterval> | null = null;
  #idle: ReturnType<typeof setTimeout> | null = null;
  #max: ReturnType<typeof setTimeout> | null = null;
  #idleStage: 0 | 1 = 0;
  /** They have spoken Hindi or another Indian language on this call: from then on only asking for English switches it. */
  #spokeIndian = false;
  readonly #languages: Set<string>;
  #thought = -1;
  readonly startedAt = new Date();

  constructor(deps: StreamCallDeps) {
    this.#d = deps;
    this.#vad = { ...VAD, ...deps.vad };
    // The conversation guide's default language until they speak (Hindi), as on a browser call.
    this.#language = /english/i.test(DEFAULT_LANGUAGE ?? "") ? "en" : "hi";
    this.#languages = new Set(deps.languages?.length ? deps.languages : ["en", "hi", "ta", "kn", "te", "ml", "mr", "bn"]);
  }

  get sessionId(): string {
    return this.#d.sessionId;
  }

  /** For the live-calls registry: whether the call is over. */
  get closed(): boolean {
    return this.#ended;
  }

  /** A deal closed elsewhere: stop talking now; the engine's news follows on the next check of the record. */
  async breakIn(): Promise<void> {
    this.#interrupt("break_in");
    await this.#check();
  }

  /** One message from Vobiz over the socket. */
  async message(raw: string): Promise<void> {
    if (this.#ended) return;
    let event: { event?: string; start?: { streamId?: string; callId?: string; mediaFormat?: { encoding?: string; sampleRate?: number } }; media?: { payload?: string; track?: string }; name?: string };
    try {
      event = JSON.parse(raw);
    } catch {
      return;
    }
    if (event.event === "start") return this.#start(event.start ?? {});
    if (event.event === "media" && event.media?.payload && (event.media.track ?? "inbound") === "inbound") return this.#hear(fromBase64(event.media.payload));
    if (event.event === "playedStream" && event.name) return this.#played(event.name);
  }

  /** The socket closed: the caller hung up, or the line dropped. */
  closedByLine(): void {
    void this.end("hung_up", { hangUp: false });
  }

  async #start(start: { streamId?: string; callId?: string; mediaFormat?: { encoding?: string; sampleRate?: number } }) {
    if (this.#streamId) return;
    this.#streamId = start.streamId ?? null;
    this.#inRate = start.mediaFormat?.sampleRate ?? PLAY_RATE;
    if (start.mediaFormat?.encoding && start.mediaFormat.encoding !== "audio/x-l16") this.#log({ kind: "vobiz_unexpected_format", encoding: start.mediaFormat.encoding });
    this.#log({ kind: "vobiz_stream_started", callId: start.callId ?? null, sampleRate: this.#inRate });
    this.#afterSeq = (await this.#d.record.context(this.#d.sessionId)).events.at(-1)?.seq ?? 0;
    await this.#d.record.append(this.#d.sessionId, { id: newEventId(), type: "voice_connection", channel: "voice", payload: { status: "connected", transport: "phone", reason: null, direction: this.#d.direction } }, { kind: "system", partyId: null });
    this.#d.onConnected?.();
    this.#max = setTimeout(() => void this.#closing(TIME_UP, "max_duration"), this.#d.settings.maxCallMs);
    this.#poll = setInterval(() => void this.#check(), this.#d.pollMs ?? 1_000);
    // Wording the first words can take a moment: someone who rang them says "Hello?" rather than nothing.
    const hello = this.#d.direction === "outbound" ? setTimeout(() => void this.#say(null, "Hello?"), OPENING_AFTER_MS) : null;
    const id = await this.#firstWords().catch((error) => (this.#log({ kind: "vobiz_greet_failed", error: String(error).slice(0, 200) }), null));
    if (hello) clearTimeout(hello);
    if (id) {
      // It may have been written while the phone rang, before this call's own part of the record.
      const event = (await this.#d.record.context(this.#d.sessionId)).events.find((e) => e.id === id);
      const text = (event?.payload as { text?: string } | undefined)?.text;
      this.#greeting = id;
      if (text && !this.#spoken.has(id)) {
        this.#spoken.add(id);
        void this.#say(id, text);
      }
    }
    this.#opening = false;
    for (const sound of THINKING[this.#language] ?? THINKING.en!) this.#sound(sound).catch(() => undefined);
    await this.#check();
    this.#armIdle();
  }

  /** What Kritva opens with: the principal's decision when one is waiting to be told, or else a greeting. */
  async #firstWords(): Promise<string | null> {
    const { sessionId, direction, engine } = this.#d;
    if (direction === "outbound") {
      const told = await engine.followUp({ sessionId, channel: "voice", callBack: true });
      if (told.ok && told.reply) return told.reply.messageId;
    }
    const greeted = await engine.greet({ sessionId, channel: "voice", outbound: direction === "outbound" });
    if (!greeted.ok) this.#log({ kind: "vobiz_greet_failed", code: greeted.code });
    return greeted.ok ? (greeted.reply?.messageId ?? null) : null;
  }

  // ---------- Hearing ----------

  /** Whether any of Kritva's current message has reached their ear. */
  #audible(): Playing | null {
    const playing = this.#playing;
    return playing && !playing.settled && playing.parts.length > 0 && Date.now() >= playing.parts[0]!.startAt ? playing : null;
  }

  /** Loudness that counts as speech on this line right now. */
  #threshold(audible: boolean): number {
    const floor = this.#levels.length >= NOISE_FRAMES ? Math.min(...this.#levels) : 0;
    const threshold = Math.max(this.#vad.threshold, Math.min(MAX_THRESHOLD, floor * ABOVE_NOISE));
    return audible ? threshold * ECHO_FACTOR : threshold;
  }

  #hear(pcm: Uint8Array) {
    const ms = pcmMs(pcm.byteLength, this.#inRate);
    const level = rms16(pcm);
    const audible = this.#audible();
    const loud = level >= this.#threshold(audible !== null);
    this.#levels.push(level);
    if (this.#levels.length > NOISE_FRAMES) this.#levels.shift();
    // Only speech over a voice they can hear is talking over it.
    this.#bargeMs = audible ? Math.max(0, this.#bargeMs + (loud ? ms : -ms / 2)) : 0;
    if (loud) {
      if (!this.#inSpeech) {
        this.#frames.push(...this.#preRoll);
        this.#preRoll = [];
      }
      this.#frames.push(pcm);
      this.#speechMs += ms;
      this.#silenceMs = 0;
      this.#inSpeech = true;
      // They went on: what was heard in the pause is only part of it.
      this.#early = null;
      // Talking over Kritva for long enough stops it; what they say is the start of their next turn.
      if (audible && this.#bargeMs >= (audible.messageId && audible.messageId === this.#greeting ? this.#vad.greetingBargeInMs : this.#vad.bargeInMs)) this.#interrupt("barge_in");
      this.#armIdle();
    } else if (this.#inSpeech) {
      this.#frames.push(pcm);
      this.#silenceMs += ms;
      if (!this.#early && this.#silenceMs >= this.#vad.earlySilenceMs && this.#speechMs >= this.#vad.minSpeechMs) this.#hearEarly();
    } else {
      this.#preRoll.push(pcm);
      if (this.#preRoll.length * ms > this.#vad.preRollMs) this.#preRoll.shift();
    }
    const tooLong = this.#speechMs + this.#silenceMs >= this.#vad.maxUtteranceMs;
    if (this.#inSpeech && (tooLong || this.#silenceMs >= this.#endsAfter())) {
      const early = this.#early;
      this.#early = null;
      const utterance = concat(this.#frames);
      const speech = this.#speechMs;
      this.#frames = [];
      this.#speechMs = 0;
      this.#silenceMs = 0;
      this.#inSpeech = false;
      if (speech < this.#vad.minSpeechMs) return this.#pump();
      this.#hearing += 1;
      this.#ears = this.#ears
        .then(() => this.#listen(utterance, speech, early?.heard ?? null))
        .catch((error) => this.#log({ kind: "vobiz_turn_failed", error: String(error).slice(0, 300) }))
        .finally(() => {
          this.#hearing -= 1;
          this.#pump();
          this.#armIdle();
        });
    }
  }

  /** Hears their words during a pause, so they are ready when the pause turns out to be the end. */
  #hearEarly() {
    const early: { heard: Promise<Heard | null>; result: Heard | null; done: boolean } = { heard: Promise.resolve(null), result: null, done: false };
    early.heard = this.#d.speech.transcribe(concat(this.#frames), this.#inRate).then(
      (heard) => {
        early.result = heard;
        // They have not gone on: Kritva starts reading what they said while the pause runs.
        if (this.#early === early) this.#readAhead(heard);
        return heard;
      },
      () => null,
    ).finally(() => (early.done = true));
    this.#early = early;
  }

  /** Starts the reply's reading before their turn is known to be over. Nothing is said or recorded from it. */
  #readAhead(heard: Heard) {
    if (this.#opening || this.#thinking || this.#hearing > 0 || (heard.language && !this.#languages.has(heard.language)) || heard.text.replace(/[\s.,!?।]/g, "").length < 2) return;
    void this.#d.engine.prepareReply({ sessionId: this.#d.sessionId, text: [...this.#words, heard.text].join(" ").slice(0, 2_000) }).catch(() => undefined);
  }

  /** The silence that ends this utterance: short once its words are known and finished, longer otherwise. */
  #endsAfter(): number {
    const { endSilenceMs, maxSilenceMs, minSpeechMs } = this.#vad;
    if (this.#speechMs < minSpeechMs) return endSilenceMs;
    const early = this.#early;
    return early?.done && !(early.result && HANGING.test(early.result.text)) ? endSilenceMs : Math.max(endSilenceMs, maxSilenceMs);
  }

  /** One utterance to text: words for the next turn, or nothing (noise, a hum, a "Hello?" over Kritva's voice). */
  async #listen(pcm: Uint8Array, speechMs: number, early: Promise<Heard | null> | null = null) {
    if (this.#ended) return;
    let heard: Heard | null = null;
    try {
      heard = (await early) ?? (await this.#d.speech.transcribe(pcm, this.#inRate));
      // Detected as a language Kritva does not speak (a Hindi "हाँजी" heard as Punjabi): hear it again as the call's language.
      if (heard.language && !this.#languages.has(heard.language)) {
        const as = this.#language === "en" ? "hi" : this.#language;
        this.#log({ kind: "vobiz_language_retry", detected: heard.language, as });
        const first = heard;
        heard = await this.#d.speech.transcribe(pcm, this.#inRate, as).catch(() => first);
      }
    } catch (error) {
      this.#log({ kind: "vobiz_transcribe_failed", error: String(error).slice(0, 200) });
    }
    if (this.#ended) return;
    const text = heard?.text ?? "";
    const speaking = this.#opening || this.#unsaid.size > 0 || this.#playing !== null || this.#thinking || this.#cutOff !== null;
    if (text.replace(/[\s.,!?।]/g, "").length < 2) {
      if (this.#cutOff) return this.#carryOn();
      if (speaking || this.#words.length > 0 || this.#askedAgain || (heard !== null && speechMs < MISSED_SPEECH_MS)) return;
      this.#askedAgain = true;
      await this.#line(SORRY, "Their words could not be heard; asking them to repeat.");
      return;
    }
    // "Hello?", "हाँ" or "okay" while Kritva is speaking, or about to, is not a turn of its own.
    if (isGreetingOnly(text) && speaking && this.#words.length === 0 && !this.#nearlyHeard()) {
      this.#log({ kind: "vobiz_hum_ignored" });
      return this.#carryOn();
    }
    // The same rules as a browser call: a bare "Hello" or "हाँ जी" switches nothing, and once they have spoken
    // Hindi the call stays in Hindi unless they ask for English (realtime-voice.ts).
    if (spokenLanguage(text) !== "en") this.#spokeIndian = true;
    if (!isGreetingOnly(text)) this.#language = heardLanguage(text, this.#language, this.#spokeIndian);
    this.#askedAgain = false;
    if (this.#words.length === 0) this.#wordsSince = Date.now();
    this.#words.push(text);
    await this.#settleCutOff();
  }

  /** The message they spoke over was all but finished, so a "yes" over its end is an answer to it. */
  #nearlyHeard(): boolean {
    return this.#cutOff !== null && this.#cutOff.heard.length >= this.#cutOff.text.length * 0.7;
  }

  /** It was no interruption: the message carries on from the sentence they spoke over. */
  #carryOn() {
    const cut = this.#cutOff;
    if (!cut) return;
    this.#cutOff = null;
    void this.#say(cut.messageId, cut.text, cut.heard);
  }

  /** It was an interruption: the record gets the part they heard, before the engine reads their words. */
  async #settleCutOff() {
    const cut = this.#cutOff;
    if (!cut) return;
    this.#cutOff = null;
    await this.#report(cut.messageId, "interrupted", cut.heard);
  }

  /** Gives the engine everything they have said since the last turn, once they have finished saying it. */
  #pump() {
    if (this.#ended || this.#opening || this.#thinking || this.#words.length === 0) return;
    if ((this.#inSpeech || this.#hearing > 0) && Date.now() - this.#wordsSince < MAX_HOLD_MS) return;
    const text = this.#words.splice(0).join(" ");
    this.#thinking = true;
    void this.#overtake()
      .then(() => this.#turn(text))
      .catch((error) => this.#log({ kind: "vobiz_turn_failed", error: String(error).slice(0, 300) }))
      .finally(async () => {
        this.#thinking = false;
        await this.#check();
        this.#pump();
        this.#armIdle();
      });
  }

  /** Replies they have moved on from before hearing a word of them: dropped, and recorded as never said. */
  async #overtake() {
    for (const id of [...this.#unsaid].filter((x) => this.#replies.has(x))) {
      this.#unsaid.delete(id);
      this.#overtaken.add(id);
      this.#log({ kind: "vobiz_reply_overtaken", messageId: id });
      await this.#report(id, "interrupted", "");
    }
  }

  async #turn(text: string) {
    const started = Date.now();
    const filler = setTimeout(() => {
      if (this.#ended || this.#playing || this.#inSpeech || this.#unsaid.size > 0) return;
      const sounds = THINKING[this.#language] ?? THINKING.en!;
      this.#thought = (this.#thought + 1 + Math.floor(Math.random() * (sounds.length - 1))) % sounds.length;
      void this.#say(null, sounds[this.#thought]!);
    }, this.#d.fillerAfterMs ?? FILLER_AFTER_MS);
    try {
      const utteranceId = randomUUID();
      const result = await this.#d.engine.handleCounterpartyMessage({ sessionId: this.#d.sessionId, text: text.slice(0, 2_000), channel: "voice", messageId: `msg_${utteranceId}`, utteranceId, language: this.#language, contactNumber: this.#d.contactNumber ?? null, onDraft: (draft) => this.#prepare(draft) });
      this.#log({ kind: "vobiz_turn", ms: Date.now() - started, language: this.#language, ok: result.ok, ...(result.ok ? { replied: Boolean(result.reply), endCall: Boolean(result.endCall) } : { code: result.code }) });
      if (!result.ok) {
        // Never leave them talking to silence, whatever went wrong.
        if (!this.#askedAgain) {
          this.#askedAgain = true;
          await this.#line(SORRY, "The turn could not be handled; asking them to repeat.");
        }
        return;
      }
      if (result.reply) {
        this.#replies.add(result.reply.messageId);
        if (result.endCall) this.#endAfter.add(result.reply.messageId);
      }
    } finally {
      clearTimeout(filler);
    }
  }

  // ---------- Speaking ----------

  /** Speaks every new outbound voice message in the record, in order. */
  async #check(): Promise<void> {
    // While a turn is being worked out its reply is the engine's to finish; it is spoken as the turn ends.
    if (this.#ended || this.#thinking) return;
    const ctx = await this.#d.record.context(this.#d.sessionId).catch(() => null);
    if (!ctx) return;
    for (const event of ctx.events) {
      if (event.seq <= this.#afterSeq || event.type !== "message" || event.channel !== "voice" || this.#spoken.has(event.id)) continue;
      const payload = event.payload as { direction?: string; text?: string };
      if (payload.direction !== "outbound" || !payload.text) continue;
      this.#spoken.add(event.id);
      void this.#say(event.id, payload.text);
    }
    this.#pump();
  }

  /** Records one of the call's own lines (amount-free, checked by the engine), then it is spoken like any message, also mid-turn. */
  async #line(lines: Record<string, string>, reason: string): Promise<string | null> {
    const recorded = await this.#d.engine.recordVoiceLine({ sessionId: this.#d.sessionId, text: line(lines, this.#language), reason });
    if (!recorded.ok) {
      this.#log({ kind: "vobiz_line_refused", reason, code: recorded.code });
      return null;
    }
    if (!this.#spoken.has(recorded.replyId)) {
      this.#spoken.add(recorded.replyId);
      void this.#say(recorded.replyId, line(lines, this.#language));
    }
    return recorded.replyId;
  }

  /**
   * Queues text to be spoken (a recorded message, or an unrecorded waiting line); one message plays at a
   * time. With `before`, it carries on after the sentences they already heard.
   */
  #say(messageId: string | null, text: string, before = ""): Promise<void> {
    if (messageId) this.#unsaid.add(messageId);
    const job = this.#queue.then(() => this.#play(messageId, text, before));
    this.#queue = job.catch((error) => this.#log({ kind: "vobiz_play_failed", error: String(error).slice(0, 300) }));
    return this.#queue;
  }

  /** One sentence as audio, arriving as it is made; a voice service that fails before any sound is asked again. */
  #voice(text: string): VoiceStream {
    // The voice follows the reply's script: Devanagari (with English words mixed in) is spoken as Hindi.
    const ask = () => this.#d.speech.speak(text, scriptLanguage(text), PLAY_RATE);
    return new VoiceStream(ask, (error) => this.#log({ kind: "vobiz_speak_retry", error: String(error).slice(0, 200) }));
  }

  /** Starts the voice of a reply that is still being reviewed. Nothing is played here. */
  #prepare(text: string) {
    if (this.#ended || this.#ahead?.text === text) return;
    this.#ahead = { text, voices: sentences(text).map((piece) => this.#voice(piece)) };
  }

  /** A thinking sound's audio, made once. */
  #sound(text: string): Promise<Uint8Array> {
    const { speech } = this.#d;
    const made = SOUNDS.get(speech) ?? new Map<string, Promise<Uint8Array>>();
    SOUNDS.set(speech, made);
    let audio = made.get(text);
    if (!audio) {
      audio = this.#voice(text).all();
      made.set(text, audio);
      audio.catch(() => made.delete(text));
    }
    return audio;
  }

  /** Waits while they are speaking, or their words are being read. */
  async #theirTurn() {
    const until = Date.now() + MAX_HOLD_MS;
    while (!this.#ended && (this.#inSpeech || this.#hearing > 0) && Date.now() < until) await new Promise((r) => setTimeout(r, 30));
  }

  /** Plays one message: its sentences are synthesised together and sent in order as they are made; it returns once heard or cut off. */
  async #play(messageId: string | null, text: string, before: string) {
    if (this.#ended || !this.#streamId) return;
    const all = sentences(text);
    // Carrying on: from the sentence that was cut, not the middle of a word.
    let from = 0;
    for (let length = 0; before && from < all.length - 1 && length + all[from]!.length <= before.length; from += 1) length += all[from]!.length + 1;
    const pieces = all.slice(from);
    // Prepared while it was being reviewed, if these are exactly the words that were recorded.
    const ahead = messageId && this.#ahead?.text === text ? this.#ahead.voices : null;
    if (messageId) this.#ahead = null;
    const audio = messageId === null ? [VoiceStream.of(this.#sound(text))] : pieces.map((piece, i) => ahead?.[from + i] ?? this.#voice(piece));
    if (messageId === null) pieces.splice(0, pieces.length, text);
    // The greeting does not wait for their "Hello?"; everything else lets them finish.
    if (messageId !== this.#greeting) await this.#theirTurn();
    if (this.#ended) return;
    // They said more before it started: it answers something they have moved on from.
    if (this.#words.length > 0) this.#pump();
    const overtaken = () => messageId !== null && this.#overtaken.has(messageId);
    if (overtaken()) return;
    const playing: Playing = { messageId, text, before: all.slice(0, from).join(" "), parts: [], endsAt: Math.max(Date.now(), this.#playhead), sent: false, settled: false, cancelled: false, checkpoint: messageId ?? `line-${randomUUID()}` };
    this.#playing = playing;
    const stop = () => {
      playing.settled = true;
      if (this.#playing === playing) this.#playing = null;
    };
    for (const [i, piece] of pieces.entries()) {
      let part: Playing["parts"][number] | null = null;
      try {
        for await (const pcm of audio[i]!.pieces(CHUNK_BYTES)) {
          if (overtaken() && !playing.parts.length) return stop();
          if (playing.cancelled || this.#ended) return;
          const ms = pcmMs(pcm.byteLength, PLAY_RATE);
          const startAt = Math.max(Date.now(), this.#playhead);
          if (!part) {
            part = { text: piece, startAt, ms: 0, complete: false };
            playing.parts.push(part);
            if (messageId) this.#unsaid.delete(messageId);
          }
          this.#send({ event: "playAudio", streamId: this.#streamId, media: { contentType: "audio/x-l16", sampleRate: PLAY_RATE, payload: toBase64(pcm) } });
          this.#playhead = startAt + ms;
          part.ms = this.#playhead - part.startAt;
          playing.endsAt = this.#playhead;
        }
        if (part) part.complete = true;
      } catch (error) {
        if (playing.cancelled) return;
        this.#log({ kind: "vobiz_speak_failed", error: String(error).slice(0, 200) });
        if (messageId) {
          this.#unsaid.delete(messageId);
          void this.#report(messageId, playing.parts.length ? "interrupted" : "failed", playing.parts.length ? this.#heardOf(playing) : null);
        }
        return stop();
      }
      if (playing.cancelled || this.#ended) return;
    }
    // A thinking sound is not a message: the reply follows straight after it, without waiting to hear it was played.
    if (messageId === null) return stop();
    playing.sent = true;
    this.#send({ event: "checkpoint", streamId: this.#streamId, name: playing.checkpoint });
    // Vobiz's playedStream usually confirms first; this is the fallback when it does not arrive.
    const wait = Math.max(0, playing.endsAt - Date.now()) + 1_500;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.#settle(playing);
        resolve();
      }, wait);
      const done = setInterval(() => {
        if (playing.settled || this.#ended) {
          clearTimeout(timer);
          clearInterval(done);
          resolve();
        }
      }, 50);
    });
  }

  #played(name: string) {
    const playing = this.#playing;
    if (playing && playing.sent && playing.checkpoint === name) this.#settle(playing);
  }

  /** Its audio has played to the end. */
  #settle(playing: Playing) {
    if (playing.settled) return;
    playing.settled = true;
    if (this.#playing === playing) this.#playing = null;
    this.#playhead = Math.min(this.#playhead, Date.now());
    if (playing.messageId) void this.#report(playing.messageId, "delivered", null);
    if (playing.messageId && this.#endAfter.has(playing.messageId)) {
      setTimeout(() => {
        // Not over their last words: if they are speaking, their turn decides.
        if (!this.#inSpeech && !this.#hearing && !this.#words.length && !this.#thinking) void this.end("server");
      }, 600);
    }
    this.#armIdle();
  }

  /** The words of a message they have heard so far, by its playing time. */
  #heardOf(playing: Playing): string {
    const now = Date.now();
    return [playing.before, ...playing.parts.map((p) => {
      const ms = p.complete ? p.ms : Math.max(p.ms, p.text.length * MS_PER_CHAR);
      return now >= p.startAt + ms ? p.text : now <= p.startAt ? "" : p.text.slice(0, Math.floor((p.text.length * (now - p.startAt)) / ms));
    })].join(" ").trim();
  }

  /**
   * Stops Kritva mid-sentence: Vobiz drops the queued audio. Talked over, the message waits for their words
   * to show whether it was an interruption; otherwise the record gets the part they heard at once.
   */
  #interrupt(why: "barge_in" | "break_in" | "ended") {
    const playing = this.#playing;
    if (!playing || playing.settled) return;
    playing.cancelled = true;
    playing.settled = true;
    this.#playing = null;
    this.#bargeMs = 0;
    if (this.#streamId) this.#send({ event: "clearAudio", streamId: this.#streamId });
    const heard = this.#heardOf(playing);
    this.#playhead = Date.now();
    this.#log({ kind: "vobiz_interrupted", why, heardChars: heard.length, ofChars: playing.text.length });
    if (playing.messageId) {
      this.#unsaid.delete(playing.messageId);
      if (why === "barge_in") this.#cutOff = { messageId: playing.messageId, text: playing.text, heard };
      else void this.#report(playing.messageId, "interrupted", heard);
    }
    this.#armIdle();
  }

  async #report(messageId: string, status: "delivered" | "interrupted" | "failed", heard: string | null) {
    const result = await this.#d.engine.reportDelivery({ sessionId: this.#d.sessionId, messageId, channel: "voice", status, deliveredText: status === "interrupted" ? heard : null });
    if ("ok" in result && result.ok === false) this.#log({ kind: "vobiz_delivery_refused", messageId, status, code: result.code });
  }

  // ---------- Silence, time limit and the end ----------

  #armIdle() {
    if (this.#idle) clearTimeout(this.#idle);
    if (this.#ended) return;
    this.#idleStage = 0;
    this.#idle = setTimeout(() => void this.#onIdle(), this.#d.settings.idleMs);
  }

  async #onIdle() {
    if (this.#ended) return;
    // Not silence: Kritva is speaking, thinking, or they are mid-sentence.
    if (this.#playing || this.#thinking || this.#hearing || this.#inSpeech || this.#unsaid.size) return this.#armIdle();
    if (this.#idleStage === 0) {
      await this.#line(STILL_THERE, "Silence on the call: checking they are still there.");
      if (this.#idle) clearTimeout(this.#idle);
      this.#idleStage = 1;
      this.#idle = setTimeout(() => void this.#onIdle(), this.#d.settings.idleMs);
      return;
    }
    await this.#closing(GOODBYE, "idle");
  }

  /** Says a closing line, waits for it to play, then hangs up. */
  async #closing(lines: Record<string, string>, reason: EndReason) {
    if (this.#ended) return;
    const id = await this.#line(lines, reason === "idle" ? "Long silence: ending the call." : "The call reached its time limit.");
    if (id) this.#endAfter.add(id);
    else await this.end(reason);
    // The line hangs up once heard; if it never plays, the call still ends.
    setTimeout(() => void this.end(reason), 20_000);
  }

  /** Ends the call: hang up (unless the line already closed), settle what was playing, record why. */
  async end(reason: EndReason, opts: { hangUp?: boolean } = {}): Promise<void> {
    if (this.#ended) return;
    this.#interrupt("ended");
    this.#ended = true;
    if (this.#poll) clearInterval(this.#poll);
    if (this.#idle) clearTimeout(this.#idle);
    if (this.#max) clearTimeout(this.#max);
    if (opts.hangUp !== false && this.#streamId) {
      // "stop" with nothing after the <Stream> element: Vobiz hangs the call up.
      this.#send({ event: "stop", streamId: this.#streamId });
    }
    // What was cut off, or never reached their ear, is recorded as such.
    await this.#settleCutOff();
    for (const id of this.#unsaid) await this.#report(id, "interrupted", "");
    this.#unsaid.clear();
    try {
      this.#d.socket.close();
    } catch {
      // Already closed.
    }
    await this.#d.record.append(this.#d.sessionId, { id: newEventId(), type: "voice_connection", channel: "voice", payload: { status: "ended", transport: "phone", reason, direction: this.#d.direction } }, { kind: "system", partyId: null }).catch(() => undefined);
    this.#log({ kind: "vobiz_call_ended", reason, seconds: Math.round((Date.now() - this.startedAt.getTime()) / 1000) });
    this.#d.onEnded?.(reason);
  }

  #send(event: Record<string, unknown>) {
    try {
      this.#d.socket.send(JSON.stringify(event));
    } catch {
      // The line closed; the close handler ends the call.
    }
  }

  #log(entry: Record<string, unknown>) {
    this.#d.log?.({ sessionId: this.#d.sessionId, ...entry });
  }
}
