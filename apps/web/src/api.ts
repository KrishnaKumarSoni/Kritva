/** Typed client for the slice API. Buyer and operator calls go to separate routes. */

export interface TermView {
  termId: string;
  name: string;
  value: string;
}

export type OutcomeKind = "in_progress" | "pending_approval" | "agreement" | "no_agreement";

export interface BuyerMessage {
  id: string;
  seq: number;
  from: "buyer" | "agent";
  text: string;
  at: string;
  channel: "text" | "voice" | null;
}

export interface NoAgreementSummary {
  lastPrincipalOffer: string[];
  lastCounterpartyOffer: string[];
  differences: string[];
}

export interface BuyerOutcome {
  kind: OutcomeKind;
  subject: string | null;
  terms: TermView[] | null;
  /** What still has to happen after an agreement. Pending, never fulfilled here. */
  obligations: string[];
  noAgreement: (NoAgreementSummary & { endedBy: string | null }) | null;
}

/** The parties' roles in the mandate's own words, so no screen assumes a case. */
export interface Roles {
  principal: string;
  counterparty: string;
}

export interface BuyerView {
  listing: { terms: TermView[]; facts: string[] };
  roles: Roles;
  messages: BuyerMessage[];
  paused: boolean;
  outcome: BuyerOutcome;
}

export interface OfferView {
  offerId: string;
  party: "principal" | "counterparty";
  kind: string;
  version: number;
  status: string;
  statusLabel: string;
  blocked: boolean;
  approval: "none" | "requested" | "approved" | "rejected";
  terms: string[];
  conditions: string[];
  mandateRevision: number;
  at: string;
}

export interface DecisionView {
  id: string;
  at: string;
  action: string | null;
  actionLabel: string | null;
  reason: string;
  assessment: { verdict: string; drivers: string[] } | null;
  mandateRevision: number | null;
  guidance: string | null;
}

export interface CommitmentsView {
  guidance: string;
  outcome: "negotiating" | "paused" | "pending_approval" | "agreement" | "no_agreement";
  stopped: { by: string | null; reason: string; unresolved: string[] } | null;
  currentCounterpartyOffer: OfferView | null;
  currentPrincipalOffer: OfferView | null;
  offers: OfferView[];
  agreement: { terms: string[]; approved: boolean; alsoAgreed?: string[]; obligations: string[] } | null;
  noAgreement: NoAgreementSummary | null;
  decisions: DecisionView[];
}

export interface RecordEvent {
  id: string;
  seq: number;
  at: string;
  type: string;
  actor: "principal" | "counterparty" | "agent" | "system";
  channel: "text" | "voice" | null;
  visibility: "public" | "private";
  title: string;
  summary: string;
  payload: unknown;
}

export interface OperatorState {
  status: string;
  subject: string | null;
  mandateRevision: number;
  outcome: { kind: OutcomeKind; terms: TermView[] | null };
  pendingApproval: {
    requestId: string;
    offerId: string;
    mandateRevision: number;
    purpose: "acceptance" | "exception";
    requestedAction: string;
    breachedRules: string[];
    /** What they also asked for: approving says yes to these too. Absent on older servers. */
    openRequests?: string[];
    terms: TermView[] | null;
    /** The same terms as typed values, for a counter. Absent on older servers. */
    editable?: EditableTerm[];
  } | null;
  /** How long the offer stands, how to reach the other party, and where the follow-up is. Absent on older servers. */
  followUp?: FollowUpView;
  /** What Kritva told them it would check with the principal. Absent on older servers. */
  waitingForAnswer?: string[] | null;
  recordings?: Array<{ id: string; source: "browser" | "twilio" | "vobiz"; durationMs: number | null; recordedAt: string }>;
  /** The last reply was cut off mid-speech and the buyer hasn't spoken since. */
  voiceInterrupted?: boolean;
  paused: boolean;
  negotiable: {
    name: string;
    opening: string | null;
    limit: string | null;
    limitKind: "minimum" | "maximum";
    currentAsk: string | null;
    canConcede: boolean;
  } | null;
  acceptRequiresApproval: boolean;
  counterpartyOffers: Array<string | null>;
}

export type Decision = "approved" | "countered" | "declined";

