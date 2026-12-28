/**
 * One deal (a saved mandate in the code; people never see that word): what Kritva may do, under
 * Instructions, and who it negotiates with, under Counterparties. The steps from setup to an agreed
 * deal stay in view above both, and the current step says what to do next (docs/Kritva_Console_UX.md).
 *
 * Drafts open on Instructions, live deals on Counterparties. One filled orange action per view: the
 * chat's "Make it live", an approval's "Approve", or "Call N counterparties", whichever is due.
 */
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, type BoardView, type CounterpartyListView, type IntakeView, type LibraryExample, type LifecycleStep, type PhoneLine } from "./api.ts";
import { ArchiveIcon, CheckIcon, ClockIcon, LockIcon, PauseIcon, PlayIcon, PlusIcon, RefreshIcon, TrashIcon } from "./icons.tsx";
import { IntakeChat, ListingCode, SideChip, StateChip } from "./IntakeChat.tsx";
import { CounterpartyTable, nameOf } from "./CounterpartyTable.tsx";
import { Menu, type MenuItem } from "./Menu.tsx";
import { PageHeader } from "./PageHeader.tsx";

const POLL_MS = 4000;
const spring = { type: "spring", duration: 0.35, bounce: 0 } as const;

export type DealTab = "counterparties" | "instructions";
export type DealTarget = { kind: "mandate"; id: string } | { kind: "intake"; id: string } | { kind: "new" };

interface Props {
  target: DealTarget;
  tab: DealTab | null;
  /** Moves to another deal address (a new draft getting its ID, a tab, a draft becoming a deal). */
  onNavigate: (target: DealTarget, tab: DealTab | null, replace?: boolean) => void;
  /** Back to the list, after the deal is deleted. */
  onLeave: () => void;
  onOpenNegotiation: (sessionId: string) => void;
  /** Opens New negotiation with this deal chosen. */
  onNewNegotiation: (dealId: string) => void;
  /** Something changed that the sidebar shows (a deal went live, was renamed, paused or deleted). */
  onChanged: () => void;
}

type Confirm = { action: "delete" | "reset"; kind: "mandate" | "intake"; id: string; title: string };

const DONE: Record<LifecycleStep, string> = {
  pause: "Paused. Its negotiations are paused too.",
  resume: "Live again. Its negotiations have resumed.",
  close: "Closed. Its negotiations are paused.",
  reopen: "Reopened and live.",
};

/** One "new deal" conversation per click, even when React runs the effect twice. */
let creatingNew: Promise<IntakeView> | null = null;

