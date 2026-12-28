/**
 * Every deal Kritva negotiates for the principal: one row each, with its state, which side the
 * principal is on, how many negotiations it has and how many need the principal now.
 * "New deal" is the page's one orange action. With no deals yet, the page explains the three steps
 * and starts the first deal from there instead.
 */
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useState } from "react";
import { api, ApiError, type IntakeDraftSummary, type LibrarySummary, type MandateState, type NegotiationLogRow, type PrincipalSide } from "./api.ts";
import { ChevronIcon, PlusIcon } from "./icons.tsx";
import { SideChip, StateChip } from "./IntakeChat.tsx";
import { needsPrincipal } from "./NegotiationLog.tsx";
import { PageHeader } from "./PageHeader.tsx";

const POLL_MS = 10_000;
const spring = { type: "spring", duration: 0.35, bounce: 0 } as const;

type Filter = "all" | "live" | "draft" | "rest";
const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: "all", label: "All" },
  { id: "live", label: "Live" },
  { id: "draft", label: "Drafts" },
  { id: "rest", label: "Paused or closed" },
];

interface DealRow {
  key: string;
  href: string;
  title: string;
  state: MandateState;
  side: PrincipalSide | null;
  sub: string;
  updatedAt: string;
  negotiations: number;
  needsYou: number;
  live: number;
}

const ORDER: Record<MandateState, number> = { live: 0, draft: 1, paused: 2, closed: 3 };

function ago(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(iso).toLocaleDateString([], { day: "numeric", month: "short" });
}