/** A typed term value, as the server stores it. */
export type TermValue =
  | { type: "money"; amount: number; currency: string | null }
  | { type: "quantity"; amount: number; unit: string | null }
  | { type: "boolean"; value: boolean }
  | { type: "text"; value: string }
  | { type: "date_text"; value: string };

export interface EditableTerm {
  termId: string;
  name: string;
  value: TermValue;
  negotiated: boolean;
}

export interface FollowUpView {
  validUntil: string | null;
  validity: string | null;
  contact: "chat" | "call" | "whatsapp" | null;
  /** Masked: 91******3210. */
  phone: string | null;
  bestTime: string | null;
  keepContact: boolean | null;
  /** "voice" while a call is connected. */
  channel: "voice" | null;
  /** The earlier terms, when a change of terms made the earlier request void. */
  supersededTerms: TermView[] | null;
  decision: { decision: Decision; at: string; message: string | null } | null;
  status: "following_up" | "calling" | "retrying" | "waiting_for_yes" | "agreed" | "declined" | "lapsed" | "ended" | null;
  attempts: Array<{ attempt: number; outcome: string; channel: string; at: string }>;
}

export interface DealSpaceView {
  terms: Array<{
    termId: string;
    name: string;
    kind: string;
    kindLabel: string;
    value: string | null;
    valueIsPrivate: boolean;
    rules: Array<{ id: string; text: string; private: boolean; conditional: boolean }>;
    inconsistent: boolean;
    openIssues: number;
  }>;
  facts: Array<{ id: string; statement: string; private: boolean }>;
  requested: Array<{ id: string; name: string; value: string | null }>;
  lastBuyerCheck: { result: "fits" | "conflicts" | "needs_clarification"; terms: string[]; findings: Array<{ term: string; status: string; detail: string }> } | null;
}

export interface PrincipalView {
  revision: number;
  goals: Array<{ id: string; kind: string; text: string; priority: number | null; terms: string[]; private: boolean }>;
  targets: Array<{ id: string; text: string; private: boolean }>;
  preferences: Array<{ id: string; text: string; private: boolean }>;
  alternatives: Array<{ id: string; text: string; value: string | null; private: boolean }>;
  limits: Array<{ id: string; text: string; conditional: boolean; exception: string }>;
  permissions: Array<{ action: string; mode: string }>;
  unresolved: Array<{ term: string; reason: string }>;
  issues: Array<{ id: string; kind: string; message: string }>;
}

export interface DraftSummary {
  draftId: string;
  status: "open" | "confirmed" | "rejected" | "stale";
  basedOnRevision: number;
  instructions: string;
  createdAt: string;
  rules: string[];
  readiness: { accept: string; unresolved: Array<{ termId: string; name: string; reason: string }> };
  issues: Array<{ id: string; kind: string; message: string }>;
}

export interface CounterpartyView {
  items: Array<{ id: string; kind: string; quote: string; summary: string; term: string | null; value: string | null; condition: string | null; basis: "stated" | "inferred" }>;
  estimates: Array<{ package: string; highestOffer: string | null; statedBudget: string | null; finalStatements: string[]; maximum: { status: string; text: string } }>;
  contradictions: string[];
  questions: Array<{ id: string; kind: string; text: string; purpose: string; status: string }>;
  failedMessages: number;
}

/** Private numbers for the console (seller side only). Amounts are raw values on the negotiable term. */
export interface Insights {
  locale: string;
  term: { termId: string; name: string; direction: "up" | "down"; currency: string | null; unit: string | null };
  opening: number;
  currentAsk: number | null;
  limit: number | null;
  target: number | null;
  counterparty: {
    latestOffer: number | null;
    bestOffer: number | null;
    statedCeiling: number | null;
    estimate: { status: "unknown" | "working_estimate" | "contradicted"; atLeast: number | null; atMost: number | null };
  };
  zone: { status: "overlap" | "no_overlap" | "unknown"; from: number | null; to: number | null };
  gap: number | null;
  strategy: {
    guidanceId: string;
    countersMade: number;
    maxCounteroffers: number | null;
    nextStepCap: number | null;
    splitAvailable: boolean;
    allowance: { earned: number; used: number; remaining: number } | null;
  };
}

