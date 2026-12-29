/**
 * The negotiation's current position, derived only from recorded events. Strategy, the
 * console and the outcome card all read this projection; none keep their own history.
 */
import { normalizeForQuoteMatch } from "../schema/quotes.ts";
import { findAmounts } from "./reply-check.ts";
import type { OfferTerm, PayloadOf, RecordedEvent, SessionStatus } from "../record/events.ts";
import type { SessionContext } from "../record/rules.ts";
import { buildDealSpace, type DealSpace } from "../dealspace/catalog.ts";
import type { Value } from "../schema/records.ts";
import { readMandate, type MandateView } from "./mandate-view.ts";

export interface StatedOffer {
  offerId: string;
  basis: "counter" | "final_terms";
  terms: OfferTerm[];
  termsHash: string;
  communicated: boolean;
}

export interface HeardMessage {
  id: string;
  direction: "inbound" | "outbound";
  text: string;
  /** They talked over it, so only this much was heard. */
  cutOff: boolean;
}

/**
 * The conversation as the other side experienced it: a reply they talked over counts only as far as
 * it played, and one that never played was never said. A reply still being delivered counts in full.
 */
export function heardMessages(events: RecordedEvent[]): HeardMessage[] {
  const cut = new Map<string, string>();
  for (const e of events) {
    if (e.type !== "delivery_reported") continue;
    const d = e.payload as PayloadOf<"delivery_reported">;
    if (d.status !== "delivered") cut.set(d.messageId, (d.deliveredText ?? "").trim());
  }
  return events.flatMap((e): HeardMessage[] => {
    if (e.type !== "message") return [];
    const m = e.payload as PayloadOf<"message">;
    const heard = m.direction === "outbound" ? cut.get(e.id) : undefined;
    if (heard === undefined) return [{ id: e.id, direction: m.direction, text: m.text, cutOff: false }];
    return heard ? [{ id: e.id, direction: m.direction, text: heard, cutOff: true }] : [];
  });
}

/** Start with the public listing and overlay only terms the other party has received. */
export function publicDealTerms(state: NegotiationState): OfferTerm[] {
  const terms = new Map(state.view.defaultPackage.map((term) => [term.termId, term]));
  for (const term of state.lastCommunicated?.terms ?? []) {
    if (state.view.terms.has(term.termId)) terms.set(term.termId, term);
  }
  return [...terms.values()];
}

export interface Outcome {
  kind: "in_progress" | "pending_approval" | "agreement" | "no_agreement";
  terms: OfferTerm[] | null;
  termsHash: string | null;
  agreementId: string | null;
  approvalRequestId: string | null;
}

/**
 * Other counterparties' live offers for the same deal (docs/Kritva_Multiple_Counterparties.md). Set
 * by the engine for a session in a deal group; never projected from this session's own record.
 */
export interface Competition {
  /** Live offers within the mandate's limits from other open sessions: the value on the negotiated term and every other term. */
  rivals: Array<{ amount: number; otherTerms: OfferTerm[] }>;
  /** The mandate allows telling this counterparty about one of them. */
  mayCite: boolean;
}