export function DealsPage({ onOpen, onNew }: { onOpen: (href: string) => void; onNew: () => void }) {
  const [saved, setSaved] = useState<LibrarySummary[] | null>(null);
  const [drafts, setDrafts] = useState<IntakeDraftSummary[]>([]);
  const [log, setLog] = useState<NegotiationLogRow[]>([]);
  const [filter, setFilter] = useState<Filter>("all");
  const [error, setError] = useState<string | null>(null);
  const reduced = useReducedMotion();

  const load = useCallback(async () => {
    try {
      const [m, d, n] = await Promise.all([api.library.list(), api.intake.drafts(), api.negotiations().catch(() => [] as NegotiationLogRow[])]);
      setSaved(m);
      setDrafts(d);
      setLog(n);
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Unable to load your deals.");
    }
  }, []);
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const rows: DealRow[] = [
    ...(saved ?? []).map((m): DealRow => {
      const mine = log.filter((r) => r.mandate.id === m.mandateId && r.origin !== "test");
      return {
        key: m.mandateId,
        href: `/deals/${m.mandateId}`,
        title: m.title,
        state: m.state,
        side: m.principalSide,
        sub: m.state === "draft" ? "Not live yet" : m.listingCode ? `Listing code ${m.listingCode}${m.hasOpenDraft ? " · changes not live yet" : ""}` : m.hasOpenDraft ? "Changes not live yet" : "",
        updatedAt: m.updatedAt,
        negotiations: mine.length,
        needsYou: mine.filter(needsPrincipal).length,
        live: mine.filter((r) => r.live).length,
      };
    }),
    ...drafts.map(
      (d): DealRow => ({ key: d.id, href: `/deals/drafts/${d.id}`, title: d.title, state: "draft", side: null, sub: `Setting up, ${Math.round(d.progress * 100)}% done`, updatedAt: d.updatedAt, negotiations: 0, needsYou: 0, live: 0 }),
    ),
  ].sort((a, b) => ORDER[a.state] - ORDER[b.state] || b.updatedAt.localeCompare(a.updatedAt));

  const count = (f: Filter) => rows.filter((r) => f === "all" || (f === "rest" ? r.state === "paused" || r.state === "closed" : r.state === f)).length;
  const shown = rows.filter((r) => filter === "all" || (filter === "rest" ? r.state === "paused" || r.state === "closed" : r.state === filter));
  const empty = saved !== null && rows.length === 0;

  return (
    <div className="page">
      <PageHeader
        title="Deals"
        description="Each deal is one thing you're buying or selling. Kritva negotiates it with every counterparty you add, within your limits."
        actions={
          !empty && (
            <button type="button" className="button button-accent" onClick={onNew}>
              <PlusIcon />
              New deal
            </button>
          )
        }
      />
      {error && (
        <p className="page-error composer-error" role="alert">
          {error}
        </p>
      )}

      {saved === null ? (
        <div className="table" aria-busy="true">
          <div className="table-head deals-cols" aria-hidden="true">
            <span>Deal</span>
            <span>Side</span>
            <span>Status</span>
            <span>Negotiations</span>
            <span>Updated</span>
          </div>
          {[0, 1, 2].map((i) => (
            <div key={i} className="table-row deals-cols is-skeleton" aria-hidden="true">
              <span className="skeleton" style={{ width: "60%" }} />
              <span className="skeleton" style={{ width: "50%" }} />
              <span className="skeleton" style={{ width: "40%" }} />
              <span className="skeleton" style={{ width: "30%" }} />
              <span className="skeleton" style={{ width: "50%" }} />
            </div>
          ))}
          <span className="visually-hidden">Loading your deals</span>
        </div>
      ) : empty ? (
        <section className="onboard" aria-labelledby="onboard-title">
          <h2 id="onboard-title" className="onboard-title">
            Set up your first deal
          </h2>
          <p className="onboard-text">It takes about two minutes. You describe the deal in a chat, in your own words; Kritva asks for anything it still needs.</p>
          <ol className="onboard-steps">
            <li>
              <span className="onboard-n tabular" aria-hidden="true">1</span>
              <span>
                <strong>Describe the deal.</strong> What you're buying or selling, your price and the limit Kritva must never cross.
              </span>
            </li>
            <li>
              <span className="onboard-n tabular" aria-hidden="true">2</span>
              <span>
                <strong>Add counterparties.</strong> Kritva calls each one or sends a private link, and negotiates with all of them at once.
              </span>
            </li>
            <li>
              <span className="onboard-n tabular" aria-hidden="true">3</span>
              <span>
                <strong>Approve the best offer.</strong> Nothing is agreed without you. Kritva then tells the others.
              </span>
            </li>
          </ol>
          <button type="button" className="button button-accent" onClick={onNew}>
            <PlusIcon />
            New deal
          </button>
        </section>
      ) : (
        <>
          <div className="toolbar">
            <div className="segmented-filter" role="group" aria-label="Show deals">
              {FILTERS.map((f) => (
                <button key={f.id} type="button" className="filter" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
                  {f.label}
                  <span className="filter-count tabular">{count(f.id)}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="table">
            <div className="table-head deals-cols" aria-hidden="true">
              <span>Deal</span>
              <span>Side</span>
              <span>Status</span>
              <span>Negotiations</span>
              <span>Updated</span>
            </div>
            {shown.length === 0 ? (
              <div className="table-empty">
                <p className="table-empty-title">No {FILTERS.find((f) => f.id === filter)!.label.toLowerCase()} deals</p>
                <button type="button" className="button button-ghost button-small" onClick={() => setFilter("all")}>
                  Show all deals
                </button>
              </div>
            ) : (
              <ul className="table-rows" aria-label="Deals">
                <AnimatePresence initial={false}>
                  {shown.map((row) => (
                    <motion.li key={row.key} layout={!reduced} initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={spring}>
                      <a
                        className="table-row table-row-link deals-cols"
                        href={row.href}
                        onClick={(event) => {
                          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                          event.preventDefault();
                          onOpen(row.href);
                        }}
                      >
                        <span className="cell-deal">
                          <span className="cell-main">{row.title}</span>
                          {row.sub && <span className="cell-sub">{row.sub}</span>}
                        </span>
                        <span>{row.side ? <SideChip side={row.side} /> : <span className="cell-sub">Not set yet</span>}</span>
                        <span>
                          <StateChip state={row.state} />
                        </span>
                        <span className="cell-count tabular">
                          {row.negotiations === 0 ? <span className="cell-sub">No negotiations yet</span> : <span>{row.negotiations} {row.negotiations === 1 ? "negotiation" : "negotiations"}</span>}
                          {row.needsYou > 0 && <span className="badge-wait">{row.needsYou} {row.needsYou === 1 ? "needs" : "need"} you</span>}
                          {row.live > 0 && <span className="cell-live">{row.live} on a call</span>}
                        </span>
                        <span className="cell-when tabular">
                          <time dateTime={row.updatedAt}>{ago(row.updatedAt)}</time>
                          <ChevronIcon className="row-chevron" width={14} height={14} aria-hidden="true" />
                        </span>
                      </a>
                    </motion.li>
                  ))}
                </AnimatePresence>
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  );
}