export interface OperatorView {
  session: { id: string; caseId: string; createdAt: string; previousSessionId: string | null };
  roles: Roles;
  insights: Insights | null;
  mandateId: string | null;
  state: OperatorState;
  dealSpace: DealSpaceView;
  principal: PrincipalView;
  counterparty: CounterpartyView;
  commitments: CommitmentsView;
  drafts: DraftSummary[];
  events: RecordEvent[];
}

export interface LibraryInput {
  title: string;
  principalRole: string;
  counterpartyRole: string;
  publicText: string;
  privateText: string;
  principalSide?: PrincipalSide | null;
}

export type MandateState = "draft" | "live" | "paused" | "closed";

/** Whether the principal receives the negotiated amount (selling) or pays it (buying). */
export type PrincipalSide = "receives" | "pays";

export interface LibrarySummary {
  mandateId: string;
  title: string;
  caseId: string;
  activeRevision: number | null;
  hasOpenDraft: boolean;
  state: MandateState;
  updatedAt: string;
  principalSide: PrincipalSide | null;
  /** The four digits callers give on the shared phone line to reach this mandate; null until it is first live. */
  listingCode: string | null;
}

/** The shared phone line, as the seller sees it next to a listing code. */
export interface PhoneLine {
  /** The line's number as +digits, or null when only a "*" route is set. */
  number: string | null;
  /** Whether calls reach the front desk that asks for listing codes. */
  listingCodes: boolean;
}

export type LifecycleStep = "pause" | "resume" | "close" | "reopen";

export interface IntakeDraftSummary {
  id: string;
  title: string;
  updatedAt: string;
  progress: number;
}

export type IntakeCard =
  | { kind: "ready"; versionId: string; draftHash: string; notes: string[]; mode: "new" | "update"; actionable: boolean; review: MandateReview | null }
  | { kind: "live"; revision: number };

export interface IntakeMessageView {
  id: string;
  role: "user" | "assistant";
  text: string;
  images: string[];
  at: string;
  card: IntakeCard | null;
}

export interface IntakeView {
  id: string;
  mandateId: string | null;
  title: string;
  state: MandateState | "new";
  messages: IntakeMessageView[];
  checklist: Array<{ id: string; label: string; required: boolean; status: "known" | "assumed" | "missing" }>;
  progress: number;
  next: "prepare" | null;
  mandate: LibraryDetailView | null;
  appliedToSessions?: string[];
  /** Who Kritva will contact: the mandate's list, or the people named in the chat before it was saved. */
  counterparties?: Array<{ name: string; hasPhone: boolean }>;
}

/** One negotiation in the principal's log (GET /api/operator/negotiations). */
export interface NegotiationLogRow {
  sessionId: string;
  startedAt: string;
  lastAt: string;
  mandate: { id: string | null; title: string };
  counterparty: string | null;
  origin: "test" | "link" | "listing" | "phone_in" | "phone_out";
  channels: Array<"chat" | "voice" | "phone">;
  calls: { count: number; seconds: number };
  messages: number;
  status: "active" | "paused" | "awaiting_approval" | "agreed" | "no_agreement" | "ended";
  /** They asked something only the principal can answer. */
  waitingForAnswer?: boolean;
  live: boolean;
}

export interface LibraryExample extends LibraryInput {
  id: string;
}

export interface ReviewItem {
  recordId: string;
  label: string;
  text: string;
  private: boolean;
  edit: "value" | "mode" | null;
  currentValue: string | null;
  currentMode: string | null;
  removable: boolean;
  inferred: boolean;
  source: string | null;
}

export interface MandateReview {
  parties: { you: string; other: string };
  side: PrincipalSide | null;
  sources: Array<{ id: string; label: string; private: boolean }>;
  sections: Array<{ id: string; title: string; empty: string; items: ReviewItem[] }>;
  issues: Array<{ id: string; kind: string; message: string; blocking: boolean }>;
}

export interface LibraryDetailView {
  mandateId: string;
  title: string;
  caseId: string;
  state: MandateState;
  listingCode: string | null;
  input: LibraryInput;
  versions: Array<{ versionId: string; seq: number; origin: "text" | "correction"; status: "draft" | "confirmed" | "superseded" | "discarded"; revision: number | null; createdAt: string; draftHash: string }>;
  active: { revision: number; versionId: string; confirmedAt: string; review: MandateReview } | null;
  latest: { versionId: string; status: "draft" | "confirmed" | "superseded" | "discarded"; draftHash: string; review: MandateReview; blockers: string[]; accept: string } | null;
  appliedToSessions?: string[];
}

