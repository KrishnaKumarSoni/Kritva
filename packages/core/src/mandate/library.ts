/**
 * Epic 11: case-level mandates. A mandate exists here before any session starts.
 *
 * - Create: plain-language public facts and private instructions go through the Epic 1 mapper and
 *   validator into a draft version. A draft has no authority.
 * - Correct: a principal's direct edit to an extracted value, permission mode or record is a new,
 *   principal-authored draft version (with its own quoted source), validated again. The old text is
 *   never re-mapped over it.
 * - Confirm: only the principal's control, for the exact draft version and content hash reviewed.
 *   Conflicts and unresolved permissions block confirmation; other issues must be acknowledged.
 *   Each confirmation is the next revision. Earlier versions and revisions are kept.
 * - Sessions start from the active (latest confirmed) revision and record which one they used.
 *
 * Storage is append-only behind LibraryBackend; SQLite is the local implementation.
 */
import { createHash, randomUUID } from "node:crypto";
import { openSql, type SqlDatabase, type SqlSource } from "../record/sql.ts";
import type { StructuredLlm } from "../llm/types.ts";
import { mapToDraft, type MappingError } from "../mapping/mapper.ts";
import { PermissionMode, type ConfirmedMandate, type MandateDraft, type PrincipalSide, type Value } from "../schema/records.ts";

type Mode = (typeof PermissionMode.options)[number];
import { validateDraft, type ValidationIssue } from "../schema/validate.ts";
import { confirmMandate } from "./confirm.ts";
import { canonicalJson } from "../record/events.ts";
import { readiness, type Readiness } from "./revisions.ts";
import { pickListingCode } from "./listing-code.ts";
import { draftFromSheet, withSheetPrice, type DealSheet } from "./deal-sheet.ts";

export interface LibraryInput {
  title: string;
  principalRole: string;
  counterpartyRole: string;
  /** Facts the other party may see (a listing, a brief). */
  publicText: string;
  /** The principal's private instructions (limits, permissions). May be empty. */
  privateText: string;
  /** Whether the principal receives or pays the negotiated amount. Null: not known yet. */
  principalSide?: PrincipalSide | null;
  /** What the deal is about, in a few words the other party may hear ("I'm calling about the ..."). */
  subject?: string | null;
  /** The name Kritva gives for the principal. */
  principalName?: string | null;
  /** The figures and terms as exact values, when the setup chat saved them. The draft is then built from these. */
  deal?: DealSheet | null;
}

/** The same input, field by field. */
export function sameLibraryInput(a: LibraryInput, b: LibraryInput): boolean {
  return JSON.stringify(a.deal ?? null) === JSON.stringify(b.deal ?? null) && a.title === b.title && a.principalRole === b.principalRole && a.counterpartyRole === b.counterpartyRole && (a.principalSide ?? null) === (b.principalSide ?? null) && (a.subject || null) === (b.subject || null) && (a.principalName || null) === (b.principalName || null) && a.publicText === b.publicText && a.privateText === b.privateText;
}

/** One principal-authored edit to a draft record. */
export type Correction =
  | { recordId: string; value: string }
  | { recordId: string; mode: Mode }
  | { recordId: string; remove: true };

interface MandateRow {
  id: string;
  caseId: string;
  title: string;
  createdAt: string;
}

interface VersionRow {
  id: string;
  mandateId: string;
  seq: number;
  createdAt: string;
  origin: "text" | "correction";
  input: LibraryInput;
  corrections: Correction[];
  basedOnVersionId: string | null;
  draft: MandateDraft;
  draftHash: string;
  /** Imported from a case file by the host (not written by the principal). */
  imported?: boolean;
}

interface LibraryEventRow {
  id: string;
  mandateId: string;
  versionId: string;
  kind: "confirmed" | "discarded";
  revision: number | null;
  createdAt: string;
  confirmed: ConfirmedMandate | null;
}

/** The principal's lifecycle actions on a saved mandate. Append-only, like versions and confirmations. */
export type LifecycleAction = "paused" | "resumed" | "closed" | "reopened" | "deleted";

interface LifecycleRow {
  id: string;
  mandateId: string;
  kind: LifecycleAction;
  createdAt: string;
}

/**
 * Where a saved mandate stands for the principal:
 * - draft: no confirmed revision yet, so it cannot be used
 * - live: confirmed and available for negotiations
 * - paused: confirmed, but Kritva starts nothing new with it until resumed
 * - closed: finished; it stays in the list and can be reopened
 */
export type MandateState = "draft" | "live" | "paused" | "closed";

/**
 * One person on the other side the principal plans to negotiate with. Kept on the saved mandate but
 * outside its confirmed body: adding someone needs no new revision, and no session's copy of the
 * mandate ever carries another counterparty's name or number.
 */
export interface CounterpartyEntry {
  id: string;
  name: string;
  /** E.164 where known, for matching an incoming call. Operator-only. */
  phone: string | null;
  /** The principal's private note. */
  note: string | null;
  addedAt: string;
}

interface CounterpartyEventRow {
  id: string;
  mandateId: string;
  entryId: string;
  kind: "added" | "updated" | "removed";
  createdAt: string;
  entry: Omit<CounterpartyEntry, "id" | "addedAt"> | null;
}

/**
 * A mandate's listing code (listing-code.ts): assigned once it is first live, kept while it is paused
 * or closed (a caller then hears that it is paused or closed), released when it is deleted.
 */
interface ListingCodeRow {
  id: string;
  mandateId: string;
  code: string;
  kind: "assigned" | "released";
  createdAt: string;
}

export interface LibraryBackend {
  insertListingCode(row: ListingCodeRow): void;
  /** One mandate's code events, or every mandate's when no ID is given, oldest first. */
  listListingCodes(mandateId?: string): ListingCodeRow[];
  insertCounterpartyEvent(row: CounterpartyEventRow): void;
  listCounterpartyEvents(mandateId: string): CounterpartyEventRow[];
  insertLifecycle(row: LifecycleRow): void;
  listLifecycle(mandateId: string): LifecycleRow[];
  insertMandate(row: MandateRow): void;
  listMandates(): MandateRow[];
  getMandate(id: string): MandateRow | null;
  insertVersion(row: VersionRow): void;
  listVersions(mandateId: string): VersionRow[];
  insertEvent(row: LibraryEventRow): void;
  listEvents(mandateId: string): LibraryEventRow[];
  transaction<T>(fn: () => T): T;
}

