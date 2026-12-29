/**
 * Sarvam AI speech for phone calls on Vobiz (docs/Kritva_Phone_Calls.md, section 17): Saaras turns a
 * caller's words into text, and Bulbul speaks Kritva's replies in an Indian voice. Sarvam only hears
 * and speaks: what Kritva says is always the negotiation engine's recorded, checked text.
 * https://docs.sarvam.ai/api-reference-docs
 */
import { hedged } from "@kritva/core";
import { stripWav, wav16 } from "./audio.ts";

export interface SarvamSettings {
  apiKey: string;
  /** Speech to text: "saaras:v4" (default; tuned for phone audio, writes amounts as digits) or "saaras:v3". */
  sttModel: string;
  /** Text to speech: "bulbul:v4-flash" (default) or "bulbul:v3". Each model has its own speaker names. */
  ttsModel: string;
  /** Bulbul voice. "simran_enhi_customer" (default): a woman's voice made for Hindi mixed with English. */
  speaker: string;
  /** The voice for languages other than Hindi and English, which the default persona is not made for. Null: the same voice for all. */
  others: { ttsModel: string; speaker: string } | null;
  /** Speaking pace, 0.5 to 2. */
  pace: number;
}

export function sarvamFromEnv(env: NodeJS.ProcessEnv = process.env): SarvamSettings | null {
  const apiKey = env.SARVAM_API_KEY?.trim();
  if (!apiKey) return null;
  const pace = Number(env.KRITVA_SARVAM_PACE);
  const model = env.KRITVA_SARVAM_TTS_MODEL?.trim();
  const speaker = env.KRITVA_SARVAM_SPEAKER?.trim();
  // A model or a voice chosen in the settings speaks every language.
  const ttsModel = model || (speaker && !speaker.includes("_") ? "bulbul:v3" : "bulbul:v4-flash");
  return {
    apiKey,
    sttModel: env.KRITVA_SARVAM_STT_MODEL?.trim() || "saaras:v4",
    ttsModel,
    speaker: speaker || (ttsModel === "bulbul:v3" ? "simran" : "simran_enhi_customer"),
    others: model || speaker ? null : { ttsModel: "bulbul:v3", speaker: "simran" },
    pace: Number.isFinite(pace) && pace >= 0.5 && pace <= 2 ? pace : 1,
  };
}

/** Hearing takes about 0.4 s and the first sound of a line about 0.3 s. A late one gets a backup beside it. */
const HEARING = { starts: [0, 1_000, 2_200], timeoutMs: 6_000 };
const SPEAKING = { starts: [0, 1_000, 2_200], timeoutMs: 6_000 };
/** A voice that stops halfway through a line has stalled. */
const STALLED_MS = 6_000;

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error("Sarvam text-to-speech stalled.")), ms); })]).finally(() => clearTimeout(timer));
}

/** What a call needs from speech: hear an utterance, speak a line. Tests pass a fake. */
export interface PhoneSpeech {
  /** Text of one utterance (16-bit mono PCM) and the language it was spoken in (ISO 639-1), if known. With a language, it is heard as that language. */
  transcribe(pcm: Uint8Array, sampleRate: number, language?: string): Promise<{ text: string; language: string | null }>;
  /** Raw 16-bit mono PCM of the text, spoken in the language (ISO 639-1), at the sample rate, in pieces as it is made. */
  speak(text: string, language: string, sampleRate: number): AsyncIterable<Uint8Array>;
}

const LANGUAGES = new Set(["en", "hi", "bn", "ta", "te", "gu", "kn", "ml", "mr", "pa", "od"]);

export class SarvamSpeech implements PhoneSpeech {
  readonly #s: SarvamSettings;
  readonly #base: string;

  constructor(settings: SarvamSettings, base = "https://api.sarvam.ai") {
    this.#s = settings;
    this.#base = base;
  }

  async transcribe(pcm: Uint8Array, sampleRate: number, language?: string) {
    const body = await hedged(async (signal) => {
      const form = new FormData();
      form.set("file", new Blob([wav16(pcm, sampleRate) as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "utterance.wav");
      form.set("model", this.#s.sttModel);
      // "unknown" detects the language per utterance, so a caller can switch between Hindi and English freely.
      form.set("language_code", language && LANGUAGES.has(language) ? `${language}-IN` : "unknown");
      if (this.#s.sttModel.startsWith("saaras")) form.set("mode", "codemix");
      const res = await fetch(`${this.#base}/speech-to-text`, { method: "POST", headers: { "api-subscription-key": this.#s.apiKey }, body: form, signal });
      const answer = (await res.json().catch(() => ({}))) as { transcript?: string; language_code?: string | null; error?: { message?: string } };
      if (!res.ok) throw new Error(`Sarvam speech-to-text failed (${res.status}): ${answer.error?.message?.slice(0, 200) ?? ""}`);
      return answer;
    }, HEARING);
    const detected = body.language_code?.split("-")[0]?.toLowerCase() ?? null;
    return { text: (body.transcript ?? "").trim(), language: detected && LANGUAGES.has(detected) ? detected : null };
  }

  /** Streamed: the first sound arrives in about 0.2 s, where the whole clip takes about 1 s. */
  async *speak(text: string, language: string, sampleRate: number) {
    const voice = language === "hi" || language === "en" ? this.#s : (this.#s.others ?? this.#s);
    const stream = await hedged(async (signal) => {
      const res = await fetch(`${this.#base}/text-to-speech/stream`, {
        method: "POST",
        headers: { "api-subscription-key": this.#s.apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({
          text,
          language_code: `${LANGUAGES.has(language) ? language : "en"}-IN`,
          model: voice.ttsModel,
          speaker: voice.speaker,
          pace: this.#s.pace,
          speech_sample_rate: sampleRate,
          output_audio_codec: "linear16",
        }),
        signal,
      });
      if (!res.ok || !res.body) {
        const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        throw new Error(`Sarvam text-to-speech failed (${res.status}): ${body.error?.message?.slice(0, 200) ?? "no audio"}`);
      }
      // Answered means the first sound is here, not only the reply's headers.
      const chunks = (res.body as unknown as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
      return { chunks, start: await chunks.next() };
    }, SPEAKING);
    let first = true;
    try {
      for (let next = stream.start; !next.done; next = await within(stream.chunks.next(), STALLED_MS)) {
        yield first ? stripWav(next.value) : next.value;
        first = false;
      }
    } finally {
      // Stopped early (they spoke over her), or done: the rest is not fetched.
      void stream.chunks.return?.()?.catch(() => undefined);
    }
    if (first) throw new Error("Sarvam text-to-speech returned no audio.");
  }
}