export type LibraryCorrection = { recordId: string; value: string } | { recordId: string; mode: string } | { recordId: string; remove: true };


export interface MandateOption {
  id: string;
  title: string;
  description: string | null;
  caseId: string;
}

export interface SessionRow {
  id: string;
  caseId: string;
  createdAt: string;
  previousSessionId: string | null;
}

/** Several counterparties on one deal: the board for a saved mandate (docs/Kritva_Multiple_Counterparties.md). */
export type BoardStatus = "not_started" | "talking" | "waiting_for_you" | "reserved" | "paused" | "agreed" | "closed_elsewhere" | "ended";

export interface BoardRowView {
  sessionId: string;
  name: string | null;
  via: "link" | "listing" | "phone" | "console";
  channel: "none" | "chat" | "browser_call" | "phone";
  live: boolean;
  status: BoardStatus;
  offer: { amount: string | null; changes: string[]; accepted: boolean; at: string } | null;
  gap: string | null;
  gapValue: number | null;
  score: number | null;
  flag: "outside_limits" | "unclear" | null;
  best: boolean;
  contact: "asked" | "asked_number" | "kept" | "declined" | null;
  /** What Kritva told them it would check with the principal. */
  waitingForAnswer?: string[] | null;
  lastActivityAt: string;
  link: string;
  /** The latest call Kritva placed to them; the number is masked. */
  call: { callId: string; to: string; state: "queued" | "dialling" | "ringing" | "answered" | "connected" | "ended"; outcome: null | "completed" | "no_answer" | "busy" | "failed" | "blocked" | "cancelled" } | null;
  approval: {
    requestId: string;
    offerId: string;
    mandateRevision: number;
    purpose: "acceptance" | "exception";
    terms: Array<{ name: string; value: string }>;
    termsChanged: boolean;
    /** What they also asked for: approving says yes to these too. */
    openRequests?: string[];
    heldBy: string | null;
  } | null;
}

export interface BoardView {
  mandateId: string;
  title: string;
  state: MandateState;
  max: number;
  /** Kritva can call counterparties' numbers on this server. */
  canCall: boolean;
  /** Who "call everyone" reaches next: each listed counterparty is reached once. */
  campaign: CampaignView;
  rows: BoardRowView[];
  waiting: Array<{ entryId: string; name: string }>;
  bestSessionId: string | null;
  reservation: { sessionId: string; name: string | null } | null;
  concluded: { sessionId: string; name: string | null } | null;
  counters: { negotiationsRun: number; timeMs: number; dealsOutsideLimits: number };
}

export interface CampaignView {
  /** Get a call (sessionId set when it continues a negotiation they had only a link to). */
  call: Array<{ entryId: string; name: string; sessionId: string | null }>;
  /** Get a private link: no number, or calling is off on this server. */
  link: Array<{ entryId: string; name: string }>;
  /** Have a number this server may not call yet, with why. */
  blocked: Array<{ entryId: string; name: string; code: string; message: string }>;
  /** Already reached once. */
  reached: number;
}

export interface CounterpartyEntryView {
  id: string;
  name: string;
  phone: string | null;
  note: string | null;
  addedAt: string;
  sessionId: string | null;
  open: boolean;
}

export interface CounterpartyListView {
  max: number;
  entries: CounterpartyEntryView[];
}

/** The admin page (apps/server/src/admin.ts). */
export interface AdminPerson {
  email: string;
  source: "settings" | "admin";
  grantedBy: string | null;
  grantedAt: number | null;
  admin: boolean;
  signIns: number;
  lastSignIn: number | null;
  lastSeen: number | null;
}
export interface AdminRequest {
  id: number;
  email: string;
  name: string | null;
  company: string | null;
  note: string | null;
  createdAt: number;
  status: "pending" | "granted" | "dismissed";
}
export interface AdminOverview {
  me: string | null;
  totals: { people: number; active7: number; signIns30: number; passkeySignIns30: number; waiting: number; negotiations30: number; visits30: number };
  days: Array<{ day: string; signIns: number; visits: number; negotiations: number }>;
  people: AdminPerson[];
  requests: AdminRequest[];
}