export function DealPage({ target, tab, onNavigate, onLeave, onOpenNegotiation, onNewNegotiation, onChanged }: Props) {
  const [view, setView] = useState<IntakeView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [examples, setExamples] = useState<LibraryExample[]>([]);
  const [line, setLine] = useState<PhoneLine | null>(null);
  const [board, setBoard] = useState<BoardView | null>(null);
  const [list, setList] = useState<CounterpartyListView | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const reduced = useReducedMotion();
  const viewRef = useRef(view);
  viewRef.current = view;

  // Open the conversation behind this address, unless it is the one already on screen.
  const key = target.kind === "new" ? "new" : `${target.kind}:${target.id}`;
  useEffect(() => {
    const current = viewRef.current;
    if (target.kind === "intake" && current?.id === target.id) return;
    if (target.kind === "mandate" && current?.mandateId === target.id) return;
    let cancelled = false;
    setError(null);
    setView(null);
    setBoard(null);
    setList(null);
    const load =
      target.kind === "new"
        ? (creatingNew ??= api.intake.start().finally(() => window.setTimeout(() => (creatingNew = null), 0)))
        : target.kind === "mandate"
          ? api.intake.forMandate(target.id)
          : api.intake.get(target.id);
    load.then(
      (v) => {
        if (cancelled) return;
        setView(v);
        if (target.kind === "new") onNavigate({ kind: "intake", id: v.id }, "instructions", true);
      },
      (e: unknown) => {
        if (!cancelled) setError(e instanceof ApiError ? e.message : "Unable to open this deal.");
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    api.library.examples().then(setExamples).catch(() => undefined);
    // The shared phone line, shown with the listing code (absent when phone calls are off).
    api.phone().then((p) => setLine(p.line ?? null)).catch(() => setLine(null));
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(t);
  }, [toast]);

  // Who is on the deal and where each negotiation stands, while the deal has a saved mandate.
  const mandateId = view?.mandateId ?? null;
  const current = useRef(mandateId);
  current.current = mandateId;
  const refresh = useCallback(async () => {
    const id = current.current;
    if (!id) return;
    try {
      const [b, l] = await Promise.all([api.deals.board(id), api.deals.counterparties(id)]);
      if (current.current !== id) return;
      setBoard(b);
      setList(l);
    } catch (e) {
      if (current.current === id) setError(e instanceof ApiError ? e.message : "Unable to load the counterparties.");
    }
  }, []);
  useEffect(() => {
    if (!mandateId) return;
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [mandateId, refresh]);

  /** The chat changed the deal: once it has a saved mandate, the address names that. */
  const onChange = (v: IntakeView) => {
    const before = viewRef.current;
    setView(v);
    onChanged();
    if (v.mandateId && target.kind !== "mandate") onNavigate({ kind: "mandate", id: v.mandateId }, "instructions", true);
    if (before && before.state !== v.state) void refresh();
  };

  const lifecycle = async (step: LifecycleStep) => {
    if (!mandateId) return;
    setError(null);
    try {
      await api.library.lifecycle(mandateId, step);
      setToast(DONE[step]);
      setView(await api.intake.forMandate(mandateId));
      onChanged();
      await refresh();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "That didn't work. Try again.");
    }
  };

  const runConfirmed = async () => {
    if (!confirm) return;
    const c = confirm;
    setConfirm(null);
    setError(null);
    try {
      if (c.action === "reset") {
        const r = await api.library.reset(c.id);
        setToast(r.ended > 0 ? `Reset. ${r.ended === 1 ? "1 negotiation was" : `${r.ended} negotiations were`} ended, and everyone can be reached again.` : "Reset. Everyone on the list can be reached again.");
        await refresh();
        onChanged();
        return;
      }
      if (c.kind === "mandate") await api.library.remove(c.id);
      else await api.intake.discard(c.id);
      onChanged();
      onLeave();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : c.action === "reset" ? "Unable to reset it. Try again." : "Unable to delete it. Try again.");
    }
  };

  const state = view?.state ?? "new";
  const saved = state === "live" || state === "paused" || state === "closed";
  const activeTab: DealTab = tab ?? (saved ? "counterparties" : "instructions");
  const title = view ? (view.state === "new" && !view.messages.some((m) => m.role === "user") ? "New deal" : view.title) : target.kind === "new" ? "New deal" : "";
  const side = view?.mandate?.active?.review.side ?? view?.mandate?.latest?.review.side ?? null;
  const approvals = (board?.rows ?? []).filter((r) => r.approval);
  const people = (list?.entries.length ?? 0) + (board?.rows ?? []).filter((r) => !(list?.entries ?? []).some((e) => e.sessionId === r.sessionId)).length;

  const menu: MenuItem[] = [];
  if (mandateId && view) {
    const reset: MenuItem = { id: "reset", label: "Reset negotiations", icon: <RefreshIcon />, onSelect: () => setConfirm({ action: "reset", kind: "mandate", id: mandateId, title: view.title }) };
    if (state === "live") menu.push({ id: "pause", label: "Pause deal", icon: <PauseIcon />, onSelect: () => void lifecycle("pause") }, reset, { id: "close", label: "Close deal", icon: <ArchiveIcon />, onSelect: () => void lifecycle("close") });
    if (state === "paused") menu.push({ id: "resume", label: "Resume deal", icon: <PlayIcon />, onSelect: () => void lifecycle("resume") }, reset, { id: "close", label: "Close deal", icon: <ArchiveIcon />, onSelect: () => void lifecycle("close") });
    if (state === "closed") menu.push({ id: "reopen", label: "Reopen deal", icon: <RefreshIcon />, onSelect: () => void lifecycle("reopen") });
    menu.push({ id: "delete", label: "Delete deal", icon: <TrashIcon />, destructive: true, onSelect: () => setConfirm({ action: "delete", kind: "mandate", id: mandateId, title: view.title }) });
  } else if (view && view.messages.some((m) => m.role === "user")) {
    menu.push({ id: "delete", label: "Delete draft", icon: <TrashIcon />, destructive: true, onSelect: () => setConfirm({ action: "delete", kind: "intake", id: view.id, title: view.title }) });
  }

  const goTab = (t: DealTab) => {
    if (target.kind === "mandate") onNavigate(target, t);
    else if (mandateId) onNavigate({ kind: "mandate", id: mandateId }, t);
  };
  const tabHref = (t: DealTab) => (mandateId ? `/deals/${mandateId}/${t}` : undefined);

  const meta = (
    <>
      {view && <StateChip state={view.state === "new" && view.messages.some((m) => m.role === "user") ? "draft" : view.state} />}
      <SideChip side={side} />
      {view?.mandate?.listingCode && saved && (
        <span className="page-meta-item">
          Listing code <span className="mono">{view.mandate.listingCode}</span>
        </span>
      )}
      {board && board.counters.negotiationsRun > 0 && (
        <span className="page-meta-item tabular">
          {board.counters.negotiationsRun} {board.counters.negotiationsRun === 1 ? "negotiation" : "negotiations"}
          {board.counters.dealsOutsideLimits > 0 ? `, ${board.counters.dealsOutsideLimits} outside your limits` : ""}
        </span>
      )}
    </>
  );

  return (
    <div className="page deal-page">
      <PageHeader
        crumbs={[{ label: "Deals", href: "/deals" }]}
        title={title || "Loading…"}
        meta={meta}
        actions={
          <>
            {state === "live" && mandateId && (
              <button type="button" className="button button-secondary" onClick={() => onNewNegotiation(mandateId)}>
                <PlusIcon />
                New negotiation
              </button>
            )}
            {menu.length > 0 && <Menu label={`More actions for ${title}`} items={menu} />}
          </>
        }
      />

      {error && (
        <p className="page-error composer-error" role="alert">
          {error}
        </p>
      )}

      {view && <DealSteps view={view} board={board} people={people} approvals={approvals.length} tab={activeTab} onTab={mandateId ? goTab : null} />}

      <nav className="page-tabs" aria-label="Deal sections">
        {(["counterparties", "instructions"] as const).map((t) => {
          const disabled = t === "counterparties" && !mandateId && !view?.counterparties?.length;
          return (
            <a
              key={t}
              className="page-tab"
              href={tabHref(t) ?? "#"}
              aria-current={activeTab === t ? "page" : undefined}
              aria-disabled={disabled || undefined}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
                  if (tabHref(t)) return;
                }
                event.preventDefault();
                if (disabled) return;
                if (mandateId) goTab(t);
                else onNavigate(target, t, true);
              }}
            >
              {t === "counterparties" ? "Counterparties" : "Instructions"}
              {t === "counterparties" && people > 0 && <span className="page-tab-count tabular">{people}</span>}
              {t === "counterparties" && approvals.length > 0 && <span className="page-tab-alert">{approvals.length} to approve</span>}
              {activeTab === t && <motion.span layoutId="deal-tab-underline" className="page-tab-underline" transition={reduced ? { duration: 0 } : spring} aria-hidden="true" />}
            </a>
          );
        })}
      </nav>

      {!view ? (
        <div className="page-loading" aria-busy="true">
          <span className="spinner" aria-hidden="true" />
          Opening the deal
        </div>
      ) : activeTab === "instructions" ? (
        <div className="instructions">
          <IntakeChat key={view.id} view={view} examples={view.mandateId ? [] : examples} line={line} onChange={onChange} onSaved={onChanged} embedded />
          <Checklist view={view} />
        </div>
      ) : (
        <div className="deal-body">
          {board?.concluded && (
            <p className="banner banner-done" role="status">
              <CheckIcon width={16} height={16} aria-hidden="true" />
              Agreed with {board.concluded.name ?? "a counterparty"}. The others were told politely, and the listing is closed.
            </p>
          )}
          {mandateId && <Approvals mandateId={mandateId} board={board} onRefresh={refresh} onError={setError} />}
          <CounterpartyTable mandateId={mandateId} state={state} pending={view.counterparties ?? []} title={view.title} board={board} list={list} setList={setList} onRefresh={refresh} onOpen={onOpenNegotiation} primaryTaken={approvals.length > 0} />
          {view.mandate?.listingCode && saved && (
            <section className="share" aria-labelledby="share-title">
              <div className="section-head">
                <h2 id="share-title" className="section-heading">
                  Let counterparties reach Kritva
                </h2>
                <p className="section-sub">Anyone can call Kritva's line and give this code. Kritva answers for this deal and adds them above.</p>
              </div>
              <ListingCode code={view.mandate.listingCode} line={line} state={view.state} />
            </section>
          )}
        </div>
      )}

      <AnimatePresence>
        {toast && (
          <motion.p
            key={toast}
            className="toast"
            role="status"
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8, x: "-50%" }}
            animate={{ opacity: 1, y: 0, x: "-50%" }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: 4, x: "-50%" }}
            transition={spring}
          >
            {toast}
          </motion.p>
        )}
      </AnimatePresence>

      <ConfirmDialog target={confirm} onCancel={() => setConfirm(null)} onConfirm={() => void runConfirmed()} />
    </div>
  );
}

