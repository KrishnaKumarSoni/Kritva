/**
 * The admin panel (/admin): its own app, apart from the console. A dark sidebar names it, so it is
 * never mistaken for the console, with three pages: Overview (totals and usage), Access requests
 * (people asking to sign in) and People (who has access). "Back to Kritva" returns to the console.
 *
 * Only admins get in (KRITVA_ADMIN_EMAILS, signed in with an emailed link; apps/server/src/admin.ts).
 * Signed out, the sign-in curtain shows here too; the emailed link signs in and opens the console.
 */
import { motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { adminApi, api, ApiError, type AdminOverview } from "./api.ts";
import { GiveAccess, People, Requests, Stats, UsageChart } from "./AdminPage.tsx";
import { ArrowRightIcon, ChartIcon, CheckIcon, InboxIcon, PlusIcon, SignOutIcon, UsersIcon } from "./icons.tsx";
import { Menu } from "./Menu.tsx";
import { PageHeader } from "./PageHeader.tsx";
import { Stage } from "./Stage.tsx";
import "./console.css";

const REFRESH_MS = 30_000;
type Section = "overview" | "requests" | "people";

function sectionFromPath(pathname: string): Section {
  const second = pathname.split("/").filter(Boolean)[1];
  return second === "requests" || second === "people" ? second : "overview";
}
const pathOf = (s: Section) => (s === "overview" ? "/admin" : `/admin/${s}`);

export function AdminApp() {
  const reduced = useReducedMotion();
  const [section, setSection] = useState<Section>(() => sectionFromPath(window.location.pathname));
  const [me, setMe] = useState<{ status: "checking" | "signed_out" | "signed_in"; email: string | null; admin: boolean }>({ status: "checking", email: null, admin: false });
  const [data, setData] = useState<AdminOverview | null>(null);
  const [failure, setFailure] = useState<{ code: string | null; message: string } | null>(null);
  const [giving, setGiving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    api.auth.me().then(
      (m) => setMe({ status: "signed_in", email: m.email, admin: Boolean(m.admin) }),
      () => setMe({ status: "signed_out", email: null, admin: false }),
    );
  }, []);

  const load = useCallback(() => {
    adminApi.overview().then(
      (o) => {
        setData(o);
        setFailure(null);
      },
      (e: unknown) => setFailure(e instanceof ApiError ? { code: e.code, message: e.message } : { code: null, message: "Unable to load the admin panel. Try again." }),
    );
  }, []);
  useEffect(() => {
    if (me.status !== "signed_in") return;
    load();
    const t = window.setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, REFRESH_MS);
    return () => window.clearInterval(t);
  }, [me.status, load]);

  useEffect(() => {
    const onPop = () => setSection(sectionFromPath(window.location.pathname));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  useEffect(() => {
    document.title = "Kritva admin";
  }, []);

  // A status message stays a few seconds, then clears; the region itself stays for screen readers.
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 6000);
    return () => window.clearTimeout(t);
  }, [notice]);

  const open = (s: Section) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    setSection(s);
    setGiving(false);
    if (window.location.pathname !== pathOf(s)) window.history.pushState(null, "", pathOf(s));
  };

  const signOut = async () => {
    await api.auth.signOut().catch(() => undefined);
    window.location.assign("/signin");
  };

  const afterGive = (r: { email: string; already: boolean; invited: boolean }) => {
    setNotice(r.already ? `${r.email} already had access.` : r.invited ? `Access given to ${r.email}. Kritva emailed them where to sign in.` : `Access given to ${r.email}.`);
    load();
  };

  if (me.status !== "signed_in") {
    return me.status === "signed_out" ? <Stage mode="signin" linkError={null} onLifted={() => undefined} /> : <Stage mode="hold" linkError={null} onLifted={() => undefined} />;
  }

  const waiting = data?.totals.waiting ?? 0;
  const nav: Array<{ id: Section; label: string; icon: ReactNode; badge: number | null }> = [
    { id: "overview", label: "Overview", icon: <ChartIcon width={16} height={16} />, badge: null },
    { id: "requests", label: "Access requests", icon: <InboxIcon width={16} height={16} />, badge: waiting > 0 ? waiting : null },
    { id: "people", label: "People", icon: <UsersIcon width={16} height={16} />, badge: null },
  ];

  const blocked = failure && !data;
  const header = {
    overview: { title: "Overview", description: "How Kritva is used: sign-ins, landing visits and negotiations over the last 30 days. Days are in India time." },
    requests: { title: "Access requests", description: "People who asked for access on the sign-in page. Give access, or set a request aside." },
    people: { title: "People", description: "Everyone who can sign in to Kritva, and when they last used it." },
  }[section];

  return (
    <div className="shell admin-shell">
      <aside className="sidebar sidebar-dark">
        <a className="sidebar-brand" href="/admin" onClick={open("overview")} aria-label="Kritva admin, overview">
          <span className="wordmark">
            Kritva<span className="wordmark-dot" aria-hidden="true" />
          </span>
          <span className="admin-tag">Admin</span>
        </a>
        <nav className="sidebar-nav" aria-label="Admin pages">
          {nav.map((item) => (
            <a key={item.id} className="nav-item" href={pathOf(item.id)} aria-current={section === item.id ? "page" : undefined} onClick={open(item.id)}>
              {section === item.id && <motion.span layoutId="admin-nav-active" className="nav-active" transition={reduced ? { duration: 0 } : { type: "spring", duration: 0.35, bounce: 0 }} aria-hidden="true" />}
              <span className="nav-icon">{item.icon}</span>
              <span className="nav-label">{item.label}</span>
              {item.badge !== null && (
                <span className="nav-badge tabular" aria-label={`${item.badge} waiting`}>
                  {item.badge}
                </span>
              )}
            </a>
          ))}
        </nav>
        <div className="sidebar-foot">
          <a className="nav-item nav-back" href="/deals">
            <span className="nav-icon">
              <ArrowRightIcon width={16} height={16} style={{ rotate: "180deg" }} />
            </span>
            <span className="nav-label">Back to Kritva</span>
          </a>
          <Menu
            label={me.email ? `Account: ${me.email}` : "Account"}
            trigger={
              <span className="account">
                <span className="account-avatar" aria-hidden="true">
                  {(me.email ?? "K").slice(0, 1).toUpperCase()}
                </span>
                <span className="account-name">{me.email ?? "Account"}</span>
              </span>
            }
            header={me.email ? <span className="account-email">{me.email}</span> : null}
            items={[{ id: "signout", label: "Sign out", icon: <SignOutIcon />, onSelect: () => void signOut() }]}
          />
        </div>
      </aside>

      <div className="shell-main">
        <div className="page">
          {blocked ? (
            <section className="onboard" aria-labelledby="admin-blocked-title">
              <h1 id="admin-blocked-title" className="onboard-title">
                {failure.code === "admin_needs_link" ? "Sign in with an emailed link to use admin" : failure.code === "not_admin" || !me.admin ? "Only an admin can open this panel" : "Unable to load the admin panel"}
              </h1>
              <p className="onboard-text">
                {failure.code === "admin_needs_link" ? "Admin needs a sign-in with an emailed link, not the shared passkey. Sign out, then sign in with your email." : failure.code === "not_admin" ? "Your account can use Kritva but not this panel. Ask an admin if you need it." : failure.message}
              </p>
              <div className="onboard-actions">
                {failure.code === "admin_needs_link" ? (
                  <button type="button" className="button button-neutral" onClick={() => void signOut()}>
                    Sign out and sign in again
                  </button>
                ) : failure.code !== "not_admin" ? (
                  <button type="button" className="button button-secondary" onClick={load}>
                    Try again
                  </button>
                ) : null}
                <a className="button button-secondary" href="/deals">
                  Back to Kritva
                </a>
              </div>
            </section>
          ) : (
            <>
              <PageHeader
                crumbs={[{ label: "Admin", href: "/admin" }]}
                onCrumb={() => {
                  setSection("overview");
                  window.history.pushState(null, "", "/admin");
                }}
                title={header.title}
                description={header.description}
                actions={
                  section === "people" &&
                  !giving && (
                    <button type="button" className="button button-accent" onClick={() => setGiving(true)}>
                      <PlusIcon width={14} height={14} /> Give access
                    </button>
                  )
                }
              />

              <p className="admin-notice" role="status" aria-live="polite">
                {notice && (
                  <span className="admin-notice-text">
                    <CheckIcon width={14} height={14} /> {notice}
                  </span>
                )}
              </p>

              {!data ? (
                <div className="page-loading" aria-busy="true">
                  <span className="spinner" aria-hidden="true" /> Loading
                </div>
              ) : section === "overview" ? (
                <div className="admin-stack">
                  <Stats data={data} />
                  <UsageChart days={data.days} />
                </div>
              ) : section === "requests" ? (
                <div className="admin-stack">
                  <Requests requests={data.requests} onGiven={afterGive} onChanged={load} />
                </div>
              ) : (
                <div className="admin-stack">
                  {giving && (
                    <GiveAccess
                      onDone={(r) => {
                        setGiving(false);
                        afterGive(r);
                      }}
                      onCancel={() => setGiving(false)}
                    />
                  )}
                  <People
                    people={data.people}
                    me={data.me}
                    onChanged={(message) => {
                      setNotice(message);
                      load();
                    }}
                  />
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
