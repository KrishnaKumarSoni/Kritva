/**
 * The intake chat: the principal tells Kritva's setup agent what to negotiate, in words or with
 * pictures, and makes the result live from the chat. The progress bar on top follows what the agent
 * has gathered; the card that ends the intake shows exactly what will go live.
 */
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { createPortal } from "react-dom";
import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent } from "react";
import { api, ApiError, type IntakeMessageView, type IntakeView, type LibraryExample, type MandateReview, type PhoneLine, type PrincipalSide } from "./api.ts";
import { adLine, lineNumberFor } from "./listing-line.ts";
import { GoLive } from "./GoLive.tsx";
import { AlertIcon, BeakerIcon, CheckIcon, CopyIcon, ImageIcon, LockIcon, PhoneIcon, SendIcon, SparkIcon, XIcon } from "./icons.tsx";

const spring = { type: "spring", duration: 0.35, bounce: 0 } as const;
const MAX_IMAGES = 4;
const MAX_EDGE = 1600;

interface Props {
  view: IntakeView;
  examples: LibraryExample[];
  /** The shared phone line, shown with the listing code; null when phone calls are off. */
  line?: PhoneLine | null;
  onChange: (view: IntakeView) => void;
  /** After a mandate is created or goes live, so the list can refresh. */
  onSaved: () => void;
  /** Starts a test negotiation with this deal (shown in the chat's own header when not embedded). */
  onUse?: (mandateOptionId: string) => void;
  /** Inside the deal page, which already shows the title, state, listing code and actions. */
  embedded?: boolean;
}

type Phase = "idle" | "sending" | "preparing" | "going-live";
interface Attachment {
  id: string;
  url: string;
}