/* ---------- The steps rail: where the deal stands and what to do next ---------- */

const STEPS = [
  { id: "describe", label: "Describe" },
  { id: "live", label: "Go live" },
  { id: "people", label: "Add counterparties" },
  { id: "negotiate", label: "Negotiate" },
  { id: "approve", label: "Approve" },
] as const;

function DealSteps({ view, board, people, approvals, tab, onTab }: { view: IntakeView; board: BoardView | null; people: number; approvals: number; tab: DealTab; onTab: ((t: DealTab) => void) | null }) {
  const reduced = useReducedMotion();
  const live = Boolean(view.mandate?.active);
  const rows = board?.rows ?? [];
  const done = [live || view.progress >= 1, live, people > 0, rows.some((r) => r.status !== "not_started"), Boolean(board?.concluded)];
  const at = done.indexOf(false);
  const current = at === -1 ? STEPS.length : at;

  const resting = view.state === "paused" ? "This deal is paused. Resume it from More to carry on." : view.state === "closed" && !board?.concluded ? "This deal is closed. Reopen it from More to negotiate again." : null;
  const guide: { lead: string; text: string; go?: DealTab } = resting
    ? { lead: view.state === "paused" ? "Paused." : "Closed.", text: resting.replace(/^This deal is \w+\. /, "") }
    : current === 0
      ? { lead: "Describe the deal.", text: "Tell Kritva what you're buying or selling, your price and the limit it must never cross. It asks for anything missing.", go: "instructions" }
      : current === 1
        ? { lead: "Make it live.", text: "Check the summary card in the chat, then press Make it live. Kritva can't negotiate until you do.", go: "instructions" }
        : current === 2
          ? { lead: "Add counterparties.", text: "Use New negotiation to call someone or send them a private link, or add several people below and call them together.", go: "counterparties" }
          : current === 3
            ? { lead: "Waiting for counterparties.", text: "Kritva starts as soon as each one picks up or opens their private link. Their offers appear in the table.", go: "counterparties" }
            : current === 4
              ? approvals > 0
                ? { lead: `${approvals === 1 ? "An offer is" : `${approvals} offers are`} waiting for you.`, text: "Approve the one you want. Kritva confirms it and politely tells the others.", go: "counterparties" }
                : { lead: "Kritva is negotiating.", text: "You'll be asked to approve before anything is agreed. The best offer within your limits has a star.", go: "counterparties" }
              : { lead: "Agreed.", text: `The deal is done with ${board?.concluded?.name ?? "a counterparty"}.` };

  return (
    <section className="steps-card" aria-label="Deal progress">
      <ol className="steps">
        {STEPS.map((s, i) => {
          const status = i < current ? "done" : i === current ? "current" : "upcoming";
          return (
            <li key={s.id} className={`step is-${status}`} aria-current={status === "current" ? "step" : undefined}>
              <span className="step-mark" aria-hidden="true">
                <AnimatePresence initial={false} mode="popLayout">
                  {status === "done" ? (
                    <motion.span key="done" className="step-check" initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.25, filter: "blur(4px)" }} animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }} exit={{ opacity: 0 }} transition={{ type: "spring", duration: 0.3, bounce: 0 }}>
                      <CheckIcon width={12} height={12} strokeWidth={2.25} />
                    </motion.span>
                  ) : (
                    <motion.span key="n" className="tabular" initial={false}>
                      {i + 1}
                    </motion.span>
                  )}
                </AnimatePresence>
              </span>
              <span className="step-label">
                {s.label}
                <span className="visually-hidden">{status === "done" ? ", done" : status === "current" ? ", current step" : ""}</span>
              </span>
            </li>
          );
        })}
      </ol>
      <div className="step-guide">
        <p className="step-text" aria-live="polite">
          <strong>{guide.lead}</strong> {guide.text}
        </p>
        {guide.go && guide.go !== tab && onTab && (
          <button type="button" className="button button-secondary button-small" onClick={() => onTab(guide.go!)}>
            {guide.go === "instructions" ? "Open instructions" : "Open counterparties"}
          </button>
        )}
      </div>
    </section>
  );
}