export interface NegotiationState {
  /** Other counterparties' live offers, when the session is in a deal group. */
  competition?: Competition | null;
  sessionId: string;
  status: SessionStatus;
  mandateRevision: number;
  view: MandateView;
  /** The agent's latest stated value on the negotiable term (starts at the opening value). */
  currentAsk: number | null;
  /** The latest terms the counterparty actually received, if an offer was delivered. */
  lastCommunicated: StatedOffer | null;
  /** Every value the agent has put forward on the negotiable term, oldest first. */
  askHistory: number[];
  /** The counterparty's offers on the negotiable term, oldest first. */
  counterpartyAmounts: number[];
  /** Every amount the counterparty wrote or said in its own messages (budgets, costs, offers). */
  counterpartySaidAmounts: number[];
  /** Their latest price when the principal named none (view.unpriced). */
  quoted: OfferTerm["value"] | null;
  countersMade: number;
  /** The agent has already offered to split the difference (guidance allows it once). */
  splitUsed: boolean;
  /** Counterparty offers on the negotiable term since the agent's ask last changed, this one included. */
  offersSinceAsk: number;
  /** How often Kritva moved its price since they last named a new figure. */
  movesUnanswered: number;
  lastProposed: StatedOffer | null;
  /** The latest complete terms the agent stated for confirmation. */
  pendingFinal: StatedOffer | null;
  pendingApproval: { requestId: string; offerId: string; termsHash: string; /** What is up for approval. */ terms: OfferTerm[]; acceptanceId: string | null; purpose: "acceptance" | "exception"; breachedRuleIds: string[]; requestedAction: string; openRequests: string[] } | null;
  /** Every principal decision on an approval request, with the exact terms and revision it covers. */
  approvals: Array<{ requestId: string; responseId: string; offerId: string; termsHash: string; mandateRevision: number; purpose: "acceptance" | "exception"; breachedRuleIds: string[]; decision: "approved" | "rejected" | "countered" }>;
  /** What following up on a pending offer needs, and where the follow-up stands. */
  followUp: FollowUpState;
  /** Kritva rang them: the latest call was one it placed, so it says why it called and leads. */
  calledThem: boolean;
  /** Kritva rang them and they have never written in a chat: the phone is the only way back to them. */
  onlyByPhone: boolean;
  /** They have heard the current ask from Kritva (an opening offer nobody has said yet is not a position). */
  askHeard: boolean;
  /** A voice call is connected right now. */
  callConnected: boolean;
  /** An approval request the counterparty's change of terms made void, while its replacement is open. */
  supersededApproval: { offerId: string; terms: OfferTerm[] } | null;
  /** Call recordings kept for the principal, oldest first. */
  recordings: Array<{ id: string; source: "browser" | "twilio" | "vobiz"; file: string; contentType: string; durationMs: number | null; recordedAt: string }>;
  /** The status to return to when a pause ends. */
  statusBeforePause: SessionStatus | null;
  acceptances: Array<{ id: string; offerId: string; termsHash: string }>;
  outcome: Outcome;
  /** Deal space of the mandate revision in force. */
  space: DealSpace;
  /** The counterparty's latest value per term (their requests, not the principal's terms). */
  counterpartyTerms: Map<string, Value>;
  /** Terms the counterparty asked about that the mandate does not cover. */
  requestedTerms: Array<{ id: string; name: string; value: Value | null }>;
  /** What their latest offer hangs on that no term covers, in their words. */
  offerConditions: string[];
  /** What they asked for that no term covers and the principal has not answered yet. */
  openRequests: string[];
  /** Such requests the principal said yes to when approving, under the current mandate revision. */
  alsoAgreed: string[];
  /** Such requests the principal left out by countering, until the follow-up said so. */
  notIncluded: string[];
  /** Terms they asked about that Kritva had no public value for, until the mandate changes. */
  openQuestions: string[];
  /** Kritva said it would check with the principal and come back: what it has to ask. Null once they talk again or the mandate changes. */
  leftWithPrincipal: string[] | null;
  /** Latest deal-space check per offer, with the revision it was made against. */
  checks: Map<string, { eventId: string; result: "fits" | "conflicts" | "needs_clarification"; mandateRevision: number; termsHash: string; checkedTerms: OfferTerm[] }>;
  checkFindings: Map<string, PayloadOf<"proposal_checked">["findings"]>;
  /** The most recent check of a counterparty proposal. */
  lastCounterpartyCheck: { offerId: string; checkedTerms: OfferTerm[]; result: "fits" | "conflicts" | "needs_clarification"; findings: PayloadOf<"proposal_checked">["findings"] } | null;
}

