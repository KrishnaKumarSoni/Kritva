import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { motion, useReducedMotion } from "motion/react";
import { api, ApiError, type BuyerView, type Decision, type LibrarySummary, type NegotiationLogRow, type OperatorView, type TermValue } from "./api.ts";
import { needsPrincipal, NegotiationLog, howOf, whoOf } from "./NegotiationLog.tsx";
import { Chat } from "./Chat.tsx";
import { InsightsPanel } from "./InsightsPanel.tsx";
import { DealsPage } from "./DealsPage.tsx";
import { DealPage, type DealTab, type DealTarget } from "./DealPage.tsx";
import { PageHeader } from "./PageHeader.tsx";
import { Stage, type StageMode } from "./Stage.tsx";
import { Menu, type MenuItem } from "./Menu.tsx";
import { ChatsIcon, ChevronsUpDownIcon, DealIcon, ShieldIcon, SignOutIcon } from "./icons.tsx";
import { NewNegotiation, type Started } from "./NewNegotiation.tsx";
import "./console.css";

const POLL_MS = 2500;
const SIDEBAR_POLL_MS = 10_000;

function sessionFromHash(): string | null {
  const match = /(?:^|[#&])session=([\w-]+)/.exec(window.location.hash);
  return match?.[1] ?? null;
}

/**
 * The console's pages (docs/Kritva_Console_UX.md). Deals is the one object: its list, one deal (a
 * saved mandate, or a draft still being set up), and every negotiation across deals.
 */
type Route = { page: "deals" } | { page: "deal"; target: DealTarget; tab: DealTab | null } | { page: "negotiations" } | { page: "negotiation"; sessionId: string };

function routeFromPath(pathname: string, hash = ""): Route {
  const [first, second, third] = pathname.split("/").filter(Boolean);
  if (first === "deals") {
    if (!second) return { page: "deals" };
    if (second === "new") return { page: "deal", target: { kind: "new" }, tab: "instructions" };
    if (second === "drafts" && third) return { page: "deal", target: { kind: "intake", id: third }, tab: "instructions" };
    return { page: "deal", target: { kind: "mandate", id: second }, tab: third === "instructions" || third === "counterparties" ? third : null };
  }
  // Older addresses: /mandates and /mandates/<id> are deals now.
  if (first === "mandates") return second ? { page: "deal", target: { kind: "mandate", id: second }, tab: "instructions" } : { page: "deals" };
  if (first === "negotiations") return second ? { page: "negotiation", sessionId: second } : { page: "negotiations" };
  // Older links name the negotiation in the hash (#session=...).
  const hashed = /(?:^|[#&])session=([\w-]+)/.exec(hash)?.[1];
  if (hashed) return { page: "negotiation", sessionId: hashed };
  return { page: "deals" };
}

function pathOf(r: Route): string {
  if (r.page === "deals") return "/deals";
  if (r.page === "negotiations") return "/negotiations";
  if (r.page === "negotiation") return `/negotiations/${r.sessionId}`;
  if (r.target.kind === "new") return "/deals/new";
  if (r.target.kind === "intake") return `/deals/drafts/${r.target.id}`;
  return `/deals/${r.target.id}${r.tab ? `/${r.tab}` : ""}`;
}

/** A sign-in link's token works once, so every caller in this page shares the one verification. */
const verifications = new Map<string, ReturnType<typeof api.auth.verify>>();
function verifyOnce(token: string) {
  let pending = verifications.get(token);
  if (!pending) verifications.set(token, (pending = api.auth.verify(token)));
  return pending;
}

export function App() {
  // ?view=buyer is the counterparty's own page: the conversation only, nothing private.
  const counterpartyOnly = new URLSearchParams(window.location.search).get("view") === "buyer";
  const [route, setRoute] = useState<Route>(() => (counterpartyOnly ? { page: "negotiations" } : routeFromPath(window.location.pathname, window.location.hash)));
  const sessionId = counterpartyOnly ? sessionFromHash() : route.page === "negotiation" ? route.sessionId : null;
  const currentSession = useRef(sessionId);
  currentSession.current = sessionId;
  const [access, setAccess] = useState(false);
  // A sign-in link opens /signin#token=...; the token is read before anything rewrites the address.
  const [linkToken] = useState(() => (!counterpartyOnly && window.location.pathname === "/signin" ? (/(?:^|[#&])token=([\w-]+)/.exec(window.location.hash)?.[1] ?? null) : null));
  const [auth, setAuth] = useState<{ status: "checking" | "signed_out" | "signed_in"; email: string | null; linkError: string | null }>({ status: "checking", email: null, linkError: null });
  // The curtain is down until the console is ready, then lifts (on every load, and after signing in).
  const [curtain, setCurtain] = useState<"down" | "dropping" | "gone">(counterpartyOnly ? "gone" : "down");
  const [chat, setChat] = useState<BuyerView | null>(null);
  const [operator, setOperator] = useState<OperatorView | null>(null);
  const [pending, setPending] = useState<{ id: string; text: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [consoleError, setConsoleError] = useState<string | null>(null);
  const reported = useRef(new Set<string>());
  // New negotiation: open with a deal fixed (from its page) or to choose one.
  const [newFor, setNewFor] = useState<{ dealId: string | null } | null>(null);
  const reducedMotion = useReducedMotion();
  // What the log knows about the open negotiation: who it is with, and whether it is a test.
  const [openRow, setOpenRow] = useState<NegotiationLogRow | null>(null);
  // The sidebar: live deals for one-click access, and how many negotiations need the principal.
  const [deals, setDeals] = useState<LibrarySummary[]>([]);
  const [needsYou, setNeedsYou] = useState(0);
  const [needsByDeal, setNeedsByDeal] = useState<Map<string, number>>(new Map());

  /** Moves to a page, keeping the address in step (Back and Forward follow). */
  const navigate = useCallback(
    (next: Route, replace = false) => {
      setRoute(next);
      if (counterpartyOnly) return;
      const path = pathOf(next);
      if (window.location.pathname === path && !window.location.hash) return;
      if (replace) window.history.replaceState(null, "", `${path}${window.location.search}`);
      else window.history.pushState(null, "", `${path}${window.location.search}`);
    },
    [counterpartyOnly],
  );
  const go = useCallback((href: string) => navigate(routeFromPath(href)), [navigate]);

  // The first address is tidied once: /signin, /mandates/... and older links move to their page now.
  useEffect(() => {
    if (counterpartyOnly) return;
    window.history.replaceState(null, "", `${pathOf(route)}${window.location.search}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (counterpartyOnly) return;
    const onPop = () => setRoute(routeFromPath(window.location.pathname, window.location.hash));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [counterpartyOnly]);

  const loadMandates = useCallback(() => {
    if (counterpartyOnly) return;
    return api
      .listMandates()
      .then(() => {
        setAccess(true);
        setConsoleError(null);
      })
      .catch((e: unknown) => {
        setAccess(false);
        setOperator(null);
        if (e instanceof ApiError && e.status === 401) setAuth({ status: "signed_out", email: null, linkError: null });
        else setConsoleError(e instanceof ApiError ? e.message : "Unable to load your deals.");
      });
  }, [counterpartyOnly]);

  const loadSidebar = useCallback(() => {
    api.library.list().then(setDeals, () => undefined);
    api.negotiations().then((rows) => {
      const waiting = rows.filter(needsPrincipal);
      setNeedsYou(waiting.length);
      const byDeal = new Map<string, number>();
      for (const r of waiting) if (r.mandate.id) byDeal.set(r.mandate.id, (byDeal.get(r.mandate.id) ?? 0) + 1);
      setNeedsByDeal(byDeal);
    }, () => undefined);
  }, []);

  // Who is signed in: a sign-in link's token is used first (and leaves the address at once); otherwise the cookie decides.
  useEffect(() => {
    if (counterpartyOnly) return;
    let cancelled = false;
    void (async () => {
      if (linkToken) {
        try {
          const verified = await verifyOnce(linkToken);
          if (!cancelled) setAuth({ status: "signed_in", email: verified.email, linkError: null });
        } catch (e) {
          // A link used a moment ago (a second tab, or a reload) may already have signed this browser in.
          const me = await api.auth.me().catch(() => null);
          if (!cancelled) setAuth(me ? { status: "signed_in", email: me.email, linkError: null } : { status: "signed_out", email: null, linkError: e instanceof ApiError ? e.message : "That sign-in link didn't work. Ask for a new one." });
        }
        return;
      }
      try {
        const me = await api.auth.me();
        if (!cancelled) setAuth({ status: "signed_in", email: me.email, linkError: null });
      } catch (e) {
        if (!cancelled) setAuth({ status: "signed_out", email: null, linkError: e instanceof ApiError && e.status === 401 ? null : "Unable to reach Kritva. Check that it is running, then reload." });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [counterpartyOnly, linkToken]);
  useEffect(() => {
    if (auth.status === "signed_in") void loadMandates();
  }, [auth.status, loadMandates]);
  // Whether the signed-in person is an admin: "Admin panel" joins the account menu.
  const [admin, setAdmin] = useState(false);
  useEffect(() => {
    if (auth.status !== "signed_in") {
      setAdmin(false);
      return;
    }
    let cancelled = false;
    api.auth.me().then(
      (me) => {
        if (!cancelled) setAdmin(Boolean(me.admin));
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [auth.status]);
  useEffect(() => {
    if (!access) return;
    loadSidebar();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") loadSidebar();
    }, SIDEBAR_POLL_MS);
    return () => window.clearInterval(timer);
  }, [access, loadSidebar]);

  /** Signing out ends the session and drops the curtain again. */
  const signOut = async () => {
    await api.auth.signOut().catch(() => undefined);
    setAccess(false);
    setOperator(null);
    setChat(null);
    setAuth({ status: "signed_out", email: null, linkError: null });
    setCurtain("dropping");
  };

  // Opening another negotiation starts from a clean panel.
  useEffect(() => {
    reported.current.clear();
    setChat(null);
    setOperator(null);
    setError(null);
    setOpenRow((row) => (row?.sessionId === sessionId ? row : null));
  }, [sessionId]);

  // An opened negotiation the log has not described yet (opened from a deal or the address): look it up.
  useEffect(() => {
    if (!access || !sessionId || route.page !== "negotiation" || openRow?.sessionId === sessionId) return;
    let cancelled = false;
    api.negotiations().then(
      (rows) => {
        if (!cancelled) setOpenRow(rows.find((r) => r.sessionId === sessionId) ?? null);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [access, sessionId, route.page, openRow?.sessionId]);

  const openNegotiation = useCallback(
    (id: string, row: NegotiationLogRow | null = null) => {
      setOpenRow(row);
      navigate({ page: "negotiation", sessionId: id });
    },
    [navigate],
  );

  const refresh = useCallback(
    async (id: string) => {
      try {
        const b = await api.buyerView(id);
        if (currentSession.current !== id) return;
        setChat(b);
        if (access) {
          const o = await api.operatorView(id);
          if (currentSession.current === id) setOperator(o);
        }
      } catch (e) {
        if (currentSession.current !== id) return;
        if (e instanceof ApiError && e.status === 401 && access) {
          // The session ended (signed out elsewhere, or expired): back to the sign-in curtain.
          setAccess(false);
          setOperator(null);
          setAuth({ status: "signed_out", email: null, linkError: null });
          setCurtain("dropping");
          return;
        }
        (access ? setConsoleError : setError)(e instanceof ApiError ? e.message : "Unable to load the negotiation.");
      }
    },
    [access],
  );
  const refreshCurrent = useCallback(() => {
    if (sessionId) void refresh(sessionId);
  }, [sessionId, refresh]);

  useEffect(() => {
    if (!sessionId) return;
    void refresh(sessionId);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh(sessionId);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [sessionId, refresh]);

  const onDisplayed = useCallback(
    (ids: string[]) => {
      if (!sessionId) return;
      for (const id of ids) {
        if (reported.current.has(id)) continue;
        reported.current.add(id);
        api.reportDelivered(sessionId, id).catch(() => reported.current.delete(id));
      }
    },
    [sessionId],
  );

  // A failed send keeps its ID, so retrying resumes the same turn instead of sending a duplicate.
  const [failed, setFailed] = useState<{ text: string; id: string } | null>(null);

  const send = async (text: string, id: string = crypto.randomUUID()) => {
    if (!sessionId) return;
    setError(null);
    setFailed(null);
    setPending({ id: `msg_${id}`, text });
    setSending(true);
    try {
      await api.send(sessionId, text, id);
      await refresh(sessionId);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Unable to send. Try again.");
      setFailed({ text, id });
      await refresh(sessionId);
    } finally {
      setPending(null);
      setSending(false);
    }
  };
  const retry = failed ? () => send(failed.text, failed.id) : null;

  // A new approval waiting: say so in the tab title, and with a notification when the tab is in the background.
  const waitingId = access ? (operator?.state.pendingApproval?.requestId ?? null) : null;
  const notified = useRef<string | null>(null);
  useEffect(() => {
    const base = document.title.replace(/^\(1\) /, "");
    document.title = waitingId ? `(1) ${base}` : base;
    if (!waitingId || notified.current === waitingId) return;
    notified.current = waitingId;
    if (document.visibilityState === "visible" || typeof Notification === "undefined") return;
    if (Notification.permission === "granted") new Notification("Kritva: your approval is needed", { body: "An offer is waiting for your decision." });
  }, [waitingId]);

  /** Approve, counter or decline. True when the decision was recorded. */
  const decide = async (requestId: string, decision: Decision, extra: { message?: string; counterTerms?: Array<{ termId: string; value: TermValue }> }): Promise<boolean> => {
    if (!sessionId) return false;
    setResponding(true);
    try {
      const request = operator?.state.pendingApproval;
      if (!request || request.requestId !== requestId) throw new ApiError(409, "That request changed. Review the current one.");
      // The decision names the exact offer version and instruction revision on screen.
      await api.decide(sessionId, requestId, decision, request.offerId, request.mandateRevision, extra);
      setConsoleError(null);
      await refresh(sessionId);
      loadSidebar();
      return true;
    } catch (e) {
      setConsoleError(e instanceof ApiError ? e.message : "Unable to record your decision. Try again.");
      return false;
    } finally {
      setResponding(false);
    }
  };

  const setPaused = async (paused: boolean) => {
    if (!sessionId) return;
    try {
      await api.setPaused(sessionId, paused);
      setConsoleError(null);
    } catch (e) {
      setConsoleError(e instanceof ApiError ? e.message : "Unable to change the pause state.");
    }
    await refresh(sessionId);
  };

  /** Changing a deal's instructions pauses the negotiation first, then opens them. */
  const editInstructions = async () => {
    if (!sessionId || !operator?.mandateId?.startsWith("library:")) return;
    try {
      if (!operator.state.paused && !["agreed", "no_agreement", "ended"].includes(operator.state.status)) await api.setPaused(sessionId, true);
    } catch (e) {
      setConsoleError(e instanceof ApiError ? e.message : "Unable to pause before changing the instructions.");
      return;
    }
    navigate({ page: "deal", target: { kind: "mandate", id: operator.mandateId.slice("library:".length) }, tab: "instructions" });
  };

  /** A negotiation just started from the dialog: open it, described before the log has caught up. */
  const openStarted = (st: Started) => {
    setNewFor(null);
    const now = new Date().toISOString();
    openNegotiation(st.sessionId, { sessionId: st.sessionId, startedAt: now, lastAt: now, mandate: { id: st.dealId, title: st.dealTitle }, counterparty: st.counterparty, origin: st.practice ? "test" : "link", channels: [], calls: { count: 0, seconds: 0 }, messages: 0, status: "active", live: false });
    loadSidebar();
  };

  const stageMode: StageMode = auth.status === "signed_out" ? "signin" : auth.status === "signed_in" && (access || consoleError) ? "lift" : "hold";
  const curtainEl = curtain !== "gone" && !counterpartyOnly && <Stage key={curtain} mode={stageMode} linkError={auth.linkError} dropIn={curtain === "dropping"} onLifted={() => setCurtain("gone")} />;

  // The counterparty's own page: the conversation only, under the wordmark.
  if (counterpartyOnly) {
    return (
      <div className="app">
        <header className="topbar">
          <span className="wordmark" aria-label="Kritva">
            Kritva<span className="wordmark-dot" aria-hidden="true" />
          </span>
        </header>
        <main className="layout layout-single">
          <h1 className="visually-hidden">Kritva</h1>
          <Chat key={sessionId ?? "none"} view={chat} pending={pending} sending={sending} error={error} disclose onSend={(text) => send(text)} onRetry={retry} onDisplayed={onDisplayed} voice={{ sessionId, onTurn: refreshCurrent }} heading={null} readOnly={false} />
        </main>
      </div>
    );
  }

  const accountItems: MenuItem[] = [
    ...(admin ? [{ id: "admin", label: "Admin panel", icon: <ShieldIcon />, onSelect: () => window.location.assign("/admin") }] : []),
    { id: "signout", label: "Sign out", icon: <SignOutIcon />, onSelect: () => void signOut() },
  ];
  const liveDeals = deals.filter((d) => d.state === "live").slice(0, 6);
  const section = route.page === "deal" || route.page === "deals" ? "deals" : "negotiations";
  const openDealId = route.page === "deal" && route.target.kind === "mandate" ? route.target.id : null;
  // An open live deal is highlighted in its own list, so Deals above it stays plain.
  const dealInList = openDealId !== null && liveDeals.some((d) => d.mandateId === openDealId);
  const linkClick = (href: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    // A modified click opens the page in a new tab, as any link does.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    go(href);
  };

  return (
    <div className="shell">
      {curtainEl}
      {access && (
        <aside className="sidebar">
          <a className="sidebar-brand" href="/deals" onClick={linkClick("/deals")} aria-label="Kritva, all deals">
            <span className="wordmark">
              Kritva<span className="wordmark-dot" aria-hidden="true" />
            </span>
          </a>
          <nav className="sidebar-nav" aria-label="Pages">
            {(
              [
                { id: "deals", label: "Deals", href: "/deals", icon: <DealIcon width={16} height={16} />, badge: null },
                { id: "negotiations", label: "Negotiations", href: "/negotiations", icon: <ChatsIcon width={16} height={16} />, badge: needsYou > 0 ? needsYou : null },
              ] as const
            ).map((item) => (
              <a key={item.id} className="nav-item" href={item.href} aria-current={section === item.id ? (item.id === "deals" && dealInList ? "true" : "page") : undefined} onClick={linkClick(item.href)}>
                {section === item.id && !(item.id === "deals" && dealInList) && <motion.span layoutId="nav-active" className="nav-active" transition={reducedMotion ? { duration: 0 } : { type: "spring", duration: 0.35, bounce: 0 }} aria-hidden="true" />}
                <span className="nav-icon">{item.icon}</span>
                <span className="nav-label">{item.label}</span>
                {item.badge !== null && (
                  <span className="nav-badge tabular" aria-label={`${item.badge} ${item.badge === 1 ? "needs" : "need"} you`}>
                    {item.badge}
                  </span>
                )}
              </a>
            ))}
          </nav>
          {liveDeals.length > 0 && (
            <div className="sidebar-group">
              <p className="sidebar-label" id="live-deals-label">
                Live deals
              </p>
              <ul className="sidebar-list" aria-labelledby="live-deals-label">
                {liveDeals.map((d) => {
                  const waiting = needsByDeal.get(d.mandateId) ?? 0;
                  return (
                    <li key={d.mandateId}>
                      <a className="nav-sub" href={`/deals/${d.mandateId}`} aria-current={openDealId === d.mandateId ? "page" : undefined} onClick={linkClick(`/deals/${d.mandateId}`)} title={d.title}>
                        <span className="nav-sub-mark" aria-hidden="true">
                          <span className="live-dot" />
                        </span>
                        <span className="nav-sub-label">{d.title}</span>
                        {waiting > 0 && (
                          <span className="nav-sub-count tabular" aria-label={`${waiting} waiting for you`}>
                            {waiting}
                          </span>
                        )}
                      </a>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          <div className="sidebar-foot">
            {auth.status === "signed_in" && (
              <Menu
                label={auth.email ? `Account: ${auth.email}` : "Account"}
                trigger={
                  <span className="account">
                    <span className="account-avatar" aria-hidden="true">
                      {(auth.email ?? "K").slice(0, 1).toUpperCase()}
                    </span>
                    <span className="account-text">
                      <span className="account-name">{accountName(auth.email)}</span>
                      {auth.email && <span className="account-mail">{auth.email}</span>}
                    </span>
                    <ChevronsUpDownIcon className="account-chevron" width={14} height={14} aria-hidden="true" />
                  </span>
                }
                header={auth.email ? <span className="account-email">{auth.email}</span> : null}
                items={accountItems}
              />
            )}
          </div>
        </aside>
      )}

      <div className="shell-main">
        {!access && auth.status === "signed_in" && consoleError && curtain === "gone" && (
          <p className="composer-error console-error" role="alert">
            {consoleError}
          </p>
        )}

        {access && route.page === "deals" && <DealsPage onOpen={go} onNew={() => navigate({ page: "deal", target: { kind: "new" }, tab: "instructions" })} />}

        {access && route.page === "deal" && (
          <DealPage
            target={route.target}
            tab={route.tab}
            onNavigate={(target, tab, replace) => navigate({ page: "deal", target, tab }, replace)}
            onLeave={() => navigate({ page: "deals" })}
            onOpenNegotiation={(id) => openNegotiation(id)}
            onNewNegotiation={(dealId) => setNewFor({ dealId })}
            onChanged={() => {
              loadSidebar();
              void loadMandates();
            }}
          />
        )}

        {access && route.page === "negotiations" && (
          <NegotiationLog onOpen={(row) => openNegotiation(row.sessionId, row)} onNew={() => setNewFor({ dealId: null })} />
        )}

        {access && route.page === "negotiation" && (
          <div className="page page-session">
            <PageHeader
              crumbs={[{ label: "Negotiations", href: "/negotiations" }]}
              onCrumb={go}
              title={openRow ? (openRow.origin === "test" ? `Practice: ${openRow.mandate.title}` : whoOf(openRow)) : "Negotiation"}
              meta={
                openRow && (
                  <>
                    <span className="page-meta-item">{howOf(openRow)}</span>
                    {openRow.mandate.id ? (
                      <a className="page-meta-link" href={`/deals/${openRow.mandate.id}`} onClick={linkClick(`/deals/${openRow.mandate.id}`)}>
                        {openRow.mandate.title}
                      </a>
                    ) : (
                      <span className="page-meta-item">{openRow.mandate.title}</span>
                    )}
                  </>
                )
              }
            />
            {consoleError && (
              <p className="page-error composer-error" role="alert">
                {consoleError}
              </p>
            )}
            <main className="layout session-layout" aria-label="Negotiation">
              <Chat
                key={sessionId ?? "none"}
                view={chat}
                pending={pending}
                sending={sending}
                error={error}
                onSend={(text) => send(text)}
                onRetry={retry}
                onDisplayed={onDisplayed}
                voice={{ sessionId, onTurn: refreshCurrent }}
                heading={conversationHeading(openRow, chat)}
                practice={openRow?.origin === "test" ? { dealTitle: openRow.mandate.title } : null}
                // A real negotiation is watched, never joined: only a test lets the principal play the other side.
                readOnly={openRow ? openRow.origin !== "test" : true}
              />
              <div className="side">
                <InsightsPanel view={operator} responding={responding} sessionId={sessionId} onDecide={decide} onPause={setPaused} onEditInstructions={operator?.mandateId?.startsWith("library:") ? editInstructions : null} />
              </div>
            </main>
          </div>
        )}
      </div>

      <NewNegotiation open={newFor} onClose={() => setNewFor(null)} onOpen={openStarted} onNewDeal={() => navigate({ page: "deal", target: { kind: "new" }, tab: "instructions" })} />
    </div>
  );
}

/** The name shown for the signed-in account: the part of the email before the @. */
function accountName(email: string | null): string {
  if (!email) return "Account";
  const local = email.split("@")[0] ?? email;
  return local.charAt(0).toUpperCase() + local.slice(1);
}

/** The conversation panel's title and line in the console: who it is with, or a test and who plays whom. */
function conversationHeading(row: NegotiationLogRow | null, chat: BuyerView | null): { title: string; subtitle: string; onBack: null } {
  const roles = chat?.roles ?? { principal: "principal", counterparty: "other party" };
  if (!row) return { title: "Conversation", subtitle: "Loading…", onBack: null };
  if (row.origin === "test") return { title: "Practice conversation", subtitle: `You play the ${roles.counterparty}. Kritva negotiates for you, the ${roles.principal}.`, onBack: null };
  return { title: "Conversation", subtitle: `What Kritva and ${whoOf(row)} said, as it happened.`, onBack: null };
}
