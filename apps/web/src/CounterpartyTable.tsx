/**
 * Everyone on one deal, in one table: the people the principal listed (numbers kept private) and
 * anyone who reached Kritva through the listing code or a link. Each row says where their
 * negotiation stands, their latest offer, how far it is from the principal's limit, and what can be
 * done from here: call, copy their private link, open the conversation, or remove them.
 *
 * "Call N counterparties" reaches everyone on the list not reached yet; the server reaches each
 * person once, however often it is pressed. It is the view's orange action only when nothing else
 * (an approval) is.
 */
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useRef, useState, type FormEvent } from "react";
import { api, ApiError, type BoardRowView, type BoardView, type CounterpartyEntryView, type CounterpartyListView, type MandateState } from "./api.ts";
import { AlertIcon, CheckIcon, CopyIcon, PhoneIcon, PlusIcon, StarIcon, TrashIcon } from "./icons.tsx";

const spring = { type: "spring", duration: 0.3, bounce: 0 } as const;
const iconSpring = { type: "spring", duration: 0.3, bounce: 0 } as const;

interface Props {
  /** The saved deal, once the chat has prepared it. */
  mandateId: string | null;
  state: MandateState | "new";
  /** People named in the chat before the deal was saved. */
  pending: Array<{ name: string; hasPhone: boolean }>;
  title: string;
  board: BoardView | null;
  list: CounterpartyListView | null;
  setList: (list: CounterpartyListView) => void;
  onRefresh: () => Promise<void>;
  onOpen: (sessionId: string) => void;
  /** Another action on the page is the orange one (an approval waiting). */
  primaryTaken: boolean;
}

type Tone = "live" | "wait" | "done" | "stop" | "plain";
const STATUS: Record<BoardRowView["status"], { label: string; tone: Tone }> = {
  not_started: { label: "Not started", tone: "plain" },
  talking: { label: "Negotiating", tone: "live" },
  waiting_for_you: { label: "Needs your approval", tone: "wait" },
  reserved: { label: "Held for them", tone: "wait" },
  paused: { label: "Paused", tone: "stop" },
  agreed: { label: "Agreed", tone: "done" },
  closed_elsewhere: { label: "Went elsewhere", tone: "stop" },
  ended: { label: "Ended", tone: "stop" },
};

/** Where someone's negotiation stands, in a few words, with a call in progress first. */
function standing(row: BoardRowView | null, entry: CounterpartyEntryView | null, winner: string | null): { label: string; tone: Tone } {
  if (row?.call && row.call.state !== "ended") {
    const words = { queued: "Waiting for a line", dialling: "Calling…", ringing: "Ringing…", answered: "On the call", connected: "On the call" } as const;
    return { label: words[row.call.state], tone: "live" };
  }
  if (row?.live) return { label: "On a call now", tone: "live" };
  if (!row) return { label: entry?.phone ? "Not called yet" : "Not contacted yet", tone: "plain" };
  if (row.call?.outcome && row.call.outcome !== "completed" && row.status === "not_started") {
    const missed = { no_answer: "No answer", busy: "Busy", failed: "Call failed", blocked: "Call blocked", cancelled: "Call stopped" } as const;
    return { label: missed[row.call.outcome as keyof typeof missed] ?? "Call ended", tone: "stop" };
  }
  if (row.status === "not_started") return { label: row.call ? "Called" : "Link sent", tone: "plain" };
  if (row.status === "closed_elsewhere" && winner) return { label: `Went to ${winner}`, tone: "stop" };
  if (row.status === "talking" && row.waitingForAnswer?.length) return { label: "Needs your answer", tone: "wait" };
  return STATUS[row.status];
}

/** Someone on the deal without a name: how they came in says who they are. */
export function nameOf(row: Pick<BoardRowView, "name" | "via"> | null, entry: { name: string } | null = null): string {
  if (entry?.name) return entry.name;
  if (row?.name) return row.name;
  if (row?.via === "console") return "You (practice)";
  if (row?.via === "phone" || row?.via === "listing") return "Caller from the listing";
  return "Visitor with a link";
}

function channelOf(row: BoardRowView | null, entry: CounterpartyEntryView | null): string {
  const phone = entry?.phone ? `Phone ···${entry.phone.replace(/\D/g, "").slice(-4)}` : null;
  if (!row) return phone ?? "No number, gets a link";
  const how = row.via === "listing" ? "Called the listing" : row.channel === "phone" ? "Phone" : row.channel === "browser_call" ? "Browser call" : row.channel === "chat" ? "Chat" : "Private link";
  return phone && row.channel === "phone" ? phone : phone ? `${phone} · ${how}` : how;
}