export function IntakeChat({ view, examples, line = null, onChange, onSaved, onUse, embedded = false }: Props) {
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [pending, setPending] = useState<{ text: string; images: string[] } | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<{ message: string; retry: (() => void) | null } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [reveal, setReveal] = useState<{ title: string; code: string | null } | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const reduced = useReducedMotion();
  const busy = phase !== "idle";
  const hasUserMessage = view.messages.some((m) => m.role === "user");

  useLayoutEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: reduced ? "auto" : "smooth" });
  }, [view.messages.length, pending, phase, reduced]);

  // A finished agent turn that said "ready" goes straight to mapping, so the person never has to ask.
  const prepareRef = useRef<string | null>(null);
  useEffect(() => {
    if (view.next !== "prepare" || phase !== "idle" || prepareRef.current === view.id + view.messages.length) return;
    prepareRef.current = view.id + view.messages.length;
    void prepare();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.next, view.id, view.messages.length, phase]);

  const prepare = async () => {
    setPhase("preparing");
    setError(null);
    try {
      const next = await api.intake.prepare(view.id);
      onChange(next);
      onSaved();
    } catch (e) {
      setError({ message: e instanceof ApiError ? e.message : "I couldn't put it together just now. Try again.", retry: () => void prepare() });
    } finally {
      setPhase("idle");
    }
  };

  const send = async (body: string, images: string[]) => {
    if (busy || (!body.trim() && images.length === 0)) return;
    setError(null);
    setPending({ text: body.trim(), images });
    setText("");
    setAttachments([]);
    setPhase("sending");
    try {
      onChange(await api.intake.send(view.id, body, images));
    } catch (e) {
      // Nothing was saved: put the message back so it can be sent again.
      setText(body);
      setAttachments(images.map((url) => ({ id: crypto.randomUUID(), url })));
      setError({ message: e instanceof ApiError ? e.message : "That didn't go through. Try again.", retry: null });
    } finally {
      setPending(null);
      setPhase("idle");
      inputRef.current?.focus();
    }
  };

  const goLive = async (versionId: string, draftHash: string) => {
    setPhase("going-live");
    setError(null);
    // The first time a mandate goes live is a moment of its own; later revisions just update.
    const first = !view.mandate?.active;
    try {
      const live = await api.intake.goLive(view.id, versionId, draftHash);
      onChange(live);
      onSaved();
      if (first && live.state === "live") setReveal({ title: live.title, code: live.mandate?.listingCode ?? null });
    } catch (e) {
      setError({ message: e instanceof ApiError ? e.message : "It couldn't go live just now. Nothing changed; try again.", retry: null });
    } finally {
      setPhase("idle");
    }
  };

  const addFiles = async (files: FileList | File[]) => {
    const images = [...files].filter((f) => f.type.startsWith("image/"));
    if (images.length === 0) return;
    const room = MAX_IMAGES - attachments.length;
    if (room <= 0) {
      setError({ message: `You can add up to ${MAX_IMAGES} pictures at a time.`, retry: null });
      return;
    }
    try {
      const urls = await Promise.all(images.slice(0, room).map(downscale));
      setAttachments((a) => [...a, ...urls.map((url) => ({ id: crypto.randomUUID(), url }))]);
      setError(images.length > room ? { message: `Added ${room}. You can add up to ${MAX_IMAGES} pictures at a time.`, retry: null } : null);
    } catch {
      setError({ message: "That picture couldn't be read. Try a PNG or JPEG.", retry: null });
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void send(text, attachments.map((a) => a.url));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send(text, attachments.map((a) => a.url));
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
    if (files.length) {
      e.preventDefault();
      void addFiles(files);
    }
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    void addFiles(e.dataTransfer.files);
  };

  // New messages grow in from their own side (see .bubble-row transform-origin); reduced motion only fades.
  const enter = reduced ? { initial: { opacity: 0 }, animate: { opacity: 1 } } : { initial: { opacity: 0, y: 6, scale: 0.97 }, animate: { opacity: 1, y: 0, scale: 1 } };
  const lastCard = [...view.messages].reverse().find((m) => m.card)?.card ?? null;
  // Settled: the chat matches a confirmed revision, with nothing waiting to go live.
  const settled = (view.state === "live" || view.state === "paused" || view.state === "closed") && view.progress === 1 && lastCard?.kind !== "ready";

  return (
    <section
      className="panel intake"
      aria-labelledby="intake-title"
      onDragOver={(e) => {
        if ([...e.dataTransfer.types].includes("Files")) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
      }}
      onDrop={onDrop}
    >
      {embedded ? (
        <h2 className="visually-hidden" id="intake-title">
          Instructions for {view.title}
        </h2>
      ) : (
      <header className="panel-header intake-header">
        <div className="intake-heading">
          <h2 className="panel-title" id="intake-title" title={view.title}>
            {view.title}
          </h2>
          <StateChip state={view.state === "new" && hasUserMessage ? "draft" : view.state} />
        </div>
        {view.state === "live" && view.mandateId && onUse && (
          <button type="button" className="button button-secondary button-small" onClick={() => onUse(`library:${view.mandateId}`)} title="Start a test negotiation with this deal">
            <BeakerIcon />
            Test it
          </button>
        )}
      </header>
      )}

      {!embedded && view.mandate?.listingCode && view.state !== "new" && view.state !== "draft" && <ListingCode code={view.mandate.listingCode} line={line} state={view.state} />}

      <Progress view={view} settled={settled} />

      <div className="chat-log intake-log" ref={logRef} role="log" aria-label="Setup conversation" aria-live="polite">
        <AnimatePresence initial={false}>
          {/* The live settings are always in view: when this chat has no card for the live revision (the
              mandate was made or changed elsewhere), they open the conversation. */}
          {liveSettingsMissing(view) && (
            <motion.div key={`live-${view.mandate!.active!.versionId}`} className="bubble-row from-agent" {...enter} transition={spring}>
              <LiveSettingsCard view={view} />
            </motion.div>
          )}
          {view.messages.map((m) => (
            <motion.div key={m.id} className={`bubble-row ${m.role === "user" ? "from-buyer" : "from-agent"}`} {...enter} transition={spring}>
              <MessageBody message={m} />
              {m.card?.kind === "ready" && <ReadyCard card={m.card} view={view} busy={busy} going={phase === "going-live"} onGoLive={goLive} />}
              {m.card?.kind === "live" && (
                <span className="live-pill">
                  <span className="live-dot" aria-hidden="true" />
                  Live, version {m.card.revision}
                </span>
              )}
            </motion.div>
          ))}
          {!hasUserMessage && !pending && examples.length > 0 && (
            <motion.div key="examples" className="intake-examples" {...enter} exit={{ opacity: 0 }} transition={spring}>
              <span className="intake-examples-label">Or try an example</span>
              {examples.map((e) => (
                <button key={e.id} type="button" className="chip-button" disabled={busy} onClick={() => void send(`${e.publicText}\n\n${e.privateText}`.trim(), [])}>
                  {e.title}
                </button>
              ))}
            </motion.div>
          )}
          {pending && (
            <motion.div key="pending" className="bubble-row from-buyer" {...enter} transition={spring}>
              <MessageBody message={{ id: "pending", role: "user", text: pending.text, images: pending.images, at: "", card: null }} pending />
            </motion.div>
          )}
          {(phase === "sending" || phase === "preparing") && (
            <motion.div key={`working-${phase}`} className="typing" {...enter} exit={{ opacity: 0 }} transition={spring}>
              {phase === "preparing" ? (
                <>
                  <span className="spinner" aria-hidden="true" />
                  Putting it together. This takes about 10 seconds.
                </>
              ) : (
                <>
                  <span className="typing-dots" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  Kritva is thinking
                </>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <form className="intake-composer" onSubmit={onSubmit}>
        <AnimatePresence initial={false}>
          {attachments.length > 0 && (
            <motion.ul key="attachments" className="attachments" aria-label="Pictures to send" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring}>
              {attachments.map((a, i) => (
                <li key={a.id} className="attachment">
                  <img src={a.url} alt={`Picture ${i + 1}`} />
                  <button type="button" className="attachment-remove" aria-label={`Remove picture ${i + 1}`} onClick={() => setAttachments((list) => list.filter((x) => x.id !== a.id))}>
                    <XIcon width={12} height={12} />
                  </button>
                </li>
              ))}
            </motion.ul>
          )}
        </AnimatePresence>
        <div className={`intake-input${dragging ? " is-dragging" : ""}`}>
          <button type="button" className="icon-button" aria-label="Add a picture or screenshot" onClick={() => fileRef.current?.click()} disabled={busy || attachments.length >= MAX_IMAGES}>
            <ImageIcon />
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) void addFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <label htmlFor="intake-message" className="visually-hidden">
            Message to Kritva
          </label>
          <textarea
            id="intake-message"
            ref={inputRef}
            rows={1}
            value={text}
            placeholder={dragging ? "Drop the picture here" : view.mandateId && !hasUserMessage ? "Tell Kritva what to change" : hasUserMessage ? "Reply to Kritva" : "What are you buying or selling?"}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            maxLength={8000}
            autoComplete="off"
            aria-describedby="intake-hint"
          />
          <button type="submit" className="send-button" aria-label="Send" disabled={busy || (!text.trim() && attachments.length === 0)}>
            {phase === "sending" ? <span className="spinner" aria-hidden="true" /> : <SendIcon />}
          </button>
        </div>
        {error && (
          <div className="composer-error" role="alert">
            <AlertIcon />
            <span style={{ flex: 1 }}>{error.message}</span>
            {error.retry && (
              <button type="button" className="button button-secondary button-small" onClick={error.retry} disabled={busy}>
                Try again
              </button>
            )}
          </div>
        )}
        <p className="composer-hint" id="intake-hint">
          Enter to send, Shift+Enter for a new line. Paste or drop a picture to share it.
        </p>
      </form>
      {createPortal(<AnimatePresence>{reveal && <GoLive key="golive" title={reveal.title} code={reveal.code} line={line} onClose={() => setReveal(null)} />}</AnimatePresence>, document.body)}
    </section>
  );
}

function MessageBody({ message, pending = false }: { message: IntakeMessageView; pending?: boolean }) {
  const mine = message.role === "user";
  return (
    <>
      {message.images.length > 0 && (
        <div className={`bubble-images${pending ? " bubble-pending" : ""}`}>
          {message.images.map((src, i) => (
            <img key={i} src={src} alt={mine ? `Picture you shared (${i + 1})` : ""} />
          ))}
        </div>
      )}
      {message.text && <div className={`bubble${pending ? " bubble-pending" : ""}`}>{message.text}</div>}
      {!mine && (
        <span className="bubble-meta">
          <SparkIcon width={12} height={12} style={{ verticalAlign: -2, marginInlineEnd: 4 }} />
          Kritva setup
        </span>
      )}
    </>
  );
}

/** Which side the principal is on, in words, so the meaning never rests on colour. */
/**
 * The listing code: the four digits a caller gives on Kritva's shared phone line so the call reaches
 * this mandate. "Copy for your ad" copies the line to paste next to the listing.
 */
export function ListingCode({ code, line, state }: { code: string; line: PhoneLine | null; state: IntakeView["state"] }) {
  const [copied, setCopied] = useState(false);
  const number = lineNumberFor(line);
  const ad = adLine(code, line);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(t);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(ad);
      setCopied(true);
    } catch {
      /* the clipboard is unavailable; the code stays on screen to copy by hand */
    }
  };
  const resting = state === "paused" || state === "closed";
  return (
    <div className={`listing-code${resting ? " is-resting" : ""}`} role="group" aria-label="Listing code">
      <PhoneIcon width={16} height={16} className="listing-code-icon" aria-hidden="true" />
      <span className="listing-code-text">
        <span className="listing-code-label">Listing code</span>
        <span className="listing-code-digits tabular" aria-label={`Listing code ${[...code].join(" ")}`}>
          {code}
        </span>
        <span className="listing-code-hint">{resting ? `Callers hear it's ${state}.` : number ? `Callers dial ${number} and give this code.` : "Callers give this code on Kritva's phone line."}</span>
      </span>
      <button type="button" className="button button-ghost button-small listing-code-copy" onClick={() => void copy()} aria-live="polite">
        {copied ? <CheckIcon width={14} height={14} /> : <CopyIcon width={14} height={14} />}
        {copied ? "Copied" : "Copy for your ad"}
      </button>
    </div>
  );
}