/* ---------- Instructions: what Kritva still needs ---------- */

function Checklist({ view }: { view: IntakeView }) {
  const required = view.checklist.filter((c) => c.required);
  const optional = view.checklist.filter((c) => !c.required);
  const known = required.filter((c) => c.status !== "missing").length;
  const item = (c: IntakeView["checklist"][number]) => (
    <li key={c.id} className={`check-item is-${c.status}`}>
      <span className="check-mark" aria-hidden="true">
        {c.status !== "missing" && <CheckIcon width={11} height={11} strokeWidth={2.25} />}
      </span>
      <span className="check-label">{c.label}</span>
      <span className="check-state">{c.status === "known" ? "Known" : c.status === "assumed" ? "Assumed" : c.required ? "Needed" : "Optional"}</span>
    </li>
  );
  return (
    <aside className="checklist" aria-labelledby="checklist-title">
      <div className="section-head">
        <h2 id="checklist-title" className="section-heading">
          What Kritva needs
        </h2>
        <p className="section-sub tabular">
          {known} of {required.length} known. Answer in the chat in your own words; Kritva fills these in.
        </p>
      </div>
      <ul className="check-list">{required.map(item)}</ul>
      {optional.length > 0 && (
        <>
          <h3 className="check-group">Helpful, not required</h3>
          <ul className="check-list">{optional.map(item)}</ul>
        </>
      )}
      <p className="check-note">
        <LockIcon width={13} height={13} aria-hidden="true" />
        Your limits stay private. Counterparties never see them.
      </p>
    </aside>
  );
}