/** "Ravi", "Ravi and Asha", "Ravi, Asha and Meera", "Ravi, Asha and 3 others". */
function names(list: Array<{ name: string }>): string {
  const n = list.map((x) => x.name);
  if (n.length <= 1) return n[0] ?? "";
  if (n.length <= 3) return `${n.slice(0, -1).join(", ")} and ${n.at(-1)}`;
  return `${n.slice(0, 2).join(", ")} and ${n.length - 2} others`;
}
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function blockedWords(code: string): string {
  return code === "not_allowed" ? "This number isn't allowed on this server yet" : code === "invalid_number" ? "Check this number" : "Kritva can't call this number";
}

export function CounterpartyTable({ mandateId, state, pending, title, board, list, setList, onRefresh, onOpen, primaryTaken }: Props) {
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const starting = useRef(false);
  const reduced = useReducedMotion();

  const live = state === "live";
  const entries = list?.entries ?? [];
  const max = list?.max ?? board?.max ?? 5;
  const concluded = Boolean(board?.concluded);
  const canCall = Boolean(board?.canCall);
  const campaign = board?.campaign ?? null;
  const toCall = campaign?.call ?? [];
  const toLink = campaign?.link ?? [];
  const blocked = new Map((campaign?.blocked ?? []).map((b) => [b.entryId, b]));
  const callBlocked = !live ? "Make the deal live to call." : concluded ? "This deal is already agreed." : !canCall ? "Calling out is off on this server." : null;
  const pendingReach = toCall.length + toLink.length;
  const canStart = live && !concluded && pendingReach > 0 && board !== null;
  const ctaLabel = toCall.length > 0 ? `Call ${plural(toCall.length, "counterparty", "counterparties")}` : toLink.length > 0 ? `Send ${plural(toLink.length, "private link", "private links")}` : "Call everyone";
  const full = entries.length >= max;

  const rows = [
    ...entries.map((e) => ({ key: e.id, entry: e as CounterpartyEntryView | null, row: (e.sessionId ? (board?.rows.find((r) => r.sessionId === e.sessionId) ?? null) : null) as BoardRowView | null })),
    ...(board?.rows ?? []).filter((r) => !entries.some((e) => e.sessionId === r.sessionId)).map((r) => ({ key: r.sessionId, entry: null as CounterpartyEntryView | null, row: r as BoardRowView | null })),
  ];

  const run = async (key: string, action: () => Promise<unknown>, done?: string) => {
    setBusy(key);
    setError(null);
    setNote(null);
    try {
      await action();
      if (done) setNote(done);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "That didn't go through. Try again.");
    } finally {
      setBusy(null);
      await onRefresh();
    }
  };

  const add = (event: FormEvent) => {
    event.preventDefault();
    if (!mandateId) return;
    if (!name.trim()) {
      setError("Enter the counterparty's name.");
      nameRef.current?.focus();
      return;
    }
    void run("add", async () => {
      setList(await api.deals.addCounterparty(mandateId, { name: name.trim(), phone: phone.trim() || null }));
      setName("");
      setPhone("");
      nameRef.current?.focus();
    });
  };

  const copy = async (sessionId: string) => {
    const row = board?.rows.find((r) => r.sessionId === sessionId);
    await navigator.clipboard.writeText(`${window.location.origin}${row?.link ?? `/?view=buyer#session=${sessionId}`}`).catch(() => undefined);
    setCopied(sessionId);
    window.setTimeout(() => setCopied((c) => (c === sessionId ? null : c)), 1600);
  };

  const startCampaign = async () => {
    if (!mandateId || !canStart || starting.current) return;
    starting.current = true;
    setBusy("start");
    setError(null);
    setNote(null);
    try {
      const r = await api.deals.start(mandateId);
      const nameOf = (entryId: string) => entries.find((e) => e.id === entryId)?.name ?? "someone";
      const called = r.calls.filter((c) => c.ok);
      const failed = [...r.calls.filter((c) => !c.ok), ...r.refused.map((x) => ({ entryId: x.entryId, message: x.message }))];
      const linked = r.started.filter((s) => !r.calls.some((c) => c.entryId === s.entryId)).length;
      const parts = [called.length > 0 ? `Calling ${names(called.map((c) => ({ name: nameOf(c.entryId) })))} now. Each row shows how the call is going.` : "", linked > 0 ? `${plural(linked, "private link is", "private links are")} ready. Copy each from its row.` : ""].filter(Boolean);
      setNote(parts.length > 0 ? parts.join(" ") : failed.length === 0 ? "Everyone on the list has already been reached." : null);
      if (failed.length > 0) setError(failed.map((f) => `Couldn't reach ${nameOf(f.entryId)}: ${f.message ?? "the call didn't go through."}`).join(" "));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "That didn't go through. Try again.");
    } finally {
      starting.current = false;
      setBusy(null);
      await onRefresh();
    }
  };

  const hint = !mandateId
    ? null
    : !live
      ? entries.length === 0
        ? "Add counterparties now. Once the deal is live, Kritva can call them all from here."
        : "Make the deal live to start the calls."
      : concluded
        ? "This deal is agreed, so nobody else is called."
        : entries.length === 0
          ? "Add several people here and call them together, or use New negotiation to start with one person now."
          : pendingReach === 0
            ? entries.some((e) => e.phone) && canCall
              ? `${blocked.size > 0 ? "Everyone Kritva may call has been contacted" : "Everyone on the list has been contacted"}, once each. To try someone again, use the call button on their row.`
              : "Everyone on the list has their private link. Copy it again from their row if they need it."
            : `${toCall.length > 0 ? `Kritva calls ${names(toCall)}, one call each` : ""}${toCall.length > 0 && toLink.length > 0 ? ". " : ""}${toLink.length > 0 ? `${names(toLink)} ${toLink.length === 1 ? "gets" : "get"} a private link${canCall ? "" : " because calling out is off on this server"}` : ""}.`;

  return (
    <section className="people" aria-labelledby="people-title">
      <div className="section-head section-head-row">
        <div>
          <h2 id="people-title" className="section-heading">
            Counterparties
          </h2>
          <p className="section-sub tabular">
            {mandateId ? `Everyone Kritva is negotiating with on this deal. Phone numbers stay with you.` : `Who Kritva will negotiate with for ${title}.`}
          </p>
        </div>
        {mandateId && (canStart || busy === "start") && (
          <div className="section-actions">
            <button type="button" className={`button ${canStart && !primaryTaken ? "button-accent" : "button-secondary"}`} disabled={!canStart || busy === "start"} aria-describedby={hint ? "people-hint" : undefined} onClick={() => void startCampaign()}>
              {busy === "start" ? <span className="spinner" aria-hidden="true" /> : toCall.length > 0 || toLink.length === 0 ? <PhoneIcon /> : null}
              {ctaLabel}
            </button>
          </div>
        )}
      </div>
      {hint && (
        <p id="people-hint" className="section-hint">
          {hint}
        </p>
      )}

      {!mandateId ? (
        <div className="table-empty">
          {pending.length > 0 ? (
            <>
              <p className="table-empty-title">Named in the chat so far</p>
              <ul className="pending-names">
                {pending.map((p) => (
                  <li key={p.name}>
                    <span className="cell-main">{p.name}</span>
                    <span className="cell-sub">{p.hasPhone ? "Number noted" : "No number yet"}. Added when the deal is saved.</span>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <>
              <p className="table-empty-title">Nobody yet</p>
              <p className="table-empty-text">Finish the instructions first. You can also name people in the chat, like vendors to get quotes from, and Kritva adds them here.</p>
            </>
          )}
        </div>
      ) : (
        <div className="table">
          <div className="table-head" aria-hidden="true">
            <span>Counterparty</span>
            <span>Status</span>
            <span>Latest offer</span>
            <span>Gap to your limit</span>
            <span />
          </div>
          {rows.length === 0 && (
            <div className="table-empty">
              <p className="table-empty-title">No counterparties yet</p>
              <p className="table-empty-text">Add the first one below. Kritva negotiates with each person separately and never tells one about another.</p>
            </div>
          )}
          <ul className="table-rows" aria-labelledby="people-title">
          <AnimatePresence initial={false}>
            {rows.map(({ key, entry, row }) => {
              const status = standing(row, entry, board?.concluded?.name ?? null);
              const who = nameOf(row, entry);
              const sessionId = entry?.sessionId ?? row?.sessionId ?? null;
              const held = entry ? blocked.get(entry.id) : undefined;
              const finished = Boolean(entry?.sessionId) && entry !== null && !entry.open;
              const callable = Boolean(entry?.phone) && !callBlocked && !held;
              const callTitle = callBlocked ?? (held ? held.message : finished ? `Call ${who} again` : `Call ${who}`);
              return (
                <motion.li key={key} className={`table-row${row?.best ? " is-best" : ""}`} layout={!reduced} initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={spring}>
                  <span className="cell-person">
                    {sessionId ? (
                      <button type="button" id={`person-${sessionId}`} className="cell-link" onClick={() => onOpen(sessionId)}>
                        {who}
                      </button>
                    ) : (
                      <span className="cell-main">{who}</span>
                    )}
                    <span className="cell-sub">
                      {channelOf(row, entry)}
                      {held && !row ? ` · ${blockedWords(held.code)}` : ""}
                    </span>
                  </span>
                  <span>
                    <span className={`pill pill-${status.tone}`}>
                      {status.tone === "live" && <span className="pill-dot" aria-hidden="true" />}
                      {status.label}
                    </span>
                  </span>
                  <span className="cell-offer">
                    {row?.offer?.amount ? (
                      <>
                        <span className="cell-amount tabular">
                          <span className="best-star" aria-hidden={!row.best}>
                            <AnimatePresence initial={false}>
                              {row.best && (
                                <motion.span key="star" className="best-star-icon" initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.25, filter: "blur(4px)" }} animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }} exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.25, filter: "blur(4px)" }} transition={iconSpring}>
                                  <StarIcon width={14} height={14} />
                                </motion.span>
                              )}
                            </AnimatePresence>
                          </span>
                          {row.offer.amount}
                          {row.best && <span className="visually-hidden"> (best offer within your limits)</span>}
                        </span>
                        {(row.offer.accepted || row.offer.changes.length > 0) && <span className="cell-sub">{row.offer.accepted ? "Accepted your terms" : row.offer.changes.join(", ")}</span>}
                      </>
                    ) : (
                      <span className="cell-sub">No offer yet</span>
                    )}
                    {row?.flag && (
                      <span className={`cell-flag${row.flag === "outside_limits" ? " is-out" : ""}`}>
                        <AlertIcon width={13} height={13} aria-hidden="true" />
                        {row.flag === "outside_limits" ? "Outside your limits" : "Terms unclear"}
                      </span>
                    )}
                  </span>
                  <span className={`cell-gap tabular${row?.gapValue !== null && row?.gapValue !== undefined && row.gapValue < 0 ? " is-short" : ""}`}>
                    {row?.gap ?? <span className="cell-sub">-</span>}
                  </span>
                  <span className="cell-actions">
                    {entry?.phone && (
                      <button type="button" className="icon-button" disabled={!callable || busy === `call:${entry.id}`} title={callTitle} aria-label={finished ? `Call ${who} again` : `Call ${who}`} onClick={() => void run(`call:${entry.id}`, () => api.deals.callCounterparty(mandateId, entry.id), `Calling ${who}…`)}>
                        {busy === `call:${entry.id}` ? <span className="spinner" aria-hidden="true" /> : <PhoneIcon />}
                      </button>
                    )}
                    {sessionId && (
                      <button type="button" className="icon-button" onClick={() => void copy(sessionId)} aria-label={`Copy ${who}'s private link`} title="Copy their private link">
                        {copied === sessionId ? <CheckIcon /> : <CopyIcon />}
                      </button>
                    )}
                    {entry && !entry.sessionId && (
                      <button type="button" className="icon-button" disabled={busy === `remove:${entry.id}`} onClick={() => void run(`remove:${entry.id}`, async () => setList(await api.deals.removeCounterparty(mandateId, entry.id)))} aria-label={`Remove ${who}`} title={`Remove ${who}`}>
                        <TrashIcon />
                      </button>
                    )}
                  </span>
                </motion.li>
              );
            })}
          </AnimatePresence>
          </ul>

          <form className="add-row" onSubmit={add} noValidate>
            <label className="field" htmlFor="cp-name">
              <span className="field-label">Name</span>
              <input id="cp-name" name="counterparty-name" ref={nameRef} className="text-input" placeholder="Sharma Furniture" value={name} maxLength={100} onChange={(ev) => setName(ev.target.value)} disabled={full} autoComplete="off" aria-invalid={error === "Enter the counterparty's name." || undefined} />
            </label>
            <label className="field" htmlFor="cp-phone">
              <span className="field-label">
                Phone <span className="field-optional">optional</span>
              </span>
              <input id="cp-phone" name="counterparty-phone" className="text-input" placeholder="+91 98450 12345" type="tel" inputMode="tel" autoComplete="off" value={phone} maxLength={40} onChange={(ev) => setPhone(ev.target.value)} disabled={full} />
            </label>
            <button type="submit" className="button button-secondary" disabled={full || busy === "add"}>
              {busy === "add" ? <span className="spinner" aria-hidden="true" /> : <PlusIcon />}
              Add counterparty
            </button>
            {full && <p className="field-hint">The list is full at {max}. Remove someone who hasn't been contacted to add another.</p>}
          </form>
        </div>
      )}

      <p className="section-note" role="status">
        {note}
      </p>
      {error && (
        <p className="composer-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