export type VersionStatus = "draft" | "confirmed" | "superseded" | "discarded";

export interface LibraryVersion {
  versionId: string;
  seq: number;
  origin: "text" | "correction";
  status: VersionStatus;
  revision: number | null;
  createdAt: string;
  draftHash: string;
}

export interface LibraryDetail {
  mandateId: string;
  caseId: string;
  title: string;
  createdAt: string;
  input: LibraryInput;
  versions: LibraryVersion[];
  /** live, paused, closed, or draft while nothing is confirmed. */
  state: MandateState;
  deleted: boolean;
  /** The four digits a caller gives on the shared phone line to reach this mandate; null until it is first live. */
  listingCode: string | null;
  /** The latest version, whatever its status. */
  latest: { versionId: string; status: VersionStatus; draft: MandateDraft; draftHash: string; readiness: Readiness; blockers: string[] } | null;
  active: { revision: number; versionId: string; confirmedAt: string; mandate: ConfirmedMandate } | null;
}

export type LibraryResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string; errors?: ValidationIssue[] };

export class MandateLibrary {
  readonly #backend: LibraryBackend;
  readonly #mappingLlm: StructuredLlm;
  readonly #now: () => Date;

  constructor(options: { backend: LibraryBackend; mappingLlm: StructuredLlm; now?: () => Date }) {
    this.#backend = options.backend;
    this.#mappingLlm = options.mappingLlm;
    this.#now = options.now ?? (() => new Date());
  }

