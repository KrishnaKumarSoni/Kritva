/**
 * How long a caller waits on the phone: sound in to sound out, with the real models and Sarvam's real
 * hearing and voice, and nobody phoned. A synthetic caller's lines are played into a StreamCall as a phone
 * line would send them (20 ms frames, in real time), and the wait is measured from their last sound to
 * Kritva's first word. The line itself, and the distance from the Worker to Sarvam, come on top.
 *
 *   node --env-file=.env apps/server/scripts/run-voice-latency.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAgentFromEnv, createTurnLlmFromEnv, NegotiationEngine, NegotiationRecord, SqliteRecordBackend } from "@kritva/core";
import { loadConfirmedMandates, loadDefaultGuidance } from "../src/main-helpers.ts";
import { toBase64, VoiceStream } from "../src/phone/audio.ts";
import { sarvamFromEnv, SarvamSpeech } from "../src/phone/sarvam.ts";
import { StreamCall } from "../src/phone/stream-call.ts";

const LINES = ["हाँ जी, बोलिए, अभी बात कर सकता हूँ।", "बीस हज़ार तो बहुत ज़्यादा है, सोलह हज़ार में दे दो।", "थोड़ा और कम करो, सत्रह हज़ार पाँच सौ ठीक रहेगा?", "अच्छा ये बताओ, mattress भी साथ में मिलेगा क्या?", "ठीक है, अठारह हज़ार पाँच सौ final करते हैं।"];

const root = resolve(import.meta.dirname, "../../..");
const settings = sarvamFromEnv();
if (!settings) throw new Error("SARVAM_API_KEY is not set.");
const speech = new SarvamSpeech(settings);
const caller = new SarvamSpeech({ ...settings, ttsModel: "bulbul:v3", speaker: "rahul", others: null });
const voices = await Promise.all(LINES.map((text) => new VoiceStream(() => caller.speak(text, "hi", 8000)).all()));

const record = new NegotiationRecord(new SqliteRecordBackend(join(mkdtempSync(join(tmpdir(), "kritva-latency-")), "db.sqlite")));
const engine = new NegotiationEngine({ record, llm: createTurnLlmFromEnv(), ...createAgentFromEnv(), locale: "en-IN", guidance: loadDefaultGuidance(root) });
const entry = loadConfirmedMandates(join(root, "cases")).find((m) => m.mandate.caseId === "bed-sale") ?? loadConfirmedMandates(join(root, "cases"))[0]!;
const session = await record.startSession({ mandate: entry.mandate });
if (!session.ok) throw new Error("The session did not start.");
const sessionId = session.session.id;

/** When each run of Kritva's audio began, and when what was sent will have played. */
const sounds: number[] = [];
let playsUntil = 0;
let checkpoint: string | null = null;
let settledAt = 0;
let played: string | null = null;
const call = new StreamCall({
  engine, record, sessionId, speech, direction: "inbound", settings: { idleMs: 60_000, maxCallMs: 170_000 },
  log: (entry) => ["vobiz_turn", "vobiz_turn_failed", "vobiz_transcribe_failed", "vobiz_speak_failed", "vobiz_speak_retry"].includes(String(entry.kind)) && console.log("   ", JSON.stringify({ ...entry, sessionId: undefined })),
  socket: {
    close: () => undefined,
    send: (raw) => {
      const event = JSON.parse(raw) as { event: string; name?: string; media?: { payload: string } };
      const now = Date.now();
      if (event.event === "playAudio") {
        if (checkpoint === null && (sounds.length === 0 || now > playsUntil || settledAt > sounds.at(-1)!)) sounds.push(now);
        playsUntil = Math.max(now, playsUntil) + (event.media!.payload.length * 0.75) / 16;
      }
      if (event.event === "checkpoint") {
        const name = (checkpoint = event.name!);
        setTimeout(() => {
          checkpoint = null;
          played = name;
          settledAt = Date.now();
          void call.message(JSON.stringify({ event: "playedStream", name }));
        }, Math.max(0, playsUntil - now));
      }
    },
  },
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The line's clock: a frame every 20 ms, their voice or silence. */
let voice: Uint8Array | null = null;
let at = 0;
let next = Date.now();
let stoppedAt = 0;
const line = setInterval(() => {
  while (next <= Date.now()) {
    next += 20;
    const frame = voice ? voice.subarray(at, at + 320) : new Uint8Array(320);
    at += 320;
    if (voice && at >= voice.length) {
      voice = null;
      stoppedAt = Date.now();
    }
    void call.message(JSON.stringify({ event: "media", media: { track: "inbound", payload: toBase64(frame.byteLength === 320 ? frame : new Uint8Array(320)) } }));
  }
}, 5);
/** Trailing quiet in the caller's clip is part of the wait, so it is cut. */
const trimmed = (pcm: Uint8Array) => {
  let end = pcm.byteLength;
  const samples = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + (pcm.byteLength & ~1)));
  for (let i = samples.length - 1; i > 0 && Math.abs(samples[i]!) < 600; i -= 1) end = i * 2;
  return pcm.subarray(0, end & ~1);
};
const messages = async () => (await record.context(sessionId)).events.filter((e) => e.type === "message" && (e.payload as { direction: string }).direction === "outbound");
const heard = async (count: number) => {
  const until = Date.now() + 30_000;
  // A reply overtaken by more words is never played, so it is the last one's sound that counts.
  while (Date.now() < until && !((await messages()).length >= count && played === (await messages()).at(-1)!.id)) await sleep(50);
};

await call.message(JSON.stringify({ event: "start", start: { callId: "local", streamId: "local", mediaFormat: { encoding: "audio/x-l16", sampleRate: 8000 } } }));
await heard(1);
const waits: number[] = [];
const firsts: number[] = [];
for (const [i, pcm] of voices.entries()) {
  const said = (await messages()).length;
  const before = sounds.length;
  at = 0;
  voice = trimmed(pcm);
  while (voice) await sleep(10);
  const from = stoppedAt;
  await heard(said + 1);
  const after = sounds.slice(before);
  const reply = ((await messages()).at(-1)!.payload as { text: string }).text;
  const inbound = (await record.context(sessionId)).events.findLast((e) => e.type === "message" && (e.payload as { direction: string }).direction === "inbound");
  if (after.length === 0) {
    console.log(`${i + 1}. no answer`);
    continue;
  }
  firsts.push(after[0]! - from);
  waits.push(after.at(-1)! - from);
  console.log(`${i + 1}. heard "${(inbound?.payload as { text: string }).text}"\n   first sound ${((after[0]! - from) / 1000).toFixed(1)} s, answer ${((after.at(-1)! - from) / 1000).toFixed(1)} s: ${reply}`);
  if (call.closed) break;
}
clearInterval(line);
await call.end("server");
const middle = (list: number[]) => (list.toSorted((a, b) => a - b)[Math.floor(list.length / 2)]! / 1000).toFixed(1);
console.log(`Typical: first sound ${middle(firsts)} s, answer ${middle(waits)} s after they stop. Longest answer ${(Math.max(...waits) / 1000).toFixed(1)} s.`);
process.exit(0);