/** The recorded reason when a conversation is left for the principal to answer something. */
export const LEFT_WITH_PRINCIPAL = "Kritva will check with the principal and get back to them.";

export interface FollowUpState {
  /** How long the offer stands, for the offer named in validityOfferId. */
  validUntil: string | null;
  validity: string | null;
  validityOfferId: string | null;
  contact: "chat" | "call" | "whatsapp" | null;
  phone: string | null;
  bestTime: string | null;
  keepContact: boolean | null;
  /** Offers whose wrap-up ("not final until ... confirms") was already said. */
  closedOfferIds: string[];
  /** The principal's latest decision on an approval request. */
  decision: {
    responseId: string;
    requestId: string;
    decision: "approved" | "countered" | "declined";
    offerId: string;
    counterOfferId: string | null;
    messageToCounterparty: string | null;
    purpose: "acceptance" | "exception";
    recordedAt: string;
  } | null;
  /** A reply went to the counterparty after that decision. */
  followedUp: boolean;
  attempts: Array<{ channel: "text" | "call"; attempt: number; outcome: PayloadOf<"follow_up_attempted">["outcome"]; providerCallId: string | null; recordedAt: string }>;
}

/** The principal's approval of these exact terms under the mandate revision in force, if any. */
export function approvedFor(state: NegotiationState, termsHash: string): NegotiationState["approvals"][number] | null {
  const yes = state.approvals.filter((a) => a.decision === "approved" && a.termsHash === termsHash && a.mandateRevision === state.mandateRevision);
  // An exception they allowed for these terms still stands when they later say yes to the same terms again.
  return yes.findLast((a) => a.purpose === "exception") ?? yes.at(-1) ?? null;
}

/**
 * True when these terms may be used now: they pass the deal-space check, or the only conflicts
 * are rules the principal approved an exception to for exactly these terms and this revision.
 */
export function clearedNow(state: NegotiationState, offerId: string, termsHash: string): boolean {
  if (fitsNow(state, offerId, termsHash)) return true;
  const check = state.checks.get(offerId);
  const approval = approvedFor(state, termsHash);
  if (!check || !approval || approval.purpose !== "exception" || check.mandateRevision !== state.mandateRevision || check.termsHash !== termsHash) return false;
  const findings = state.checkFindings.get(offerId) ?? [];
  // A value no rule covers is theirs to allow, and they did, for exactly these terms.
  return findings.every((f) => f.status === "fits" || (f.status === "needs_clarification" && (f.basis === "unaddressed" || f.basis === "descriptive")) || (f.status === "conflict" && f.ruleId !== null && approval.breachedRuleIds.includes(f.ruleId)));
}

/** True only for a passing check made against the mandate revision now in force. */
export function fitsNow(state: NegotiationState, offerId: string, termsHash: string): boolean {
  const c = state.checks.get(offerId);
  return Boolean(c && c.result === "fits" && c.mandateRevision === state.mandateRevision && c.termsHash === termsHash);
}

/** Words that add nothing to what is asked for. */
const FILLER = /^(?:the|and|for|are|was|can|you|but|get|too|let|its|जो|रहे|हैं|आए|तभी|अगर|वो|if|that|this|with|also|then|will|would|should|must|have|been|being|there|they|please|okay|yes|only|just|when|और|भी|होना|होनी|होने|चाहिए|रहेगा|रहेगी|जाए|जाएगा|आएगा|मिलेगा|included?|includes|shamil|शामिल|done)$/iu;

