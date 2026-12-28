/**
 * Every negotiation Kritva has run for the principal, most recent activity first: who it was with,
 * which mandate, how it came in (a test here, a private link, the listing, a phone call in or out),
 * where it stands, and how long the calls ran. Opening a row shows that conversation and its panel.
 */
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useState } from "react";
import { api, ApiError, type NegotiationLogRow } from "./api.ts";
import { BeakerIcon, ChevronIcon, PhoneIcon, PlusIcon } from "./icons.tsx";
import { PageHeader } from "./PageHeader.tsx";

const POLL_MS = 5000;
const spring = { type: "spring", duration: 0.35, bounce: 0 } as const;

const STATUS: Record<NegotiationLogRow["status"], { label: string; tone: "live" | "wait" | "done" | "stop" | "plain" }> = {
  active: { label: "Negotiating", tone: "live" },
  awaiting_approval: { label: "Needs your approval", tone: "wait" },
  paused: { label: "Paused", tone: "wait" },
  agreed: { label: "Agreed", tone: "done" },
  no_agreement: { label: "No agreement", tone: "stop" },
  ended: { label: "Ended", tone: "stop" },
};

type Filter = "all" | "needs" | "real" | "test";
const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: "all", label: "All" },
  { id: "needs", label: "Needs you" },
  { id: "real", label: "With counterparties" },
  { id: "test", label: "Practice" },
];

/** Something here is the principal's to decide or answer. */
export const needsPrincipal = (row: NegotiationLogRow): boolean => row.status === "awaiting_approval" || (row.waitingForAnswer === true && !row.live);

export function whoOf(row: NegotiationLogRow): string {
  if (row.counterparty) return row.counterparty;
  if (row.origin === "test") return "Practice";
  if (row.origin === "phone_in") return "Phone caller";
  if (row.origin === "phone_out") return "Outbound call";
  if (row.origin === "listing") return "From the listing";
  return "Private link";
}

export function howOf(row: NegotiationLogRow): string {
  const voice = row.channels.includes("voice") ? " · voice" : "";
  if (row.origin === "phone_in") return "Phone · inbound";
  if (row.origin === "phone_out") return "Phone · outbound";
  if (row.origin === "test") return `Played by you${voice}`;
  if (row.origin === "listing") return `Listing chat${voice}`;
  return `Chat link${voice}`;
}

function duration(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s === 0 ? `${m} min` : `${m} min ${s} s`;
}

function when(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const minutes = Math.round(diff / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(iso).toLocaleDateString([], { day: "numeric", month: "short" });
}

export function NegotiationLog({ onOpen, onRows, onNew }: { onOpen: (row: NegotiationLogRow) => void; onRows?: (rows: NegotiationLogRow[]) => void; onNew: () => void }) {
  const [rows, setRows] = useState<NegotiationLogRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const reduced = useReducedMotion();

  const load = useCallback(async () => {
    try {
      const r = await api.negotiations();
      setRows(r);
      onRows?.(r);
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Unable to load your negotiations.");
    }
  }, [onRows]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const matches = (r: NegotiationLogRow, f: Filter) => f === "all" || (f === "needs" ? needsPrincipal(r) : f === "test" ? r.origin === "test" : r.origin !== "test");
  const shown = (rows ?? []).filter((r) => matches(r, filter));
  const live = (rows ?? []).filter((r) => r.live).length;
  const needsYou = (rows ?? []).filter(needsPrincipal).length;

  return (
    <div className="page">
      <PageHeader
        title="Negotiations"
        description="Each negotiation is Kritva talking with one person about one of your deals. Open one to follow the conversation and approve offers."
        meta={
          rows ? (
            <span className="page-meta-item tabular" aria-live="polite">
              {rows.length} {rows.length === 1 ? "negotiation" : "negotiations"}
              {live > 0 ? `, ${live} on a call now` : ""}
              {needsYou > 0 ? `, ${needsYou} ${needsYou === 1 ? "needs" : "need"} you` : ""}
            </span>
          ) : null
        }
        actions={
          // Starting one is the page's one orange action: pick a deal, then who (or play the other side yourself).
          <button type="button" className="button button-accent" onClick={onNew}>
            <PlusIcon />
            New negotiation
          </button>
        }
      />

      {error && <p className="page-error composer-error" role="alert">{error}</p>}

      <section className="table log-table" aria-label="Negotiations">
        {/* Filters belong to the list they filter. */}
        <div className="log-toolbar">
          <div className="log-filters" role="group" aria-label="Show">
            {FILTERS.map((f) => (
              <button key={f.id} type="button" className="filter" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
                {f.label}
                <span className="filter-count tabular">{(rows ?? []).filter((r) => matches(r, f.id)).length}</span>
              </button>
            ))}
          </div>
          <span className="log-shown tabular">{rows ? `${shown.length} shown` : ""}</span>
        </div>
        <div className="log-head" aria-hidden="true">
          <span>Counterparty</span>
          <span>Channel</span>
          <span>Status</span>
          <span>Activity</span>
          <span className="log-head-when">Last activity</span>
        </div>
        {rows && shown.length === 0 ? (
          <p className="board-none">
            {filter === "needs" ? "Nothing needs you right now. When a counterparty accepts terms that need your approval, or asks something only you can answer, it shows here." : filter === "test" ? "No practice yet. Use New negotiation and choose to play the other side yourself, to see how Kritva negotiates a deal." : filter === "real" ? "No negotiations with counterparties yet. Use New negotiation to call someone or send them a private link." : "No negotiations yet. Use New negotiation to start one: Kritva calls someone, sends them a private link, or lets you play the other side."}
          </p>
        ) : (
          <ol className="log-list">
            <AnimatePresence initial={false}>
              {shown.map((row) => {
                // A private link nobody has opened yet hasn't started: say so rather than "Negotiating".
                const status = row.status === "active" && row.origin === "link" && row.messages === 0 ? { label: "Link sent", tone: "plain" as const } : row.status === "active" && needsPrincipal(row) ? { label: "Needs your answer", tone: "wait" as const } : STATUS[row.status];
                return (
                  <motion.li key={row.sessionId} layout={!reduced} initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={spring}>
                    <button type="button" className="log-row" onClick={() => onOpen(row)}>
                      <span className="log-who">
                        <span className="log-name">
                          {row.origin === "test" && <BeakerIcon width={13} height={13} aria-hidden="true" />}
                          {whoOf(row)}
                        </span>
                        <span className="log-meta">{row.mandate.title}</span>
                      </span>
                      <span className="log-how">
                        {(row.origin === "phone_in" || row.origin === "phone_out") && <PhoneIcon width={13} height={13} aria-hidden="true" />}
                        {howOf(row)}
                        {row.live && <span className="board-live">Live now</span>}
                      </span>
                      <span className={`pill pill-${status.tone}`}>
                        {status.tone === "live" && <span className="pill-dot" aria-hidden="true" />}
                        {status.label}
                      </span>
                      <span className="log-calls tabular">
                        {row.calls.count > 0 ? `${row.calls.count} ${row.calls.count === 1 ? "call" : "calls"}, ${duration(row.calls.seconds)}` : `${row.messages} ${row.messages === 1 ? "message" : "messages"}`}
                      </span>
                      <span className="log-when tabular">
                        <time dateTime={row.lastAt}>{when(row.lastAt)}</time>
                        <ChevronIcon className="log-chevron" width={14} height={14} aria-hidden="true" />
                      </span>
                    </button>
                  </motion.li>
                );
              })}
            </AnimatePresence>
          </ol>
        )}
      </section>
    </div>
  );
}
