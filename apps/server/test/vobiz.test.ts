import { createHmac } from "node:crypto";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { rms16, sentences, stripWav, VoiceStream, wav16 } from "../src/phone/audio.ts";
import { StreamCall } from "../src/phone/stream-call.ts";
import { streamXml, vobizSettingsFromEnv, vobizSignatureValid, type VobizCalls, type VobizSettings } from "../src/phone/vobiz.ts";
import { VobizPhone } from "../src/phone/vobiz-phone.ts";
import { sarvamFromEnv, SarvamSpeech, type PhoneSpeech } from "../src/phone/sarvam.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 3_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await wait(10);
  }
}

/** 20 ms of 16-bit PCM at 8 kHz: loud (a square wave) or silent. */
function frame(loud: boolean): string {
  const pcm = new Int16Array(160);
  if (loud) for (let i = 0; i < pcm.length; i++) pcm[i] = i % 2 ? 3000 : -3000;
  return Buffer.from(pcm.buffer).toString("base64");
}

/** A record and engine that keep messages in memory, enough for one call. */
function fakes() {
  type Ev = { id: string; seq: number; type: string; channel: string | null; payload: Record<string, unknown> };
  const events: Ev[] = [];
  const put = (e: Omit<Ev, "seq">) => {
    const ev = { ...e, seq: events.length + 1 };
    events.push(ev);
    return ev;
  };
  const say = (text: string, id = `m${events.length + 1}`) => put({ id, type: "message", channel: "voice", payload: { direction: "outbound", text, offerIds: [] } });
  const deliveries: Array<{ messageId: string; status: string; deliveredText: string | null | undefined }> = [];
  const turns: Array<{ text: string; language: string | null | undefined }> = [];
  let endCall = false;
  let thinkMs = 0;
  const record = {
    context: async () => ({ events }),
    append: async (_s: string, e: Omit<Ev, "seq">) => ({ ok: true, event: put(e) }),
  };
  const engine = {
    prepareReply: async () => undefined,
    greet: async () => ({ ok: true, reply: { messageId: say("नमस्ते, मैं Kritva हूँ।", "greet").id } }),
    handleCounterpartyMessage: async (input: { text: string; language?: string | null }) => {
      turns.push({ text: input.text, language: input.language });
      if (thinkMs) await wait(thinkMs);
      const reply = say("बीस हज़ार final है। आप ले लेंगे?", `r${turns.length}`);
      return { ok: true, reply: { messageId: reply.id, text: "x", offerIds: [], channel: "voice" }, endCall };
    },
    reportDelivery: async (input: { messageId: string; status: string; deliveredText?: string | null }) => {
      deliveries.push({ messageId: input.messageId, status: input.status, deliveredText: input.deliveredText });
      return { id: "d" };
    },
    recordVoiceLine: async (input: { text: string }) => ({ ok: true, replyId: say(input.text).id }),
    voiceBriefing: async () => ({ status: "active" }),
    followUp: async () => ({ ok: true, reply: null }),
    state: async () => ({ status: "active", followUp: { decision: null, followedUp: false, attempts: [] } }),
  };
  return { events, record, engine, deliveries, turns, setEndCall: (v: boolean) => (endCall = v), setThinking: (ms: number) => (thinkMs = ms) };
}

/** Speech that hears a fixed sentence and speaks 0.3 s of audio per sentence. */
const speech: PhoneSpeech = {
  transcribe: async () => ({ text: "बीस हज़ार में दे दो", language: "hi" }),
  speak: async function* () {
    yield new Uint8Array(8000 * 2 * 0.3);
  },
};

/** The same voice, slow to start. */
const slowly = (ms: number): PhoneSpeech["speak"] =>
  async function* (...a) {
    await wait(ms);
    yield* speech.speak(...a);
  };

function call(over: Partial<ConstructorParameters<typeof StreamCall>[0]> = {}) {
  const f = fakes();
  const sent: Array<Record<string, any>> = [];
  let closed = false;
  const ended: string[] = [];
  const c = new StreamCall({
    engine: f.engine as never,
    record: f.record as never,
    sessionId: "ses_1",
    speech,
    socket: { send: (t) => sent.push(JSON.parse(t)), close: () => (closed = true) },
    direction: "outbound",
    settings: { idleMs: 60_000, maxCallMs: 60_000 },
    pollMs: 20,
    onEnded: (reason) => ended.push(reason),
    ...over,
  });
  const start = () => c.message(JSON.stringify({ event: "start", start: { callId: "c1", streamId: "s1", mediaFormat: { encoding: "audio/x-l16", sampleRate: 8000 } } }));
  const speak = async (ms: number, loud = true) => {
    for (let t = 0; t < ms; t += 20) await c.message(JSON.stringify({ event: "media", media: { track: "inbound", payload: frame(loud) } }));
  };
  return { c, f, sent, ended, start, speak, isClosed: () => closed };
}