/** Whether a request is one the principal already said yes to, though named a little differently. */
export function coveredBy(name: string, agreed: string[]): boolean {
  const words = (text: string) => normalizeForQuoteMatch(text).split(/[^\p{L}\p{M}\p{N}]+/u).filter((w) => w.length >= 3);
  const wanted = words(name).filter((w) => !FILLER.test(w));
  if (agreed.includes(name)) return true;
  if (wanted.length === 0) return false;
  // Two things they had asked for, now said in one breath, are still those two. Anything named beyond them is new.
  const all = new Set(agreed.flatMap(words));
  const figures = (text: string): string[] => [...normalizeForQuoteMatch(text).matchAll(/\p{N}+/gu)].map((m) => m[0]);
  if (!figures(name).every((f) => agreed.some((other) => figures(other).includes(f)))) return false;
  return wanted.every((w) => all.has(w));
}

export function projectState(ctx: SessionContext): NegotiationState {
  if (!ctx.mandate) throw new Error("Session has no mandate.");
  const view = readMandate(ctx.mandate);
  const n = view.negotiable;
  const sessionId = ctx.events[0]?.sessionId ?? "";

  const space = buildDealSpace(ctx.mandate);
  // On the main amount, a value better than the principal's own always fits: nobody has to ask them.
  const main = n && space.terms.find((t) => t.termId === n.termId);
  if (main) main.prefers = n.direction === "up" ? "higher" : "lower";

  let currentAsk: number | null = n?.opening ?? null;
  const askHistory: number[] = currentAsk === null ? [] : [currentAsk];
  const counterpartyAmounts: number[] = [];
  let quoted: OfferTerm["value"] | null = null;
  const counterpartySaidAmounts = new Set<number>();
  let countersMade = 0;
  let splitUsed = false;
  let offersSinceAsk = 0;
  let movesUnanswered = 0;
  let lastProposed: StatedOffer | null = null;
  let lastCommunicated: StatedOffer | null = null;
  let pendingFinal: StatedOffer | null = null;
  let pendingApproval: NegotiationState["pendingApproval"] = null;
  const acceptances: NegotiationState["acceptances"] = [];
  let agreement: { id: string; payload: PayloadOf<"agreement_recorded"> } | null = null;
  const answered = new Set<string>();
  const counterpartyTerms = new Map<string, Value>();
  const requestedTerms: NegotiationState["requestedTerms"] = [];
  let offerConditions: string[] = [];
  let openRequests: string[] = [];
  let alsoAgreed: string[] = [];
  let openQuestions: string[] = [];
  let notIncluded: string[] = [];
  const said: string[] = [];
  let leftWithPrincipal: string[] | null = null;
  const checks: NegotiationState["checks"] = new Map();
  const checkFindings: NegotiationState["checkFindings"] = new Map();
  const approvals: NegotiationState["approvals"] = [];
  const requests = new Map<string, PayloadOf<"approval_requested">>();
  let statusBeforePause: SessionStatus | null = null;
  let lastCounterpartyCheck: NegotiationState["lastCounterpartyCheck"] = null;
  const followUp: FollowUpState = { validUntil: null, validity: null, validityOfferId: null, contact: null, phone: null, bestTime: null, keepContact: null, closedOfferIds: [], decision: null, followedUp: false, attempts: [] };
  let callConnected = false;
  let calledThem = false;
  let wrote = false;
  let supersededApproval: NegotiationState["supersededApproval"] = null;
  const recordings: NegotiationState["recordings"] = [];

  const amountOf = (terms: OfferTerm[]) => {
    const t = n ? terms.find((x) => x.termId === n.termId) : undefined;
    return t && "amount" in t.value ? (t.value.amount as number) : null;
  };

  // Offers the terms gate blocked were never sent; they stay in the record as internal offers only.
  const blocked = new Set<string>();
  for (const e of ctx.events) {
    if (e.type !== "action_checked") continue;
    const c = e.payload as PayloadOf<"action_checked">;
    if (c.phase === "terms" && c.decision !== "allow" && c.offerId) blocked.add(c.offerId);
  }

  for (const e of ctx.events as RecordedEvent[]) {
    if (e.type === "offer_proposed" && blocked.has(e.id)) continue;
    if (e.type === "message" && followUp.decision && (e.payload as PayloadOf<"message">).direction === "outbound") followUp.followedUp = true;
    if (e.type === "message" && (e.payload as PayloadOf<"message">).direction === "inbound") {
      // In the order last said: a figure they come back to is the latest one again.
      for (const a of findAmounts((e.payload as PayloadOf<"message">).text)) {
        counterpartySaidAmounts.delete(a);
        counterpartySaidAmounts.add(a);
      }
      leftWithPrincipal = null;
      said.push((e.payload as PayloadOf<"message">).text);
      if (e.channel === "text") wrote = true;
    }
    switch (e.type) {
      case "mandate_revised":
        leftWithPrincipal = null;
        openRequests = [];
        openQuestions = [];
        alsoAgreed = [];
        break;
      case "decision":
        for (const name of (e.payload as PayloadOf<"decision">).toCheck ?? []) if (!openQuestions.includes(name)) openQuestions.push(name);
        if ((e.payload as PayloadOf<"decision">).reason === LEFT_WITH_PRINCIPAL) {
          const named = [...new Set([...openRequests, ...offerConditions, ...openQuestions])];
          // Nothing named: what they said just before "check and tell me" is what the principal has to answer.
          leftWithPrincipal = named.length > 0 ? named : said.slice(-2, -1).concat(said.length < 2 ? said.slice(-1) : []);
        }
        break;
      case "term_requested": {
        const p = e.payload as PayloadOf<"term_requested">;
        requestedTerms.push({ id: e.id, name: p.name, value: p.value });
        if (!openRequests.includes(p.name) && !coveredBy(p.name, alsoAgreed)) openRequests.push(p.name);
        break;
      }
      case "proposal_checked": {
        const p = e.payload as PayloadOf<"proposal_checked">;
        checks.set(p.offerId, { eventId: e.id, result: p.result, mandateRevision: p.mandateRevision, termsHash: p.termsHash, checkedTerms: p.checkedTerms });
        checkFindings.set(p.offerId, p.findings);
        const extracted = ctx.payloadOf(p.offerId, "offer_extracted");
        if (extracted && (!extracted.kind || extracted.kind === "offer")) lastCounterpartyCheck = { offerId: p.offerId, checkedTerms: p.checkedTerms, result: p.result, findings: p.findings };
        break;
      }
      case "offer_extracted": {
        const p = ctx.effective.get(e.id) as PayloadOf<"offer_extracted">;
        if (p.kind && p.kind !== "offer") break;
        offerConditions = p.conditions ?? [];
        for (const t of p.terms) counterpartyTerms.set(t.termId, t.value);
        quoted = p.terms.find((t) => t.termId === view.unpriced?.termId)?.value ?? quoted;
        const amount = amountOf(p.terms);
        // A corrected offer was a mistake, not a position: it leaves the offer history.
        if (p.correctsPrevious && counterpartyAmounts.length > 0) counterpartyAmounts.pop();
        if (amount !== null) {
          if (amount !== counterpartyAmounts.at(-1)) movesUnanswered = 0;
          counterpartyAmounts.push(amount);
          offersSinceAsk += 1;
        }
        break;
      }
      case "offer_proposed": {
        const p = ctx.effective.get(e.id) as PayloadOf<"offer_proposed">;
        const communicated = ctx.isCommunicated(e.id);
        lastProposed = { offerId: e.id, basis: p.basis, terms: p.terms, termsHash: p.termsHash, communicated };
        if (communicated) lastCommunicated = lastProposed;
        const amount = amountOf(p.terms);
        // Only what the counterparty actually received counts as the agent's ask; an exception
        // package waiting for the principal, or a blocked offer, never moved the ask.
        if (amount !== null && amount !== currentAsk && communicated) {
          currentAsk = amount;
          askHistory.push(amount);
          movesUnanswered += 1;
          offersSinceAsk = 0;
          if (p.basis === "counter") countersMade += 1;
        }
        if (p.tactic === "split_difference" && communicated) splitUsed = true;
        if (p.basis === "final_terms") pendingFinal = lastProposed;
        break;
      }
      case "acceptance_recorded": {
        const p = e.payload as PayloadOf<"acceptance_recorded">;
        acceptances.push({ id: e.id, offerId: p.offerId, termsHash: p.termsHash });
        break;
      }
      case "approval_requested": {
        const p = e.payload as PayloadOf<"approval_requested">;
        requests.set(e.id, p);
        pendingApproval = {
          requestId: e.id,
          offerId: p.offerId,
          termsHash: p.termsHash,
          terms: ctx.offerTerms(p.offerId)?.terms ?? [],
          acceptanceId: p.acceptanceId,
          purpose: p.purpose ?? "acceptance",
          breachedRuleIds: p.breachedRuleIds ?? [],
          requestedAction: p.requestedAction ?? "",
          openRequests: p.openRequests ?? [],
        };
        break;
      }
      case "approval_responded": {
        const p = e.payload as PayloadOf<"approval_responded">;
        const request = requests.get(p.requestId);
        approvals.push({
          requestId: p.requestId,
          responseId: e.id,
          offerId: p.offerId,
          termsHash: p.termsHash,
          mandateRevision: p.mandateRevision,
          purpose: request?.purpose ?? "acceptance",
          breachedRuleIds: request?.breachedRuleIds ?? [],
          decision: p.decision === "approved" || p.decision === "countered" ? p.decision : "rejected",
        });
        followUp.decision = {
          responseId: e.id,
          requestId: p.requestId,
          decision: p.decision === "approved" || p.decision === "countered" ? p.decision : "declined",
          offerId: p.offerId,
          counterOfferId: p.counterOfferId ?? null,
          messageToCounterparty: p.messageToCounterparty ?? null,
          purpose: request?.purpose ?? "acceptance",
          recordedAt: e.recordedAt,
        };
        // However they answered, they have seen what else was asked for; only an approval says yes to it.
        notIncluded = p.decision === "countered" ? (request?.openRequests ?? []) : [];
        if (p.decision === "approved") alsoAgreed = [...new Set([...alsoAgreed, ...(request?.openRequests ?? [])])];
        openRequests = openRequests.filter((name) => !request?.openRequests?.includes(name));
        if (request?.openRequests?.length) offerConditions = [];
        followUp.followedUp = false;
        followUp.attempts = [];
        supersededApproval = null;
        answered.add(p.requestId);
        if (pendingApproval?.requestId === p.requestId) pendingApproval = null;
        break;
      }
      case "follow_up_noted": {
        const p = e.payload as PayloadOf<"follow_up_noted">;
        // Each event adds what it says; validity belongs to the offer it was given for.
        if (p.validUntil !== null || p.validity !== null) {
          followUp.validUntil = p.validUntil;
          followUp.validity = p.validity;
          followUp.validityOfferId = p.offerId;
        }
        if (p.contact !== null) followUp.contact = p.contact;
        if (p.phone !== null) followUp.phone = p.phone;
        if (p.bestTime !== null) followUp.bestTime = p.bestTime;
        if (p.keepContact !== null) followUp.keepContact = p.keepContact;
        if (p.closed && p.offerId && !followUp.closedOfferIds.includes(p.offerId)) followUp.closedOfferIds.push(p.offerId);
        break;
      }
      case "follow_up_attempted": {
        const p = e.payload as PayloadOf<"follow_up_attempted">;
        if (followUp.decision?.responseId === p.responseId) followUp.attempts.push({ channel: p.channel, attempt: p.attempt, outcome: p.outcome, providerCallId: p.providerCallId, recordedAt: e.recordedAt });
        break;
      }
      case "recording_saved": {
        const p = e.payload as PayloadOf<"recording_saved">;
        recordings.push({ id: e.id, source: p.source, file: p.file, contentType: p.contentType, durationMs: p.durationMs, recordedAt: e.recordedAt });
        break;
      }
      case "voice_connection":
        callConnected = (e.payload as PayloadOf<"voice_connection">).status === "connected";
        if (callConnected) calledThem = (e.payload as PayloadOf<"voice_connection">).direction === "outbound";
        break;
      case "agreement_recorded":
        agreement = { id: e.id, payload: e.payload as PayloadOf<"agreement_recorded"> };
        break;
      case "status_changed": {
        const s = e.payload as PayloadOf<"status_changed">;
        if (s.to === "paused") statusBeforePause = s.from;
        else if (s.from === "paused") statusBeforePause = null;
        // Leaving the approval wait for any reason but a pause supersedes the pending request.
        if (s.to !== "awaiting_approval" && s.to !== "paused" && pendingApproval) {
          const terms = ctx.offerTerms(pendingApproval.offerId)?.terms;
          supersededApproval = s.to === "active" && terms ? { offerId: pendingApproval.offerId, terms } : null;
          pendingApproval = null;
        }
        break;
      }
    }
  }
  // Final terms are pending only while they are the latest thing the agent proposed.
  if (pendingFinal && lastProposed && pendingFinal.offerId !== lastProposed.offerId) pendingFinal = null;
  // Told that the principal approved, they heard those terms in full, whatever the offer was when it was first made: their yes is to them.
  const decided = followUp.decision;
  if (!pendingFinal && lastProposed?.communicated && followUp.followedUp && decided?.decision === "approved" && decided.offerId === lastProposed.offerId) pendingFinal = lastProposed;

  let outcome: Outcome = { kind: "in_progress", terms: null, termsHash: null, agreementId: null, approvalRequestId: null };
  if (agreement) {
    outcome = { kind: "agreement", terms: agreement.payload.terms, termsHash: agreement.payload.termsHash, agreementId: agreement.id, approvalRequestId: null };
  } else if (pendingApproval && pendingApproval.purpose === "acceptance") {
    // An exception request is internal to the principal; to everyone else the negotiation is still open.
    const terms = ctx.offerTerms(pendingApproval.offerId)?.terms ?? null;
    outcome = { kind: "pending_approval", terms, termsHash: pendingApproval.termsHash, agreementId: null, approvalRequestId: pendingApproval.requestId };
  } else if (ctx.status === "no_agreement" || ctx.status === "ended") {
    outcome = { kind: "no_agreement", terms: null, termsHash: null, agreementId: null, approvalRequestId: null };
  }

  return {
    sessionId,
    status: ctx.status,
    mandateRevision: ctx.mandateRevision,
    view,
    currentAsk,
    lastCommunicated,
    askHistory,
    counterpartyAmounts,
    quoted,
    counterpartySaidAmounts: [...counterpartySaidAmounts],
    countersMade,
    splitUsed,
    offersSinceAsk,
    movesUnanswered,
    lastProposed,
    pendingFinal,
    pendingApproval,
    acceptances,
    outcome,
    space,
    approvals,
    statusBeforePause,
    checkFindings,
    counterpartyTerms,
    requestedTerms,
    offerConditions,
    openRequests,
    alsoAgreed,
    openQuestions,
    notIncluded,
    // Between conversations, an unanswered question of theirs is the principal's to settle even when nobody said "check and tell me".
    leftWithPrincipal: leftWithPrincipal ?? (ctx.status === "active" && !callConnected && openQuestions.length > 0 ? openQuestions : null),
    checks,
    lastCounterpartyCheck,
    followUp,
    callConnected,
    calledThem,
    onlyByPhone: calledThem && !wrote,
    askHeard: currentAsk !== null && heardMessages(ctx.events).some((m) => m.direction === "outbound" && findAmounts(m.text).includes(currentAsk!)),
    recordings,
    supersededApproval,
  };
}