export function SideChip({ side }: { side: PrincipalSide | null | undefined }) {
  if (!side) return null;
  return <span className="state-chip side-chip">{side === "pays" ? "Buying" : "Selling"}</span>;
}

export function StateChip({ state }: { state: IntakeView["state"] }) {
  if (state === "new") return <span className="state-chip state-draft">New</span>;
  const label = { live: "Live", paused: "Paused", closed: "Closed", draft: "Draft" }[state];
  return (
    <span className={`state-chip state-${state}`}>
      {state === "live" && <span className="live-dot" aria-hidden="true" />}
      {label}
    </span>
  );
}

function Progress({ view, settled }: { view: IntakeView; settled: boolean }) {
  const reduced = useReducedMotion();
  const required = view.checklist.filter((c) => c.required);
  const done = required.filter((c) => c.status !== "missing").length;
  const next = required.find((c) => c.status === "missing");
  const label = settled
    ? { live: "Live and in use", paused: "Paused. Resume it from the deal menu to use it again.", closed: "Closed. Reopen it from the deal menu to use it again." }[view.state as "live" | "paused" | "closed"]
    : view.progress >= 1
      ? "Ready to go live"
      : next
        ? `Next: ${next.label.toLowerCase()}`
        : "Putting it together";
  return (
    <div className="intake-progress">
      <div className="intake-progress-text">
        <span>{label}</span>
        <span className="tabular">{settled || view.progress >= 1 ? "Done" : `${done} of ${required.length}`}</span>
      </div>
      <div className="progress-track" role="progressbar" aria-label="Setup progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(view.progress * 100)} aria-valuetext={label}>
        <motion.div className="progress-fill" initial={false} animate={{ scaleX: Math.max(0.02, view.progress) }} transition={reduced ? { duration: 0 } : { type: "spring", duration: 0.6, bounce: 0 }} />
      </div>
    </div>
  );
}