describe("Phone audio helpers", () => {
  it("measures loudness, wraps and unwraps WAV, and splits replies into sentences", () => {
    const loud = new Uint8Array(Buffer.from(frame(true), "base64"));
    expect(Math.round(rms16(loud))).toBe(3000);
    expect(rms16(new Uint8Array(320))).toBe(0);
    const wav = wav16(loud, 8000);
    expect(String.fromCharCode(...wav.subarray(0, 4))).toBe("RIFF");
    expect(stripWav(wav)).toEqual(loud);
    expect(stripWav(loud)).toBe(loud);
    expect(sentences("बीस हज़ार final है। आप ले लेंगे? Okay, let me know by tonight.")).toEqual(["बीस हज़ार final है। आप ले लेंगे?", "Okay, let me know by tonight."]);
  });
});

describe("Vobiz settings, answer XML and signatures", () => {
  const env = { VOBIZ_AUTH_ID: "MA_TEST", VOBIZ_AUTH_TOKEN: "secret-token", KRITVA_VOBIZ_NUMBER: "+91 80 6426 4194", KRITVA_PUBLIC_URL: "https://kritva.example/", KRITVA_PHONE_OUTBOUND_ALLOW: "+919876543210" };

  it("reads the line, the default incoming route and the allowlist", () => {
    const { settings, problems } = vobizSettingsFromEnv(env, "bed-sale");
    expect(problems).toEqual([]);
    expect(settings).toMatchObject({ number: "918064264194", publicUrl: "https://kritva.example", inbound: { kind: "listing", caseId: "bed-sale" }, allow: ["919876543210"], verify: true });
    expect(vobizSettingsFromEnv({ ...env, KRITVA_PUBLIC_URL: "http://x" }, null).settings).toBeNull();
  });

  it("streams both ways and keeps the call up while the stream lasts", () => {
    const xml = streamXml("wss://kritva.example/api/phone/vobiz/stream?t=a&b", 660);
    expect(xml).toContain('bidirectional="true"');
    expect(xml).toContain('keepCallAlive="true"');
    expect(xml).toContain('contentType="audio/x-l16;rate=8000"');
    expect(xml).toContain("stream?t=a&amp;b</Stream>");
  });

  it("accepts V3 and V2 signatures over the public base URL, and nothing else", () => {
    const base = "https://kritva.example/api/phone/vobiz/answer";
    const sign = (msg: string) => createHmac("sha256", "secret-token").update(msg).digest("base64");
    const headers = (h: Record<string, string>) => (name: string) => h[name];
    const check = (h: Record<string, string>) => vobizSignatureValid({ publicUrl: "https://kritva.example", requestUrl: "http://internal:8787/api/phone/vobiz/answer?t=x", authToken: "secret-token", header: headers(h) });
    expect(check({ "x-vobiz-signature-v3": sign(`${base}.123`), "x-vobiz-signature-v3-nonce": "123" })).toBe(true);
    expect(check({ "x-vobiz-signature-v2": sign(`${base}456`), "x-vobiz-signature-v2-nonce": "456" })).toBe(true);
    expect(check({ "x-vobiz-signature-v3": sign(`${base}.123`), "x-vobiz-signature-v3-nonce": "124" })).toBe(false);
    expect(check({})).toBe(false);
  });
});