  /** Saved mandates, newest activity last. Deleted mandates are left out. */
  list(): Array<{ mandateId: string; title: string; caseId: string; activeRevision: number | null; hasOpenDraft: boolean; state: MandateState; updatedAt: string; principalSide: PrincipalSide | null; listingCode: string | null }> {
    return this.#backend.listMandates().flatMap((m) => {
      const d = this.get(m.id)!;
      if (d.deleted) return [];
      const lifecycle = this.#backend.listLifecycle(m.id);
      const updatedAt = [m.createdAt, ...d.versions.map((v) => v.createdAt), ...lifecycle.map((e) => e.createdAt)].sort().at(-1)!;
      const principalSide = principalSideOf(d.active?.mandate ?? d.latest?.draft ?? null) ?? d.input.principalSide ?? null;
      return [{ mandateId: m.id, title: d.title, caseId: m.caseId, activeRevision: d.active?.revision ?? null, hasOpenDraft: d.latest?.status === "draft", state: d.state, updatedAt, principalSide, listingCode: d.listingCode }];
    });
  }

  /**
   * Pause, resume, close, reopen or delete. Only confirmed mandates can be paused or closed; a
   * deleted mandate leaves the list and cannot start negotiations, but its versions and the
   * negotiations that used it keep their record.
   */
  setLifecycle(mandateId: string, action: LifecycleAction): LibraryResult<LibraryDetail> {
    const d = this.get(mandateId);
    if (!d || d.deleted) return { ok: false, code: "not_found", message: "That deal does not exist." };
    const allowed: Record<LifecycleAction, MandateState[]> = {
      paused: ["live"],
      resumed: ["paused"],
      closed: ["live", "paused"],
      reopened: ["closed"],
      deleted: ["draft", "live", "paused", "closed"],
    };
    if (!allowed[action].includes(d.state)) return { ok: false, code: "invalid_state", message: d.state === "draft" ? "Make this deal live first." : `This deal is already ${d.state}.` };
    this.#backend.transaction(() => {
      this.#backend.insertLifecycle({ id: `llc_${randomUUID()}`, mandateId, kind: action, createdAt: this.#now().toISOString() });
      // A deleted mandate gives its listing code back; it is reused only after all others.
      if (action === "deleted" && d.listingCode) this.#backend.insertListingCode({ id: `lcd_${randomUUID()}`, mandateId, code: d.listingCode, kind: "released", createdAt: this.#now().toISOString() });
    });
    return { ok: true, value: this.get(mandateId)! };
  }

  /** The mandate that holds a listing code now (paused and closed ones included), or null. */
  findByListingCode(code: string): string | null {
    let holder: string | null = null;
    for (const row of this.#backend.listListingCodes()) {
      if (row.code !== code) continue;
      holder = row.kind === "assigned" ? row.mandateId : holder === row.mandateId ? null : holder;
    }
    return holder;
  }

  /**
   * Gives a confirmed mandate its listing code if it has none yet, and returns the code. Codes are
   * assigned when a mandate first goes live; this also covers mandates saved before codes existed.
   * Null for a draft or deleted mandate, or when all 900 codes are held.
   */
  ensureListingCode(mandateId: string): string | null {
    return this.#backend.transaction(() => {
      const d = this.get(mandateId);
      if (!d || d.deleted || !d.active) return null;
      if (d.listingCode) return d.listingCode;
      const holders = new Map<string, string>();
      const released: string[] = [];
      for (const row of this.#backend.listListingCodes()) {
        if (row.kind === "assigned") holders.set(row.code, row.mandateId);
        else if (holders.get(row.code) === row.mandateId) {
          holders.delete(row.code);
          released.push(row.code);
        }
      }
      const code = pickListingCode(new Set(holders.keys()), released.filter((c, i) => released.lastIndexOf(c) === i));
      if (!code) return null;
      this.#backend.insertListingCode({ id: `lcd_${randomUUID()}`, mandateId, code, kind: "assigned", createdAt: this.#now().toISOString() });
      return code;
    });
  }

  /** Gives every confirmed mandate without one a listing code (for example after an upgrade). Returns how many were assigned. */
  ensureListingCodes(): number {
    let assigned = 0;
    for (const m of this.#backend.listMandates()) {
      const before = this.get(m.id)?.listingCode ?? null;
      if (!before && this.ensureListingCode(m.id)) assigned += 1;
    }
    return assigned;
  }

  get(mandateId: string): LibraryDetail | null {
    const m = this.#backend.getMandate(mandateId);
    if (!m) return null;
    const versions = this.#backend.listVersions(mandateId);
    const events = this.#backend.listEvents(mandateId);
    const latestSeq = versions.at(-1)?.seq ?? 0;
    const view = versions.map((v): LibraryVersion => {
      const confirmed = events.find((e) => e.kind === "confirmed" && e.versionId === v.id);
      const discarded = events.some((e) => e.kind === "discarded" && e.versionId === v.id);
      const status: VersionStatus = confirmed ? "confirmed" : discarded ? "discarded" : v.seq === latestSeq ? "draft" : "superseded";
      return { versionId: v.id, seq: v.seq, origin: v.origin, status, revision: confirmed?.revision ?? null, createdAt: v.createdAt, draftHash: v.draftHash };
    });
    const lastConfirmed = events.filter((e) => e.kind === "confirmed").sort((a, b) => (a.revision ?? 0) - (b.revision ?? 0)).at(-1);
    const latest = versions.at(-1);
    const latestView = latest ? view.at(-1)! : null;
    const lifecycle = this.#backend.listLifecycle(mandateId);
    const deleted = lifecycle.some((e) => e.kind === "deleted");
    const last = lifecycle.filter((e) => e.kind !== "deleted").at(-1)?.kind;
    const state: MandateState = !lastConfirmed ? "draft" : last === "paused" ? "paused" : last === "closed" ? "closed" : "live";
    const codeRow = this.#backend.listListingCodes(mandateId).at(-1);
    return {
      mandateId: m.id,
      listingCode: codeRow?.kind === "assigned" ? codeRow.code : null,
      caseId: m.caseId,
      // The title follows the latest wording, so a renamed mandate shows its new name.
      title: latest?.input.title || m.title,
      state,
      deleted,
      createdAt: m.createdAt,
      input: latest?.input ?? { title: m.title, principalRole: "", counterpartyRole: "", publicText: "", privateText: "" },
      versions: view,
      latest: latest && latestView ? { versionId: latest.id, status: latestView.status, draft: latest.draft, draftHash: latest.draftHash, readiness: readiness(latest.draft), blockers: blockers(latest.draft) } : null,
      active: lastConfirmed && lastConfirmed.confirmed ? { revision: lastConfirmed.revision!, versionId: lastConfirmed.versionId, confirmedAt: lastConfirmed.createdAt, mandate: lastConfirmed.confirmed } : null,
    };
  }

  /** The mandate's counterparty list, in the order added. */
  counterparties(mandateId: string): CounterpartyEntry[] {
    const out = new Map<string, CounterpartyEntry>();
    for (const e of this.#backend.listCounterpartyEvents(mandateId)) {
      if (e.kind === "removed") out.delete(e.entryId);
      else if (e.entry) out.set(e.entryId, { id: e.entryId, ...e.entry, addedAt: out.get(e.entryId)?.addedAt ?? e.createdAt });
    }
    return [...out.values()];
  }

  /** Adds someone to the list, up to `max` entries (the deployment's counterparty cap). */
  addCounterparty(mandateId: string, input: { name: string; phone?: string | null; note?: string | null }, max: number): LibraryResult<CounterpartyEntry> {
    const d = this.get(mandateId);
    if (!d || d.deleted) return { ok: false, code: "not_found", message: "That deal does not exist." };
    const entry = cleanEntry(input);
    if (!entry) return { ok: false, code: "invalid_input", message: "Give each counterparty a name (up to 100 characters)." };
    if (this.counterparties(mandateId).length >= max) return { ok: false, code: "full", message: `You can list up to ${max} counterparties for one mandate.` };
    const entryId = `cpt_${randomUUID()}`;
    this.#backend.insertCounterpartyEvent({ id: `cpe_${randomUUID()}`, mandateId, entryId, kind: "added", createdAt: this.#now().toISOString(), entry });
    return { ok: true, value: this.counterparties(mandateId).find((e) => e.id === entryId)! };
  }

  updateCounterparty(mandateId: string, entryId: string, input: { name: string; phone?: string | null; note?: string | null }): LibraryResult<CounterpartyEntry> {
    if (!this.counterparties(mandateId).some((e) => e.id === entryId)) return { ok: false, code: "not_found", message: "That counterparty is not on the list." };
    const entry = cleanEntry(input);
    if (!entry) return { ok: false, code: "invalid_input", message: "Give each counterparty a name (up to 100 characters)." };
    this.#backend.insertCounterpartyEvent({ id: `cpe_${randomUUID()}`, mandateId, entryId, kind: "updated", createdAt: this.#now().toISOString(), entry });
    return { ok: true, value: this.counterparties(mandateId).find((e) => e.id === entryId)! };
  }

  removeCounterparty(mandateId: string, entryId: string): LibraryResult<null> {
    if (!this.counterparties(mandateId).some((e) => e.id === entryId)) return { ok: false, code: "not_found", message: "That counterparty is not on the list." };
    this.#backend.insertCounterpartyEvent({ id: `cpe_${randomUUID()}`, mandateId, entryId, kind: "removed", createdAt: this.#now().toISOString(), entry: null });
    return { ok: true, value: null };
  }

  /**
   * A case file that changed since it was imported becomes the next confirmed revision, so an existing
   * data folder picks up the change. Only while the active revision is still an import nobody edited:
   * once the principal has changed the mandate (or has a draft open), their version stands.
   */
  #refreshImport(existing: LibraryDetail, input: { mandateId: string; input: LibraryInput; mandate: ConfirmedMandate }): LibraryDetail {
    if (existing.deleted || !existing.active) return existing;
    if (canonicalJson(existing.active.mandate) === canonicalJson(input.mandate)) return existing;
    const versions = this.#backend.listVersions(input.mandateId);
    const active = versions.find((v) => v.id === existing.active!.versionId);
    // Revision 1 with no other versions was imported before imports were marked.
    const untouched = active?.imported === true || (versions.length === 1 && existing.active.revision === 1);
    if (!active || !untouched || versions.at(-1)?.id !== active.id) return existing;
    const at = this.#now().toISOString();
    const draft = { ...structuredClone(input.mandate), approval: { status: "unapproved" as const } } as unknown as MandateDraft;
    const row: VersionRow = { ...version(input.mandateId, active.seq + 1, at, "text", input.input, [], active.id, draft), imported: true };
    const revision = existing.active.revision + 1;
    this.#backend.transaction(() => {
      this.#backend.insertVersion(row);
      this.#backend.insertEvent({ id: `lev_${randomUUID()}`, mandateId: input.mandateId, versionId: row.id, kind: "confirmed", revision, createdAt: at, confirmed: input.mandate });
    });
    return this.get(input.mandateId)!;
  }

  /** The confirmed revision sessions should use now. Unconfirmed drafts never appear here. */
  active(mandateId: string): { revision: number; mandate: ConfirmedMandate } | null {
    const d = this.get(mandateId);
    return d?.active ? { revision: d.active.revision, mandate: d.active.mandate } : null;
  }

  /** Maps plain-language input into a new mandate with one draft version. A failed mapping saves nothing. */
  async create(input: LibraryInput): Promise<LibraryResult<LibraryDetail>> {
    const cleaned = clean(input);
    if (!cleaned.ok) return cleaned;
    const mandateId = `man_${randomUUID()}`;
    const caseId = slug(cleaned.value.title) || "case";
    const mapped = await this.#map(caseId, cleaned.value);
    if (!mapped.ok) return mapped;
    const at = this.#now().toISOString();
    this.#backend.transaction(() => {
      this.#backend.insertMandate({ id: mandateId, caseId, title: cleaned.value.title, createdAt: at });
      this.#backend.insertVersion(version(mandateId, 1, at, "text", cleaned.value, [], null, mapped.value));
    });
    return { ok: true, value: this.get(mandateId)! };
  }

  /** Maps edited text into the next draft version. The active revision is unchanged until confirmed. */
  async remap(mandateId: string, input: LibraryInput): Promise<LibraryResult<LibraryDetail>> {
    const m = this.#backend.getMandate(mandateId);
    if (!m) return { ok: false, code: "not_found", message: "That deal does not exist." };
    const versions = this.#backend.listVersions(mandateId);
    // An edit that does not mention the name or subject (the text form does not show them) keeps them.
    const before = versions.at(-1)?.input;
    const cleaned = clean({ ...input, subject: input.subject ?? before?.subject ?? null, principalName: input.principalName ?? before?.principalName ?? null });
    if (!cleaned.ok) return cleaned;
    const mapped = await this.#map(m.caseId, cleaned.value);
    if (!mapped.ok) return mapped;
    this.#backend.insertVersion(version(mandateId, (versions.at(-1)?.seq ?? 0) + 1, this.#now().toISOString(), "text", cleaned.value, [], versions.at(-1)?.id ?? null, mapped.value));
    return { ok: true, value: this.get(mandateId)! };
  }

  /**
   * Applies the principal's direct edits to the latest draft as a new version. Each edited value gets
   * a principal-authored source that quotes it, so it stays traceable; the result is validated again.
   */
  correct(mandateId: string, input: { versionId: string; corrections: Correction[] }): LibraryResult<LibraryDetail> {
    const versions = this.#backend.listVersions(mandateId);
    const base = versions.at(-1);
    if (!base || base.id !== input.versionId) return { ok: false, code: "stale_draft", message: "The draft changed since you opened it. Review the latest version." };
    if (input.corrections.length === 0 || input.corrections.length > 50) return { ok: false, code: "invalid_corrections", message: "Make between 1 and 50 corrections." };
    const applied = applyCorrections(base.draft, input.corrections, base.seq + 1);
    if (!applied.ok) return applied;
    const checked = validateDraft(applied.value);
    if (!checked.ok) return { ok: false, code: "invalid_draft", message: "The corrected draft is not valid. Nothing was saved.", errors: checked.errors };
    this.#backend.insertVersion(version(mandateId, base.seq + 1, this.#now().toISOString(), "correction", base.input, input.corrections, base.id, checked.draft));
    return { ok: true, value: this.get(mandateId)! };
  }

  /** Only the principal's control calls this, for the exact version and content the principal reviewed. */
  confirm(mandateId: string, input: { versionId: string; draftHash: string; acknowledgedIssueIds: string[] }): LibraryResult<{ detail: LibraryDetail; revision: number; mandate: ConfirmedMandate }> {
    const detail = this.get(mandateId);
    if (!detail || !detail.latest) return { ok: false, code: "not_found", message: "That deal does not exist." };
    if (detail.latest.versionId !== input.versionId || detail.latest.status !== "draft") return { ok: false, code: "stale_draft", message: "This draft is not the latest open draft. Review the latest version before confirming." };
    if (detail.latest.draftHash !== input.draftHash) return { ok: false, code: "changed_draft", message: "The draft changed after you reviewed it. Review it again before confirming." };
    if (detail.latest.blockers.length > 0) return { ok: false, code: "blocked", message: detail.latest.blockers.join(" ") };
    const checked = validateDraft(detail.latest.draft);
    if (!checked.ok) return { ok: false, code: "invalid_draft", message: "The draft is not valid.", errors: checked.errors };
    const principal = checked.draft.parties.find((p) => p.isPrincipal)!;
    const confirmed = confirmMandate(checked.draft, { confirmedBy: principal.id, acknowledgedIssueIds: input.acknowledgedIssueIds, at: this.#now() });
    if (!confirmed.ok) return { ok: false, code: "not_confirmed", message: "Acknowledge every open issue before confirming.", errors: confirmed.errors };
    const revision = (detail.active?.revision ?? 0) + 1;
    try {
      this.#backend.insertEvent({ id: `lev_${randomUUID()}`, mandateId, versionId: input.versionId, kind: "confirmed", revision, createdAt: this.#now().toISOString(), confirmed: confirmed.mandate });
    } catch {
      return { ok: false, code: "write_failed", message: "The confirmation could not be saved. The mandate is still unconfirmed." };
    }
    // Live for the first time: it gets the code callers give on the shared phone line.
    this.ensureListingCode(mandateId);
    return { ok: true, value: { detail: this.get(mandateId)!, revision, mandate: confirmed.mandate } };
  }

  /**
   * Saves an already-confirmed mandate (for example a prepared case file) as revision 1 of a
   * library mandate with a fixed ID. Idempotent: if that ID exists, nothing changes. The confirmed
   * content is stored exactly as given; nothing is re-mapped or inferred.
   */
  importConfirmed(input: { mandateId: string; title: string; input: LibraryInput; mandate: ConfirmedMandate }): LibraryDetail {
    const existing = this.get(input.mandateId);
    if (existing) {
      const refreshed = this.#refreshImport(existing, input);
      // Saved before listing codes existed: it gets one now.
      if (!refreshed.listingCode && this.ensureListingCode(input.mandateId)) return this.get(input.mandateId)!;
      return refreshed;
    }
    const at = this.#now().toISOString();
    const draft = { ...structuredClone(input.mandate), approval: { status: "unapproved" as const } } as unknown as MandateDraft;
    const row: VersionRow = { ...version(input.mandateId, 1, at, "text", input.input, [], null, draft), imported: true };
    this.#backend.transaction(() => {
      this.#backend.insertMandate({ id: input.mandateId, caseId: input.mandate.caseId, title: input.title, createdAt: at });
      this.#backend.insertVersion(row);
      this.#backend.insertEvent({ id: `lev_${randomUUID()}`, mandateId: input.mandateId, versionId: row.id, kind: "confirmed", revision: 1, createdAt: at, confirmed: input.mandate });
    });
    this.ensureListingCode(input.mandateId);
    return this.get(input.mandateId)!;
  }

  discard(mandateId: string, versionId: string): LibraryResult<LibraryDetail> {
    const detail = this.get(mandateId);
    if (!detail?.latest || detail.latest.versionId !== versionId || detail.latest.status !== "draft") return { ok: false, code: "stale_draft", message: "Only the latest open draft can be discarded." };
    this.#backend.insertEvent({ id: `lev_${randomUUID()}`, mandateId, versionId, kind: "discarded", revision: null, createdAt: this.#now().toISOString(), confirmed: null });
    return { ok: true, value: this.get(mandateId)! };
  }

  async #map(caseId: string, input: LibraryInput): Promise<LibraryResult<MandateDraft>> {
    const { deal, principalSide: side } = input;
    if (deal && side && deal.exceptions.length === 0) {
      const checked = validateDraft(draftFromSheet(deal, { caseId, principalRole: input.principalRole, counterpartyRole: input.counterpartyRole, principalName: input.principalName ?? null, subject: input.subject ?? null, side, publicText: input.publicText, privateText: input.privateText }));
      return checked.ok ? { ok: true, value: withPrincipalSide(checked.draft, side) } : { ok: false, code: "invalid_draft", message: "The details could not be turned into a draft.", errors: checked.errors };
    }
    const principal = { id: "principal", role: input.principalRole, name: input.principalName || null, isPrincipal: true };
    const counterparty = { id: "counterparty", role: input.counterpartyRole, name: null, isPrincipal: false };
    const sources = [
      { id: "public-facts", authorPartyId: principal.id, disclosure: "public" as const, format: "unspecified" as const, label: "Public facts", text: input.publicText },
      ...(input.privateText ? [{ id: "private-instructions", authorPartyId: principal.id, disclosure: "private" as const, format: "unspecified" as const, label: "Private instructions", text: input.privateText }] : []),
    ];
    const mapped = await mapToDraft({ caseId, parties: [principal, counterparty], sources }, { llm: this.#mappingLlm });
    if (!mapped.ok) return { ok: false, code: mapped.error.code, message: mappingMessage(mapped.error) };
    if (deal && side) {
      const checked = validateDraft({ ...withSheetPrice(withoutEchoedPrice(mapped.draft), deal, side), subject: input.subject || null });
      return checked.ok ? { ok: true, value: withPrincipalSide(checked.draft, side) } : { ok: false, code: "invalid_draft", message: "The details could not be turned into a draft.", errors: checked.errors };
    }
    return { ok: true, value: { ...withPrincipalSide(withoutEchoedPrice(mapped.draft), input.principalSide ?? null), subject: input.subject || null } };
  }
}

