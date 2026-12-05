/**
 * New negotiation: the one way to start one. A negotiation is Kritva talking with one person about
 * one of the principal's live deals, so the dialog asks for exactly that: which deal, then who.
 *
 * - With a counterparty: Kritva adds them to the deal and starts at once. With a number Kritva may
 *   call, it calls them now; otherwise the dialog hands back a private link to send them.
 * - Practice: the principal plays the other side, to see how Kritva negotiates this deal. The
 *   practice page shows the deal and what the other side would see, so it always has context.
 *
 * Escape or the scrim closes it; focus starts in the dialog, stays inside, and returns on close.
 */
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { api, ApiError, type LibrarySummary } from "./api.ts";
import { BeakerIcon, CheckIcon, CopyIcon, LinkIcon, PhoneIcon, PlusIcon, XIcon } from "./icons.tsx";
import { Select } from "./Select.tsx";

type Mode = "counterparty" | "practice";

export interface Started {
  sessionId: string;
  dealId: string;
  dealTitle: string;
  practice: boolean;
  counterparty: string | null;
}

interface Props {
  /** Open with this deal chosen and fixed (from a deal's own page), or null to choose one. */
  open: { dealId: string | null } | null;
  onClose: () => void;
  /** A negotiation started: open it (a call or a practice), or stay to send the link. */
  onOpen: (started: Started) => void;
  onNewDeal: () => void;
}

const spring = { type: "spring", duration: 0.3, bounce: 0 } as const;

/** Who the principal plays in a practice: the other side of the deal. */
function otherSide(deal: LibrarySummary | null): string {
  if (deal?.principalSide === "pays") return "seller";
  if (deal?.principalSide === "receives") return "buyer";
  return "other side";
}