describe("A Vobiz call (StreamCall)", () => {
  it("records the connection, speaks the greeting, and counts it heard when Vobiz confirms", async () => {
    const t = call();
    await t.start();
    expect(t.f.events.find((e) => e.type === "voice_connection")?.payload).toMatchObject({ status: "connected", transport: "phone", direction: "outbound" });
    await until(() => t.sent.some((e) => e.event === "checkpoint"));
    expect(t.sent.filter((e) => e.event === "playAudio").every((e) => e.streamId === "s1" && e.media.contentType === "audio/x-l16" && e.media.sampleRate === 8000)).toBe(true);
    expect(t.sent.find((e) => e.event === "checkpoint")).toMatchObject({ name: "greet" });
    await t.c.message(JSON.stringify({ event: "playedStream", name: "greet" }));
    await until(() => t.f.deliveries.length === 1);
    expect(t.f.deliveries[0]).toMatchObject({ messageId: "greet", status: "delivered" });
    await t.c.end("server");
  });

  it("hands an utterance to the engine with its language, and speaks only the engine's recorded reply", async () => {
    const t = call();
    await t.start();
    await until(() => t.sent.some((e) => e.event === "checkpoint"));
    await t.c.message(JSON.stringify({ event: "playedStream", name: "greet" }));
    await t.speak(400);
    await t.speak(800, false);
    await until(() => t.f.turns.length === 1);
    expect(t.f.turns[0]).toEqual({ text: "बीस हज़ार में दे दो", language: "hi" });
    await until(() => t.sent.some((e) => e.event === "checkpoint" && e.name === "r1"));
    await t.c.end("server");
  });

  it("stops when the caller talks over it and records the reply as interrupted", async () => {
    const t = call();
    await t.start();
    await until(() => t.sent.some((e) => e.event === "playAudio"));
    await t.speak(1_000);
    await until(() => t.sent.some((e) => e.event === "clearAudio"));
    await t.speak(800, false);
    await until(() => t.f.deliveries.length === 1);
    expect(t.f.deliveries[0]).toMatchObject({ messageId: "greet", status: "interrupted" });
    await t.c.end("server");
  });

  it("hears speech detected as a language Kritva doesn't speak again as the call's language", async () => {
    const asked: Array<string | undefined> = [];
    const t = call({ speech: { ...speech, transcribe: async (_p, _r, language) => (asked.push(language), language ? { text: "हाँजी, चलेगा", language: "hi" } : { text: "ਹਾਂਜੀ, ਚਲੇਗਾ", language: "pa" }) } });
    await t.start();
    await t.speak(400);
    await t.speak(800, false);
    await until(() => t.f.turns.length === 1);
    expect(asked).toEqual([undefined, "hi"]);
    expect(t.f.turns[0]).toEqual({ text: "हाँजी, चलेगा", language: "hi" });
    await t.c.end("server");
  });

  it("keeps Hindi for a bare greeting and switches only on real English", async () => {
    const said = ["Hello", "What is the condition of the bed exactly?"];
    const t = call({ speech: { ...speech, transcribe: async () => ({ text: said.shift()!, language: "en" }) } });
    await t.start();
    await until(() => t.sent.some((e) => e.event === "checkpoint"));
    await t.c.message(JSON.stringify({ event: "playedStream", name: "greet" }));
    for (let i = 0; i < 2; i++) {
      await t.speak(400);
      await t.speak(800, false);
      await until(() => t.f.turns.length === i + 1);
      await until(() => t.sent.some((e) => e.event === "checkpoint" && e.name === `r${i + 1}`));
      await t.c.message(JSON.stringify({ event: "playedStream", name: `r${i + 1}` }));
    }
    expect(t.f.turns.map((x) => x.language)).toEqual(["hi", "en"]);
    await t.c.end("server");
  });

  it("ignores short noise", async () => {
    const t = call();
    await t.start();
    await t.speak(100);
    await t.speak(800, false);
    await wait(50);
    expect(t.f.turns).toHaveLength(0);
    await t.c.end("server");
  });

  it("hangs up after a reply the engine marks as the end, once it is heard", async () => {
    const t = call();
    t.f.setEndCall(true);
    await t.start();
    await until(() => t.sent.some((e) => e.event === "checkpoint"));
    await t.c.message(JSON.stringify({ event: "playedStream", name: "greet" }));
    await t.speak(400);
    await t.speak(800, false);
    await until(() => t.sent.some((e) => e.event === "checkpoint" && e.name === "r1"));
    await t.c.message(JSON.stringify({ event: "playedStream", name: "r1" }));
    await until(() => t.sent.some((e) => e.event === "stop"), 3_000);
    expect(t.ended).toEqual(["server"]);
    expect(t.f.events.at(-1)?.payload).toMatchObject({ status: "ended", reason: "server", transport: "phone" });
  });

  it("ends without hanging up when the line closes", async () => {
    const t = call();
    await t.start();
    t.c.closedByLine();
    await until(() => t.ended.length === 1);
    expect(t.ended).toEqual(["hung_up"]);
    expect(t.sent.some((e) => e.event === "stop")).toBe(false);
  });
});