/**
 * Whether the principal receives or pays: as stated on the mandate, else read from the principal's own
 * unconditional limit on an amount (a minimum receives, a maximum pays). Null when neither says.
 */
export function principalSideOf(m: Pick<MandateDraft, "parties" | "limits"> & { principalSide?: PrincipalSide | null } | null): PrincipalSide | null {
  if (!m) return null;
  if (m.principalSide) return m.principalSide;
  const principal = m.parties.find((p) => p.isPrincipal);
  const own = m.limits.filter((l) => l.partyId === principal?.id && l.conditionIds.length === 0 && (l.kind === "minimum" || l.kind === "maximum"));
  // The price says which side: a limit on money first. A minimum warranty or quantity says nothing
  // about who pays, so another amount counts only when no money limit is set.
  const limit = own.find((l) => l.value?.type === "money") ?? own.find((l) => l.value?.type === "quantity");
  return limit ? (limit.kind === "minimum" ? "receives" : "pays") : null;
}

/**
 * Puts the principal's side on a mapped draft. A limit that points the other way (a minimum for a
 * principal who pays, a maximum for one who receives) is a conflict to resolve before confirming.
 */
export function withPrincipalSide(draft: MandateDraft, side: PrincipalSide | null): MandateDraft {
  if (!side) return { ...draft, principalSide: null };
  const principal = draft.parties.find((p) => p.isPrincipal);
  const wrong = side === "pays" ? "minimum" : "maximum";
  // Only the price can point the other way. A principal who pays may want at least a 3-year warranty,
  // one who is paid at most a week to deliver: limits on other amounts count only with no money term.
  const hasPrice = draft.terms.some((t) => t.valueType === "money");
  const contradicting = draft.limits.filter((l) => l.partyId === principal?.id && l.kind === wrong && (l.value?.type === "money" || (!hasPrice && l.value?.type === "quantity")));
  // An opening past their own limit cannot be negotiated, and it is what a wrong side looks like once the
  // limit has been worded to fit it ("lowest" turned into "highest"): the side is what to ask about.
  const past = draft.limits.find((l) => l.partyId === principal?.id && l.kind !== wrong && (l.kind === "minimum" || l.kind === "maximum") && l.conditionIds.length === 0 && draft.positions.some((p) =>
    p.partyId === principal?.id && p.termId === l.termId && p.disclosure === "public" && p.conditionIds.length === 0 && p.value?.type === "money" && l.value?.type === "money" && typeof p.value.amount === "number" && typeof l.value.amount === "number"
    && (side === "pays" ? p.value.amount > l.value.amount : p.value.amount < l.value.amount)));
  if (contradicting.length === 0 && past) {
    const message = side === "pays"
      ? "The opening price is higher than the most you would pay. Are you paying, or being paid? If you are being paid, the smaller amount is the lowest you would accept."
      : "The asking price is lower than the least you would accept. Are you paying, or being paid? If you are paying, the bigger amount is the most you would pay.";
    return { ...draft, principalSide: side, issues: [{ id: "issue_principal_side", kind: "conflict" as const, message, relatedIds: [past.id], sourceRefs: past.sourceRefs.slice(0, 20) }, ...draft.issues] };
  }
  const issues = contradicting.length === 0 ? draft.issues : [
    ...draft.issues,
    {
      id: "issue_principal_side",
      kind: "conflict" as const,
      message: side === "pays"
        ? `This says you are paying, but the instructions set a lowest amount you would accept, which only makes sense when you are being paid. Say which it is: are you paying, or being paid?`
        : `This says you are being paid, but the instructions set a highest amount you would pay, which only makes sense when you are paying. Say which it is: are you paying, or being paid?`,
      relatedIds: contradicting.map((l) => l.id),
      sourceRefs: contradicting.flatMap((l) => l.sourceRefs).slice(0, 20),
    },
  ];
  return { ...draft, principalSide: side, issues };
}