/* ---------- Approvals waiting on the principal ---------- */

function Approvals({ mandateId, board, onRefresh, onError }: { mandateId: string; board: BoardView | null; onRefresh: () => Promise<void>; onError: (message: string | null) => void }) {
  const reduced = useReducedMotion();
  const [busy, setBusy] = useState<string | null>(null);
  /** When each decision first appeared, for "your time used" on the deal. */
  const shownAt = useRef(new Map<string, number>());
  const rows = (board?.rows ?? []).filter((r) => r.approval);
  for (const r of rows) if (!shownAt.current.has(r.approval!.requestId)) shownAt.current.set(r.approval!.requestId, performance.now());

  const respond = async (row: (typeof rows)[number], decision: "approved" | "rejected") => {
    const a = row.approval!;
    setBusy(a.requestId);
    onError(null);
    const ms = Math.max(0, performance.now() - (shownAt.current.get(a.requestId) ?? performance.now()));
    try {
      await api.respond(row.sessionId, a.requestId, decision, a.offerId, a.mandateRevision);
      void api.deals.recordTime(mandateId, decision === "approved" ? "approve" : "reject", row.sessionId, ms).catch(() => undefined);
      shownAt.current.delete(a.requestId);
    } catch (e) {
      onError(e instanceof ApiError ? e.message : "That didn't go through. Try again.");
    } finally {
      setBusy(null);
      await onRefresh();
    }
  };

  if (rows.length === 0) return null;
  return (
    <section className="deal-approvals" aria-labelledby="approvals-title">
      <h2 id="approvals-title" className="section-heading">
        Waiting for your approval
      </h2>
      <AnimatePresence initial={false}>
        {rows.map((row, i) => {
          const a = row.approval!;
          const held = a.heldBy !== null && a.purpose === "acceptance";
          const who = nameOf(row);
          return (
            <motion.article key={a.requestId} className="deal-approval" aria-labelledby={`approval-${a.requestId}`} initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={spring}>
              <div className="deal-approval-head">
                <ClockIcon width={16} height={16} aria-hidden="true" />
                <h3 id={`approval-${a.requestId}`} className="deal-approval-title">
                  {a.purpose === "exception" ? `${who} asks for an exception to your limits` : `${who} accepted these terms`}
                </h3>
              </div>
              {a.termsChanged && <p className="deal-approval-note">The terms changed since the last request. Approve again if they still work for you.</p>}
              <dl className="deal-approval-terms">
                {a.terms.map((t) => (
                  <div key={t.name}>
                    <dt>{t.name.charAt(0).toUpperCase() + t.name.slice(1)}</dt>
                    <dd className="tabular">{t.value}</dd>
                  </div>
                ))}
              </dl>
              {(a.openRequests?.length ?? 0) > 0 && (
                <p className="deal-approval-note">
                  <strong>They also asked for {a.openRequests!.join(", ")}.</strong> Approving says yes to that too. To agree only to these terms, open the negotiation and counter without it.
                </p>
              )}
              {held && <p className="deal-approval-note">Held for {a.heldBy}. You can approve this one if that falls through.</p>}
              <div className="deal-approval-actions">
                {/* The first waiting approval carries the page's orange action; any others stay neutral. */}
                <button type="button" className={`button ${i === 0 ? "button-accent" : "button-neutral"}`} disabled={held || busy === a.requestId} onClick={() => void respond(row, "approved")}>
                  {busy === a.requestId && <span className="spinner" aria-hidden="true" />}
                  Approve
                </button>
                <button type="button" className="button button-secondary" disabled={busy === a.requestId} onClick={() => void respond(row, "rejected")}>
                  Reject
                </button>
                <button type="button" className="button button-ghost" onClick={() => document.getElementById(`person-${row.sessionId}`)?.focus()}>
                  See their row
                </button>
              </div>
            </motion.article>
          );
        })}
      </AnimatePresence>
    </section>
  );
}