describe("What real calls broke on (StreamCall)", () => {
  const heardAs = (...texts: Array<string | Error>): PhoneSpeech => ({
    ...speech,
    transcribe: async () => {
      const next = texts.length > 1 ? texts.shift()! : texts[0]!;
      if (next instanceof Error) throw next;
      return { text: next, language: "hi" };
    },
  });
  const spoke = (t: ReturnType<typeof call>, name: string) => t.sent.some((e) => e.event === "checkpoint" && e.name === name);
  const greeted = async (t: ReturnType<typeof call>) => {
    await t.start();
    await until(() => spoke(t, "greet"));
    await t.c.message(JSON.stringify({ event: "playedStream", name: "greet" }));
    await until(() => t.f.deliveries.length === 1);
  };
  const says = async (t: ReturnType<typeof call>, ms = 400) => {
    await t.speak(ms);
    await t.speak(800, false);
  };

  it("their Hello as they pick up neither cuts the greeting off nor gets its own reply", async () => {
    const t = call({ speech: heardAs("Hello?") });
    await t.start();
    await says(t);
    await until(() => spoke(t, "greet"));
    await says(t);
    await t.c.message(JSON.stringify({ event: "playedStream", name: "greet" }));
    await until(() => t.f.deliveries.length === 1);
    await wait(80);
    expect(t.f.deliveries[0]).toMatchObject({ messageId: "greet", status: "delivered" });
    expect(t.f.turns).toEqual([]);
    await t.c.end("server");
  });

  it("speech before Kritva's voice has started is not an interruption, and the greeting is still said", async () => {
    const t = call({ speech: { ...heardAs("Hello?"), speak: slowly(120) } });
    await t.start();
    await says(t, 1_200);
    await until(() => spoke(t, "greet"));
    expect(t.sent.some((e) => e.event === "clearAudio")).toBe(false);
    await t.c.end("server");
  });

  it("words said in pieces while Kritva thinks get one reply, to all of them", async () => {
    const t = call({ speech: heardAs("बीस हज़ार में", "दे दो", "नहीं तो छोड़ो") });
    await greeted(t);
    t.f.setThinking(150);
    await says(t);
    await until(() => t.f.turns.length === 1);
    await says(t);
    await says(t);
    await until(() => spoke(t, "r2"));
    expect(t.f.turns.map((x) => x.text)).toEqual(["बीस हज़ार में", "दे दो नहीं तो छोड़ो"]);
    expect(spoke(t, "r1")).toBe(false);
    expect(t.f.deliveries.find((d) => d.messageId === "r1")).toMatchObject({ status: "interrupted", deliveredText: "" });
    await t.c.end("server");
  });

  it("a reply waits for them to finish speaking", async () => {
    const t = call({ speech: heardAs("कितने में दोगे", "Hello") });
    await greeted(t);
    t.f.setThinking(60);
    await says(t);
    await until(() => t.f.turns.length === 1);
    await t.speak(200);
    await wait(200);
    expect(spoke(t, "r1")).toBe(false);
    await t.speak(800, false);
    await until(() => spoke(t, "r1"));
    await t.c.end("server");
  });

  it("a hum over a long reply does not lose it: the reply carries on", async () => {
    const t = call({ speech: { ...heardAs("मुझे बताओ", "हाँ"), speak: async function* (text) { yield new Uint8Array(8000 * 2 * (text.startsWith("बीस") ? 2 : 0.3)); } } });
    await greeted(t);
    await says(t);
    await until(() => t.sent.filter((e) => e.event === "playAudio").length > 20);
    await wait(50);
    await says(t);
    await until(() => t.sent.some((e) => e.event === "clearAudio"));
    await until(() => spoke(t, "r1"));
    expect(t.f.turns).toHaveLength(1);
    expect(t.f.deliveries.filter((d) => d.messageId === "r1" && d.status === "interrupted")).toEqual([]);
    await t.c.end("server");
  });

  it("a thinking sound does not hold the reply back once it has played", async () => {
    const t = call({ fillerAfterMs: 30 });
    await greeted(t);
    t.f.setThinking(400);
    await says(t);
    await until(() => t.sent.filter((e) => e.event === "checkpoint").length === 2);
    const filler = t.sent.filter((e) => e.event === "checkpoint")[1]!;
    await t.c.message(JSON.stringify({ event: "playedStream", name: filler.name }));
    await until(() => spoke(t, "r1"), 900);
    await t.c.end("server");
  });

  it("when their words could not be heard, Kritva asks them to repeat, once", async () => {
    const t = call({ speech: heardAs(new Error("stt down")) });
    await greeted(t);
    await says(t, 700);
    const asked = () => t.f.events.filter((e) => e.type === "message" && /सुन/.test(String(e.payload.text)));
    await until(() => asked().length === 1);
    await until(() => spoke(t, asked()[0]!.id));
    await t.c.message(JSON.stringify({ event: "playedStream", name: asked()[0]!.id }));
    await says(t, 700);
    await wait(80);
    expect(asked()).toHaveLength(1);
    await t.c.end("server");
  });

  it("a voice that fails once is tried again", async () => {
    let failures = 1;
    const t = call({ speech: { ...speech, speak: async function* (...a) { if (failures-- > 0) throw new Error("tts down"); yield* speech.speak(...a); } } });
    await greeted(t);
    expect(t.f.deliveries[0]).toMatchObject({ messageId: "greet", status: "delivered" });
    await t.c.end("server");
  });

  it("a short yes counts as speech, and the start of a word is not clipped", async () => {
    const lengths: number[] = [];
    const t = call({ speech: { ...speech, transcribe: async (pcm) => (lengths.push(pcm.byteLength / 16), { text: "हाँ ठीक है", language: "hi" }) } });
    await greeted(t);
    await t.speak(400, false);
    await t.speak(180);
    await t.speak(800, false);
    await until(() => t.f.turns.length === 1);
    // 180 ms of speech, the pause it was heard in, and the quarter second before it.
    expect(lengths[0]).toBeGreaterThanOrEqual(180 + 140 + 200);
    await t.c.end("server");
  });

  it("a steady noise on the line is not speech", async () => {
    const t = call();
    await greeted(t);
    const hum = new Int16Array(160).map((_, i) => (i % 2 ? 700 : -700));
    const payload = Buffer.from(hum.buffer).toString("base64");
    for (let i = 0; i < 400; i++) await t.c.message(JSON.stringify({ event: "media", media: { track: "inbound", payload } }));
    const before = t.f.turns.length;
    for (let i = 0; i < 800; i++) await t.c.message(JSON.stringify({ event: "media", media: { track: "inbound", payload } }));
    await wait(80);
    expect(t.f.turns.length).toBe(before);
    await says(t);
    await until(() => t.f.turns.length === before + 1);
    await t.c.end("server");
  });

  it("a reply never played before they hung up is recorded as not heard", async () => {
    const t = call({ speech: { ...speech, speak: slowly(200) } });
    await t.start();
    await wait(30);
    t.c.closedByLine();
    await until(() => t.f.deliveries.length === 1);
    expect(t.f.deliveries[0]).toMatchObject({ messageId: "greet", status: "interrupted", deliveredText: "" });
  });
});