const ECHOED_PRICE = /\b(?:asking|asked|quoted?|listed|listing|current|existing|original|previous)\b/i;

/**
 * "They are asking <amount>" is what is known about the other side's price, not another thing to agree on.
 * Mapped as a term of its own beside the price, it would be read back as part of the deal. It goes, and the
 * figure stays as a fact, unless the principal set something on it themselves.
 */
export function withoutEchoedPrice(draft: MandateDraft): MandateDraft {
  const principal = draft.parties.find((p) => p.isPrincipal)?.id;
  const own = new Set([
    ...[...draft.positions, ...draft.limits, ...draft.targets, ...draft.preferences].filter((r) => r.partyId === principal).map((r) => r.termId),
    ...draft.permissions.flatMap((p) => p.termIds),
    ...draft.conditions.map((c) => c.termId),
  ]);
  const money = draft.terms.filter((t) => t.valueType === "money");
  const echoed = new Set(money.filter((t) => ECHOED_PRICE.test(t.name) && !own.has(t.id)).map((t) => t.id));
  // The only price there is stays, whatever it is called: it is what they will quote.
  if (echoed.size === 0 || echoed.size === money.length) return draft;
  const kept = <T extends { termId: string }>(records: T[]) => records.filter((r) => !echoed.has(r.termId));
  return {
    ...draft,
    terms: draft.terms.filter((t) => !echoed.has(t.id)),
    facts: draft.facts.map((f) => (f.termId && echoed.has(f.termId) ? { ...f, termId: null } : f)),
    goals: draft.goals.map((g) => ({ ...g, termIds: g.termIds.filter((id) => !echoed.has(id)) })),
    positions: kept(draft.positions),
    limits: kept(draft.limits),
    targets: kept(draft.targets),
    preferences: kept(draft.preferences),
    issues: draft.issues.map((i) => ({ ...i, relatedIds: i.relatedIds.filter((id) => !echoed.has(id)) })),
  };
}