export function NewNegotiation({ open, onClose, onOpen, onNewDeal }: Props) {
  const reduced = useReducedMotion();
  const [deals, setDeals] = useState<LibrarySummary[] | null>(null);
  const [dealId, setDealId] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("counterparty");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [canCall, setCanCall] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [linkFor, setLinkFor] = useState<{ started: Started; url: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);

  // Each opening starts clean, with the fixed deal or the most recent live one chosen.
  useEffect(() => {
    if (!open) return;
    returnTo.current = document.activeElement as HTMLElement | null;
    setMode("counterparty");
    setName("");
    setPhone("");
    setError(null);
    setLinkFor(null);
    setCopied(false);
    setDealId(open.dealId);
    let cancelled = false;
    api.library.list().then(
      (list) => {
        if (cancelled) return;
        const live = list.filter((d) => d.state === "live").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        setDeals(live);
        setDealId((current) => current ?? live[0]?.mandateId ?? null);
      },
      () => !cancelled && setDeals([]),
    );
    return () => {
      cancelled = true;
      returnTo.current?.focus?.();
    };
  }, [open]);

  // Whether this deal may place calls decides the action: call now, or a private link.
  useEffect(() => {
    if (!open || !dealId) return;
    let cancelled = false;
    setCanCall(false);
    api.deals.board(dealId).then(
      (b) => !cancelled && setCanCall(b.canCall),
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [open, dealId]);

  useEffect(() => {
    if (!open || deals === null) return;
    (nameRef.current ?? dialogRef.current?.querySelector<HTMLElement>("button, input"))?.focus();
  }, [open, deals]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const deal = deals?.find((d) => d.mandateId === dealId) ?? null;
  const fixed = Boolean(open?.dealId);
  const calls = canCall && phone.trim().length > 0;
  const side = otherSide(deal);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!deal || busy) return;
    setError(null);
    if (mode === "practice") {
      setBusy(true);
      try {
        const { session } = await api.startSession(`library:${deal.mandateId}`, null);
        onOpen({ sessionId: session.id, dealId: deal.mandateId, dealTitle: deal.title, practice: true, counterparty: null });
      } catch (e) {
        setError(e instanceof ApiError ? e.message : "Unable to start the practice. Try again.");
      } finally {
        setBusy(false);
      }
      return;
    }
    if (!name.trim()) {
      setError("Enter who Kritva negotiates with.");
      nameRef.current?.focus();
      return;
    }
    setBusy(true);
    try {
      const added = await api.deals.addCounterparty(deal.mandateId, { name: name.trim(), phone: phone.trim() || null });
      const r = await api.deals.startCounterparty(deal.mandateId, added.entry.id);
      const started: Started = { sessionId: r.sessionId, dealId: deal.mandateId, dealTitle: deal.title, practice: false, counterparty: name.trim() };
      if (r.call) {
        onOpen(started);
        return;
      }
      setLinkFor({ started, url: `${window.location.origin}${r.link}` });
      if (r.callError) setError(`Kritva couldn't call: ${r.callError} Send the link instead.`);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Unable to start the negotiation. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!linkFor) return;
    await navigator.clipboard.writeText(linkFor.url).catch(() => undefined);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  // Tab stays inside the dialog.
  const trap = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Tab") return;
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled]), [href]")].filter((el) => el.offsetParent !== null);
    if (items.length === 0) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const action = mode === "practice" ? `Start practice` : calls ? `Call ${name.trim() || "them"}` : "Create private link";

  return (
    <AnimatePresence>
      {open && (
        <motion.div key="scrim" className="dialog-scrim" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }} onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
          <motion.div
            ref={dialogRef}
            className="dialog nn"
            role="dialog"
            aria-modal="true"
            aria-labelledby="nn-title"
            aria-describedby="nn-sub"
            initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.98, y: 4 }}
            transition={spring}
            onKeyDown={trap}
          >
            <button type="button" className="icon-button nn-close" aria-label="Close" onClick={onClose}>
              <XIcon width={16} height={16} />
            </button>
            {linkFor ? (
              <div className="nn-done">
                <span className="nn-done-mark" aria-hidden="true">
                  <CheckIcon width={16} height={16} strokeWidth={2.25} />
                </span>
                <h2 id="nn-title" className="dialog-title">
                  Send {linkFor.started.counterparty} this link
                </h2>
                <p id="nn-sub" className="dialog-body">
                  When they open it, Kritva starts negotiating {linkFor.started.dealTitle} with them. You can follow along in Negotiations.
                </p>
                <label className="nn-field" htmlFor="nn-link">
                  <span className="field-label">Private link</span>
                  <input id="nn-link" className="text-input mono" readOnly value={linkFor.url} onFocus={(e) => e.currentTarget.select()} />
                </label>
                {error && (
                  <p className="composer-error" role="alert">
                    {error}
                  </p>
                )}
                <div className="dialog-actions">
                  <button type="button" className="button button-secondary" onClick={() => onOpen(linkFor.started)}>
                    Open negotiation
                  </button>
                  <button type="button" className="button button-accent" onClick={() => void copy()}>
                    {copied ? <CheckIcon /> : <CopyIcon />}
                    {copied ? "Copied" : "Copy link"}
                  </button>
                </div>
              </div>
            ) : (
              <form className="nn-form" onSubmit={(e) => void submit(e)} noValidate>
                <div className="nn-head">
                  <h2 id="nn-title" className="dialog-title">
                    New negotiation
                  </h2>
                  <p id="nn-sub" className="dialog-body">
                    Kritva negotiates one of your live deals with one person, within the limits you set.
                  </p>
                </div>

                {deals === null ? (
                  <div className="nn-loading" aria-busy="true">
                    <span className="spinner" aria-hidden="true" /> Loading your deals
                  </div>
                ) : deals.length === 0 ? (
                  <div className="nn-empty">
                    <p className="table-empty-title">No live deal yet</p>
                    <p className="table-empty-text">A negotiation is always about one of your deals. Set one up and make it live first; it takes about two minutes.</p>
                    <div className="dialog-actions">
                      <button type="button" className="button button-secondary" onClick={onClose}>
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="button button-accent"
                        onClick={() => {
                          onClose();
                          onNewDeal();
                        }}
                      >
                        <PlusIcon /> New deal
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {fixed ? (
                      <p className="nn-deal">
                        <span className="field-label">Deal</span>
                        <span className="nn-deal-title">{deal?.title ?? "This deal"}</span>
                      </p>
                    ) : (
                      <div className="nn-field">
                        <Select label="Deal" value={dealId} options={deals.map((d) => ({ value: d.mandateId, label: d.title, description: d.principalSide === "pays" ? "You're buying" : d.principalSide === "receives" ? "You're selling" : null }))} onChange={setDealId} align="start" />
                      </div>
                    )}

                    <fieldset className="nn-modes">
                      <legend className="field-label">Who with</legend>
                      <label className="nn-mode">
                        <input type="radio" name="nn-mode" value="counterparty" checked={mode === "counterparty"} onChange={() => setMode("counterparty")} />
                        <span className="nn-mode-icon" aria-hidden="true">
                          {canCall ? <PhoneIcon width={16} height={16} /> : <LinkIcon width={16} height={16} />}
                        </span>
                        <span className="nn-mode-text">
                          <span className="nn-mode-title">A real {side}</span>
                          <span className="nn-mode-sub">{canCall ? "Kritva calls them, or sends a private link." : "Kritva sends them a private link to chat or talk."}</span>
                        </span>
                      </label>
                      <label className="nn-mode">
                        <input type="radio" name="nn-mode" value="practice" checked={mode === "practice"} onChange={() => setMode("practice")} />
                        <span className="nn-mode-icon" aria-hidden="true">
                          <BeakerIcon width={16} height={16} />
                        </span>
                        <span className="nn-mode-text">
                          <span className="nn-mode-title">Play the {side} yourself</span>
                          <span className="nn-mode-sub">A practice run: see how Kritva negotiates this deal. Nothing is agreed for real.</span>
                        </span>
                      </label>
                    </fieldset>

                    {mode === "counterparty" && (
                      <div className="nn-fields">
                        <label className="nn-field" htmlFor="nn-name">
                          <span className="field-label">Name</span>
                          <input id="nn-name" ref={nameRef} name="counterparty-name" className="text-input" placeholder="Sharma Furniture" autoComplete="off" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} aria-invalid={error === "Enter who Kritva negotiates with." || undefined} aria-describedby={error ? "nn-error" : undefined} />
                        </label>
                        <label className="nn-field" htmlFor="nn-phone">
                          <span className="field-label">
                            Phone <span className="field-optional">optional</span>
                          </span>
                          <input id="nn-phone" name="counterparty-phone" className="text-input" type="tel" inputMode="tel" autoComplete="off" placeholder="+91 98450 12345" maxLength={40} value={phone} onChange={(e) => setPhone(e.target.value)} aria-describedby="nn-phone-hint" />
                          <span id="nn-phone-hint" className="field-hint">
                            {canCall ? (phone.trim() ? "Kritva calls this number as soon as you start." : "With a number, Kritva calls them. Without one, you get a private link.") : "You get a private link to send them. Calling out is off on this server."}
                          </span>
                        </label>
                      </div>
                    )}

                    {error && (
                      <p id="nn-error" className="composer-error" role="alert">
                        {error}
                      </p>
                    )}

                    <div className="dialog-actions">
                      <button type="button" className="button button-secondary" onClick={onClose}>
                        Cancel
                      </button>
                      <button type="submit" className="button button-accent" disabled={busy || !deal}>
                        {busy ? <span className="spinner" aria-hidden="true" /> : mode === "practice" ? <BeakerIcon /> : calls ? <PhoneIcon /> : <LinkIcon />}
                        {action}
                      </button>
                    </div>
                  </>
                )}
              </form>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