describe("Vobiz phone line (webhooks, dialling and the stream)", () => {
  const settings: VobizSettings = { authId: "MA_TEST", authToken: "secret-token", number: "918064264194", publicUrl: "https://kritva.example", inbound: null, allow: ["919876543210"], maxCalls: 2, idleMs: 60_000, maxCallMs: 600_000, countryCode: "91", verify: true };
  const signedHeaders = (path: string) => {
    const nonce = "98765";
    return { "x-vobiz-signature-v3": createHmac("sha256", "secret-token").update(`https://kritva.example${path}.${nonce}`).digest("base64"), "x-vobiz-signature-v3-nonce": nonce, "content-type": "application/x-www-form-urlencoded" };
  };

  function line(over: Partial<ConstructorParameters<typeof VobizPhone>[0]> = {}) {
    const f = fakes();
    const placed: Array<Record<string, unknown>> = [];
    const api: VobizCalls = { placeCall: async (c) => (placed.push(c), { callUuid: `uuid-${placed.length}` }), hangup: async () => undefined };
    const wakes: number[] = [];
    const clock = { now: Date.parse("2026-12-28T10:00:00Z") };
    const phone = new VobizPhone({ engine: f.engine as never, record: f.record as never, library: null, listings: [], groups: null, liveCalls: null, settings, speech, api, now: () => clock.now, wakeAt: (at) => void wakes.push(at), ...over });
    const app = new Hono();
    phone.register(app);
    const token = (i: number) => new URL(String(placed[i]!.answerUrl)).searchParams.get("t")!;
    const hook = (path: string, i: number, body: string) => app.request(`/api/phone/vobiz/${path}?t=${token(i)}`, { method: "POST", body, headers: signedHeaders(`/api/phone/vobiz/${path}`) });
    return { f, placed, phone, app, wakes, clock, token, hook };
  }

  it("more calls than lines wait their turn, and one whose negotiation stopped is not dialled", async () => {
    const stopped = new Set<string>();
    const t = line({ settings: { ...settings, maxCalls: 1 } });
    t.f.engine.voiceBriefing = (async (id: string) => ({ status: stopped.has(id) ? "no_agreement" : "active" })) as never;
    for (const id of ["ses_1", "ses_2", "ses_3"]) expect((await t.phone.call({ sessionId: id, to: "9876543210" })).ok).toBe(true);
    expect(t.placed).toHaveLength(1);
    expect(t.phone.listForSession("ses_2")[0]!.state).toBe("queued");
    stopped.add("ses_2");
    await t.hook("hangup", 0, "CallStatus=no-answer");
    await until(() => t.placed.length === 2);
    expect(t.phone.listForSession("ses_2")[0]).toMatchObject({ state: "ended", outcome: "cancelled" });
    expect(t.phone.listForSession("ses_3")[0]!.state).toBe("dialling");
  });

  it("a call whose end was never reported does not hold a line for ever", async () => {
    const t = line({ settings: { ...settings, maxCalls: 1 } });
    await t.phone.call({ sessionId: "ses_1", to: "9876543210" });
    t.clock.now += 4 * 60_000;
    expect((await t.phone.call({ sessionId: "ses_2", to: "9876543210" })).ok).toBe(true);
    expect(t.placed).toHaveLength(2);
    expect(t.phone.listForSession("ses_1")[0]).toMatchObject({ state: "ended", outcome: "failed" });
  });

  it("the greeting is worded while the phone rings, and one nobody heard is recorded as not heard", async () => {
    const t = line();
    await t.phone.call({ sessionId: "ses_1", to: "9876543210" });
    await until(() => t.f.events.some((e) => e.id === "greet"));
    await t.hook("hangup", 0, "CallStatus=no-answer");
    await until(() => t.f.deliveries.length === 1);
    expect(t.f.deliveries[0]).toMatchObject({ messageId: "greet", status: "interrupted", deliveredText: "" });
  });

  describe("ringing back with the principal's decision", () => {
    function decided(over: Partial<ConstructorParameters<typeof VobizPhone>[0]> = {}) {
      const t = line(over);
      const f = t.f as typeof t.f & { followedUp?: boolean };
      const engine = t.f.engine as Record<string, unknown>;
      const attempts = () => t.f.events.filter((e) => e.type === "follow_up_attempted").map((e) => ({ attempt: e.payload.attempt, outcome: e.payload.outcome }));
      const lapsed: string[] = [];
      let told = false;
      engine.state = async () => ({
        status: lapsed.length ? "no_agreement" : "active",
        followUp: { decision: { responseId: "resp_1", decision: "approved" }, followedUp: told, contact: null, phone: null, attempts: t.f.events.filter((e) => e.type === "follow_up_attempted").map((e) => ({ channel: "call", attempt: e.payload.attempt, outcome: e.payload.outcome, recordedAt: new Date(t.clock.now).toISOString() })) },
      });
      engine.followUp = async () => {
        told = true;
        t.f.events.push({ id: "news", seq: t.f.events.length + 1, type: "message", channel: "voice", payload: { direction: "outbound", text: "जवाब मिल गया है।", offerIds: ["o"] } });
        return { ok: true, reply: { messageId: "news", text: "x", offerIds: ["o"], channel: "voice" } };
      };
      engine.lapseFollowUp = async (i: { sessionId: string }) => (lapsed.push(i.sessionId), { ok: true });
      return { ...t, f, attempts, lapsed };
    }

    it("opens with the decision, not with a greeting", async () => {
      const t = decided();
      expect(await t.phone.start("ses_1", "919876543210")).toEqual({ ok: true });
      await t.hook("answer", 0, "CallUUID=uuid-1");
      const sent: Array<Record<string, any>> = [];
      const h = t.phone.acceptStream(t.token(0), { send: (x) => sent.push(JSON.parse(x)), close: () => undefined })!;
      h.message(JSON.stringify({ event: "start", start: { callId: "uuid-1", streamId: "s1", mediaFormat: { encoding: "audio/x-l16", sampleRate: 8000 } } }));
      await until(() => sent.some((e) => e.event === "checkpoint" && e.name === "news"));
      expect(t.f.events.some((e) => e.id === "greet")).toBe(false);
      expect(t.attempts()).toEqual([{ attempt: 1, outcome: "calling" }, { attempt: 1, outcome: "reached" }]);
      h.closed();
    });

    it("no answer: rings once more after the wait, also after a restart, then lets it lapse", async () => {
      const t = decided();
      await t.phone.start("ses_1", "919876543210");
      await t.hook("hangup", 0, "CallStatus=no-answer");
      await until(() => t.attempts().length === 2);
      expect(t.wakes.at(-1)).toBe(t.clock.now + 15 * 60_000);
      // A restarted server knows only the record.
      const sessions = async () => [{ id: "ses_1" }];
      const restarted = decided({ record: { ...t.f.record, listSessions: sessions } as never, callBackNumber: () => "919876543210" });
      (restarted.f.engine as Record<string, unknown>).state = (t.f.engine as Record<string, unknown>).state;
      await restarted.phone.wake();
      expect(restarted.placed).toHaveLength(0);
      const later = decided({ record: { ...t.f.record, listSessions: sessions } as never, callBackNumber: () => "919876543210", now: () => t.clock.now + 16 * 60_000 });
      const first = (t.f.engine as Record<string, any>).state;
      (later.f.engine as Record<string, unknown>).state = first;
      await later.phone.wake();
      await until(() => later.placed.length === 1);
      await later.hook("hangup", 0, "CallStatus=busy");
      await until(() => later.lapsed.length === 1);
      expect(t.attempts()).toEqual([{ attempt: 1, outcome: "calling" }, { attempt: 1, outcome: "no_answer" }, { attempt: 2, outcome: "calling" }, { attempt: 2, outcome: "no_answer" }]);
    });
  });

  it("dials only allowed numbers, from Kritva's line, with this call's webhooks", async () => {
    const { phone, placed } = line();
    expect((await phone.call({ sessionId: "ses_1", to: "+91 99999 00000" })).ok).toBe(false);
    const r = await phone.call({ sessionId: "ses_1", to: "98765 43210" });
    expect(r.ok && r.call).toMatchObject({ state: "dialling", to: "91******3210" });
    expect(placed[0]).toMatchObject({ from: "+918064264194", to: "+919876543210" });
    expect(String(placed[0]!.answerUrl)).toMatch(/^https:\/\/kritva\.example\/api\/phone\/vobiz\/answer\?t=[\w-]+$/);
  });

  it("answers with a stream for the call, refuses unsigned webhooks and unknown streams", async () => {
    const { phone, placed, app } = line();
    await phone.call({ sessionId: "ses_1", to: "+919876543210" });
    const answerUrl = new URL(String(placed[0]!.answerUrl));
    const token = answerUrl.searchParams.get("t")!;
    const unsigned = await app.request(`/api/phone/vobiz/answer?t=${token}`, { method: "POST", body: "CallUUID=uuid-1", headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(unsigned.status).toBe(403);
    const answered = await app.request(`/api/phone/vobiz/answer?t=${token}`, { method: "POST", body: "CallUUID=uuid-1&From=%2B918064264194", headers: signedHeaders("/api/phone/vobiz/answer") });
    expect(answered.status).toBe(200);
    expect(await answered.text()).toContain(`wss://kritva.example/api/phone/vobiz/stream?t=${token}</Stream>`);
    expect(phone.listForSession("ses_1")[0]!.state).toBe("answered");
    const socket = { send: () => undefined, close: () => undefined };
    expect(phone.acceptStream("nope", socket)).toBeNull();
    const handlers = phone.acceptStream(token, socket);
    expect(handlers).not.toBeNull();
    expect(phone.acceptStream(token, socket)).toBeNull();
    handlers!.message(JSON.stringify({ event: "start", start: { callId: "uuid-1", streamId: "s1", mediaFormat: { encoding: "audio/x-l16", sampleRate: 8000 } } }));
    await until(() => phone.listForSession("ses_1")[0]!.state === "connected");
    handlers!.closed();
    await until(() => phone.listForSession("ses_1")[0]!.state === "ended");
    expect(phone.listForSession("ses_1")[0]!.outcome).toBe("completed");
  });

  it("records an unanswered call's outcome from the hangup webhook", async () => {
    const { phone, placed, app } = line();
    await phone.call({ sessionId: "ses_1", to: "+919876543210" });
    const token = new URL(String(placed[0]!.answerUrl)).searchParams.get("t")!;
    await app.request(`/api/phone/vobiz/ring?t=${token}`, { method: "POST", body: "CallStatus=ringing", headers: signedHeaders("/api/phone/vobiz/ring") });
    expect(phone.listForSession("ses_1")[0]!.state).toBe("ringing");
    await app.request(`/api/phone/vobiz/hangup?t=${token}`, { method: "POST", body: "CallStatus=no-answer&HangupCause=NO_ANSWER", headers: signedHeaders("/api/phone/vobiz/hangup") });
    expect(phone.listForSession("ses_1")[0]).toMatchObject({ state: "ended", outcome: "no_answer" });
  });

  it("declines incoming calls when no listing takes them", async () => {
    const { app } = line();
    const res = await app.request("/api/phone/vobiz/answer", { method: "POST", body: "CallUUID=u2&From=%2B919876543210&To=%2B918064264194", headers: signedHeaders("/api/phone/vobiz/answer") });
    expect(await res.text()).toContain("<Hangup/>");
  });
});

describe("A short wait (StreamCall)", () => {
  const ready = async (over: Parameters<typeof call>[0]) => {
    const t = call(over);
    await t.start();
    await until(() => t.sent.some((e) => e.event === "checkpoint" && e.name === "greet"));
    await t.c.message(JSON.stringify({ event: "playedStream", name: "greet" }));
    return t;
  };

  it("hears them in the pause, once, and answers after 0.7 s of silence", async () => {
    let heard = 0;
    const t = await ready({ speech: { ...speech, transcribe: async () => (heard++, { text: "बीस हज़ार में दे दो", language: "hi" }) } });
    await t.speak(400);
    await t.speak(300, false);
    await wait(20);
    expect(heard).toBe(1);
    expect(t.f.turns).toHaveLength(0);
    await t.speak(420, false);
    await until(() => t.f.turns.length === 1);
    expect(heard).toBe(1);
    await t.c.end("server");
  });

  it("waits longer when their sentence is left hanging, and hears it whole when they go on", async () => {
    const said = ["बीस हज़ार ठीक है लेकिन", "बीस हज़ार ठीक है लेकिन delivery चाहिए"];
    const t = await ready({ speech: { ...speech, transcribe: async () => ({ text: said.shift()!, language: "hi" }) } });
    await t.speak(400);
    await t.speak(1_000, false);
    await wait(20);
    expect(t.f.turns).toHaveLength(0);
    await t.speak(400);
    await t.speak(720, false);
    await until(() => t.f.turns.length === 1);
    expect(t.f.turns[0]!.text).toBe("बीस हज़ार ठीक है लेकिन delivery चाहिए");
    await t.c.end("server");
  });

  it("prepares the voice during the review, but plays only the words that were recorded", async () => {
    const spoken: string[] = [];
    const t = await ready({ speech: { ...speech, speak: async function* (text) { spoken.push(text); yield new Uint8Array(3200); } } });
    const engine = t.f.engine as { handleCounterpartyMessage: (input: any) => Promise<unknown> };
    const answer = engine.handleCounterpartyMessage;
    let draft = "Refused draft, never to be heard at all.";
    engine.handleCounterpartyMessage = async (input) => {
      input.onDraft(draft);
      await wait(30);
      return answer(input);
    };
    const plays = () => t.sent.filter((e) => e.event === "playAudio").length;
    const before = plays();
    await t.speak(400);
    await t.speak(720, false);
    await until(() => spoken.includes(draft));
    expect(plays()).toBe(before);
    await until(() => t.sent.some((e) => e.event === "checkpoint" && e.name === "r1"));
    expect(spoken.filter((x) => x.startsWith("बीस"))).toHaveLength(1);
    await t.c.message(JSON.stringify({ event: "playedStream", name: "r1" }));
    // The same words as recorded: the prepared voice is used and nothing is made twice.
    draft = "बीस हज़ार final है। आप ले लेंगे?";
    await t.speak(400);
    await t.speak(720, false);
    await until(() => t.sent.some((e) => e.event === "checkpoint" && e.name === "r2"));
    expect(spoken.filter((x) => x.startsWith("बीस"))).toHaveLength(2);
    await t.c.end("server");
  });

  it("starts playing the first sound while the rest is still being made", async () => {
    let finish = () => {};
    const rest = new Promise<void>((resolve) => (finish = resolve));
    const t = call({ speech: { ...speech, speak: async function* () { yield new Uint8Array(3201); await rest; yield new Uint8Array(3199); } } });
    await t.start();
    await until(() => t.sent.some((e) => e.event === "playAudio"));
    expect(t.sent.some((e) => e.event === "checkpoint")).toBe(false);
    finish();
    await until(() => t.sent.some((e) => e.event === "checkpoint"));
    expect(t.sent.filter((e) => e.event === "playAudio").reduce((n, e) => n + Buffer.from(e.media.payload, "base64").length, 0)).toBe(6400);
    await t.c.end("server");
  });

  it("keeps whole samples when the audio arrives in uneven pieces", async () => {
    const all = await new VoiceStream(async function* () { yield new Uint8Array([1, 2, 3]); yield new Uint8Array([4, 5]); yield new Uint8Array([6, 7]); }).all();
    expect([...all]).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe("a stalled Sarvam request", () => {
  it("is overtaken by a backup, for hearing and for speaking", async () => {
    vi.useFakeTimers();
    const real = globalThis.fetch;
    const sent: string[] = [];
    globalThis.fetch = ((url: string) => {
      sent.push(url);
      if (sent.filter((u) => u === url).length === 1) return new Promise(() => undefined);
      return Promise.resolve(url.endsWith("speech-to-text") ? Response.json({ transcript: "हाँ", language_code: "hi-IN" }) : new Response(new Uint8Array([1, 2, 3, 4])));
    }) as never;
    try {
      const voice = new SarvamSpeech(sarvamFromEnv({ SARVAM_API_KEY: "k" })!);
      const heard = voice.transcribe(new Uint8Array(320), 8000);
      const said = (async () => { const out: number[] = []; for await (const chunk of voice.speak("x", "hi", 8000)) out.push(...chunk); return out; })();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await heard).toEqual({ text: "हाँ", language: "hi" });
      expect(await said).toEqual([1, 2, 3, 4]);
      expect(sent).toHaveLength(4);
    } finally {
      globalThis.fetch = real;
      vi.useRealTimers();
    }
  });
});

describe("Sarvam settings", () => {
  it("uses the current models, and one voice for all languages only when one is chosen", async () => {
    expect(sarvamFromEnv({ SARVAM_API_KEY: "k" })).toMatchObject({ sttModel: "saaras:v4", ttsModel: "bulbul:v4-flash", speaker: "simran_enhi_customer", others: { ttsModel: "bulbul:v3", speaker: "simran" }, pace: 1 });
    expect(sarvamFromEnv({ SARVAM_API_KEY: "k", KRITVA_SARVAM_SPEAKER: "priya" })).toMatchObject({ ttsModel: "bulbul:v3", speaker: "priya", others: null });
    const asked: Array<{ url: string; body: Record<string, unknown> }> = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: { body: string }) => (asked.push({ url, body: JSON.parse(init.body) }), new Response(new Uint8Array([1, 2, 3, 4])))) as never;
    try {
      const voice = new SarvamSpeech(sarvamFromEnv({ SARVAM_API_KEY: "k" })!);
      for (const language of ["hi", "ta"]) for await (const chunk of voice.speak("x", language, 8000)) expect(chunk.byteLength).toBe(4);
    } finally {
      globalThis.fetch = real;
    }
    expect(asked[0]).toMatchObject({ url: "https://api.sarvam.ai/text-to-speech/stream", body: { language_code: "hi-IN", speaker: "simran_enhi_customer", speech_sample_rate: 8000, output_audio_codec: "linear16" } });
    expect(asked[1]!.body).toMatchObject({ language_code: "ta-IN", model: "bulbul:v3", speaker: "simran" });
  });
});