/** What must be fixed (not just acknowledged) before a draft can be confirmed. */
export function blockers(draft: MandateDraft): string[] {
  const out: string[] = [];
  for (const i of draft.issues) if (i.kind === "conflict") out.push(`Resolve the conflict first: ${i.message}`);
  for (const u of readiness(draft).unresolved) if (!out.some((x) => x.includes(u.reason))) out.push(`Clarify ${u.name}: ${u.reason}`);
  const opening = missingOpening(draft);
  if (opening) out.push(opening);
  return out;
}

/** The intake agent writes this sentence when the principal wants the other side to name a price first. */
const ASKS_THEIR_PRICE = /\bask them for their price\b/i;

/**
 * How far the principal will go is known, but not where Kritva starts. Without an opening amount the other
 * side may hear, there is nothing to put to them: the limit is private and can never be the first figure.
 */
function missingOpening(draft: MandateDraft): string | null {
  const side = principalSideOf(draft);
  const principal = draft.parties.find((p) => p.isPrincipal);
  const kind = side === "pays" ? "maximum" : "minimum";
  const limited = draft.limits.find((l) => l.partyId === principal?.id && l.kind === kind && l.value?.type === "money" && l.conditionIds.length === 0);
  if (!side || !limited) return null;
  const opened = draft.positions.some((p) => p.partyId === principal?.id && p.value?.type === "money" && p.disclosure === "public" && p.conditionIds.length === 0);
  if (opened) return null;
  // They chose to hear the other side's price first: Kritva asks for it and brings it back to them.
  if (draft.sources.some((s) => s.disclosure === "private" && ASKS_THEIR_PRICE.test(s.text))) return null;
  return side === "pays"
    ? "Clarify the opening price: there is a highest price but no opening one. What price should Kritva offer first? The other side will hear it."
    : "Clarify the opening price: there is a lowest price but no asking one. What price should Kritva ask for? The other side will hear it.";
}

function mappingMessage(error: MappingError): string {
  return error.code === "invalid_request" ? "Some of the input is missing or too long." : "The instructions could not be turned into a draft. Your text is unchanged; try again or simplify it.";
}

function clean(input: LibraryInput): LibraryResult<LibraryInput> {
  const value = {
    principalSide: input.principalSide === "receives" || input.principalSide === "pays" ? input.principalSide : null,
    title: (input.title ?? "").trim().slice(0, 120),
    principalRole: (input.principalRole ?? "").trim().slice(0, 60),
    counterpartyRole: (input.counterpartyRole ?? "").trim().slice(0, 60),
    publicText: (input.publicText ?? "").trim(),
    privateText: (input.privateText ?? "").trim(),
    subject: (input.subject ?? "").trim().slice(0, 200) || null,
    principalName: (input.principalName ?? "").trim().slice(0, 80) || null,
    ...(input.deal ? { deal: input.deal } : {}),
  };
  if (!value.title) return { ok: false, code: "invalid_input", message: "Give the mandate a short name." };
  if (!value.principalRole || !value.counterpartyRole) return { ok: false, code: "invalid_input", message: "Say who you are and who you are negotiating with." };
  if (!value.publicText) return { ok: false, code: "invalid_input", message: "Describe what is being negotiated (the public facts)." };
  if (value.publicText.length > 10_000 || value.privateText.length > 10_000) return { ok: false, code: "invalid_input", message: "Each text can be up to 10,000 characters." };
  return { ok: true, value };
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
}

function hashDraft(draft: MandateDraft): string {
  return createHash("sha256").update(JSON.stringify(draft)).digest("hex");
}