export const adminApi = {
  overview: () => call<AdminOverview>("GET", "/api/admin/overview"),
  give: (email: string, invite: boolean) => call<{ ok: true; email: string; already: boolean; invited: boolean }>("POST", "/api/admin/access", { email, invite }),
  revoke: (email: string) => call<{ ok: true }>("DELETE", `/api/admin/access/${encodeURIComponent(email)}`),
  dismiss: (id: number) => call<{ ok: true }>("POST", `/api/admin/requests/${id}/dismiss`),
};

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  const headers = new Headers();
  if (body !== undefined) headers.set("content-type", "application/json");
  // The console's requests carry the sign-in cookie (same origin); nothing else identifies the principal.
  // The server can be briefly unreachable (a restart while a turn is running). Retry a few times:
  // sends carry their client message ID, so a retried turn resumes instead of running twice.
  for (let attempt = 0; ; attempt += 1) {
    try {
      res = await fetch(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if ((res.status !== 502 && res.status !== 504) || attempt >= 3) break;
    } catch {
      if (attempt >= 3) throw new ApiError(0, "Unable to reach the Kritva server. Check that it is running, then try again.");
    }
    await new Promise((resolve) => setTimeout(resolve, 700 * 2 ** attempt));
  }
  const json = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
  if (!res.ok) throw new ApiError(res.status, json.message ?? `Request failed (${res.status}). Try again.`, typeof json.error === "string" ? json.error : null);
  return json as T;
}