/* ---------- Confirmation for delete and reset ---------- */

/** Escape or the scrim cancels; focus starts on Cancel and stays inside; it returns to the trigger on close. */
function ConfirmDialog({ target, onCancel, onConfirm }: { target: Confirm | null; onCancel: () => void; onConfirm: () => void }) {
  const reduced = useReducedMotion();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!target) return;
    returnTo.current = document.activeElement as HTMLElement | null;
    cancelRef.current?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      returnTo.current?.focus?.();
    };
  }, [target, onCancel]);

  const resetting = target?.action === "reset";
  return (
    <AnimatePresence>
      {target && (
        <motion.div key="scrim" className="dialog-scrim" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }} onPointerDown={(e) => e.target === e.currentTarget && onCancel()}>
          <motion.div
            className="dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="confirm-title"
            aria-describedby="confirm-body"
            initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.98 }}
            transition={{ type: "spring", duration: 0.3, bounce: 0 }}
            onKeyDown={(e) => {
              if (e.key !== "Tab") return;
              const buttons = [...e.currentTarget.querySelectorAll("button")];
              const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
              e.preventDefault();
              buttons[(i + (e.shiftKey ? buttons.length - 1 : 1)) % buttons.length]?.focus();
            }}
          >
            <h2 id="confirm-title" className="dialog-title">
              {resetting ? `Reset negotiations for “${target.title}”?` : target.kind === "mandate" ? `Delete “${target.title}”?` : `Delete this draft?`}
            </h2>
            <p id="confirm-body" className="dialog-body">
              {resetting
                ? "Its negotiations end and leave your lists, so you can start fresh. The deal, its instructions and its counterparties stay, and everyone can be called again."
                : target.kind === "mandate"
                  ? "It leaves your deals and can't start new negotiations. Any negotiation using it is paused, and its history is kept."
                  : "This conversation is removed. Nothing was saved from it yet."}
            </p>
            <div className="dialog-actions">
              <button ref={cancelRef} type="button" className="button button-secondary" onClick={onCancel}>
                Cancel
              </button>
              <button type="button" className={`button ${resetting ? "button-neutral" : "button-danger"}`} onClick={onConfirm}>
                {resetting ? <RefreshIcon /> : <TrashIcon />}
                {resetting ? "Reset negotiations" : target.kind === "mandate" ? "Delete deal" : "Delete draft"}
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