function version(mandateId: string, seq: number, at: string, origin: VersionRow["origin"], input: LibraryInput, corrections: Correction[], basedOn: string | null, draft: MandateDraft): VersionRow {
  return { id: `mver_${randomUUID()}`, mandateId, seq, createdAt: at, origin, input, corrections, basedOnVersionId: basedOn, draft, draftHash: hashDraft(draft) };
}

type ValuedCollection = "positions" | "limits" | "targets" | "preferences" | "conditions";
const VALUED: ValuedCollection[] = ["positions", "limits", "targets", "preferences", "conditions"];
const REMOVABLE = ["positions", "limits", "targets", "preferences", "conditions", "goals", "facts", "alternatives", "permissions"] as const;

function applyCorrections(source: MandateDraft, corrections: Correction[], seq: number): LibraryResult<MandateDraft> {
  const draft = structuredClone(source);
  const principal = draft.parties.find((p) => p.isPrincipal)!;
  const touched = new Set<string>();
  let n = 0;
  for (const c of corrections) {
    if ("remove" in c) {
      let found = false;
      for (const key of REMOVABLE) {
        const list = draft[key] as Array<{ id: string }>;
        const i = list.findIndex((r) => r.id === c.recordId);
        if (i >= 0) {
          list.splice(i, 1);
          found = true;
        }
      }
      if (!found) return { ok: false, code: "invalid_corrections", message: "A correction refers to an item that is not in the draft." };
      touched.add(c.recordId);
      continue;
    }
    if ("mode" in c) {
      const p = draft.permissions.find((x) => x.id === c.recordId);
      if (!p || !PermissionMode.safeParse(c.mode).success) return { ok: false, code: "invalid_corrections", message: "A permission correction is not valid." };
      n += 1;
      const text = `${p.description ?? p.action.replace(/_/g, " ")}: ${MODE_TEXT[c.mode]}`;
      const sourceId = `correction-${seq}-${n}`;
      draft.sources.push({ id: sourceId, authorPartyId: principal.id, disclosure: "private", format: "prose", label: "Correction by the principal", text });
      p.mode = c.mode;
      p.status = "stated";
      p.sourceRefs = [{ sourceId, quote: text }];
      touched.add(c.recordId);
      continue;
    }
    let record: { id: string; termId: string | null; value: Value | null; sourceRefs: Array<{ sourceId: string; quote: string }>; disclosure: "public" | "private"; status: string } | undefined;
    for (const key of VALUED) {
      record = (draft[key] as unknown as Array<NonNullable<typeof record>>).find((r) => r.id === c.recordId);
      if (record) break;
    }
    if (!record || !record.termId) return { ok: false, code: "invalid_corrections", message: "Only values tied to a term can be edited directly. Edit the text instead." };
    const term = draft.terms.find((t) => t.id === record!.termId);
    if (!term) return { ok: false, code: "invalid_corrections", message: "A correction refers to an unknown term." };
    const parsed = parseValue(c.value, term.valueType, term.currency, term.unit);
    if (!parsed) return { ok: false, code: "invalid_corrections", message: `“${c.value}” is not a valid ${term.valueType.replace("_", " ")} for ${term.name}.` };
    n += 1;
    const text = `${term.name}: ${c.value.trim()}`;
    const sourceId = `correction-${seq}-${n}`;
    draft.sources.push({ id: sourceId, authorPartyId: principal.id, disclosure: record.disclosure, format: "prose", label: "Correction by the principal", text });
    record.value = parsed;
    record.status = "stated";
    record.sourceRefs = [{ sourceId, quote: text }];
    touched.add(c.recordId);
  }
  // A conflict the principal has acted on is theirs to have resolved; the validator re-checks it.
  draft.issues = draft.issues.filter((i) => !(i.kind === "conflict" || i.kind === "ambiguous" || i.kind === "missing") || !i.relatedIds.some((id) => touched.has(id)));
  // Issues pointing only at removed records no longer apply.
  const ids = new Set(REMOVABLE.flatMap((k) => (draft[k] as Array<{ id: string }>).map((r) => r.id)));
  draft.issues = draft.issues.map((i) => ({ ...i, relatedIds: i.relatedIds.filter((id) => ids.has(id) || draft.terms.some((t) => t.id === id) || draft.sources.some((s) => s.id === id)) }));
  return { ok: true, value: draft };
}

const MODE_TEXT: Record<Mode, string> = {
  autonomous: "allowed without asking",
  requires_approval: "ask me first",
  prohibited: "not allowed",
};

function parseValue(text: string, type: string, currency: string | null, unit: string | null): Value | null {
  const t = text.trim();
  if (!t) return null;
  const number = Number(t.replace(/[^\d.]/g, ""));
  switch (type) {
    case "money":
      return Number.isFinite(number) && /\d/.test(t) ? { type: "money", amount: number, currency } : null;
    case "quantity":
      return Number.isFinite(number) && /\d/.test(t) ? { type: "quantity", amount: number, unit } : null;
    case "boolean":
      if (/^(yes|true|included|y)$/i.test(t)) return { type: "boolean", value: true };
      if (/^(no|false|not included|n)$/i.test(t)) return { type: "boolean", value: false };
      return null;
    case "date_text":
      return { type: "date_text", value: t.slice(0, 200) };
    default:
      return { type: "text", value: t.slice(0, 500) };
  }
}

function cleanEntry(input: { name: string; phone?: string | null; note?: string | null }): Omit<CounterpartyEntry, "id" | "addedAt"> | null {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 100) return null;
  const digits = typeof input.phone === "string" ? input.phone.replace(/[^\d+]/g, "") : "";
  const phone = /^\+?\d{6,15}$/.test(digits) ? digits : null;
  const note = typeof input.note === "string" && input.note.trim() ? input.note.trim().slice(0, 500) : null;
  return { name, phone, note };
}

// ---------------------------------------------------------------- SQLite (local development)