/** Whether the live revision's settings are missing from this chat (no card for that version). */
function liveSettingsMissing(view: IntakeView): boolean {
  const active = view.mandate?.active ?? null;
  return Boolean(active) && !view.messages.some((m) => m.card?.kind === "ready" && m.card.versionId === active!.versionId);
}

/** The mandate's live settings, read-only: what Kritva works with right now. */
function LiveSettingsCard({ view }: { view: IntakeView }) {
  const active = view.mandate!.active!;
  const review = active.review;
  return (
    <div className="ready-card is-settled">
      <div className="ready-card-head">
        <span className="ready-card-eyebrow live-eyebrow">
          <span className="live-dot" aria-hidden="true" />
          Live settings, version {active.revision}
        </span>
        <h3 className="ready-card-title">{view.title}</h3>
        <p className="ready-card-sub">
          You're the {review.parties.you}, dealing with the {review.parties.other}.
          {review.side === "pays" && " Kritva will work to bring the price down for you."}
          {review.side === "receives" && " Kritva will work to get you the best price."}
        </p>
      </div>
      <Summary review={review} />
      <p className="ready-card-settled">
        <CheckIcon width={14} height={14} />
        Live since {new Date(active.confirmedAt).toLocaleDateString([], { day: "numeric", month: "short" })}, {new Date(active.confirmedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}. Tell me below to change anything.
      </p>
    </div>
  );
}

function ReadyCard({ card, view, busy, going, onGoLive }: { card: Extract<NonNullable<IntakeMessageView["card"]>, { kind: "ready" }>; view: IntakeView; busy: boolean; going: boolean; onGoLive: (versionId: string, draftHash: string) => void }) {
  const version = view.mandate?.versions.find((v) => v.versionId === card.versionId);
  const update = card.mode === "update";
  return (
    <div className={`ready-card${card.actionable ? "" : " is-settled"}`}>
      <div className="ready-card-head">
        <span className="ready-card-eyebrow">{update ? "Your changes" : "Ready to go live"}</span>
        <h3 className="ready-card-title">{view.title}</h3>
        {card.review && (
          <p className="ready-card-sub">
            You're the {card.review.parties.you}, dealing with the {card.review.parties.other}.
            {card.review.side === "pays" && " Kritva will work to bring the price down for you."}
            {card.review.side === "receives" && " Kritva will work to get you the best price."}
          </p>
        )}
      </div>
      {card.review && <Summary review={card.review} />}
      {card.notes.length > 0 && card.actionable && (
        <div className="ready-card-notes">
          <span className="ready-card-notes-title">Good to know</span>
          <ul>
            {card.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </div>
      )}
      {card.actionable ? (
        <div className="ready-card-actions">
          <button type="button" className="button button-accent" disabled={busy} onClick={() => onGoLive(card.versionId, card.draftHash)}>
            {going && <span className="spinner" aria-hidden="true" />}
            {going ? "Making it live" : update ? "Apply changes" : "Make it live"}
          </button>
          <span className="ready-card-hint">Not right? Just tell me what to change.</span>
        </div>
      ) : (
        <p className="ready-card-settled">
          <CheckIcon width={14} height={14} />
          {version?.status === "confirmed" ? `Went live as version ${version.revision}` : "Replaced by a newer version"}
        </p>
      )}
    </div>
  );
}

/** The few lines that matter most, with everything else one click away. */
function Summary({ review }: { review: MandateReview }) {
  const section = (id: string) => review.sections.find((s) => s.id === id)?.items ?? [];
  const key = [...section("terms"), ...section("limits"), ...section("permissions")];
  const rest = ["facts", "goals", "conditions"].map((id) => review.sections.find((s) => s.id === id)).filter((s) => s && s.items.length > 0);
  return (
    <>
      <dl className="ready-card-rows">
        {key.map((item) => (
          <div key={item.recordId} className="ready-card-row">
            <dt>
              {item.label}
              {item.private && (
                <span className="private-mark" title="Only Kritva sees this">
                  <LockIcon width={12} height={12} />
                  <span className="visually-hidden">(only Kritva sees this)</span>
                </span>
              )}
            </dt>
            <dd>{item.text}</dd>
          </div>
        ))}
      </dl>
      {rest.length > 0 && (
        <details className="ready-card-more">
          <summary>Everything Kritva will know</summary>
          {rest.map((s) => (
            <div key={s!.id} className="ready-card-more-group">
              <span className="ready-card-more-title">{s!.title}</span>
              <ul>
                {s!.items.map((i) => (
                  <li key={i.recordId}>
                    {i.text}
                    {i.private && <LockIcon width={12} height={12} className="private-inline" aria-label="Only Kritva sees this" />}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </details>
      )}
    </>
  );
}

/** Pictures are resized in the browser so a phone photo uploads quickly. */
async function downscale(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no canvas");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL("image/jpeg", 0.85);
}