export const api = {
  /** Signing in with an emailed link. */
  auth: {
    me: () => call<{ email: string | null; admin?: boolean }>("GET", "/api/auth/me"),
    requestLink: (email: string) => call<{ ok: true; message: string; via?: "console" | "cloudflare" }>("POST", "/api/auth/link", { email }),
    verify: (token: string) => call<{ ok: true; email: string }>("POST", "/api/auth/verify", { token }),
    passkey: (passkey: string) => call<{ ok: true; email: string }>("POST", "/api/auth/passkey", { passkey }),
    /** An email without access asks for it; the operator is told by email. */
    requestAccess: (request: { email: string; name?: string; company?: string; note?: string }) => call<{ ok: true; hasAccess: boolean; message: string }>("POST", "/api/auth/access", request),
    signOut: () => call<{ ok: true }>("POST", "/api/auth/signout"),
  },
  listSessions: () => call<SessionRow[]>("GET", "/api/operator/sessions"),
  negotiations: () => call<NegotiationLogRow[]>("GET", "/api/operator/negotiations"),
  listMandates: () => call<MandateOption[]>("GET", "/api/operator/mandates"),
  startSession: (mandateId: string, previousSessionId: string | null) =>
    call<{ session: SessionRow }>("POST", "/api/operator/sessions", { mandateId, previousSessionId }),
  operatorView: (id: string) => call<OperatorView>("GET", `/api/operator/sessions/${id}`),
  /** The seller's decision on a pending approval: approve, counter with new terms, or decline. */
  decide: (id: string, requestId: string, decision: Decision, offerId: string, mandateRevision: number, extra: { message?: string; counterTerms?: Array<{ termId: string; value: TermValue }> } = {}) =>
    call<{ followUp: { via: "text" | "voice" | "call" } }>("POST", `/api/operator/sessions/${id}/approvals/${requestId}`, { decision, offerId, mandateRevision, ...extra }),
  /** A call recording, as a playable file. */
  recording: async (id: string, recordingId: string): Promise<Blob> => {
    const res = await fetch(`/api/operator/sessions/${id}/recordings/${encodeURIComponent(recordingId)}`);
    if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => ({}))) as { message?: string }).message ?? "The recording isn't available.");
    return res.blob();
  },
  respond: (id: string, requestId: string, decision: "approved" | "rejected", offerId: string, mandateRevision: number) =>
    call<unknown>("POST", `/api/operator/sessions/${id}/approvals/${requestId}`, { decision, offerId, mandateRevision }),
  buyerView: (id: string) => call<BuyerView>("GET", `/api/buyer/sessions/${id}`),
  send: (id: string, text: string, clientMessageId: string) =>
    call<{ reply: { messageId: string; text: string } | null; outcome: BuyerView["outcome"] }>("POST", `/api/buyer/sessions/${id}/messages`, {
      text,
      clientMessageId,
    }),
  reportDelivered: (id: string, messageId: string) => call<unknown>("POST", `/api/buyer/sessions/${id}/deliveries`, { messageId }),
  reportVoiceDelivery: async (id: string, messageId: string, status: "delivered" | "interrupted" | "failed", deliveredText: string | null, audioStartMs: number | null) => {
    const res = await fetch(`/api/buyer/sessions/${id}/deliveries`, {
      method: "POST", keepalive: true, headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId, channel: "voice", status, deliveredText, audioStartMs }),
    });
    if (!res.ok) throw new ApiError(res.status, "The reply's delivery couldn't be saved.");
  },
  voiceStart: (id: string) => call<{ afterSeq: number; reply: { messageId: string; text: string } | null }>("POST", `/api/buyer/sessions/${id}/voice/start`),
  voiceInterrupted: (id: string) => fetch(`/api/buyer/sessions/${id}/voice/interruption`, { method: "POST", keepalive: true }),
  voiceUtterance: async (id: string, clientMessageId: string, wav: Blob) => {
    let res: Response;
    try {
      res = await fetch(`/api/buyer/sessions/${id}/voice/utterances?clientMessageId=${encodeURIComponent(clientMessageId)}`, { method: "POST", headers: { "content-type": "audio/wav" }, body: wav });
    } catch {
      throw new ApiError(0, "Unable to reach the Kritva server. Nothing was sent.");
    }
    const json = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
    if (!res.ok) throw new ApiError(res.status, json.message ?? "That didn't go through. Nothing was sent.", json.error);
    return json as { transcript: string; reply: { messageId: string; text: string } | null; timings: { transcribeMs: number; turnMs: number; serverMs: number } };
  },
  /** Live voice: the browser's WebRTC offer in, the call's answer out. 501 means live voice is off. */
  voiceRealtime: async (id: string, sdp: string) => {
    let res: Response;
    try {
      res = await fetch(`/api/buyer/sessions/${id}/voice/realtime`, { method: "POST", headers: { "content-type": "application/sdp" }, body: sdp });
    } catch {
      throw new ApiError(0, "Unable to reach the Kritva server. Voice didn't start.");
    }
    const json = (await res.json().catch(() => ({}))) as { message?: string; error?: string; sdp?: string; afterSeq?: number };
    if (!res.ok) throw new ApiError(res.status, json.message ?? "Voice couldn't connect. You can keep typing.", json.error);
    return json as { sdp: string; afterSeq: number };
  },
  uploadRecording: async (id: string, audio: Blob, durationMs: number) => {
    const res = await fetch(`/api/buyer/sessions/${id}/voice/recording`, { method: "POST", headers: { "Content-Type": audio.type.split(";")[0] || "audio/webm", "X-Duration-Ms": String(durationMs) }, body: audio });
    if (!res.ok && res.status !== 501) throw new ApiError(res.status, "The call recording couldn't be saved.");
  },
  voiceRealtimeEnd: (id: string) => fetch(`/api/buyer/sessions/${id}/voice/realtime/end`, { method: "POST", keepalive: true }),
  speechUrl: (id: string, messageId: string) => `/api/buyer/sessions/${id}/voice/speech/${encodeURIComponent(messageId)}`,
  /** The phone setup (404 when phone calls are off). */
  phone: () => call<{ line?: PhoneLine }>("GET", "/api/operator/phone"),
  endNegotiation: (id: string, reason: string) => call<unknown>("POST", `/api/operator/sessions/${id}/end`, { reason }),
  library: {
    list: () => call<LibrarySummary[]>("GET", "/api/operator/library"),
    examples: () => call<LibraryExample[]>("GET", "/api/operator/library/examples"),
    get: (id: string) => call<LibraryDetailView>("GET", `/api/operator/library/${id}`),
    create: (input: LibraryInput) => call<LibraryDetailView>("POST", "/api/operator/library", input),
    remap: (id: string, input: LibraryInput) => call<LibraryDetailView>("POST", `/api/operator/library/${id}/drafts`, input),
    correct: (id: string, versionId: string, corrections: LibraryCorrection[]) => call<LibraryDetailView>("POST", `/api/operator/library/${id}/corrections`, { versionId, corrections }),
    confirm: (id: string, versionId: string, draftHash: string, acknowledgedIssueIds: string[]) => call<LibraryDetailView>("POST", `/api/operator/library/${id}/confirm`, { versionId, draftHash, acknowledgedIssueIds }),
    discard: (id: string, versionId: string) => call<LibraryDetailView>("POST", `/api/operator/library/${id}/discard`, { versionId }),
    lifecycle: (id: string, action: LifecycleStep) => call<LibraryDetailView>("POST", `/api/operator/library/${id}/lifecycle`, { action }),
    remove: (id: string) => call<{ ok: true }>("DELETE", `/api/operator/library/${id}`),
    /** Ends the mandate's negotiations and starts it over, so everyone can be reached again. */
    reset: (id: string) => call<{ ended: number }>("POST", `/api/operator/library/${id}/reset`),
  },
  intake: {
    drafts: () => call<IntakeDraftSummary[]>("GET", "/api/operator/intake"),
    start: () => call<IntakeView>("POST", "/api/operator/intake"),
    get: (id: string) => call<IntakeView>("GET", `/api/operator/intake/${id}`),
    forMandate: (mandateId: string) => call<IntakeView>("GET", `/api/operator/intake/mandate/${mandateId}`),
    send: (id: string, text: string, images: string[]) => call<IntakeView>("POST", `/api/operator/intake/${id}/messages`, { text, images }),
    prepare: (id: string) => call<IntakeView>("POST", `/api/operator/intake/${id}/prepare`),
    goLive: (id: string, versionId: string, draftHash: string) => call<IntakeView>("POST", `/api/operator/intake/${id}/live`, { versionId, draftHash }),
    discard: (id: string) => call<{ ok: true }>("DELETE", `/api/operator/intake/${id}`),
  },
  setPaused: (id: string, paused: boolean) => call<unknown>("POST", `/api/operator/sessions/${id}/pause`, { paused }),
  instructions: (id: string) => call<{ instructions: string }>("GET", `/api/operator/sessions/${id}/instructions`),
  proposeDraft: (id: string, instructions: string) => call<{ draft: DraftSummary }>("POST", `/api/operator/sessions/${id}/drafts`, { instructions }),
  confirmDraft: (id: string, draftId: string, acknowledgedIssueIds: string[]) => call<unknown>("POST", `/api/operator/sessions/${id}/drafts/${draftId}/confirm`, { acknowledgedIssueIds }),
  rejectDraft: (id: string, draftId: string) => call<unknown>("POST", `/api/operator/sessions/${id}/drafts/${draftId}/reject`),
  deals: {
    board: (mandateId: string) => call<BoardView>("GET", `/api/operator/library/${mandateId}/board`),
    counterparties: (mandateId: string) => call<CounterpartyListView>("GET", `/api/operator/library/${mandateId}/counterparties`),
    addCounterparty: (mandateId: string, input: { name: string; phone: string | null }) => call<CounterpartyListView & { entry: CounterpartyEntryView }>("POST", `/api/operator/library/${mandateId}/counterparties`, input),
    /** Starts one listed counterparty now: Kritva calls them if it may, or opens a negotiation reached by a private link. */
    startCounterparty: (mandateId: string, entryId: string) => call<{ sessionId: string; link: string; call: unknown; callError: string | null }>("POST", `/api/operator/library/${mandateId}/counterparties/${entryId}/start`),
    removeCounterparty: (mandateId: string, entryId: string) => call<CounterpartyListView>("DELETE", `/api/operator/library/${mandateId}/counterparties/${entryId}`),
    start: (mandateId: string) => call<CounterpartyListView & { started: Array<{ entryId: string; sessionId: string }>; refused: Array<{ entryId: string; message: string }>; calls: Array<{ entryId: string; ok: boolean; message: string | null }>; blocked: CampaignView["blocked"]; campaign: CampaignView }>("POST", `/api/operator/library/${mandateId}/start`),
    callCounterparty: (mandateId: string, entryId: string) => call<unknown>("POST", `/api/operator/library/${mandateId}/counterparties/${entryId}/call`, { clientRequestId: crypto.randomUUID() }),
    recordTime: (mandateId: string, action: string, sessionId: string | null, ms: number) => call<unknown>("POST", `/api/operator/library/${mandateId}/time`, { action, sessionId, ms }),
  },
};