const SCHEMA = `
CREATE TABLE IF NOT EXISTS library_mandates (id TEXT PRIMARY KEY, case_id TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS library_versions (
  id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL REFERENCES library_mandates(id), seq INTEGER NOT NULL,
  created_at TEXT NOT NULL, body TEXT NOT NULL, UNIQUE (mandate_id, seq)
);
CREATE TABLE IF NOT EXISTS library_events (
  id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL REFERENCES library_mandates(id), version_id TEXT NOT NULL REFERENCES library_versions(id),
  kind TEXT NOT NULL CHECK (kind IN ('confirmed', 'discarded')), revision INTEGER, created_at TEXT NOT NULL, body TEXT NOT NULL,
  UNIQUE (mandate_id, revision), UNIQUE (version_id, kind)
);
CREATE TABLE IF NOT EXISTS library_lifecycle (
  id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL REFERENCES library_mandates(id),
  kind TEXT NOT NULL CHECK (kind IN ('paused', 'resumed', 'closed', 'reopened', 'deleted')), created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS library_counterparties (
  id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL REFERENCES library_mandates(id), entry_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('added', 'updated', 'removed')), created_at TEXT NOT NULL, body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS library_listing_codes (
  id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL REFERENCES library_mandates(id), code TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('assigned', 'released')), created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS library_listing_codes_mandate ON library_listing_codes (mandate_id);
CREATE TRIGGER IF NOT EXISTS library_listing_codes_no_update BEFORE UPDATE ON library_listing_codes BEGIN SELECT RAISE(ABORT, 'listing code events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS library_counterparties_no_update BEFORE UPDATE ON library_counterparties BEGIN SELECT RAISE(ABORT, 'counterparty events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS library_lifecycle_no_update BEFORE UPDATE ON library_lifecycle BEGIN SELECT RAISE(ABORT, 'lifecycle events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS library_versions_no_update BEFORE UPDATE ON library_versions BEGIN SELECT RAISE(ABORT, 'versions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS library_events_no_update BEFORE UPDATE ON library_events BEGIN SELECT RAISE(ABORT, 'library events are append-only'); END;
`;

export class SqliteLibraryBackend implements LibraryBackend {
  readonly #db: SqlDatabase;

  constructor(source: SqlSource) {
    this.#db = openSql(source);
    this.#db.exec(SCHEMA);
  }

  transaction<T>(fn: () => T): T {
    return this.#db.transaction(fn);
  }

  insertMandate(row: MandateRow): void {
    this.#db.prepare("INSERT INTO library_mandates (id, case_id, title, created_at) VALUES (?, ?, ?, ?)").run(row.id, row.caseId, row.title, row.createdAt);
  }
  listMandates(): MandateRow[] {
    return (this.#db.prepare("SELECT * FROM library_mandates ORDER BY created_at, id").all() as Array<Record<string, string>>).map((r) => ({ id: r.id!, caseId: r.case_id!, title: r.title!, createdAt: r.created_at! }));
  }
  getMandate(id: string): MandateRow | null {
    const r = this.#db.prepare("SELECT * FROM library_mandates WHERE id = ?").get(id) as Record<string, string> | undefined;
    return r ? { id: r.id!, caseId: r.case_id!, title: r.title!, createdAt: r.created_at! } : null;
  }
  insertVersion(row: VersionRow): void {
    this.#db.prepare("INSERT INTO library_versions (id, mandate_id, seq, created_at, body) VALUES (?, ?, ?, ?, ?)").run(row.id, row.mandateId, row.seq, row.createdAt, JSON.stringify(row));
  }
  listVersions(mandateId: string): VersionRow[] {
    return (this.#db.prepare("SELECT body FROM library_versions WHERE mandate_id = ? ORDER BY seq").all(mandateId) as Array<{ body: string }>).map((r) => JSON.parse(r.body) as VersionRow);
  }
  insertEvent(row: LibraryEventRow): void {
    this.#db.prepare("INSERT INTO library_events (id, mandate_id, version_id, kind, revision, created_at, body) VALUES (?, ?, ?, ?, ?, ?, ?)").run(row.id, row.mandateId, row.versionId, row.kind, row.revision, row.createdAt, JSON.stringify(row));
  }
  insertListingCode(row: ListingCodeRow): void {
    this.#db.prepare("INSERT INTO library_listing_codes (id, mandate_id, code, kind, created_at) VALUES (?, ?, ?, ?, ?)").run(row.id, row.mandateId, row.code, row.kind, row.createdAt);
  }
  listListingCodes(mandateId?: string): ListingCodeRow[] {
    const rows = (mandateId === undefined ? this.#db.prepare("SELECT * FROM library_listing_codes ORDER BY rowid").all() : this.#db.prepare("SELECT * FROM library_listing_codes WHERE mandate_id = ? ORDER BY rowid").all(mandateId)) as Array<Record<string, string>>;
    return rows.map((r) => ({ id: r.id!, mandateId: r.mandate_id!, code: r.code!, kind: r.kind as ListingCodeRow["kind"], createdAt: r.created_at! }));
  }
  insertCounterpartyEvent(row: CounterpartyEventRow): void {
    this.#db.prepare("INSERT INTO library_counterparties (id, mandate_id, entry_id, kind, created_at, body) VALUES (?, ?, ?, ?, ?, ?)").run(row.id, row.mandateId, row.entryId, row.kind, row.createdAt, JSON.stringify(row));
  }
  listCounterpartyEvents(mandateId: string): CounterpartyEventRow[] {
    return (this.#db.prepare("SELECT body FROM library_counterparties WHERE mandate_id = ? ORDER BY rowid").all(mandateId) as Array<{ body: string }>).map((r) => JSON.parse(r.body) as CounterpartyEventRow);
  }
  insertLifecycle(row: LifecycleRow): void {
    this.#db.prepare("INSERT INTO library_lifecycle (id, mandate_id, kind, created_at) VALUES (?, ?, ?, ?)").run(row.id, row.mandateId, row.kind, row.createdAt);
  }
  listLifecycle(mandateId: string): LifecycleRow[] {
    return (this.#db.prepare("SELECT * FROM library_lifecycle WHERE mandate_id = ? ORDER BY created_at, rowid").all(mandateId) as Array<Record<string, string>>).map((r) => ({ id: r.id!, mandateId: r.mandate_id!, kind: r.kind as LifecycleAction, createdAt: r.created_at! }));
  }
  listEvents(mandateId: string): LibraryEventRow[] {
    return (this.#db.prepare("SELECT body FROM library_events WHERE mandate_id = ? ORDER BY created_at, id").all(mandateId) as Array<{ body: string }>).map((r) => JSON.parse(r.body) as LibraryEventRow);
  }
  close(): void {
    this.#db.close();
  }
}
