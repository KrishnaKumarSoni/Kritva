/**
 * The negotiation turn engine. One path serves the chat page, the scenario script and,
 * later, voice: record the counterparty's message, interpret it, decide, word the reply,
 * check it in code, and record every step in the shared record.
 *
 * Every decision reads recorded state. A reply that fails the outgoing check is blocked,
 * recorded, and replaced by checked template wording.
 */
import type { StructuredLlm } from "../llm/types.ts";
import { hashTerms, type Actor, type Channel, type NewEvent, type OfferTerm, type PayloadOf, type RecordedEvent } from "../record/events.ts";
import { newEventId, type NegotiationRecord } from "../record/store.ts";
import type { DealGroups } from "../record/groups.ts";
import { composeBrief, EXACT_TERMS_SLOT, REPLY_SCHEMA, REWORD_PROMPT, theirLanguage } from "./compose.ts";
import { answerableFacts, CALL_LINES_PROMPT, callLinesCheck, callLinesRequest, expandReading, factChecks, type FactMatch, type FactMatches, joinLines, moodOf, type PriceChoice, priceForOurTerms, readCallLines, SPOKEN_READ_PROMPT, spokenReadRequest, spokenReply, spokenWho, stillAsked, termStatements, type SpokenAsk, type SpokenLine } from "./spoken.ts";
import { interpretRequest, readInterpretation, type FulfillmentTerms, type InterpretInput } from "./interpret.ts";
import { user, type Model, type ModelSettings } from "@openai/agents";
import { eventItem, historyItems, readingContextItem, runNegotiator, StructuredLlmAgentModel, type AgentConfig, type SendOutcome } from "../agent/negotiator.ts";
import { formatValue, numericValue, withTerm, type MandateView } from "./mandate-view.ts";
import { checkProposal, type DealCheck } from "../dealspace/check.ts";
import type { ConfirmedMandate } from "../schema/records.ts";
import { projectCounterparty, type CounterpartyModel } from "../counterparty/model.ts";
import { prepareQuestions } from "../counterparty/questions.ts";
import { hedged } from "../llm/hedged.ts";
import { gateTerms, gateWording, type GateResult } from "../governance/gate.ts";
import { normalizeForQuoteMatch, quoteAppearsIn } from "../schema/quotes.ts";
import { languageCheck } from "../governance/language-check.ts";
import { meetUsKey, bestComparableRival, decide, FOLLOW_UP_KEYS, keepContactQuestion, limitFor, VALIDITY_BY_PHONE, wrapUpStep, type DealInput, type Interpretation, type Plan, type StrategyContext } from "./policy.ts";
import { ASKED_FOR_NUMBER, contactState, DEAL_ELSEWHERE_REASON, liveOffer } from "./board.ts";
import { checkReply, findAmounts, type ReplyViolation } from "./reply-check.ts";
import { coveredBy, approvedFor, heardMessages, projectState, publicDealTerms, type NegotiationState } from "./state.ts";
import { MINIMAL_GUIDANCE, type StrategyGuidance } from "../strategy/guidance.ts";
import { projectAllowance } from "../strategy/allowance.ts";

/** Words that ask them to wait or say Kritva is checking right now, in the languages calls use. */
/** The Indian scripts a reply can be written in, and the one each language uses (English and others use none). */
const INDIC_SCRIPTS: Record<string, RegExp> = { Devanagari: /\p{Script=Devanagari}/u, Tamil: /\p{Script=Tamil}/u, Kannada: /\p{Script=Kannada}/u, Telugu: /\p{Script=Telugu}/u, Malayalam: /\p{Script=Malayalam}/u, Bengali: /\p{Script=Bengali}/u, Gujarati: /\p{Script=Gujarati}/u, Gurmukhi: /\p{Script=Gurmukhi}/u, Odia: /\p{Script=Oriya}/u };
const LANGUAGE_SCRIPT: Record<string, string> = { Hindi: "Devanagari", Marathi: "Devanagari", Nepali: "Devanagari", Tamil: "Tamil", Kannada: "Kannada", Telugu: "Telugu", Malayalam: "Malayalam", Bengali: "Bengali", Gujarati: "Gujarati", Punjabi: "Gurmukhi", Odia: "Odia" };

/** An Indian script in the reply that its language does not use ("அரே" in an English or Hindi reply), or null. */
export function strayScript(text: string, language: string | null): string | null {
  if (!language) return null;
  const own = LANGUAGE_SCRIPT[language] ?? null;
  return Object.entries(INDIC_SCRIPTS).find(([name, pattern]) => name !== own && pattern.test(text))?.[0] ?? null;
}

const ASKS_TO_WAIT = /\b(?:one|a|just a) (?:sec|second|moment|minute)\b|\bhold on\b|\bgive me a (?:sec|second|moment)\b|\bI(?:'m| am) (?:still )?checking\b|एक\s*(?:पल|सेकंड|सेकेंड|second|sec|मिनट)|रुकिए|(?:check|चेक|confirm|कन्फर्म) कर रही हूँ|ஒரு (?:நிமிஷம்|நொடி)/iu;
import { clean, introduction, principalLabel, speakTerms, subjectInSentence, templateReply } from "./templates.ts";

interface PublicListingDetails {
  publicPrincipalName?: string;
  available?: boolean;
  fulfillment?: FulfillmentTerms;
}

export interface EngineOptions {
  record: NegotiationRecord;
  llm: StructuredLlm;
  /** Formatting locale from the host application, e.g. for currency display. */
  locale: string;
  /** Tactic parameters from a strategy document. Never overrides the mandate or governance. */
  guidance?: StrategyGuidance;
  /** Optional strategy guidance scoped to each case by the host. */
  guidanceByCase?: ReadonlyMap<string, StrategyGuidance>;
  /** Optional public subject fact IDs supplied by the host for final-terms wording. */
  subjectFacts?: ReadonlyMap<string, string>;
  listingDetails?: ReadonlyMap<string, PublicListingDetails>;
  /**
   * The agent's model (a model name for the OpenAI Agents SDK, or a Model). Without one, the
   * structured model answers the agent's decisions through the bridge (tests and replays).
   */
  agentModel?: Model | string;
  agentModelSettings?: ModelSettings;
  /**
   * A fast model for phone calls: it reads their words in a short form, and code says the move (spoken.ts). Without one, a call is handled like a chat.
   */
  spoken?: StructuredLlm;
  /** The clock (tests fix it). */
  now?: () => Date;
  /** Where "till tonight" is read (default Asia/Kolkata). */
  timeZone?: string;
  /** Prefixed to a 10-digit number they give (default 91). */
  countryCode?: string;
  /**
   * Several counterparties per saved mandate (docs/Kritva_Multiple_Counterparties.md): the deal's
   * group. Without it, or for a session outside any group, every path is the single-counterparty one.
   */
  groups?: DealGroups | null;
  /** Called once a group's deal concludes, after the other sessions are closed (the host closes the listing). */
  onDealConcluded?: (event: { groupId: string; mandateId: string; sessionId: string }) => void | Promise<void>;
  /** Called when a session is closed because the deal went to another counterparty (the host breaks into a live call). */
  onSessionClosedElsewhere?: (sessionId: string) => void;
  /** The caller's number for a session on a phone call, kept only if they agree (host-supplied, never from conversation content). */
  contactFor?: (sessionId: string) => string | null;
  /** The name the principal gave for this session's counterparty (from their list), so Kritva can use it. */
  counterpartyNameFor?: (sessionId: string) => string | null;
  /** The number Kritva rang them on (host-supplied), so a decision made after the call can be told by ringing back. */
  callBackNumberFor?: (sessionId: string) => string | null;
}

export interface TurnResult {
  ok: true;
  reply: { messageId: string; text: string; offerIds: string[]; channel: Channel } | null;
  events: RecordedEvent[];
  state: NegotiationState;
  timings: { interpretMs: number; composeMs: number; totalMs: number };
  /** On a call: hang up once this reply has been heard (the wrap-up is said, or the deal is done). */
  endCall?: boolean;
}
/** After the principal decides: how the counterparty hears about it. "call" means a call-back is needed. */
export interface DecisionResult extends TurnResult {
  followUp: { via: "text" | "voice" | "call"; phone: string | null };
}
export interface TurnError {
  ok: false;
  code: "session_not_found" | "invalid_event" | "write_failed" | "not_pending" | "model_unavailable" | "invalid_counter" | "reserved_elsewhere";
  message: string;
}

const AGENT: Actor["kind"] = "agent";

export class NegotiationEngine {
  readonly #record: NegotiationRecord;
  readonly #llm: StructuredLlm;
  readonly #locale: string;
  readonly #guidance: StrategyGuidance;
  readonly #guidanceByCase: ReadonlyMap<string, StrategyGuidance>;
  readonly #subjectFacts: ReadonlyMap<string, string>;
  readonly #listingDetails: ReadonlyMap<string, PublicListingDetails>;
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #agentModel: Model | string | undefined;
  readonly #agentModelSettings: ModelSettings | undefined;
  readonly #spoken: StructuredLlm | undefined;
  /** The latest reading of each call, perhaps started before they finished. */
  readonly #quick = new Map<string, QuickReading>();
  /** The prices they last named side by side on each call, each with what it is for. */
  readonly #choices = new Map<string, PriceChoice[]>();
  /** What they asked last on each call, and whether the reply to it was dropped before they heard any of it. */
  readonly #asked = new Map<string, { asks: SpokenAsk[]; singly: boolean; unheard: boolean }>();
  readonly #lines = new Map<string, Promise<CallLines>>();
  readonly #linesReady = new Map<string, CallLines>();
  readonly #now: () => Date;
  readonly #timeZone: string;
  readonly #countryCode: string;
  readonly #groups: DealGroups | null;
  readonly #onDealConcluded: EngineOptions["onDealConcluded"];
  readonly #onSessionClosedElsewhere: EngineOptions["onSessionClosedElsewhere"];
  readonly #contactFor: EngineOptions["contactFor"];
  readonly #counterpartyNameFor: EngineOptions["counterpartyNameFor"];
  readonly #callBackNumberFor: EngineOptions["callBackNumberFor"];
  /** Closings of the other sessions after a deal concludes (they run after the winner's turn). */
  #closing: Promise<unknown> = Promise.resolve();

  constructor(options: EngineOptions) {
    this.#record = options.record;
    this.#llm = options.llm;
    this.#locale = options.locale;
    this.#guidance = options.guidance ?? MINIMAL_GUIDANCE;
    this.#guidanceByCase = options.guidanceByCase ?? new Map();
    this.#subjectFacts = options.subjectFacts ?? new Map();
    this.#listingDetails = options.listingDetails ?? new Map();
    this.#agentModel = options.agentModel;
    this.#agentModelSettings = options.agentModelSettings;
    this.#spoken = options.spoken;
    this.#now = options.now ?? (() => new Date());
    this.#timeZone = options.timeZone ?? "Asia/Kolkata";
    this.#countryCode = options.countryCode ?? "91";
    this.#groups = options.groups ?? null;
    this.#onDealConcluded = options.onDealConcluded;
    this.#onSessionClosedElsewhere = options.onSessionClosedElsewhere;
    this.#contactFor = options.contactFor;
    this.#counterpartyNameFor = options.counterpartyNameFor;
    this.#callBackNumberFor = options.callBackNumberFor;
  }

  guidanceFor(caseId: string): StrategyGuidance {
    return this.#guidanceByCase.get(caseId) ?? this.#guidance;
  }

  /** Turns for one session run one at a time, in arrival order. */
  #serialize<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(sessionId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    this.#locks.set(sessionId, next.catch(() => undefined));
    return next;
  }

  async state(sessionId: string): Promise<NegotiationState> {
    return projectState(await this.#record.context(sessionId));
  }

  publicSubject(view: MandateView): string | null {
    const id = this.#subjectFacts.get(view.mandate.caseId);
    const fact = view.mandate.facts.find((f) => f.id === id && f.status === "stated" && f.disclosure === "public" && f.partyId === view.principalId);
    return fact?.value?.type === "text" ? fact.value.value : view.subject;
  }

  /** The principal's name as the other side hears it: the host's listing, else the one on their own mandate. */
  #publicName(view: MandateView): string | undefined {
    return this.#listingDetails.get(view.mandate.caseId)?.publicPrincipalName?.trim() || view.principalName || undefined;
  }

  /** Whether it is still available. A deal someone described as theirs to give is, for as long as they keep it live. */
  #available(view: MandateView): boolean | undefined {
    return this.#listingDetails.get(view.mandate.caseId)?.available ?? (view.subject && view.principalSide === "receives" ? true : undefined);
  }

  /**
   * Realtime voice: what the voice model may say on its own. Public facts and the public terms
   * that are not negotiated, with no amount of the negotiated term (price questions go to the engine).
   */
  async voiceBriefing(sessionId: string): Promise<{ status: NegotiationState["status"]; subject: string | null; principalName: string | null; principalRole: string; counterpartyRole: string; principalSide: "receives" | "pays" | null; facts: string[]; terms: string[] } | null> {
    const ctx = await this.#record.context(sessionId);
    if (!ctx.mandate) return null;
    const state = projectState(ctx);
    const { view } = state;
    const negotiated = view.negotiable?.termId ?? null;
    const terms = publicDealTerms(state)
      .filter((t) => t.termId !== negotiated)
      .map((t) => `${view.terms.get(t.termId)?.name ?? t.termId}: ${formatValue(t.value, this.#locale)}`);
    return {
      status: state.status,
      subject: this.publicSubject(view),
      principalName: this.#publicName(view) ?? null,
      principalRole: view.principalRole,
      counterpartyRole: view.counterpartyRole,
      principalSide: view.principalSide,
      facts: view.publicFacts,
      terms,
    };
  }

  /** Handles one completed counterparty turn (a typed message or a final voice transcript). */
  handleCounterpartyMessage(input: {
    sessionId: string;
    text: string;
    channel: Channel;
    /** Client-supplied ID makes retries safe: a repeated message is not processed twice. */
    messageId?: string;
    utteranceId?: string | null;
    /** The language they spoke (ISO 639-1), when a live voice call knows it. The reply uses it. */
    language?: string | null;
    /** On a phone call: the caller's number, used only if they agree to be called back on it. */
    contactNumber?: string | null;
    /**
     * A reply that passed the checks in code and is now with the reviewer, so a call can prepare its voice
     * meanwhile. It is not sent yet and may still be refused: only a recorded reply may be said.
     */
    onDraft?: (text: string) => void;
  }): Promise<TurnResult | TurnError> {
    return this.#serialize(input.sessionId, () => this.#counterpartyTurn(input));
  }

  async #counterpartyTurn(input: { sessionId: string; text: string; channel: Channel; messageId?: string; utteranceId?: string | null; language?: string | null; contactNumber?: string | null; onDraft?: (text: string) => void }): Promise<TurnResult | TurnError> {
    const started = performance.now();
    const { sessionId, channel } = input;
    const session = await this.#record.getSession(sessionId);
    if (!session) return { ok: false, code: "session_not_found", message: "The session does not exist." };
    const before = projectState(await this.#record.context(sessionId));
    const counterpartyId = before.view.counterpartyId;
    const counterparty: Actor = { kind: "counterparty", partyId: counterpartyId };
    const agent: Actor = { kind: AGENT, partyId: before.view.principalId };
    const writes = new Writer(this.#record, sessionId);

    const inbound = await this.#record.append(
      sessionId,
      {
        id: input.messageId ?? newEventId(),
        type: "message",
        channel,
        payload: { direction: "inbound", speakerPartyId: counterpartyId, text: input.text, utteranceId: input.utteranceId ?? null, offerIds: [] },
      },
      counterparty,
    );
    if (!inbound.ok) return { ok: false, code: inbound.error.code === "session_not_found" ? "session_not_found" : inbound.error.code === "write_failed" ? "write_failed" : "invalid_event", message: inbound.error.message };
    const currentMessage = (inbound.event.payload as PayloadOf<"message">).text;
    let existingOfferId: string | null = null;
    if (!inbound.created) {
      // A retry. If the turn finished, return it. If it was cut off before any commitment
      // (offer, acceptance, approval, agreement), resume it; otherwise return what was recorded.
      const after = (await this.#record.read(sessionId, { viewer: "operator" })).filter((e) => e.seq > inbound.event.seq);
      // A turn whose message could not be read (recorded as a failed read) is resumed too.
      // Records of the reading and the decision commit nothing; anything sent, offered or agreed does.
      const resumable = after.every((e) => ["offer_extracted", "decision", "question_prepared", "counterparty_noted", "question_answered", "proposal_checked", "term_requested", "reply_blocked"].includes(e.type));
      if (!resumable || after.some((e) => e.type === "message")) return this.#replay(sessionId, inbound.event, started);
      existingOfferId = after.find((e) => e.type === "offer_extracted")?.id ?? null;
    } else {
      writes.created.push(inbound.event);
      // The deal went elsewhere and Kritva asked to keep their number: this message answers that.
      if (before.status === "no_agreement") {
        try {
          const answered = await this.#contactAnswer(sessionId, inbound.event, channel, writes, started);
          if (answered) return answered;
        } catch (error) {
          if (error instanceof WriteFailure) return { ok: false, code: error.code, message: error.message };
          throw error;
        }
      }
    }

    try {
      const readingInput = await this.#readingInput(before, inbound.event.id, currentMessage);
      const { conversation } = readingInput;
      const reading = interpretRequest(readingInput);
      const capture: { error: unknown } = { error: null };
      const turn: { planned: Planned | null; ctx: ActContext | null; interpretMs: number } = { planned: null, ctx: null, interpretMs: 0 };
      const rephrase = false;

      // read_message: the agent's reading goes through the same grounding, recording and planning as before.
      let yesAndGoAhead = false;
      const readMessage = async (json: unknown): Promise<Record<string, unknown>> => {
        if (turn.planned) return turn.planned.drafting.brief;
        turn.interpretMs = Math.round(performance.now() - started);
        const interp = readInterpretation(readingInput, json);
        // On a call Kritva placed, once our figure is out, any figure they name is their side of the bargaining, however it is phrased.
        const mainTerm = before.view.negotiable?.termId;
        if (interp.offerKind === "enquiry" && before.calledThem && before.askHeard && interp.offerTerms.some((t) => t.termId === mainTerm)) interp.offerKind = "offer";
        const theirMain = interp.offerTerms.find((t) => t.termId === mainTerm);
        if ((interp.offerKind ?? "offer") === "offer" && theirMain && "amount" in theirMain.value && theirMain.value.amount === before.currentAsk && refusesFigure(input.text, before.currentAsk!, interp)) {
          // "Not <our figure>" names our figure only to turn it down.
          interp.offerTerms = interp.offerTerms.filter((t) => t !== theirMain);
          interp.acceptsStatedTerms = false;
          interp.priceConcern = "objection";
          if (interp.offerTerms.length === 0) interp.offerKind = undefined;
        }
        // "If X, then <the price just read to them> is fine", or "yes, just tell me X": a yes that hangs on X, which only the principal can settle.
        const saysTheirs = channel === "voice" && (interp.offerConditions ?? []).length > 0 && (startsWithYes(input.text) || interp.offerTerms.some((t) => t.termId === mainTerm));
        // "Yes, that's fine. When do we meet?" answers the terms just read to them, whatever they ask next.
        if (!interp.acceptsStatedTerms && before.status === "active" && before.pendingFinal?.communicated && interp.priceConcern !== "objection"
          // "Yes, confirmed at X with Y" says the terms back, which is a yes to them.
          && interp.offerTerms.every((t) => before.pendingFinal!.terms.some((x) => x.termId === t.termId && JSON.stringify(x.value) === JSON.stringify(t.value)))
          && !["reject", "end"].includes(interp.intent) && (!interp.isConsidering || saysTheirs) && !interp.checkAndReturn && !interp.endsNegotiation && !interp.cannotTalkNow && (opensWithYes(input.text) || onlyYes(input.text) || yesAndGoAhead
            // "Yes, okay, but when will you come?": a yes with a question beside it. It only sends the terms to the principal to decide.
            || (channel === "voice" && yesWords(input.text, true) >= 2 && before.view.acceptRequiresApproval && !approvedFor(before, before.pendingFinal.termsHash) && interp.offerTerms.length === 0 && (interp.offerConditions ?? []).length === 0)
            // "Yes, right, 2,400, parts extra": a yes to the terms, with what they add beside it for the principal.
            || (channel === "voice" && interp.offerTerms.length > 0 && startsWithYes(input.text)) || saysTheirs)) {
          const { events } = await this.#record.context(sessionId);
          const lastHeard = heardMessages(events).findLast((m) => m.direction === "outbound");
          const said = events.find((e) => e.id === lastHeard?.id);
          if (said && (said.payload as PayloadOf<"message">).offerIds.includes(before.pendingFinal.offerId)) interp.acceptsStatedTerms = true;
        }
        // "Yes, tell me today" after Kritva said it would check answers that, not the price.
        if (interp.acceptsStatedTerms && before.status === "active" && before.calledThem && !before.pendingFinal && interp.offerTerms.length === 0 && findAmounts(input.text).length === 0 && !TAKES_IT.test(input.text)) {
          const { events } = await this.#record.context(sessionId);
          const lastMove = events.findLast((e) => e.type === "decision");
          const lastHeard = heardMessages(events).findLast((m) => m.direction === "outbound");
          if (lastHeard && (lastMove?.payload as PayloadOf<"decision"> | undefined)?.action === "wait" && findAmounts(lastHeard.text).length === 0) {
            interp.acceptsStatedTerms = false;
            interp.checkAndReturn = true;
          }
        }
        const standing = before.counterpartyAmounts.findLast((a) => a !== before.currentAsk);
        const main0 = before.view.negotiable;
        if (main0 && standing !== undefined && before.calledThem && before.askHeard && before.status === "active" && interp.priceConcern === "objection" && !interp.acceptsStatedTerms && !interp.endsNegotiation && !interp.checkAndReturn && !interp.saysGoodbye && !interp.offerTerms.some((t) => t.termId === main0.termId) && !(interp.notes ?? []).some((note) => note.kind === "budget")) {
          // On a call, turning our figure down without a new one leaves theirs standing: answer that one, don't wait for another.
          // After every two moves of ours with nothing in return, ask first what they can do: bidding against ourselves gives the room away.
          const { events } = await this.#record.context(sessionId);
          const askedToMeet = events.some((e) => e.type === "question_prepared" && (e.payload as PayloadOf<"question_prepared">).issueKey === meetUsKey(before.currentAsk!));
          if (before.movesUnanswered > 0 && before.movesUnanswered % 2 === 0 && !askedToMeet) interp.gaveNothing = true;
          else {
            interp.offerTerms = [...interp.offerTerms, { termId: main0.termId, value: numericValue(main0, standing) }];
            interp.offerKind = "offer";
            interp.standsBy = true;
            interp.priceConcern = null;
          }
        }
        // An earlier, higher ask of ours quoted back ("X is too much") is never the counterparty offering more than the current ask.
        const n0 = before.view.negotiable;
        if (n0 && before.currentAsk !== null) {
          const quoted = (t: OfferTerm) =>
            t.termId === n0.termId && "amount" in t.value && (t.value.amount as number) !== before.currentAsk && before.askHistory.includes(t.value.amount as number);
          interp.offerTerms = interp.offerTerms.filter((t) => !quoted(t));
        }

        // A detail given now may settle an earlier offer that was waiting on it: carry that offer's amount forward.
        const n = before.view.negotiable;
        const awaitingDetail = before.lastCounterpartyCheck?.findings.some((f) => f.termId === n?.termId && f.status === "needs_clarification" && f.basis === "condition");
        if (n && awaitingDetail && (interp.offerKind === undefined || interp.offerKind === "offer") && !interp.offerTerms.some((t) => t.termId === n.termId) && interp.offerTerms.length > 0) {
          const earlier = before.lastCounterpartyCheck!.checkedTerms.find((t) => t.termId === n.termId);
          if (earlier) interp.offerTerms = [...interp.offerTerms, earlier];
        }

        const related: string[] = [inbound.event.id];
        let offerExtractedId: string | null = existingOfferId;
        if (existingOfferId) {
          related.push(existingOfferId);
        } else if (interp.offerTerms.length > 0 && interp.offerKind !== "budget_ceiling") {
          const previousOfferId = lastCounterpartyOfferId(await this.#record.context(sessionId), interp.offerKind ?? "offer");
          const offer = await writes.put(
            {
              id: newEventId(),
              type: "offer_extracted",
              channel: null,
              payload: {
                sourceMessageId: inbound.event.id,
                byPartyId: counterpartyId,
                terms: interp.offerTerms,
                termsHash: hashTerms(interp.offerTerms),
                kind: interp.offerKind === "enquiry" || interp.offerKind === "interest" ? interp.offerKind : "offer",
                previousOfferId,
                conditions: interp.offerConditions ?? [],
                correctsPrevious: interp.correctsPrevious === true && previousOfferId !== null,
              },
            },
            agent,
          );
          offerExtractedId = offer.id;
          related.push(offer.id);
        }
        // Requests the mandate does not cover are recorded as the counterparty's, never as the principal's terms.
        const requestedIds: string[] = [];
        const alreadyRequested = (await this.#record.read(sessionId, { viewer: "operator" })).filter((e) => e.type === "term_requested" && (e.payload as { sourceMessageId: string }).sourceMessageId === inbound.event.id);
        for (const t of interp.newTerms) {
          const previous = alreadyRequested.find((e) => (e.payload as { name: string }).name === t.name);
          if (previous) {
            requestedIds.push(previous.id);
            related.push(previous.id);
            continue;
          }
          const requested = await writes.put(
            { id: newEventId(), type: "term_requested", channel: null, payload: { sourceMessageId: inbound.event.id, byPartyId: counterpartyId, name: t.name, description: t.description, value: t.value } },
            agent,
          );
          requestedIds.push(requested.id);
          related.push(requested.id);
        }

        await this.#recordCounterparty(writes, { sessionId, inboundId: inbound.event.id, text: currentMessage, interp, failed: rephrase, agent, counterpartyId });
        await this.#recordFollowUp(writes, before, interp, inbound.event.id, input.contactNumber ?? null, agent);

        const state = projectState(await this.#record.context(sessionId));
        const deal = counterpartyDeal(state, interp);
        if (offerExtractedId) {
          const check = await this.#recordCheck(writes, state, offerExtractedId, deal.package, deal.check, requestedIds, agent);
          related.push(check.id);
        }
        turn.ctx = { sessionId, channel, agent, interp, inboundId: inbound.event.id, related, conversation, currentMessage, rephrase, language: input.language ?? null };
        turn.planned = await this.#plan(writes, turn.ctx);
        turn.planned.drafting.onDraft = input.onDraft;
        return turn.planned.drafting.brief;
      };

      let worded: { text: string; question: string | null } | null = null;
      // On a call: one short reading, the move, and words code has ready. Only what has no line there is worded by the agent.
      if (channel === "voice" && this.#spoken) {
        const quick = this.#quickReading(sessionId, readingInput);
        const heard = await quick.reading.catch(() => null);
        if (heard) {
          const { reading: full, asks: now, onlyNextStep, asksForLess, toldToAsk, wantsNow, doubted, choices } = expandReading(before.view, heard, quick.facts, currentMessage, await quick.matches(heard), before.askHistory, conversation.filter((m) => m.speaker === "counterparty" && m.text !== currentMessage).map((m) => m.text));
          // "Shall I take it to them?" "Yes, please check with them": when the principal still has to say yes, that is one.
          yesAndGoAhead = onlyNextStep && startsWithYes(currentMessage, before.view.acceptRequiresApproval && !(before.pendingFinal && approvedFor(before, before.pendingFinal.termsHash)));
          if (choices.length > 0) this.#choices.set(sessionId, choices);
          else priceForOurTerms(before.view, full, this.#choices.get(sessionId) ?? []);
          await readMessage(full);
          // They went on before hearing a word of the last reply: what they asked then is still to be answered.
          const earlier = this.#asked.get(sessionId);
          const asks = [...(earlier?.unheard && earlier.singly === quick.singly ? stillAsked(earlier.asks, now) : []), ...now];
          this.#asked.set(sessionId, { asks, singly: quick.singly, unheard: false });
          worded = await this.#sayPlanned(writes, turn.planned!.drafting, { asks, singly: quick.singly, asksForLess, toldToAsk, wantsNow, doubted, mood: moodOf(before.view, turn.ctx!.interp), language: input.language ?? null }, agent);
          worded ??= await this.#speak(writes, turn.planned!.drafting, agent, "Their latest message has been read and the move is decided. Word this reply to it.");
        }
      }
      if (!turn.planned) try {
        const { payload } = reading;
        const { recent_conversation: _history, counterparty_message: _message, ...context } = payload;
        void _history;
        void _message;
        worded = await runNegotiator(
          this.#agentConfig(reading),
          {
            readMessage: { schema: reading.schema, execute: (json) => this.#guard(capture, () => readMessage(json)) },
            sendReply: (draft) => (turn.planned ? this.#guard(capture, () => this.#review(writes, turn.planned!.drafting, draft, agent)) : Promise.resolve({ status: "not_ready" as const, problems: ["Call read_message with your reading of their latest message first."] })),
          },
          [...historyItems(conversation), readingContextItem(context), user(currentMessage)],
        );
      } catch {
        worded = null;
      }
      if (capture.error) throw capture.error;
      if (!turn.planned || !turn.ctx) {
        // The message could not be read. Record that for the operator, keep the session as it was and
        // send nothing: no guessed reply, no offer. Retrying the same message ID resumes this turn.
        if (!existingFailure(await this.#record.read(sessionId, { viewer: "operator" }), inbound.event.seq)) {
          await this.#recordCounterparty(writes, { sessionId, inboundId: inbound.event.id, text: currentMessage, interp: emptyInterpretation(), failed: true, agent, counterpartyId });
        }
        return { ok: false, code: "model_unavailable", message: "Kritva couldn't read that message just now. Nothing was sent. Try again." };
      }
      // A planned move always gets governed wording: the agent's accepted reply, or the checked fallback.
      if (worded && !worded.text) worded = null;
      else if (!worded && turn.planned.drafting.attempts < 2) worded = await this.#fallback(writes, turn.planned.drafting, agent);
      const interpretMs = turn.interpretMs;
      const actStarted = performance.now();
      const reply = await this.#deliver(writes, turn.ctx, turn.planned, worded);
      void actStarted;
      const composeMs = Math.round(performance.now() - started) - interpretMs;
      return {
        ok: true,
        reply,
        events: writes.created,
        state: projectState(await this.#record.context(sessionId)),
        timings: { interpretMs, composeMs: Math.max(0, composeMs), totalMs: Math.round(performance.now() - started) },
        endCall: reply !== null && channel === "voice" && turn.planned.plan.endCall === true,
      };
    } catch (error) {
      if (error instanceof WriteFailure) return { ok: false, code: error.code, message: error.message };
      throw error;
    }
  }

  /** The public context their message is read against. */
  async #readingInput(before: NegotiationState, messageId: string, message: string): Promise<InterpretInput> {
    const { sessionId, view } = before;
    const openQuestions = projectCounterparty(await this.#record.context(sessionId), view.negotiable?.termId ?? null)
      .questions.filter((q) => q.status === "asked" || q.status === "partial")
      .map((q) => ({ id: q.id, text: q.text }));
    // Follow-up details are read only where they can matter: accepting terms, waiting on the principal, or after a decline.
    const followUpReading = before.status === "awaiting_approval" || before.pendingFinal?.communicated === true || (before.outcome.kind === "no_agreement" && before.followUp.decision?.decision === "declined");
    return {
      view, publicTerms: publicDealTerms(before), subject: this.publicSubject(view), fulfillment: this.#listingDetails.get(view.mandate.caseId)?.fulfillment, lastStated: before.lastCommunicated,
      conversation: await this.#conversation(sessionId, messageId), message, locale: this.#locale, openQuestions, followUp: followUpReading ? { now: this.#now(), timeZone: this.#timeZone } : null,
    };
  }

  /**
   * On a call: starts reading what they have said so far while they pause, in case that is all of it. Nothing
   * is recorded or decided. The turn uses the reading only if it is about exactly these words, in exactly
   * this conversation; anything else is read afresh.
   */
  async prepareReply(input: { sessionId: string; text: string }): Promise<void> {
    if (!this.#spoken || !input.text.trim()) return;
    const ctx = await this.#record.context(input.sessionId);
    if (!ctx.mandate) return;
    this.#quickReading(input.sessionId, await this.#readingInput(projectState(ctx), "", input.text));
  }

  /** The short reading of their words. The same words, in the same conversation, are read once. */
  #quickReading(sessionId: string, input: InterpretInput): QuickReading {
    const llm = this.#spoken!;
    void this.#callLines(input.view).catch(() => undefined);
    // One thing at a time when the lines are ready: a question then matches exactly what answers it.
    const ready = this.#linesReady.get(this.#callLinesRequest(input.view).content);
    const facts = ready ? ready.facts.map((l) => l.en) : answerableFacts(input.view);
    const { payload, schema } = spokenReadRequest(input, facts);
    const content = JSON.stringify(payload);
    const earlier = this.#quick.get(sessionId);
    if (earlier?.content === content) return earlier;
    // Beside the reading, never after it: what is not back shortly after the reading is done without.
    const matches: FactMatch[] = [];
    let back = 0;
    const checks = Promise.all(factChecks(input.message, facts).map((check) => llm.generate({ purpose: "fact_check", system: check.system, messages: [{ role: "user", content: check.content }], schema: { name: "kritva_fact_check", jsonSchema: check.schema } })
      .then(({ json }) => { matches.push(...check.read(json)); back += 1; }, () => undefined)));
    const quick: QuickReading = {
      content, facts, singly: ready !== undefined,
      matches: async (heard) => {
        await Promise.race([checks, new Promise((done) => setTimeout(done, FACT_CHECK_GRACE_MS))]);
        // About to say she does not know: worth a moment more, since a check may still find that she does.
        if (matches.every((m) => m.fact === null) && asksUnknown(heard)) await Promise.race([checks, new Promise((done) => setTimeout(done, BEFORE_NOT_KNOWING_MS))]);
        return { matches: [...matches], complete: back > 0 && back === factChecks(input.message, facts).length };
      },
      reading: hedged(async (signal) => (await llm.generate({ purpose: "spoken_reading", system: SPOKEN_READ_PROMPT, messages: [{ role: "user", content }], schema: { name: "kritva_spoken_reading", jsonSchema: schema }, signal })).json, READING_STARTS),
    };
    // Read ahead and perhaps never used: a failure is dealt with by the turn that uses it.
    quick.reading.catch(() => { if (this.#quick.get(sessionId) === quick) this.#quick.delete(sessionId); });
    this.#quick.set(sessionId, quick);
    return quick;
  }

  /** The deal's facts and terms as lines Kritva can say, written once for a deal before anyone asks. */
  #callLinesRequest(view: MandateView) {
    const facts = answerableFacts(view);
    const terms = termStatements(view, this.#locale);
    const statements = [...facts, ...terms.map((t) => t.statement)];
    const { payload, schema } = callLinesRequest(view, statements, spokenWho(view, this.#publicName(view), "en"));
    return { facts, terms, statements, schema, content: JSON.stringify(payload) };
  }

  #callLines(view: MandateView): Promise<CallLines> {
    const llm = this.#spoken!;
    const { facts, terms, statements, schema, content } = this.#callLinesRequest(view);
    const earlier = this.#lines.get(content);
    if (earlier) return earlier;
    const made = (async (): Promise<CallLines> => {
      if (statements.length === 0) return { facts: [], statements: new Map(), terms: new Map() };
      const write = async () => readCallLines((await llm.generate({ purpose: "call_lines", system: CALL_LINES_PROMPT, messages: [{ role: "user", content }], schema: { name: "kritva_call_lines", jsonSchema: schema } })).json, statements);
      // A line that turns the deal round ("we want one built" for the one who builds it) is worse than none: each is read back against its statement.
      const wrong = async (lines: Map<number, SpokenLine[]>) => {
        const check = callLinesCheck(view, statements, lines);
        const { json } = await llm.generate({ purpose: "call_lines_check", system: check.system, messages: [{ role: "user", content: check.content }], schema: { name: "kritva_call_lines_check", jsonSchema: check.schema } });
        return check.read(json);
      };
      const lines = await write();
      const bad = await wrong(lines);
      if (bad.length > 0) {
        const again = await write();
        const still = new Set(await wrong(again));
        for (const number of bad) {
          const better = still.has(number) ? undefined : again.get(number);
          if (better) lines.set(number, better);
          else lines.delete(number);
        }
      }
      const ready: CallLines = {
        facts: facts.flatMap((_, i) => lines.get(i + 1) ?? []),
        statements: new Map(facts.flatMap((_, i) => (lines.has(i + 1) ? [[i + 1, joinLines(lines.get(i + 1)!)] as const] : []))),
        terms: new Map(terms.flatMap((t, i) => (lines.has(facts.length + i + 1) ? [[t.termId, joinLines(lines.get(facts.length + i + 1)!)] as const] : []))),
      };
      // A statement without lines would go missing from what she knows: then they are matched whole.
      if (facts.every((_, i) => lines.has(i + 1))) this.#linesReady.set(content, ready);
      return ready;
    })();
    this.#lines.set(content, made);
    made.catch(() => this.#lines.delete(content));
    return made;
  }

  /** The planned move in words code has ready, held to the same checks as any reply; null when it has none that pass. */
  async #sayPlanned(writes: Writer, d: Drafting, heard: { asks: SpokenAsk[]; singly?: boolean; asksForLess: boolean; toldToAsk?: boolean; wantsNow?: string[]; doubted?: boolean; mood: ReturnType<typeof moodOf>; language: string | null }, agent: Actor): Promise<{ text: string; question: string | null } | null> {
    const { language } = heard;
    if (language !== "hi" && language !== "en") return null;
    const { state, plan } = d;
    const needsLines = heard.asks.some((a) => a.fact !== null) || (plan.publicTermAnswers?.length ?? 0) > 0 || plan.declined.length > 0;
    // Written before the call; only a question in its first moments could find them unfinished.
    const none: CallLines = { facts: [], statements: new Map(), terms: new Map() };
    const lines = await Promise.race([this.#callLines(state.view).catch(() => none), new Promise<CallLines>((r) => setTimeout(() => r(none), needsLines ? 1_200 : 0))]);
    const reply = spokenReply({
      view: state.view, plan, language, who: spokenWho(state.view, d.publicPrincipalName, language), named: Boolean(d.publicPrincipalName), subject: d.subject,
      theirFigure: state.counterpartyAmounts.at(-1) ?? plan.statedBudget ?? state.counterpartySaidAmounts.findLast((a) => !state.askHistory.includes(a) && state.currentAsk !== null && a >= state.currentAsk / 5 && a <= state.currentAsk * 5) ?? null, price: state.currentAsk, ourFigures: state.askHistory, asksForLess: heard.asksForLess, toldToAsk: heard.toldToAsk === true, wantsNow: heard.wantsNow ?? [], doubted: heard.doubted === true,
      said: d.conversation.filter((m) => m.speaker === "agent").map((m) => m.text), asks: heard.asks, facts: heard.singly ? new Map(lines.facts.map((l, i) => [i + 1, l] as const)) : lines.statements, terms: lines.terms, mood: heard.mood, byPhone: state.onlyByPhone, locale: this.#locale,
    });
    if (!reply) return null;
    if (reply.ends) plan.endCall = true;
    const checked = await this.#checkDraft(writes, d, reply, agent, true);
    return checked.ok ? { text: checked.text, question: checked.question } : null;
  }

  /** What Kritva says first on a call, or when she rings back: from code when it has the words, else from the agent. */
  async #sayFirst(writes: Writer, d: Drafting, agent: Actor): Promise<{ text: string; question: string | null } | null> {
    if (!this.#spoken || d.brief.channel !== "voice") return null;
    const spoken = typeof d.brief.reply_language === "string" ? d.brief.reply_language : "";
    return this.#sayPlanned(writes, d, { asks: [], asksForLess: false, mood: null, // Hindi said on a call is Hindi, whichever letters the transcript used.
      language: /^Hindi\b/.test(spoken) ? "hi" : /^English/.test(spoken) ? "en" : d.plan.opening && spoken === "" ? "hi" : null }, agent);
  }

  /**
   * Other counterparties' live offers within the mandate's limits, for a session in a deal group.
   * Only numbers and terms cross sessions: never who made an offer or what they said.
   */
  async #competition(sessionId: string, state: NegotiationState): Promise<NegotiationState["competition"]> {
    const group = this.#groups?.groupOf(sessionId) ?? null;
    const n = state.view.negotiable;
    if (!group || group.concluded || !n) return null;
    const rivals: NonNullable<NegotiationState["competition"]>["rivals"] = [];
    for (const member of group.members) {
      if (member.sessionId === sessionId) continue;
      const ctx = await this.#record.context(member.sessionId);
      const offer = liveOffer(projectState(ctx), ctx);
      if (!offer || offer.withinLimits !== true || offer.amount === null) continue;
      rivals.push({ amount: offer.amount, otherTerms: offer.terms.filter((t) => t.termId !== n.termId) });
    }
    return { rivals, mayCite: state.view.authority.mayMentionOtherOffers() };
  }

  /**
   * Whether this reply may mention another counterparty's offer: only when the mandate allows it, a
   * comparable live offer is better than what this counterparty offered, Kritva is holding or
   * countering, and that value was not mentioned before in this session.
   */
  #chooseCitation(plan: Plan, state: NegotiationState, deal: DealInput, history: { events: RecordedEvent[] }): void {
    const n = state.view.negotiable;
    if (!n || !state.competition?.mayCite || (plan.move !== "counter" && plan.move !== "hold")) return;
    const rival = bestComparableRival(state, deal.package);
    const theirs = state.counterpartyAmounts.at(-1);
    if (rival === null || theirs === undefined || (n.direction === "up" ? theirs >= rival : theirs <= rival)) return;
    const citedBefore = history.events.some((e) => e.type === "decision" && (e.payload as PayloadOf<"decision">).competition?.cited === rival);
    if (!citedBefore) plan.competingAmount = rival;
  }

  /**
   * Plans, gates and sends one action. Authority is read fresh on every attempt and again just
   * before sending; if the mandate changed meanwhile, the action is planned again under the new
   * revision. Nothing reaches the counterparty without passing both gate phases.
   */
  async #plan(writes: Writer, ctx: ActContext): Promise<Planned> {
    let state = projectState(await this.#record.context(ctx.sessionId));
    state.competition = await this.#competition(ctx.sessionId, state);
    const deal = counterpartyDeal(state, ctx.interp);
    // Questions this message raised (prepared just now), which the strategy may ask before conceding.
    const history = await this.#record.context(ctx.sessionId);
    const counterparty = projectCounterparty(history, state.view.negotiable?.termId ?? null);
    const freshQuestions = writes.created
      .filter((e) => e.type === "question_prepared" && counterparty.questions.some((q) => q.id === e.id && q.status === "open"))
      .map((e) => {
        const q = e.payload as PayloadOf<"question_prepared">;
        return { questionId: e.id, text: q.text, kind: q.issueKind, purpose: q.purpose };
      });
    let plan: Plan;
    const allowance = projectAllowance(history, state.view, this.guidanceFor(state.view.mandate.caseId));
    try {
      plan = state.status === "paused"
        ? { ...basePlan("answer", { kind: "hold", reason: "The principal paused the negotiation." }, null), action: "pause" }
        : decide(state, ctx.interp, deal, { guidance: this.guidanceFor(state.view.mandate.caseId), freshQuestions, counterparty, listingAvailable: this.#available(state.view), allowance, locale: this.#locale });
    } catch {
      // A strategy failure never improvises: hold, offer nothing, and say we will come back.
      plan = { ...basePlan("answer", { kind: "hold", reason: "The strategy could not choose a move; nothing was offered." }, null), action: "wait", notice: "check_with_principal" };
    }
    plan.allowance = allowance;
    this.#chooseCitation(plan, state, deal, history);
    if (state.status === "paused") plan.notice = "paused";
    if (ctx.rephrase) plan.notice ??= "rephrase";
    // Kritva introduces itself once, on its first real reply (a pause notice doesn't count).
    plan.turnIndex = outboundCount(history);
    plan.introduce = !alreadyIntroduced(history) && plan.notice !== "paused" && plan.notice !== "ended";
    plan.outbound = ctx.channel === "voice" && state.calledThem;
    const prepared = state.mandateRevision;

    // A change while waiting for approval supersedes the pending request. A question, a goodbye or "I'm going
    // into a meeting" changes nothing: what the principal was asked still stands.
    const changesNothing = plan.move === "answer" && !plan.offer && !ctx.interp.endsNegotiation && ctx.interp.newTerms.length === 0 && (ctx.interp.offerConditions ?? []).length === 0
      && (ctx.interp.offerTerms.length === 0 || ctx.interp.offerKind === "enquiry" || ctx.interp.offerKind === "interest");
    if (state.status === "awaiting_approval" && plan.move !== "await_approval" && plan.move !== "closed" && !changesNothing) {
      await writes.put({ id: newEventId(), type: "status_changed", channel: null, payload: { from: "awaiting_approval", to: "active", reason: "The counterparty changed the terms; the pending approval no longer applies." } }, ctx.agent);
      plan.notice ??= "terms_changed";
      state = projectState(await this.#record.context(ctx.sessionId));
    }

    // Phase 1: the structured action against the mandate in force.
    const termsGate = gateTerms(state, plan, prepared);
    if (termsGate.decision !== "allow") {
      if (termsGate.decision === "needs_approval" && plan.offer) {
        await this.#recordGate(writes, plan, termsGate, "terms", null, ctx.agent);
        return this.#requestException(writes, state, plan, termsGate, ctx, { guidance: this.guidanceFor(state.view.mandate.caseId), freshQuestions, counterparty, locale: this.#locale });
      }
      // A blocked offer stays in the record as an internal offer, never as one the counterparty received.
      const blockedId = plan.offer && plan.offer.terms.length > 0 && hashTerms(plan.offer.terms) !== state.lastProposed?.termsHash ? await this.#recordOffer(writes, state, plan.offer, ctx.agent) : null;
      await this.#recordGate(writes, plan, termsGate, "terms", blockedId, ctx.agent);
      plan.action = termsGate.reasons.some((r) => r.rule === "paused") ? "pause" : termsGate.decision === "needs_clarification" ? "clarify" : "wait";
      if (termsGate.reasons.some((r) => r.rule === "paused")) plan.notice = "paused";
      else if (termsGate.decision === "needs_clarification") {
        for (const name of clarifyNames(state, plan)) if (!plan.clarify.includes(name)) plan.clarify.push(name);
        if (plan.clarify.length === 0) plan.notice ??= "check_with_principal";
      }
      plan.decision = { kind: "hold", reason: `No offer sent: ${termsGate.decision.replace("_", " ")} (${termsGate.reasons[0]?.detail ?? "gate"})`.slice(0, 500) };
      plan.offer = null;
      plan.referenceAmount = undefined;
      plan.publicTermAnswers = undefined;
      plan.acceptanceOf = null;
      if (plan.move !== "await_approval" && plan.move !== "closed") plan.move = "answer";
    }
    if (!plan.ask && plan.strategyQuestion) plan.ask = await this.#strategyQuestion(writes, counterparty, plan.strategyQuestion, ctx.inboundId, ctx.agent);
    plan.ask ??= selectQuestion(freshQuestions, plan);
    if (plan.ask && plan.action === "decline" && plan.declined.length === 0) plan.action = "ask";
    if (!plan.ask && plan.strategyQuestion && (plan.action === "ask" || plan.action === "clarify")) {
      plan.action = "answer";
      plan.decision.reason += " This question was already put to the counterparty.";
    }
    await writes.put({ id: newEventId(), type: "decision", channel: null, payload: this.#decisionPayload(plan, state, plan.ask ? [...ctx.related, plan.ask.questionId] : ctx.related, ctx.interp) }, ctx.agent);

    if (plan.move === "confirm_agreement" && plan.acceptanceOf) plan.approvalGranted = Boolean(approvedFor(state, plan.acceptanceOf.termsHash));
    // The deal is made with what the principal also said yes to, and it is said so.
    if (plan.move === "confirm_agreement" && plan.approvalGranted && state.alsoAgreed.length > 0) plan.alsoAgreed = state.alsoAgreed;
    if (plan.move === "state_final_terms" && plan.action === "propose" && (ctx.interp.offerConditions?.length ?? 0) > 0) plan.alongside = true;
    const offerIds = await this.#recordCommitments(writes, state, plan, ctx.inboundId, ctx.agent);
    return { plan, state, prepared, offerIds, exception: false, drafting: this.#drafting(state, plan, ctx.conversation, ctx.currentMessage, ctx.channel, ctx.language) };
  }

  /**
   * Sends the worded move under the authority it was prepared with. If the mandate changed or the
   * principal paused while the reply was being written, the move is planned again and worded again.
   */
  async #deliver(writes: Writer, ctx: ActContext, planned: Planned, worded: { text: string; question: string | null } | null): Promise<TurnResult["reply"]> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { plan, prepared, offerIds } = planned;
      if (planned.exception) {
        if (!worded) return null;
        await this.#recordGate(writes, plan, { decision: "allow", reasons: [], mandateRevision: planned.state.mandateRevision, termsHash: null, breachedRuleIds: [] }, "send", null, ctx.agent);
        const held = await writes.put({ id: newEventId(), type: "message", channel: ctx.channel, payload: { direction: "outbound", speakerPartyId: planned.state.view.principalId, text: worded.text, utteranceId: null, offerIds: [] } }, ctx.agent);
        await this.#afterSend(writes, plan, held.id, worded.question, ctx.agent);
        return { messageId: held.id, text: worded.text, offerIds: [], channel: ctx.channel };
      }
      // Send: the action may go only under the authority it was prepared with.
      const now = projectState(await this.#record.context(ctx.sessionId));
      const changed = now.mandateRevision !== prepared ? "stale_authority" : now.status === "paused" && plan.notice !== "paused" ? "paused" : null;
      if (changed) {
        await this.#recordGate(writes, plan, { decision: "block", reasons: [{ rule: changed, detail: changed === "paused" ? "The principal paused before sending." : "The mandate changed before sending; planning again." }], mandateRevision: prepared, termsHash: null, breachedRuleIds: [] }, "send", offerIds[0] ?? null, ctx.agent);
        planned = await this.#plan(writes, ctx);
        worded = await this.#speak(writes, planned.drafting, ctx.agent, "The situation changed while your reply was being written. Word this move instead; the earlier draft was not sent.");
        continue;
      }
      if (!worded) return null;
      const { text, question } = worded;
      await this.#recordGate(writes, plan, { decision: "allow", reasons: [], mandateRevision: prepared, termsHash: plan.offer ? hashTerms(plan.offer.terms) : null, breachedRuleIds: [] }, "send", offerIds[0] ?? null, ctx.agent);
      if (plan.move === "end_negotiation" && plan.end) {
        await writes.put(
          { id: newEventId(), type: "status_changed", channel: null, payload: { from: now.status, to: "no_agreement", reason: plan.end.reason, requestedBy: plan.end.requestedBy, unresolved: plan.end.unresolved } },
          ctx.agent,
        );
      }
      const reply = await writes.put(
        { id: newEventId(), type: "message", channel: ctx.channel, payload: { direction: "outbound", speakerPartyId: now.view.principalId, text, utteranceId: null, offerIds } },
        ctx.agent,
      );
      await this.#afterSend(writes, plan, reply.id, question, ctx.agent);
      return { messageId: reply.id, text, offerIds, channel: ctx.channel };
    }
    return null;
  }

  /**
   * The terms cross a limit the principal may waive. Record them as proposed but unsent, ask
   * the principal, and tell the counterparty only that we are checking. Nothing is offered.
   */
  async #requestException(writes: Writer, state: NegotiationState, plan: Plan, gate: GateResult, ctx: ActContext, context: StrategyContext): Promise<Planned> {
    const terms = plan.offer!.terms;
    const hash = hashTerms(terms);
    const reuse = state.lastProposed && state.lastProposed.termsHash === hash;
    const offerId = reuse
      ? state.lastProposed!.offerId
      : (await writes.put({ id: newEventId(), type: "offer_proposed", channel: null, payload: { byPartyId: state.view.principalId, basis: "final_terms", terms, termsHash: hash, previousOfferId: state.lastProposed?.offerId ?? null } }, ctx.agent)).id;
    await this.#recordCheck(writes, state, offerId, terms, checkProposal(state.space, terms), [], ctx.agent);
    await writes.put(
      {
        id: newEventId(),
        type: "approval_requested",
        channel: null,
        payload: {
          offerId,
          termsHash: hash,
          mandateRevision: state.mandateRevision,
          acceptanceId: null,
          purpose: "exception",
          breachedRuleIds: gate.breachedRuleIds,
          requestedAction: gate.breachedRuleIds.length > 0 ? "Offer these exact terms as a one-off exception. Your standing limits do not change." : "Agree to these exact terms, which is what they offered. Nothing is confirmed to them until you decide.",
          ...openRequestsOf(state, plan),
        },
      },
      ctx.agent,
    );
    await writes.put({ id: newEventId(), type: "status_changed", channel: null, payload: { from: state.status, to: "awaiting_approval", reason: "These terms need the principal's exception approval." } }, ctx.agent);
    await writes.put({ id: newEventId(), type: "decision", channel: null, payload: { kind: "request_approval", reason: gate.breachedRuleIds.length > 0 ? "The terms cross a limit the principal may approve an exception to; asking before offering." : "The principal decides on their offer; asking before anything is confirmed.", relatedEventIds: [...ctx.related, offerId] } }, ctx.agent);
    const holding = basePlan("await_approval", { kind: "request_approval", reason: "Waiting for the principal's exception decision." }, null);
    holding.notice = "check_with_principal";
    // Recap their offer as theirs, then the wrap-up starts: how long it stands.
    holding.recap = plan.leaving ? undefined : terms;
    const after = projectState(await this.#record.context(ctx.sessionId));
    if (plan.leaving) {
      holding.notice = null;
      holding.followUp = { step: "close", offerId, contact: after.onlyByPhone ? "call" : after.followUp.contact };
      holding.endCall = true;
    } else if (wrapUpStep(after, offerId, context) === "validity") {
      const question = after.onlyByPhone ? { key: FOLLOW_UP_KEYS.validity, kind: "follow_up" as const, ...VALIDITY_BY_PHONE } : { key: FOLLOW_UP_KEYS.validity, kind: "follow_up" as const, text: "How long does your offer stand?", purpose: "Find out how long their offer stands, for example whether it is good till tonight. Ask only this. Never suggest it is agreed." };
      holding.followUp = { step: "validity", offerId, contact: after.onlyByPhone ? "call" : after.followUp.contact };
      holding.ask = context.counterparty ? await this.#strategyQuestion(writes, context.counterparty as CounterpartyModel, question, ctx.inboundId, ctx.agent) : null;
    }
    return { plan: holding, state, prepared: state.mandateRevision, offerIds: [], exception: true, drafting: this.#drafting(state, holding, ctx.conversation, ctx.currentMessage, ctx.channel, ctx.language) };
  }

  /** After a reply is sent: the question it asked, and a wrap-up that is now said. */
  async #afterSend(writes: Writer, plan: Plan, messageId: string, question: string | null, agent: Actor): Promise<void> {
    if (plan.ask && question) {
      await writes.put({ id: newEventId(), type: "question_asked", channel: null, payload: { questionId: plan.ask.questionId, messageId, text: question } }, agent);
    }
    if (plan.followUp?.step === "close" && plan.followUp.offerId) {
      await writes.put({ id: newEventId(), type: "follow_up_noted", channel: null, payload: { offerId: plan.followUp.offerId, closed: true } }, agent);
    }
  }

  /**
   * Keeps what the counterparty said about following up: how long the offer stands (for the terms
   * waiting on the principal), how and when to reach them, and whether they may be contacted again.
   * A phone number is kept only when they gave it, or agreed to be called back on this call's number.
   */
  async #recordFollowUp(writes: Writer, before: NegotiationState, interp: Interpretation, messageId: string, contactNumber: string | null, agent: Actor): Promise<void> {
    const f = interp.followUp;
    if (!f) return;
    const normalized = (digits: string) => (digits.length === 10 ? `${this.#countryCode}${digits}` : digits);
    const callerNumber = contactNumber ? contactNumber.replace(/\D/g, "") : "";
    // On a phone call, "call me back" (or "on this number") means the line they are calling from.
    const callBackHere = f.useThisNumber || (f.contact === "call" && !f.phone);
    const given = f.phone ? normalized(f.phone) : callBackHere && callerNumber.length >= 10 ? normalized(callerNumber) : null;
    const phone = given && /^\d{10,15}$/.test(given) ? given : null;
    const contact = f.contact ?? (phone ? "call" : null);
    const offerId = before.pendingApproval?.offerId ?? before.pendingFinal?.offerId ?? null;
    const validity = offerId ? f.validity : null;
    if (validity === null && contact === null && phone === null && f.bestTime === null && f.keepContact === null) return;
    await writes.put(
      { id: newEventId(), type: "follow_up_noted", channel: null, payload: { sourceMessageId: messageId, offerId: validity ? offerId : null, validUntil: validity ? f.validUntil : null, validity, contact, phone, bestTime: f.bestTime, keepContact: f.keepContact } },
      agent,
    );
  }

  /** Records what the counterparty said and answered, then prepares questions from the updated context. */
  async #recordCounterparty(writes: Writer, input: { sessionId: string; inboundId: string; text: string; interp: Interpretation; failed: boolean; agent: Actor; counterpartyId: string }): Promise<void> {
    const kinds = new Set(["need", "constraint", "preference", "reason", "authority", "claim", "alternative", "budget", "final_position"]);
    // Only items whose quote really is in the message are kept; the counterparty's words are never paraphrased into a quote.
    const items = (input.interp.notes ?? [])
      .filter((n) => kinds.has(n.kind) && quoteAppearsIn(input.text, n.quote))
      .map((n) => ({ kind: n.kind as never, quote: n.quote, summary: n.summary, termId: n.termId, value: n.value, condition: n.condition, basis: n.basis }));
    // A resumed turn (its first attempt was cut off) keeps the reading it already recorded.
    const earlier = (await this.#record.context(input.sessionId)).events.filter((e) => (e.payload as { sourceMessageId?: string }).sourceMessageId === input.inboundId);
    const noted = earlier.some((e) => e.type === "counterparty_noted" && !(e.payload as { failed: boolean }).failed);
    if ((items.length > 0 || input.failed) && !noted) {
      await writes.put({ id: newEventId(), type: "counterparty_noted", channel: null, payload: { sourceMessageId: input.inboundId, failed: input.failed, items } }, input.agent);
    }
    const before = projectCounterparty(await this.#record.context(input.sessionId), null);
    for (const a of input.interp.answers ?? []) {
      const q = before.questions.find((x) => x.id === a.questionId && (x.status === "asked" || x.status === "partial"));
      if (!q || earlier.some((e) => e.type === "question_answered" && (e.payload as { questionId: string }).questionId === q.id)) continue;
      await writes.put(
        { id: newEventId(), type: "question_answered", channel: null, payload: { questionId: q.id, sourceMessageId: input.inboundId, quote: a.quote && quoteAppearsIn(input.text, a.quote) ? a.quote : null, resolution: a.resolution } },
        input.agent,
      );
    }
    const state = projectState(await this.#record.context(input.sessionId));
    const model = projectCounterparty(await this.#record.context(input.sessionId), state.view.negotiable?.termId ?? null);
    const n = state.view.negotiable;
    const nameOf = (id: string) => state.space.terms.find((t) => t.termId === id)?.name ?? id;
    const format = (amount: number) => (n ? formatValue(numericValue(n, amount), this.#locale) : String(amount));
    for (const q of prepareQuestions(model, nameOf, format, input.inboundId, n?.termId ?? null)) {
      await writes.put({ id: newEventId(), type: "question_prepared", channel: null, payload: q }, input.agent);
    }
  }

  async #recordGate(writes: Writer, plan: Plan, gate: GateResult, phase: "terms" | "wording" | "send", offerId: string | null, agent: Actor): Promise<void> {
    await writes.put(
      {
        id: newEventId(),
        type: "action_checked",
        channel: null,
        payload: {
          move: plan.move,
          phase,
          offerId,
          termsHash: gate.termsHash,
          mandateRevision: gate.mandateRevision,
          decision: gate.decision,
          reasons: gate.reasons.slice(0, 30).map((r) => ({ rule: r.rule.slice(0, 80), detail: r.detail.slice(0, 500) })),
        },
      },
      agent,
    );
  }

  /** Records offers, acceptance, approval requests and agreements implied by an allowed plan. */
  async #recordCommitments(writes: Writer, state: NegotiationState, plan: Plan, messageId: string, agent: Actor): Promise<string[]> {
    const offerIds: string[] = [];
    if (plan.offer) {
      const hash = hashTerms(plan.offer.terms);
      const reuse = state.lastProposed && state.lastProposed.termsHash === hash && state.lastProposed.basis === plan.offer.basis;
      const offerId = reuse ? state.lastProposed!.offerId : await this.#recordOffer(writes, state, plan.offer, agent, false);
      const existing = state.checks.get(offerId);
      if (!existing || existing.mandateRevision !== state.mandateRevision || existing.termsHash !== hash) {
        await this.#recordCheck(writes, state, offerId, plan.offer.terms, checkProposal(state.space, plan.offer.terms), [], agent);
      }
      offerIds.push(offerId);
    }

    const waiting = plan.move === "await_approval" && state.status === "awaiting_approval" ? state.pendingApproval : null;
    if (waiting && plan.openRequests?.length) {
      const { openRequests = [] } = openRequestsOf(state, plan);
      const all = [...new Set([...waiting.openRequests, ...openRequests])];
      // Asked again with what they added: the request the principal has open no longer says all of it.
      if (all.length > waiting.openRequests.length) {
        await writes.put({ id: newEventId(), type: "approval_requested", channel: null, payload: { offerId: waiting.offerId, termsHash: waiting.termsHash, mandateRevision: state.mandateRevision, acceptanceId: waiting.acceptanceId, purpose: waiting.purpose, breachedRuleIds: waiting.breachedRuleIds, ...(waiting.requestedAction ? { requestedAction: waiting.requestedAction } : {}), openRequests: all.slice(0, 20) } }, agent);
      }
    }

    if ((plan.move === "request_approval" || plan.move === "confirm_agreement") && plan.acceptanceOf) {
      const accepted = plan.acceptanceOf;
      const acceptance = await writes.put(
        { id: newEventId(), type: "acceptance_recorded", channel: null, payload: { offerId: accepted.offerId, termsHash: accepted.termsHash, messageId, byPartyId: state.view.counterpartyId } },
        agent,
      );
      if (plan.move === "request_approval") {
        await writes.put(
          { id: newEventId(), type: "approval_requested", channel: null, payload: { offerId: accepted.offerId, termsHash: accepted.termsHash, mandateRevision: state.mandateRevision, acceptanceId: acceptance.id, purpose: "acceptance", breachedRuleIds: [], requestedAction: "Agree to these exact terms, which the other party has accepted.", ...openRequestsOf(state, plan) } },
          agent,
        );
        await writes.put({ id: newEventId(), type: "status_changed", channel: null, payload: { from: state.status, to: "awaiting_approval", reason: "Counterparty accepted; waiting for the principal's approval." } }, agent);
      } else {
        // An approval the principal already gave for these exact terms covers the agreement.
        const approval = approvedFor(state, accepted.termsHash);
        const agreed = await this.#recordAgreement(writes, state, { offerId: accepted.offerId, terms: accepted.terms, termsHash: accepted.termsHash, acceptanceId: acceptance.id, approvalId: approval?.responseId ?? null }, agent);
        if (!agreed.recorded) {
          // Another counterparty got the deal first: this one is closed like the others, and told so.
          await writes.put({ id: newEventId(), type: "status_changed", channel: null, payload: { from: state.status, to: "no_agreement", reason: DEAL_ELSEWHERE_REASON, requestedBy: "system", outcome: "went_elsewhere" } }, agent);
          Object.assign(plan, basePlan("closed", { kind: "end", reason: DEAL_ELSEWHERE_REASON }, null), { notice: "ended" as const });
          return [];
        }
        await writes.put({ id: newEventId(), type: "status_changed", channel: null, payload: { from: state.status, to: "agreed", reason: "Counterparty accepted terms the principal authorized." } }, agent);
        plan.offer = { terms: accepted.terms, basis: "final_terms" };
      }
    }
    return offerIds;
  }

  /** Everything one reply's wording depends on: the plan, public content and the brief the agent reads. */
  #drafting(state: NegotiationState, plan: Plan, conversation: Conversation, currentMessage: string | null = null, channel: Channel = "text", language: string | null = null): Drafting {
    const subject = this.publicSubject(state.view);
    const publicPrincipalName = this.#publicName(state.view);
    const publicTerms = publicDealTerms(state);
    const offerInvitedRecently = invitedOfferRecently(conversation);
    const brief = composeBrief({ view: state.view, plan, publicTerms, publicPrincipalName, subject, theirName: this.#counterpartyNameFor?.(state.sessionId) ?? null, conversation, theirMessage: currentMessage, locale: this.#locale, outcome: state.outcome.kind, offerInvitedRecently, channel: channel === "voice" ? "voice" : "text", language });
    return {
      state, plan, conversation, currentMessage, subject, publicPrincipalName, publicTerms, offerInvitedRecently, brief,
      previousReply: [...conversation].reverse().find((c) => c.speaker === "agent")?.text ?? null,
      attempts: 0,
    };
  }

  /** The agent's model and settings for a run. Without a configured model, the structured model answers through the bridge. */
  #agentConfig(reading: { payload: Record<string, unknown>; schema: Record<string, unknown> } | null): AgentConfig {
    return this.#agentModel !== undefined
      ? { model: this.#agentModel, modelSettings: this.#agentModelSettings }
      : { model: new StructuredLlmAgentModel(this.#llm, reading) };
  }

  /**
   * A reply that code starts (a greeting, an approval result, an end, a re-planned move): the agent
   * words the brief through send_reply only. Any failure uses the checked fallback for the move.
   */
  async #speak(writes: Writer, d: Drafting, agent: Actor, event: string): Promise<{ text: string; question: string | null } | null> {
    const capture: { error: unknown } = { error: null };
    let worded: { text: string; question: string | null } | null = null;
    try {
      worded = await runNegotiator(this.#agentConfig(null), { sendReply: (draft) => this.#guard(capture, () => this.#review(writes, d, draft, agent)) }, [...historyItems(d.conversation), eventItem(event, d.brief)]);
    } catch {
      worded = null;
    }
    if (capture.error) throw capture.error;
    if (worded && worded.text) return worded;
    if (worded && !worded.text) return null;
    return d.attempts >= 2 ? null : this.#fallback(writes, d, agent);
  }

  /** Runs a tool body and keeps a record write failure, which must stop the turn rather than reach the model. */
  async #guard<T>(capture: { error: unknown }, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof WriteFailure) capture.error = error;
      throw error;
    }
  }

  /**
   * send_reply: check the agent's draft. Accepted wording ends the turn; a rejected draft goes back
   * with the reasons; after two rejected drafts the checked fallback is used. Nothing is relaxed.
   */
  async #review(writes: Writer, d: Drafting, draft: { text: string; question: string | null; skipQuestionBecause?: string | null }, agent: Actor): Promise<SendOutcome> {
    d.attempts += 1;
    const checked = await this.#checkDraft(writes, d, draft, agent);
    if (checked.ok) return { status: "accepted", text: checked.text, question: checked.question };
    if (d.attempts >= 2) {
      const fallback = await this.#fallback(writes, d, agent);
      return { status: "fallback", text: fallback?.text ?? "", question: fallback?.question ?? null };
    }
    // A draft that exposed something private never goes back to the model: only the reasons do.
    const exposed = checked.violations.some((v) => PRIVATE_RULES.has(v.rule));
    return {
      status: "rejected",
      problems: checked.violations.map((v) => (exposed ? v.detail.replace(/\s*\(".*"\)$/, "") : v.detail)),
      rejected_draft: exposed ? null : checked.draft,
    };
  }

  /**
   * The code checks and the reviewer on one draft. Two kinds of problem:
   * - hard limits (amounts, commitments, private content, the exact read-back, invented facts or claims):
   *   the draft is blocked and recorded, and the checked fallback is used if a rewrite still breaks one;
   * - style (an unasked question, a repeated sentence or opener, a fragment, a turn not answered): the
   *   writer is asked once for a better reply, and the rewrite is sent even if it still has them. Style
   *   never forces the template fallback; the conversation guide is what shapes it.
   */
  async #checkDraft(writes: Writer, d: Drafting, composed: { text: string; question: string | null; skipQuestionBecause?: string | null }, agent: Actor, trustedRewording = false): Promise<{ ok: true; text: string; question: string | null } | { ok: false; violations: Array<{ rule: string; detail: string }>; draft: string }> {
    const { state, plan, conversation, currentMessage, subject, publicPrincipalName, publicTerms, previousReply } = d;
    const fail = async (text: string, violations: Array<{ rule: ReplyViolation["rule"]; detail: string }>, record = true) => {
      if (record) await this.#block(writes, text, violations, agent);
      return { ok: false as const, violations, draft: text };
    };
    const style: Array<{ rule: ReplyViolation["rule"]; detail: string }> = [];
    // On a call a rewrite costs them a silence, so there only what changes the substance is asked again.
    const voice = d.brief.channel === "voice";
    const styleRule = (detail: string, essential = false) => {
      if (essential || !voice) style.push({ rule: "style", detail });
    };
    let draft = clean(composed.text);
    if (!draft) return fail(composed.text, [{ rule: "action_mismatch", detail: "The reply was empty." }], false);
    let insertedTerms: string | null = null;
    let question = plan.ask?.text ?? null;
    if (plan.ask) {
      // The agent words the selected question itself; a single closing question in the text is the question.
      const lastSentence = draft.split(/(?<=[.!?])\s+/).at(-1);
      const embedded = lastSentence?.endsWith("?") && draft.indexOf("?") === draft.lastIndexOf("?") ? lastSentence : null;
      const separate = composed.question ? clean(composed.question) : null;
      const phrased = separate && draft.endsWith(separate) ? separate : (embedded ?? separate);
      if (phrased && /^[^?]+\?$/.test(phrased) && phrased.length <= 500 && (embedded || !draft.includes("?"))) question = phrased;
      // The writer may leave out a selected question the conversation already answers, saying why; it stays unasked.
      else if (!phrased && !draft.includes("?") && composed.skipQuestionBecause) question = null;
      else if (plan.ask.purpose || phrased || draft.includes("?")) {
        styleRule("The reply did not ask exactly one question for the selected objective.");
        question = null;
      }
    }
    if (question) draft = dropDuplicateInvitation(draft, question);
    if (previousReply && opener(draft) === opener(previousReply)) styleRule("The reply opened the same way as your previous reply. Open differently.");
    // A reply is the answer, said after Kritva has worked it out: it never asks them to wait or says it
    // is checking right now (the person represented decides after the conversation).
    if (ASKS_TO_WAIT.test(draft)) styleRule("Never ask them to wait or say you are checking right now. Say what happens next instead (for example that you'll check and come back to them).", true);
    // One language and its own script per reply: a word in another script (Tamil in an English reply) is wrong.
    const replyLanguage = typeof d.brief.reply_language === "string" ? d.brief.reply_language : null;
    const stray = strayScript(draft, replyLanguage);
    if (stray) return fail(draft, [{ rule: "wrong_script", detail: `The reply must be in ${replyLanguage} only, in its own script, but it has ${stray} script in it. Write every word in ${replyLanguage}.` }], false);
    // Their own sentence said back whole is not a reply, whoever wrote it that way.
    if (currentMessage && echoes(draft, currentMessage)) return fail(draft, [{ rule: "style", detail: "The reply repeats their own sentence. Answer it in your own words." }], false);
    const madeUp = inventedTime(draft, [currentMessage ?? "", ...conversation.map((m) => m.text), ...state.view.publicFacts, ...state.view.defaultPackage.map((t) => formatValue(t.value, this.#locale)), state.followUp.bestTime ?? ""]);
    if (madeUp) return fail(draft, [{ rule: "invented_time", detail: `Nobody said "${madeUp}". Never set a time yourself: ask them, or say it will be arranged.` }], false);
    // The side that receives the price lets it go *for* an amount; without "में" the Hindi says Kritva pays it.
    if (state.view.principalSide === "receives") draft = draft.replace(/(\p{Sc}\s?\d[\d,.]*\d|\d[\d,]*\d(?:\s+रुपये|\s+रुपए))\s+(दे (?:सकती|सकता|दूँगी|दूंगी))/gu, "$1 में $2");
    // The other way round when they pay: "X में दे सकती" would be handing the goods over at X.
    if (state.view.principalSide === "pays") draft = draft.replace(/(\p{Sc}\s?\d[\d,.]*\d|\d[\d,]*\d(?:\s+रुपये|\s+रुपए)?)\s+में\s+(दे (?:सकती|सकता|दूँगी|दूंगी))/gu, "$1 $2");
    // While paused or ended, nothing that negotiates reaches them.
    if ((plan.notice === "paused" || plan.notice === "ended") && (findAmounts(draft).length > 0 || draft.includes("?"))) {
      return fail(draft, [{ rule: "action_mismatch", detail: `The conversation is ${plan.notice}: mention no amount, offer or question.` }]);
    }
    const exactTerms = plan.move === "state_final_terms" || plan.move === "confirm_agreement";
    // A read-back that forgot to ask whether it is right only lacks its question: add it in their language.
    if (plan.move === "state_final_terms" && draft.split(EXACT_TERMS_SLOT).length === 2 && !draft.includes("?")) {
      const ask = IS_THIS_RIGHT[replyLanguage ?? ""];
      if (ask) draft = `${draft.trim().replace(/[\s,;:।.]+$/u, "")}${/^(?:Hindi|Marathi|Bengali)$/.test(replyLanguage!) ? "।" : "."} ${ask}`;
    }
    const framing = draft.split(EXACT_TERMS_SLOT);
    if (exactTerms && plan.offer && framing.length === 2 && onlyKnownFigures(framing.join(" "), plan.offer.terms, subject) && (plan.move !== "state_final_terms" || framing[1]!.includes("?") || (!NOT_LATIN.test(framing.join(" ")) && /\bconfirm\b/i.test(framing[1]!)))) {
      const foreign = NOT_LATIN.test(framing.join(" "));
      const terms = speakTerms(state.view, plan.offer.terms, this.#locale, !foreign, replyLanguage === "Hindi");
      const [before, after] = framing as [string, string];
      // Inside a sentence ("The agreed terms are ...") the subject is not capitalised.
      const midSentence = !foreign && before.trim().length > 0 && !/[.!?:।]\s*$/.test(before);
      const lead = subject && midSentence ? subjectInSentence(subject) : subject;
      insertedTerms = clean(lead ? `${lead}, ${terms}` : terms);
      // A comma continues the sentence; any other words after the terms start a new, capitalised one.
      const rest = after.trimStart();
      // "... [[TERMS]] instead." keeps a short trailing word in the same sentence rather than starting a new one with it.
      // In another script, a question or thanks right after the terms needs a pause; words that belong to them (a case ending, a verb) do not.
      const ending = foreign ? (/^(?:क्या|आपका|आपके|thank|thanks|धन्यवाद|शुक्रिया|நன்றி)/iu.test(rest) ? `। ${rest}` : after) : !rest || /^[.!?,;:]/.test(rest) || /^(?:instead|then|too|as well)\b/i.test(rest) ? after : `. ${rest.charAt(0).toUpperCase()}${rest.slice(1)}`;
      draft = clean(before + insertedTerms + ending);
      if (!/[.!?।]["'”’)]?$/.test(draft)) draft = `${draft}.`;
    } else if (exactTerms || framing.length !== 1) {
      return fail(draft, [{ rule: "missing_condition", detail: "The reply did not leave one slot for the complete checked terms." }]);
    }
    if (question && !draft.includes(question)) {
      if (draft.includes("?")) {
        styleRule("The reply asked a different question from the selected move.");
        question = null;
      } else if (NOT_LATIN.test(draft) && !NOT_LATIN.test(question)) {
        // The selected question is written in English; pasted onto a Hindi or Tamil reply it mixes languages.
        styleRule("Ask the selected question yourself, in the language of your reply, at the end.");
        question = null;
      } else draft = `${draft} ${question}`;
    }
    // Checked on the words the other party will read, after the terms are in place.
    const repeated = repeatedSentence(insertedTerms ? draft.replace(insertedTerms, "") : draft, conversation);
    if (repeated) styleRule(`You already said "${repeated}". Say it in new words or leave it out.`);
    // A closing invitation that hands the turn back is the guide's "way forward", not a new question to block.
    const ownWords = draft;
    if (plan.introduce) {
      const opening = draft.split(/(?<=[.!?])\s+/, 2).join(" ");
      // The fixed introduction is English: put in front of a reply in another script it would mix languages.
      if (!NAMES_KRITVA.test(opening) && !NOT_LATIN.test(opening)) draft = `${introduction(state.view, publicPrincipalName)} ${draft}`;
      else if (!NAMES_KRITVA.test(opening) && /\p{Script=Devanagari}/u.test(opening)) styleRule("Introduce yourself first, as Kritva, and say who you are speaking for.", true);
      // Another script writes the name or role its own way, so only Latin wording is matched.
      else if (!NOT_LATIN.test(opening) && !quoteAppearsIn(opening, publicPrincipalName || principalLabel(state.view))) styleRule("The introduction must say whose assistant Kritva is, using who_you_represent.");
    }
    const wording = gateWording(state, plan, draft);
    if (wording.decision !== "allow") return fail(draft, wording.reasons.map((r) => ({ rule: r.rule as ReplyViolation["rule"], detail: r.detail })));
    if (ownWords.replace(/\p{Sc}?\s?[\d,]+(?:\.\d+)?/gu, " ").split(/\s+/).filter((w) => /\p{L}/u.test(w)).length < 4) {
      styleRule("Reply in a complete, friendly sentence that responds to what they said, not a bare amount or fragment.");
    }
    // The value they asked about belongs in the answer; a general terms question right after the price was said skips the price.
    const lastReply = [...conversation].reverse().find((m) => m.speaker === "agent")?.text ?? "";
    const priceJustSaid = state.currentAsk !== null && findAmounts(lastReply).includes(state.currentAsk);
    // The first time the price matters to the answer, they hear it.
    const priceNeverSaid = state.currentAsk !== null && !conversation.some((m) => m.speaker === "agent" && findAmounts(m.text).includes(state.currentAsk!));
    if (priceNeverSaid && (plan.lead === "our_price" || ["answer_enquiry", "price_pressure", "explain_price", "compare_terms", "hold"].includes(plan.move)) && !findAmounts(draft).includes(state.currentAsk!)) {
      styleRule("They have not heard the current price from you yet: tell them what it is.", true);
    }
    const answers = plan.publicTermAnswers ?? [];
    for (const answer of answers) {
      if (priceJustSaid && answers.length > 1 && answer.termId === state.view.negotiable?.termId) continue;
      const value = answer.value;
      const given = value.type === "money" ? findAmounts(draft).includes(value.amount as number) : (value.type === "text" || value.type === "date_text") ? normalizeForQuoteMatch(draft).includes(normalizeForQuoteMatch(value.value)) : true;
      if (!given) styleRule("Give the value they asked about.", true);
    }
    // A figure they gave (an offer, a budget, an amount they asked about) is acknowledged as theirs before ours.
    const theirFigure = plan.move === "counter" ? (plan.respondingTo ?? plan.statedBudget ?? plan.enquiredAmount) : undefined;
    if (theirFigure !== undefined && theirFigure !== null && !findAmounts(draft).includes(theirFigure)) {
      styleRule(`Acknowledge the figure they gave (${state.view.negotiable ? formatValue(numericValue(state.view.negotiable, theirFigure), this.#locale) : theirFigure}) as theirs before your offer.`);
    }
    // Checked wording put into their language: the code checks above still hold its amounts, commitments and script.
    if (trustedRewording) return { ok: true, text: draft, question };
    const checkedTerms = (plan.offer?.terms ?? []).map((t) => `${state.space.terms.find((x) => x.termId === t.termId)?.name ?? t.termId}: ${formatValue(t.value, this.#locale)}`);
    const permittedFacts = [...state.view.publicFacts];
    // Every current public term is shared with the other party, so restating it is never an invented fact.
    for (const term of publicTerms) {
      const definition = state.view.terms.get(term.termId)!;
      permittedFacts.push(`Current public ${definition.name}: ${formatValue(term.value, this.#locale)}${definition.description ? ` (${definition.description})` : ""}`);
    }
    const arrangement = fulfillmentFact(state, publicTerms, this.#listingDetails.get(state.view.mandate.caseId)?.fulfillment, this.#locale);
    if (arrangement) permittedFacts.push(arrangement);
    permittedFacts.push(`Kritva is the assistant of ${publicPrincipalName || principalLabel(state.view)}.`);
    // True of every negotiation: the person represented set the terms, so a hold may say so without inventing anything.
    permittedFacts.push(`${publicPrincipalName || principalLabel(state.view)} set the price and terms, and Kritva works within them.`);
    for (const answer of plan.publicTermAnswers ?? []) {
      const name = state.view.terms.get(answer.termId)!.name;
      permittedFacts.push(`${answer.basis === "opening" ? "Originally listed" : "Current public"} ${name}: ${formatValue(answer.value, this.#locale)}`);
    }
    const n = state.view.negotiable;
    if (n && state.currentAsk !== null && state.currentAsk !== n.opening) {
      permittedFacts.push(`The original public price was ${formatValue(numericValue(n, n.opening), this.#locale)}; ${formatValue(numericValue(n, state.currentAsk), this.#locale)} is the current offer to them, moved from it toward theirs.`);
    }
    if (plan.openForDiscussion) permittedFacts.push("The current terms are still open for discussion.");
    if (plan.move === "confirm_agreement") permittedFacts.push("With the agreement recorded, payment and handover are the remaining steps, to be arranged between the parties.");
    if (plan.move === "end_negotiation" && plan.end?.requestedBy === "principal") permittedFacts.push(`${publicPrincipalName || principalLabel(state.view)} decided not to go ahead; there is no agreement.`);
    if (plan.listingAvailable !== undefined) permittedFacts.push(`The listed subject is ${plan.listingAvailable ? "still available" : "no longer available"}.`);
    // Around an approval: what the represented person decided, and any words they asked to pass on.
    // Named both ways the reply may name them: the public name, or the role label.
    const who = publicPrincipalName ? `${principalLabel(state.view)} (${publicPrincipalName})` : principalLabel(state.view);
    const step = plan.followUp?.step;
    if (step === "approved" && plan.approvalGranted) permittedFacts.push(`${who} has approved these exact terms. Nothing is agreed until the other party says yes again.`);
    for (const name of [...plan.unresolved, ...(plan.willCheck ?? []), ...(plan.openRequests ?? [])]) permittedFacts.push(`${name} is not confirmed or decided yet; Kritva can ask ${who} about it.`);
    if (state.status === "awaiting_approval" || plan.move === "request_approval" || plan.move === "await_approval") permittedFacts.push(`${who} has not decided yet, so nothing is final. Kritva will ${state.onlyByPhone ? "call the other party back" : "get back to the other party"} once ${who} decides.`);
    for (const name of plan.notIncluded ?? []) permittedFacts.push(`${who} did not agree to what the other party asked for: ${name}. These terms are without it.`);
    for (const name of plan.alsoAgreed ?? []) permittedFacts.push(`${who} also said yes to what the other party asked for: ${name}.`);
    if (plan.willCheck) permittedFacts.push(`Kritva will check with ${who} and get back to the other party.`);
    if (step === "countered") permittedFacts.push(`${who} can do these terms instead of the ones the other party accepted.`);
    if (step === "declined") permittedFacts.push(`${who} can't do the terms the other party accepted. There is no agreement.`);
    if (step === "close" || step === "validity" || step === "contact" || step === "phone") permittedFacts.push(`These terms wait for ${who}'s approval. Kritva will get back to the other party once ${who} decides.`);
    if (plan.followUp?.messageFromPrincipal) permittedFacts.push(`${who} asked Kritva to pass this on: "${plan.followUp.messageFromPrincipal}"`);
    if (subject) permittedFacts.push(subject);
    if (style.length === 0 || d.attempts >= 2) d.onDraft?.(draft);
    const language = await languageCheck(this.#llm, {
      // The checker reviews generated words. The inserted terms already passed the structured gate and the final code check.
      reply: insertedTerms ? draft.replace(insertedTerms, EXACT_TERMS_SLOT) : draft,
      principal: publicPrincipalName || principalLabel(state.view),
      principalNames: [principalLabel(state.view), publicPrincipalName ?? ""],
      validatedTermsMarker: insertedTerms ? EXACT_TERMS_SLOT : undefined,
      checkedTerms,
      permittedFacts,
      declinedTerms: plan.declined.map((x) => state.space.terms.find((t) => t.termId === x.termId)?.name ?? x.termId),
      currentMessage,
      counterpartyWords: conversation.filter((c) => c.speaker === "counterparty").map((c) => c.text),
      publicAmounts: state.view.negotiable ? [...new Set(state.askHistory)].map((amount) => formatValue(numericValue(state.view.negotiable!, amount), this.#locale)) : [],
      statedBudget: plan.statedBudget !== undefined && state.view.negotiable ? formatValue(numericValue(state.view.negotiable, plan.statedBudget), this.#locale) : null,
      questionObjective: question ? (plan.ask?.purpose ?? null) : null,
      selectedQuestion: question,
      action: { move: plan.move, notice: plan.notice, opening: plan.opening === true, approvalGranted: plan.approvalGranted === true, outcome: state.outcome.kind, followUp: plan.followUp?.step ?? null },
    });
    if (!language.ok) return fail(draft, [{ rule: "language_unavailable" as ReplyViolation["rule"], detail: "The language check could not run, so the composed reply was not used." }]);
    const hard = language.concerns.filter((c) => !STYLE_CONCERNS.has(c.type));
    for (const c of language.concerns.filter((x) => STYLE_CONCERNS.has(x.type))) styleRule(`Language check: ${c.type.replace(/_/g, " ")} ("${c.quote.slice(0, 120)}")`);
    if (hard.length > 0) {
      return fail(draft, hard.map((c) => ({ rule: `language_${c.type}` as ReplyViolation["rule"], detail: `Language check: ${c.type.replace(/_/g, " ")} ("${c.quote.slice(0, 120)}")` })));
    }
    // Style is asked about once; a rewrite is sent as written.
    if (style.length > 0 && d.attempts < 2) return fail(draft, style, false);
    return { ok: true, text: draft, question };
  }

  /** Checked template wording for the planned move, built only from the plan and public content. */
  async #fallback(writes: Writer, d: Drafting, agent: Actor): Promise<{ text: string; question: string | null } | null> {
    const { state, plan, subject, publicPrincipalName, offerInvitedRecently, previousReply } = d;
    const priceJustSaid = state.currentAsk !== null && previousReply !== null && previousReply !== undefined && findAmounts(previousReply).includes(state.currentAsk);
    let fallback = templateReply(state.view, plan, this.#locale, subject, publicPrincipalName, { offerInvitedRecently, priceJustSaid });
    for (let shift = 1; previousReply && shift < 3 && (opener(fallback) === opener(previousReply) || repeatedSentence(fallback, d.conversation)); shift += 1) {
      fallback = templateReply(state.view, { ...plan, turnIndex: (plan.turnIndex ?? 0) + shift }, this.#locale, subject, publicPrincipalName, { offerInvitedRecently, priceJustSaid });
    }
    if (plan.ask && !fallback.includes(plan.ask.text)) fallback = `${fallback} ${plan.ask.text}`;
    const fallbackGate = gateWording(state, plan, fallback);
    if (fallbackGate.decision === "allow") {
      // The checked wording, said the way Kritva talks and in their language, if that passes every check too.
      const reworded = await this.#reword(writes, d, fallback, agent);
      return reworded ?? { text: fallback, question: plan.ask && fallback.includes(plan.ask.text) ? plan.ask.text : null };
    }
    await this.#block(writes, fallback, fallbackGate.reasons.map((r) => ({ rule: r.rule as ReplyViolation["rule"], detail: r.detail })), agent);
    // Never leave the turn silent because one checked sentence failed: send the rest when it passes on its own.
    const sentences = fallback.split(/(?<=[.!?])\s+/);
    for (let i = 0; i < sentences.length && sentences.length > 1; i += 1) {
      const rest = sentences.filter((_, j) => j !== i).join(" ");
      if (gateWording(state, plan, rest).decision === "allow") return { text: rest, question: plan.ask && rest.includes(plan.ask.text) ? plan.ask.text : null };
    }
    return null;
  }

  /**
   * One model call that says checked fallback wording the way Kritva talks, in the conversation's language.
   * It must carry exactly the same amounts and pass every code check a draft passes. In English the language
   * reviewer reads it too, since the fixed wording can be sent instead. In another language the reviewer is
   * skipped: refusing the rewording there would put an English sentence into their conversation. It is tried
   * twice; then null, and the fixed wording is sent.
   */
  async #reword(writes: Writer, d: Drafting, checked: string, agent: Actor): Promise<{ text: string; question: string | null } | null> {
    const { state, plan } = d;
    let source = checked;
    if (plan.move === "state_final_terms" || plan.move === "confirm_agreement") {
      const terms = plan.offer ? speakTerms(state.view, plan.offer.terms, this.#locale) : null;
      if (!terms || !source.includes(terms)) return null;
      source = source.replace(terms, EXACT_TERMS_SLOT);
    }
    const sameAmounts = (a: string, b: string) => JSON.stringify([...new Set(findAmounts(a))].sort()) === JSON.stringify([...new Set(findAmounts(b))].sort());
    const brief = d.brief as { channel?: unknown; reply_language?: unknown; who_you_represent?: unknown };
    const inTheirLanguage = typeof brief.reply_language === "string" && !/^english/i.test(brief.reply_language);
    const handsBack = !source.includes("?") && plan.action !== "wait" && !plan.opening && !plan.notice && ["counter", "hold", "price_pressure", "answer", "answer_public_terms", "explain_price", "acknowledge_budget", "answer_enquiry", "explore_objection", "compare_terms"].includes(plan.move);
    for (let attempt = 0; attempt < (inTheirLanguage ? 2 : 1); attempt += 1) {
      try {
        const response = await this.#llm.generate({
          purpose: "reword_checked_reply",
          system: REWORD_PROMPT,
          // A reply that neither closes nor already asks something still hands the turn back (the guide's way forward).
          messages: [{ role: "user", content: JSON.stringify({ checked_reply: source, hand_back: handsBack, their_message: typeof brief.reply_language === "string" ? null : d.currentMessage, channel: brief.channel ?? "text", reply_language: brief.reply_language ?? null, who_you_represent: brief.who_you_represent ?? null, recent_conversation: d.conversation.filter((m) => m.speaker === "agent").slice(-2) }, null, 2) }],
          schema: { name: "kritva_reworded_reply", jsonSchema: REPLY_SCHEMA },
        });
        const { text } = (response.json ?? {}) as { text?: unknown };
        if (typeof text !== "string" || !text.trim() || !sameAmounts(text, source)) continue;
        const result = await this.#checkDraft(writes, d, { text, question: null }, agent, inTheirLanguage);
        if (result.ok) return { text: result.text, question: result.question };
      } catch {
        continue;
      }
    }
    return null;
  }

  /** Records an agent offer (with its previous version and tactic). With check: also its deal-space check. */
  async #recordOffer(writes: Writer, state: NegotiationState, offer: NonNullable<Plan["offer"]>, agent: Actor, check = true): Promise<string> {
    const hash = hashTerms(offer.terms);
    const event = await writes.put(
      { id: newEventId(), type: "offer_proposed", channel: null, payload: { byPartyId: state.view.principalId, basis: offer.basis, terms: offer.terms, termsHash: hash, previousOfferId: state.lastProposed?.offerId ?? null, tactic: offer.tactic ?? null } },
      agent,
    );
    if (check) await this.#recordCheck(writes, state, event.id, offer.terms, checkProposal(state.space, offer.terms), [], agent);
    return event.id;
  }

  /** The decision record: the action, the package assessment behind it, and what it was decided under. */
  #decisionPayload(plan: Plan, state: NegotiationState, related: string[], interp?: Interpretation) {
    return {
      kind: plan.decision.kind,
      reason: plan.decision.reason.slice(0, 500),
      relatedEventIds: related.slice(0, 20),
      action: plan.action ?? null,
      assessment: plan.assessment ? { verdict: plan.assessment.verdict, drivers: plan.assessment.drivers.map((d) => d.slice(0, 500)) } : null,
      mandateRevision: state.mandateRevision,
      guidance: this.guidanceFor(state.view.mandate.caseId).id,
      ...(plan.toCheck?.length ? { toCheck: plan.toCheck.slice(0, 20) } : {}),
      allowance: plan.allowance
        ? { earned: plan.allowance.earned, used: plan.allowance.used, remaining: plan.allowance.remaining, entries: plan.allowance.entries.slice(-30).map((e) => ({ offerId: e.offerId, kind: e.kind, commitment: e.commitment.slice(0, 500), earned: e.earned, used: e.used })) }
        : null,
      competition: plan.competingAmount !== undefined || state.competition?.rivals.length ? { limit: state.view.negotiable ? limitFor(state, state.view.negotiable.termId, publicDealTerms(state)) : null, cited: plan.competingAmount ?? null } : null,
      ...(interp ? { interpretation: { intent: interp.intent, offerKind: interp.offerKind ?? null, pressure: interp.pressure ?? null, priceConcern: interp.priceConcern ?? null, asksPrivateInfo: interp.asksPrivateInfo } } : {}),
    };
  }

  /** A guidance question (e.g. for "what's your lowest?"): prepared once, asked at most once. */
  async #strategyQuestion(writes: Writer, model: CounterpartyModel, q: NonNullable<Plan["strategyQuestion"]>, inboundId: string, agent: Actor): Promise<Plan["ask"]> {
    const issueKey = q.key ?? `strategy:${q.kind}`;
    const existing = model.questions.find((x) => x.issueKey === issueKey);
    if (existing) return existing.status === "open" ? { questionId: existing.id, text: existing.text, purpose: existing.purpose } : null;
    const prepared = await writes.put({ id: newEventId(), type: "question_prepared", channel: null, payload: { issueKey, issueKind: q.kind, purpose: q.purpose, text: q.text, relatedEventIds: [inboundId] } }, agent);
    return { questionId: prepared.id, text: q.text, purpose: q.purpose };
  }

  async #recordCheck(writes: Writer, state: NegotiationState, offerId: string, terms: OfferTerm[], check: DealCheck, requestedTermIds: string[], agent: Actor): Promise<RecordedEvent> {
    return writes.put(
      {
        id: newEventId(),
        type: "proposal_checked",
        channel: null,
        payload: {
          offerId,
          checkedTerms: terms,
          termsHash: hashTerms(terms),
          mandateRevision: state.mandateRevision,
          requestedTermIds,
          result: check.result,
          findings: check.findings.map((f) => ({ ...f, termId: f.basis === "new_term" && f.termId !== null && !state.space.terms.some((t) => t.termId === f.termId) ? null : f.termId, detail: f.detail.slice(0, 500) })),
        },
      },
      agent,
    );
  }

  /**
   * The principal changes the mandate. Earlier checks are never reused: the latest proposals
   * from both sides are checked again against the new revision, and a pending approval whose
   * terms no longer fit stops being pending.
   */
  reviseMandate(input: { sessionId: string; mandate: ConfirmedMandate; reason: string; draftId?: string | null; mandateSource?: { mandateId: string; revision: number } | null }): Promise<{ ok: true; state: NegotiationState; events: RecordedEvent[] } | TurnError> {
    // Not queued behind a running turn: a confirmed revision takes effect at once, and a turn in
    // flight re-reads authority before it sends anything.
    return (async () => {
      const before = projectState(await this.#record.context(input.sessionId));
      const principal: Actor = { kind: "principal", partyId: before.view.principalId };
      const agent: Actor = { kind: AGENT, partyId: before.view.principalId };
      const writes = new Writer(this.#record, input.sessionId);
      try {
        await writes.put({ id: newEventId(), type: "mandate_revised", channel: null, payload: { mandate: input.mandate, mandateRevision: before.mandateRevision + 1, mandateSource: input.mandateSource ?? null, reason: input.reason, draftId: input.draftId ?? null } }, principal);
        const after = projectState(await this.#record.context(input.sessionId));
        const rechecks: Array<{ offerId: string; terms: OfferTerm[] }> = [];
        if (after.lastProposed) rechecks.push({ offerId: after.lastProposed.offerId, terms: after.lastProposed.terms });
        if (after.lastCounterpartyCheck) rechecks.push({ offerId: after.lastCounterpartyCheck.offerId, terms: after.lastCounterpartyCheck.checkedTerms });
        const results = new Map<string, DealCheck>();
        for (const r of rechecks) {
          const check = checkProposal(after.space, r.terms);
          results.set(r.offerId, check);
          await this.#recordCheck(writes, after, r.offerId, r.terms, check, [], agent);
        }
        const pending = after.pendingApproval;
        if (after.status === "awaiting_approval" && pending) {
          const recheck = results.get(pending.offerId);
          const stillWaivable = recheck?.result === "conflicts" && pending.purpose === "exception" && recheck.findings.every((f) => f.status !== "conflict" || (f.ruleId !== null && after.view.authority.exceptionFor(f.ruleId) === "with_approval"));
          if (recheck?.result === "fits" || stillWaivable) {
            // The request was made under the old revision; ask again under the new one.
            await writes.put(
              { id: newEventId(), type: "approval_requested", channel: null, payload: { offerId: pending.offerId, termsHash: pending.termsHash, mandateRevision: after.mandateRevision, acceptanceId: pending.acceptanceId, purpose: pending.purpose, ...(pending.openRequests.length > 0 ? { openRequests: pending.openRequests } : {}), breachedRuleIds: stillWaivable ? recheck!.findings.filter((f) => f.status === "conflict").map((f) => f.ruleId!) : [], requestedAction: pending.requestedAction || "Approve these exact terms under the revised mandate." } },
              agent,
            );
          } else {
            await writes.put({ id: newEventId(), type: "status_changed", channel: null, payload: { from: "awaiting_approval", to: "active", reason: "The mandate changed and the pending terms no longer fit it." } }, agent);
          }
        }
        return { ok: true as const, state: projectState(await this.#record.context(input.sessionId)), events: writes.created };
      } catch (error) {
        if (error instanceof WriteFailure) return { ok: false as const, code: error.code, message: error.message };
        throw error;
      }
    })();
  }

  async #block(writes: Writer, draftText: string, violations: ReplyViolation[], agent: Actor): Promise<void> {
    await writes.put({ id: newEventId(), type: "reply_blocked", channel: null, payload: { draftText, violations } }, agent);
  }

  /** The channel reports what it delivered. Only then does an offer count as communicated. */
  async reportDelivery(input: { sessionId: string; messageId: string; channel: Channel; status: "delivered" | "interrupted" | "failed"; deliveredText?: string | null; audioStartMs?: number | null }): Promise<RecordedEvent | TurnError> {
    const result = await this.#record.append(
      input.sessionId,
      { id: `delivery_${input.messageId}`, type: "delivery_reported", channel: input.channel, payload: { messageId: input.messageId, status: input.status, deliveredText: input.deliveredText ?? null, audioStartMs: input.audioStartMs ?? null } },
      { kind: "system", partyId: null },
    );
    if (!result.ok) return { ok: false, code: result.error.code === "write_failed" ? "write_failed" : "invalid_event", message: result.error.message };
    const asked = this.#asked.get(input.sessionId);
    if (asked && input.status === "interrupted" && !input.deliveredText?.trim()) asked.unheard = true;
    return result.event;
  }

  /**
   * Realtime voice: checks words the voice model said on its own (a conversation answer or a short
   * acknowledgement before a deal turn). Only public amounts, the counterparty's own figures and
   * amounts already offered may appear, and no agreement, approval or commitment may be claimed.
   */
  async checkVoiceWords(sessionId: string, text: string, theirWords = ""): Promise<ReplyViolation[]> {
    const ctx = await this.#record.context(sessionId);
    if (!ctx.mandate) return [];
    return voiceWordsViolations(projectState(ctx), text, findAmounts(theirWords));
  }

  /** Realtime voice: an acknowledgement spoken before a deal turn, kept as a transcript fragment (never a message). */
  async recordVoiceFragment(input: { sessionId: string; text: string; utteranceId: string }): Promise<RecordedEvent | TurnError> {
    const ctx = await this.#record.context(input.sessionId);
    if (!ctx.mandate) return { ok: false, code: "session_not_found", message: "The session does not exist." };
    const principalId = projectState(ctx).view.principalId;
    const result = await this.#record.append(
      input.sessionId,
      { id: newEventId(), type: "transcript_fragment", channel: "voice", payload: { utteranceId: input.utteranceId, speakerPartyId: principalId, text: input.text.slice(0, 10_000) } },
      { kind: AGENT, partyId: principalId },
    );
    if (!result.ok) return { ok: false, code: result.error.code === "write_failed" ? "write_failed" : "invalid_event", message: result.error.message };
    return result.event;
  }

  /**
   * Realtime voice: a conversation turn the voice model answered itself from public facts (a greeting,
   * small talk, a repeat, a listed detail). Recorded like any turn (their message, a decision, the
   * check and the reply as spoken) so the engine always sees the whole conversation. The reply was
   * already spoken, so a failed check is recorded as a block and returned for the caller to correct.
   */
  recordVoiceAnswer(input: { sessionId: string; buyerText: string; replyText: string; messageId: string; utteranceId?: string | null }): Promise<{ ok: true; violations: ReplyViolation[]; replyId: string } | TurnError> {
    return this.#serialize(input.sessionId, async () => {
      const ctx = await this.#record.context(input.sessionId);
      if (!ctx.mandate) return { ok: false, code: "session_not_found", message: "The session does not exist." };
      const state = projectState(ctx);
      const counterparty: Actor = { kind: "counterparty", partyId: state.view.counterpartyId };
      const agent: Actor = { kind: AGENT, partyId: state.view.principalId };
      const writes = new Writer(this.#record, input.sessionId);
      try {
        const inbound = await writes.put(
          { id: input.messageId, type: "message", channel: "voice", payload: { direction: "inbound", speakerPartyId: state.view.counterpartyId, text: input.buyerText.slice(0, 2_000), utteranceId: input.utteranceId ?? null, offerIds: [] } },
          counterparty,
        );
        const violations = voiceWordsViolations(state, input.replyText);
        const plan = basePlan("answer", { kind: "answer", reason: "Answered in conversation by the voice agent from public facts." }, null);
        await writes.put({ id: newEventId(), type: "decision", channel: null, payload: { kind: "answer", reason: plan.decision.reason, relatedEventIds: [inbound.id], action: "answer", assessment: null, mandateRevision: state.mandateRevision, guidance: this.guidanceFor(state.view.mandate.caseId).id } }, agent);
        await this.#recordGate(writes, plan, { decision: violations.length ? "block" : "allow", reasons: violations.map((v) => ({ rule: v.rule, detail: v.detail })), mandateRevision: state.mandateRevision, termsHash: null, breachedRuleIds: [] }, "send", null, agent);
        const reply = await writes.put({ id: newEventId(), type: "message", channel: "voice", payload: { direction: "outbound", speakerPartyId: state.view.principalId, text: input.replyText.slice(0, 10_000), utteranceId: null, offerIds: [] } }, agent);
        return { ok: true, violations, replyId: reply.id };
      } catch (error) {
        if (error instanceof WriteFailure) return { ok: false, code: error.code, message: error.message };
        throw error;
      }
    });
  }

  /** Realtime voice: a short reply the engine already checked elsewhere (a correction line), recorded as spoken. */
  recordVoiceLine(input: { sessionId: string; text: string; reason: string }): Promise<{ ok: true; replyId: string } | TurnError> {
    return this.#serialize(input.sessionId, async () => {
      const ctx = await this.#record.context(input.sessionId);
      if (!ctx.mandate) return { ok: false, code: "session_not_found", message: "The session does not exist." };
      const state = projectState(ctx);
      const agent: Actor = { kind: AGENT, partyId: state.view.principalId };
      const writes = new Writer(this.#record, input.sessionId);
      try {
        const violations = voiceWordsViolations(state, input.text);
        if (violations.length) return { ok: false, code: "invalid_event", message: "The line did not pass the outgoing check." };
        const plan = basePlan("answer", { kind: "answer", reason: input.reason }, null);
        await writes.put({ id: newEventId(), type: "decision", channel: null, payload: { kind: "answer", reason: input.reason, relatedEventIds: [], action: "answer", assessment: null, mandateRevision: state.mandateRevision, guidance: this.guidanceFor(state.view.mandate.caseId).id } }, agent);
        await this.#recordGate(writes, plan, { decision: "allow", reasons: [], mandateRevision: state.mandateRevision, termsHash: null, breachedRuleIds: [] }, "send", null, agent);
        const reply = await writes.put({ id: newEventId(), type: "message", channel: "voice", payload: { direction: "outbound", speakerPartyId: state.view.principalId, text: input.text, utteranceId: null, offerIds: [] } }, agent);
        return { ok: true, replyId: reply.id };
      } catch (error) {
        if (error instanceof WriteFailure) return { ok: false, code: error.code, message: error.message };
        throw error;
      }
    });
  }

  /**
   * The principal answers a pending approval request: approve, counter with new terms, or decline
   * ("rejected" is the older word for declined). Identity comes from the calling route. Nothing here
   * records an agreement: after an approval the counterparty is asked again, and only their yes closes
   * the deal. The follow-up goes out now when they can hear it (a live call, or the chat); when they
   * asked for a call, the result says a call-back is needed.
   */
  respondToApproval(input: { sessionId: string; requestId: string; decision: "approved" | "rejected" | "countered" | "declined"; note?: string | null; message?: string | null; counterTerms?: OfferTerm[] | null; channel?: Channel; expected?: { offerId?: string | null; mandateRevision?: number | null } }): Promise<DecisionResult | TurnError> {
    return this.#serialize(input.sessionId, async () => {
      const started = performance.now();
      const context = await this.#record.context(input.sessionId);
      const state = projectState(context);
      if (state.status === "paused") return { ok: false, code: "not_pending", message: "Resume the negotiation before answering approvals." };
      const pending = state.pendingApproval;
      if (!pending || pending.requestId !== input.requestId) {
        if (state.status === "no_agreement" && contactState(context) !== null) return { ok: false, code: "reserved_elsewhere", message: "This deal was already agreed with another counterparty." };
        return { ok: false, code: "not_pending", message: "That approval request is no longer pending." };
      }
      // The decision applies only to the exact offer version and mandate revision the principal saw.
      if ((input.expected?.offerId && input.expected.offerId !== pending.offerId) || (input.expected?.mandateRevision && input.expected.mandateRevision !== state.mandateRevision)) {
        return { ok: false, code: "not_pending", message: "The terms or instructions changed since you opened this request. Review the current request." };
      }
      const decision = input.decision === "rejected" ? "declined" : input.decision;
      const principal: Actor = { kind: "principal", partyId: state.view.principalId };
      const agent: Actor = { kind: AGENT, partyId: state.view.principalId };
      const pendingTerms = context.offerTerms(pending.offerId)!.terms;

      // A counter must be a complete, different package that Kritva may offer under the mandate in force.
      let counter: OfferTerm[] | null = null;
      if (decision === "countered") {
        const changes = input.counterTerms ?? [];
        // The same terms again are a real answer when they also asked for something: yes to these, without that.
        const withoutExtras = pending.openRequests.length > 0;
        if (changes.length === 0 && !withoutExtras) return { ok: false, code: "invalid_counter", message: "Give the terms you want to offer instead." };
        let terms = pendingTerms;
        for (const t of changes) {
          if (!state.view.terms.has(t.termId)) return { ok: false, code: "invalid_counter", message: "That counter names a term these instructions don't have." };
          terms = withTerm(terms, t.termId, t.value);
        }
        if (hashTerms(terms) === pending.termsHash && !withoutExtras) return { ok: false, code: "invalid_counter", message: "That counter is the same as the offer. Approve it instead." };
        const gate = gateTerms(state, basePlan("state_final_terms", { kind: "state_final_terms", reason: "The principal's counter." }, { terms, basis: "final_terms" }), state.mandateRevision);
        if (gate.decision !== "allow") return { ok: false, code: "invalid_counter", message: `Kritva can't offer that under your current instructions: ${gate.reasons[0]?.detail ?? "it doesn't fit them"}` };
        counter = terms;
      }

      // An approval may be refused before anything is written (for example the item is already held for someone else).
      if (decision === "approved") {
        const allowed = await this.#onApproved(state, pending);
        if (!allowed.ok) return { ok: false, code: "not_pending", message: allowed.message };
      }

      const writes = new Writer(this.#record, input.sessionId);
      try {
        const counterOfferId = counter ? await this.#recordOffer(writes, state, { terms: counter, basis: "final_terms" }, agent) : null;
        // The decision is saved before it can affect anything.
        const response = await writes.put(
          { id: newEventId(), type: "approval_responded", channel: null, payload: { requestId: pending.requestId, offerId: pending.offerId, termsHash: pending.termsHash, mandateRevision: state.mandateRevision, decision, note: input.note ?? null, counterOfferId, messageToCounterparty: input.message?.trim() || null } },
          principal,
        );
        if (decision === "declined") {
          await writes.put({ id: newEventId(), type: "status_changed", channel: null, payload: { from: state.status, to: "no_agreement", reason: "The principal declined these terms.", requestedBy: "principal", outcome: "declined_by_principal" } }, agent);
        } else {
          await writes.put({ id: newEventId(), type: "status_changed", channel: null, payload: { from: state.status, to: "active", reason: decision === "approved" ? "The principal approved; the counterparty is asked to confirm again." : "The principal countered with new terms." } }, agent);
        }
        await writes.put({ id: newEventId(), type: "decision", channel: null, payload: { kind: decision === "approved" ? "state_final_terms" : decision === "countered" ? "counter" : "end", reason: decision === "approved" ? "Principal approved; follow up and agree only on their yes." : decision === "countered" ? "Principal countered; put the new terms to them." : "Principal declined the terms.", relatedEventIds: [response.id], action: decision === "declined" ? "end" : "propose", mandateRevision: state.mandateRevision } }, agent);

        const after = projectState(await this.#record.context(input.sessionId));
        // Someone Kritva rang who has never written has no chat open, whatever they said they prefer: the way back is the phone.
        const askedForCall = after.onlyByPhone || after.followUp.contact === "call" || after.followUp.contact === "whatsapp";
        const phone = (askedForCall ? after.followUp.phone : null) ?? (askedForCall || (after.calledThem && after.followUp.contact === null) ? this.#callBackNumberFor?.(input.sessionId)?.replace(/\D/g, "") : null) ?? null;
        const via: "text" | "voice" | "call" = after.callConnected ? "voice" : phone ? "call" : "text";
        const sent = via === "call" ? null : await this.#sendFollowUp(writes, after, via, false);
        return {
          ok: true,
          reply: sent?.reply ?? null,
          endCall: false,
          followUp: { via, phone: via === "call" ? phone : null },
          events: writes.created,
          state: projectState(await this.#record.context(input.sessionId)),
          timings: { interpretMs: 0, composeMs: 0, totalMs: Math.round(performance.now() - started) },
        };
      } catch (error) {
        if (error instanceof WriteFailure) return { ok: false, code: error.code, message: error.message };
        throw error;
      }
    });
  }

  /**
   * Says the principal's decision to the counterparty, once: at a call-back's start, or right after the
   * decision when they can hear it. Null when there is nothing to follow up on.
   */
  followUp(input: { sessionId: string; channel: Channel; callBack: boolean }): Promise<{ ok: true; reply: TurnResult["reply"] } | TurnError> {
    return this.#serialize(input.sessionId, async () => {
      const state = projectState(await this.#record.context(input.sessionId));
      const writes = new Writer(this.#record, input.sessionId);
      try {
        const sent = await this.#sendFollowUp(writes, state, input.channel, input.callBack);
        return { ok: true, reply: sent?.reply ?? null };
      } catch (error) {
        if (error instanceof WriteFailure) return { ok: false, code: error.code, message: error.message };
        throw error;
      }
    });
  }

  /** No answer after the retry: the follow-up lapses and the negotiation ends without agreement. */
  lapseFollowUp(input: { sessionId: string; reason?: string }): Promise<{ ok: true; state: NegotiationState } | TurnError> {
    return this.#serialize(input.sessionId, async () => {
      const state = projectState(await this.#record.context(input.sessionId));
      if (state.status === "agreed" || state.status === "no_agreement" || state.status === "ended") return { ok: true, state };
      const result = await this.#record.append(
        input.sessionId,
        { id: newEventId(), type: "status_changed", channel: null, payload: { from: state.status, to: "no_agreement", reason: (input.reason ?? "The follow-up could not reach them.").slice(0, 500), requestedBy: "system", outcome: "lapsed" } },
        { kind: "system", partyId: null },
      );
      if (!result.ok) return { ok: false, code: result.error.code === "write_failed" ? "write_failed" : "invalid_event", message: result.error.message };
      return { ok: true, state: projectState(await this.#record.context(input.sessionId)) };
    });
  }

  /** The follow-up move for the principal's latest decision, gated and worded, and sent on the channel given. */
  async #sendFollowUp(writes: Writer, state: NegotiationState, channel: Channel, callBack: boolean): Promise<{ reply: TurnResult["reply"] } | null> {
    const d = state.followUp.decision;
    if (!d || state.followUp.followedUp) return null;
    const ctx = await this.#record.context(state.sessionId);
    const agent: Actor = { kind: AGENT, partyId: state.view.principalId };
    const offerId = d.decision === "countered" ? d.counterOfferId : d.decision === "approved" ? d.offerId : null;
    const terms = offerId ? ctx.offerTerms(offerId)?.terms ?? null : null;
    // How long their offer stands carries over from an earlier round (a counter), so it is judged here too.
    const validUntil = state.followUp.validUntil;
    const step = d.decision;
    let plan: Plan;
    if (d.decision === "declined") {
      plan = basePlan("end_negotiation", { kind: "end", reason: "The principal declined these terms." }, null);
      plan.action = "end";
      plan.end = { requestedBy: "principal", reason: "The principal declined these terms.", unresolved: [], line: null };
      const model = projectCounterparty(ctx, state.view.negotiable?.termId ?? null);
      plan.ask = await this.#strategyQuestion(writes, model, keepContactQuestion(d.responseId), d.responseId, agent);
    } else {
      if (!terms) return null;
      plan = basePlan("state_final_terms", { kind: "state_final_terms", reason: d.decision === "approved" ? "The principal approved: ask them to confirm again; only their yes records the agreement." : "The principal countered: put the new terms to them." }, { terms, basis: "final_terms" });
      plan.action = "propose";
      plan.approvalGranted = d.decision === "approved";
      if (plan.approvalGranted && state.alsoAgreed.length > 0) plan.alsoAgreed = state.alsoAgreed;
      if (d.decision === "countered" && state.notIncluded.length > 0) plan.notIncluded = state.notIncluded;
    }
    plan.followUp = { step, callBack, contact: state.followUp.contact, expired: validUntil !== null && Date.parse(validUntil) < this.#now().getTime(), messageFromPrincipal: d.messageToCounterparty };
    plan.introduce = callBack;
    const offerIds: string[] = [];
    if (plan.offer && offerId) {
      // The terms still go through the gate: an exception clears only its named rules.
      const gate = gateTerms(state, plan, state.mandateRevision);
      await this.#recordGate(writes, plan, gate, "terms", offerId, agent);
      if (gate.decision !== "allow") {
        plan = basePlan("answer", { kind: "hold", reason: "The decided terms no longer pass the gate." }, null);
        plan.notice = "check_with_principal";
      } else offerIds.push(offerId);
    }
    const conversation = await this.#conversation(state.sessionId, null);
    const event = callBack ? "You are calling them back with the decision of the person you represent." : "The person you represent has decided.";
    const drafting = this.#drafting(state, plan, conversation, null, channel);
    const worded = (await this.#sayFirst(writes, drafting, agent)) ?? (await this.#speak(writes, drafting, agent, event));
    const current = projectState(await this.#record.context(state.sessionId));
    if (!worded || current.mandateRevision !== state.mandateRevision || current.status === "paused") return { reply: null };
    await this.#recordGate(writes, plan, { decision: "allow", reasons: [], mandateRevision: state.mandateRevision, termsHash: plan.offer ? hashTerms(plan.offer.terms) : null, breachedRuleIds: [] }, "send", offerIds[0] ?? null, agent);
    const sent = await writes.put({ id: newEventId(), type: "message", channel, payload: { direction: "outbound", speakerPartyId: state.view.principalId, text: worded.text, utteranceId: null, offerIds } }, agent);
    await this.#afterSend(writes, plan, sent.id, worded.question, agent);
    await writes.put({ id: newEventId(), type: "follow_up_attempted", channel: null, payload: { responseId: d.responseId, channel: channel === "voice" && callBack ? "call" : "text", attempt: 1, outcome: "sent" } }, agent);
    return { reply: { messageId: sent.id, text: worded.text, offerIds, channel } };
  }

  /**
   * The principal is about to approve these terms. A hook for work across negotiations (for example
   * reserving the item for this counterparty). It runs before anything is written, so a refusal
   * leaves the record untouched; on its own it allows every approval and records nothing.
   */
  async #onApproved(state: NegotiationState, pending: NonNullable<NegotiationState["pendingApproval"]>): Promise<{ ok: true } | { ok: false; message: string }> {
    // Several counterparties: approving an accepted package holds the deal for this one until their
    // yes concludes it. The first approval wins; a second is refused before anything is recorded.
    if (!this.#groups || pending.purpose !== "acceptance") return { ok: true };
    const group = this.#groups.groupOf(state.sessionId);
    if (!group) return { ok: true };
    // A hold whose negotiation has since ended without agreement (they said no, or it lapsed) is let go.
    const holder = group.reservation?.sessionId;
    if (holder && holder !== state.sessionId) {
      const status = (await this.#record.context(holder)).status;
      if (status === "no_agreement" || status === "ended") this.#groups.release(holder, "That negotiation ended without agreement.");
    }
    const held = this.#groups.reserve(state.sessionId, { offerId: pending.offerId, termsHash: pending.termsHash, approvalId: null });
    if (held.ok) return { ok: true };
    return { ok: false, message: held.code === "concluded" ? "This deal was already agreed with another counterparty." : "Another counterparty holds this deal. You can approve this one if that falls through." };
  }

  /**
   * The one place an agreement is recorded: a single append. An optional claim (for example an item
   * lock across negotiations) runs first; when it fails nothing is written and false comes back.
   */
  async #recordAgreement(writes: Writer, state: NegotiationState, a: { offerId: string; terms: OfferTerm[]; termsHash: string; acceptanceId: string; approvalId: string | null }, agent: Actor, claim?: () => Promise<boolean>): Promise<{ recorded: boolean }> {
    if (claim && !(await claim())) return { recorded: false };
    const event: NewEvent = { id: newEventId(), type: "agreement_recorded", channel: null, payload: { offerId: a.offerId, terms: a.terms, termsHash: a.termsHash, mandateRevision: state.mandateRevision, acceptanceId: a.acceptanceId, approvalId: a.approvalId, ...(state.alsoAgreed.length > 0 ? { alsoAgreed: state.alsoAgreed.slice(0, 40) } : {}) } };
    const group = this.#groups?.groupOf(state.sessionId) ?? null;
    if (!group || !this.#groups) {
      await writes.put(event, agent);
      return { recorded: true };
    }
    // In a deal group the group's conclusion commits in the same transaction, or neither is saved.
    const result = await this.#record.append(state.sessionId, event, agent, { alsoWrite: this.#groups.concludeWrite(state.sessionId, { offerId: a.offerId, termsHash: a.termsHash }) });
    if (!result.ok) {
      if (result.error.code === "group_conflict") return { recorded: false };
      throw new WriteFailure(result.error.code === "write_failed" ? "write_failed" : "invalid_event", `agreement_recorded rejected: ${result.error.message}`);
    }
    if (result.created) writes.created.push(result.event);
    const winner = state.sessionId;
    // The others are closed after this turn returns (each through its own turn queue).
    this.#closing = this.#closing.then(() => this.#closeOthers(group.groupId, group.mandateId, winner)).catch(() => undefined);
    return { recorded: true };
  }

  async #closeOthers(groupId: string, mandateId: string, winner: string): Promise<void> {
    const group = this.#groups?.groups().find((g) => g.groupId === groupId);
    if (!group) return;
    for (const m of group.members) {
      if (m.sessionId === winner) continue;
      await this.closeForDealElsewhere({ sessionId: m.sessionId }).catch(() => undefined);
    }
    await this.#onDealConcluded?.({ groupId, mandateId, sessionId: winner });
  }

  /** Resolves once the other sessions of a concluded deal are closed (for tests and orderly shutdown). */
  async settled(): Promise<void> {
    let seen: Promise<unknown> | null = null;
    while (seen !== this.#closing) {
      seen = this.#closing;
      await seen;
    }
  }

  /**
   * The deal went to another counterparty: close this session politely. The wording is code's, said in
   * their language: the news, nothing about the other deal, and a request to keep their contact.
   */
  closeForDealElsewhere(input: { sessionId: string }): Promise<TurnResult | TurnError> {
    return this.#serialize(input.sessionId, async () => {
      const started = performance.now();
      const ctx = await this.#record.context(input.sessionId);
      if (!ctx.mandate) return { ok: false, code: "session_not_found", message: "The session does not exist." };
      const state = projectState(ctx);
      if (state.status === "agreed" || state.status === "no_agreement" || state.status === "ended") return { ok: false, code: "not_pending", message: "The negotiation has already finished." };
      const system: Actor = { kind: "system", partyId: null };
      const agent: Actor = { kind: AGENT, partyId: state.view.principalId };
      const writes = new Writer(this.#record, input.sessionId);
      const channel = lastChannel(ctx.events);
      try {
        const plan = basePlan("end_negotiation", { kind: "end", reason: DEAL_ELSEWHERE_REASON }, null);
        plan.action = "end";
        plan.end = { requestedBy: "principal", reason: DEAL_ELSEWHERE_REASON, unresolved: [], line: null, elsewhere: true };
        await writes.put({ id: newEventId(), type: "decision", channel: null, payload: this.#decisionPayload(plan, state, []) }, agent);
        await writes.put({ id: newEventId(), type: "status_changed", channel: null, payload: { from: state.status, to: "no_agreement", reason: DEAL_ELSEWHERE_REASON, requestedBy: "system", outcome: "went_elsewhere" } }, system);
        const who = this.#publicName(state.view) || principalLabel(state.view);
        const ask = channel === "voice" ? "Can I keep your number in case it falls through?" : "Would you like to leave your number in case it falls through?";
        const news = `${channel === "voice" ? "Sorry to cut in. " : ""}I've just heard from ${who}: they've agreed terms with someone else, so I can't take this one further. ${ask}`;
        const text = await this.#fixedLine(writes, state, plan, news, channel, agent);
        await this.#recordGate(writes, plan, { decision: "allow", reasons: [], mandateRevision: state.mandateRevision, termsHash: null, breachedRuleIds: [] }, "send", null, agent);
        const sent = await writes.put({ id: newEventId(), type: "message", channel, payload: { direction: "outbound", speakerPartyId: state.view.principalId, text, utteranceId: null, offerIds: [] } }, agent);
        this.#onSessionClosedElsewhere?.(input.sessionId);
        return {
          ok: true,
          reply: { messageId: sent.id, text, offerIds: [], channel },
          events: writes.created,
          state: projectState(await this.#record.context(input.sessionId)),
          timings: { interpretMs: 0, composeMs: 0, totalMs: Math.round(performance.now() - started) },
        };
      } catch (error) {
        if (error instanceof WriteFailure) return { ok: false, code: error.code, message: error.message };
        throw error;
      }
    });
  }

  /**
   * After a session closed because the deal went elsewhere, their next message answers "can I keep
   * your number?". Read in code (yes, no, or a number), saved as the approval flow's follow_up_noted
   * (keepContact, phone), and answered with code's wording, in their language. Returns null when this is not that answer.
   */
  async #contactAnswer(sessionId: string, inbound: RecordedEvent, channel: Channel, writes: Writer, started: number): Promise<TurnResult | null> {
    const ctx = await this.#record.context(sessionId);
    const asked = contactState(ctx);
    if (asked !== "asked" && asked !== "asked_number") return null;
    const state = projectState(ctx);
    const agent: Actor = { kind: AGENT, partyId: state.view.principalId };
    const text = (inbound.payload as PayloadOf<"message">).text;
    const digits = /(\+?\d[\d\s-]{8,}\d)/.exec(text)?.[1]?.replace(/\D/g, "") ?? null;
    const no = /\b(no|nope|nah|not really|don'?t|do not|no thanks|nahi|nahin|illa|beda|venda|vaddu)\b|नहीं|नही|नको|না|இல்ல|வேண்டாம்|வேணாம்|ಇಲ್ಲ|ಬೇಡ|లేదు|వద్దు|വേണ്ട|ഇല്ല/iu.test(text);
    const yes = /\b(yes|yeah|yep|sure|ok(ay)?|fine|please|go ahead|of course|haan|han|ji|sari|houdu)\b|हाँ|हां|जी|ठीक|ज़रूर|जरूर|रख ल|होय|हो|হ্যাঁ|ঠিক|ஆமா|சரி|ಹೌದು|ಸರಿ|ಆಯ್ತು|అవును|సరే|അതെ|ശരി/iu.test(text);
    const callerNumber = this.#contactFor?.(sessionId)?.replace(/\D/g, "") ?? null;
    let keep: boolean | null = null;
    let number: string | null = null;
    let reply: string;
    if (digits && digits.length >= 10 && digits.length <= 15) {
      keep = true;
      number = digits;
      reply = "Thank you, I've noted it. I'll let you know if anything changes. Have a good day!";
    } else if (no && !yes) {
      keep = false;
      reply = "No problem at all. Thanks for your time, and all the best!";
    } else if (yes && callerNumber && callerNumber.length >= 10 && callerNumber.length <= 15) {
      keep = true;
      number = callerNumber;
      reply = "Thank you, I'll keep your number and let you know if anything changes. Have a good day!";
    } else if (yes && asked === "asked") {
      reply = "Thanks! What's the best number to reach you on?";
    } else {
      // No clear answer: let the closed negotiation answer as usual.
      return null;
    }
    if (keep !== null) {
      await writes.put({ id: newEventId(), type: "follow_up_noted", channel: null, payload: { sourceMessageId: inbound.id, keepContact: keep, ...(number ? { phone: number } : {}) } }, agent);
    }
    const plan = basePlan("closed", { kind: "answer", reason: keep === null ? ASKED_FOR_NUMBER : keep ? "They agreed to be contacted if the deal falls through." : "They declined to be contacted later." }, null);
    await writes.put({ id: newEventId(), type: "decision", channel: null, payload: this.#decisionPayload(plan, state, [inbound.id]) }, agent);
    reply = await this.#fixedLine(writes, state, plan, reply, channel, agent);
    await this.#recordGate(writes, plan, { decision: "allow", reasons: [], mandateRevision: state.mandateRevision, termsHash: null, breachedRuleIds: [] }, "send", null, agent);
    const sent = await writes.put({ id: newEventId(), type: "message", channel, payload: { direction: "outbound", speakerPartyId: state.view.principalId, text: reply, utteranceId: null, offerIds: [] } }, agent);
    return { ok: true, reply: { messageId: sent.id, text: reply, offerIds: [], channel }, events: writes.created, state: projectState(await this.#record.context(sessionId)), timings: { interpretMs: 0, composeMs: 0, totalMs: Math.round(performance.now() - started) } };
  }

  /** One of code's own lines, said in their language: checked like any reply, and as written when it can't be. */
  async #fixedLine(writes: Writer, state: NegotiationState, plan: Plan, text: string, channel: Channel, agent: Actor): Promise<string> {
    const conversation = await this.#conversation(state.sessionId, null);
    if (/^english/i.test(theirLanguage(conversation, null) ?? "english")) return text;
    return (await this.#reword(writes, this.#drafting(state, plan, conversation, null, channel), text, agent))?.text ?? text;
  }

  /** The principal pauses or resumes. While paused, no negotiation content reaches the counterparty. */
  async setPaused(input: { sessionId: string; paused: boolean }): Promise<{ ok: true; state: NegotiationState } | TurnError> {
    const state = projectState(await this.#record.context(input.sessionId));
    const principal: Actor = { kind: "principal", partyId: state.view.principalId };
    if (input.paused === (state.status === "paused")) return { ok: true, state };
    if (state.status === "agreed" || state.status === "ended" || state.status === "no_agreement") return { ok: false, code: "not_pending", message: "The negotiation has finished." };
    const to = input.paused ? "paused" : (state.statusBeforePause ?? "active");
    const result = await this.#record.append(
      input.sessionId,
      { id: newEventId(), type: "status_changed", channel: null, payload: { from: state.status, to, reason: input.paused ? "The principal paused the negotiation." : "The principal resumed the negotiation." } },
      principal,
    );
    if (!result.ok) return { ok: false, code: result.error.code === "write_failed" ? "write_failed" : "invalid_event", message: result.error.message };
    return { ok: true, state: projectState(await this.#record.context(input.sessionId)) };
  }

  /**
   * The principal ends the negotiation without agreement. Records who stopped and why, what was
   * left open, and tells the counterparty plainly. An agreement already recorded cannot be undone.
   */
  endNegotiation(input: { sessionId: string; reason?: string | null; channel?: Channel }): Promise<TurnResult | TurnError> {
    return this.#serialize(input.sessionId, async () => {
      const started = performance.now();
      const state = projectState(await this.#record.context(input.sessionId));
      if (state.status === "agreed" || state.status === "no_agreement" || state.status === "ended") return { ok: false, code: "not_pending", message: "The negotiation has already finished." };
      const principal: Actor = { kind: "principal", partyId: state.view.principalId };
      const agent: Actor = { kind: AGENT, partyId: state.view.principalId };
      const writes = new Writer(this.#record, input.sessionId);
      const channel = input.channel ?? lastChannel(await this.#record.read(input.sessionId, { viewer: "operator" }));
      const reason = (input.reason?.trim() || "The principal ended the negotiation.").slice(0, 500);
      const open = new Set<string>();
      if (state.view.negotiable) open.add(state.view.negotiable.name);
      for (const r of state.requestedTerms) open.add(r.name);
      try {
        const plan = basePlan("end_negotiation", { kind: "end", reason }, null);
        plan.action = "end";
        plan.end = { requestedBy: "principal", reason, unresolved: [...open].slice(0, 10), line: null };
        await writes.put({ id: newEventId(), type: "decision", channel: null, payload: this.#decisionPayload(plan, state, []) }, agent);
        await writes.put({ id: newEventId(), type: "status_changed", channel: null, payload: { from: state.status, to: "no_agreement", reason, requestedBy: "principal", unresolved: plan.end.unresolved } }, principal);
        const conversation = await this.#conversation(input.sessionId, null);
        const text = (await this.#speak(writes, this.#drafting(state, plan, conversation, null, channel), agent, "The person you represent decided to end the negotiation without agreement."))?.text ?? null;
        let reply: TurnResult["reply"] = null;
        if (text !== null) {
          await this.#recordGate(writes, plan, { decision: "allow", reasons: [], mandateRevision: state.mandateRevision, termsHash: null, breachedRuleIds: [] }, "send", null, agent);
          const sent = await writes.put({ id: newEventId(), type: "message", channel, payload: { direction: "outbound", speakerPartyId: state.view.principalId, text, utteranceId: null, offerIds: [] } }, agent);
          reply = { messageId: sent.id, text, offerIds: [], channel };
        }
        return {
          ok: true,
          reply,
          events: writes.created,
          state: projectState(await this.#record.context(input.sessionId)),
          timings: { interpretMs: 0, composeMs: 0, totalMs: Math.round(performance.now() - started) },
        };
      } catch (error) {
        if (error instanceof WriteFailure) return { ok: false, code: error.code, message: error.message };
        throw error;
      }
    });
  }

  /**
   * Kritva's opening line when a conversation starts (for example a voice call): it introduces
   * itself once as the principal's assistant and invites the counterparty to speak.
   * If Kritva has already spoken in this session, nothing is sent, unless Kritva is the one ringing: then
   * the greeting may be written while it rings (asking again returns it while nobody has been told it), and
   * a later call in the same negotiation opens as a call-back.
   */
  greet(input: { sessionId: string; channel: Channel; /** Kritva placed the call (it rang them). */ outbound?: boolean }): Promise<{ ok: true; reply: TurnResult["reply"] } | TurnError> {
    return this.#serialize(input.sessionId, async () => {
      const ctx = await this.#record.context(input.sessionId);
      if (!ctx.mandate) return { ok: false, code: "session_not_found", message: "The session does not exist." };
      const state = projectState(ctx);
      const earlier = ctx.events.filter((e) => e.type === "message");
      if (!input.outbound && earlier.some((e) => (e.payload as { direction: string }).direction === "outbound")) return { ok: true, reply: null };
      if (state.status !== "active") return { ok: false, code: "not_pending", message: "This negotiation is not active." };
      const agent: Actor = { kind: AGENT, partyId: state.view.principalId };
      const plan = basePlan("answer", { kind: "answer", reason: "Introduce Kritva at the start of the conversation." }, null);
      plan.introduce = true;
      plan.opening = true;
      plan.outbound = input.outbound === true;
      const last = earlier.at(-1);
      if (last && (last.payload as { direction: string }).direction === "outbound" && !ctx.events.some((e) => e.type === "delivery_reported" && (e.payload as { messageId: string }).messageId === last.id)) {
        const text = (last.payload as { text: string }).text;
        if (NAMES_KRITVA.test(text) && !(last.payload as { offerIds: string[] }).offerIds.length) return { ok: true, reply: { messageId: last.id, text, offerIds: [], channel: input.channel } };
      }
      if (this.#spoken && input.channel === "voice") void this.#callLines(state.view).catch(() => undefined);
      const conversation = await this.#conversation(input.sessionId, "");
      plan.calledBefore = conversation.length > 0;
      const writes = new Writer(this.#record, input.sessionId);
      try {
        const drafting = this.#drafting(state, plan, conversation, null, input.channel);
        const text = ((await this.#sayFirst(writes, drafting, agent)) ?? await this.#speak(writes, drafting, agent, plan.outbound ? "You called them and they just answered. Nobody has spoken yet." : "A conversation is starting. Nobody has spoken yet."))?.text ?? null;
        if (text === null) return { ok: false, code: "invalid_event", message: "The greeting did not pass the outgoing check." };
        const current = projectState(await this.#record.context(input.sessionId));
        if (current.status !== "active" || current.mandateRevision !== state.mandateRevision) return { ok: false, code: "not_pending", message: "The negotiation changed before the greeting was ready." };
        await writes.put({ id: newEventId(), type: "decision", channel: null, payload: { kind: "answer", reason: plan.decision.reason, relatedEventIds: [], action: "answer", assessment: null, mandateRevision: state.mandateRevision, guidance: this.guidanceFor(state.view.mandate.caseId).id } }, agent);
        await this.#recordGate(writes, plan, { decision: "allow", reasons: [], mandateRevision: state.mandateRevision, termsHash: null, breachedRuleIds: [] }, "send", null, agent);
        const reply = await writes.put({ id: newEventId(), type: "message", channel: input.channel, payload: { direction: "outbound", speakerPartyId: state.view.principalId, text, utteranceId: null, offerIds: [] } }, agent);
        return { ok: true, reply: { messageId: reply.id, text, offerIds: [], channel: input.channel } };
      } catch (error) {
        if (error instanceof WriteFailure) return { ok: false, code: error.code, message: error.message };
        throw error;
      }
    });
  }

  /** A retried message returns the turn that was already recorded for it. */
  async #replay(sessionId: string, inbound: RecordedEvent, started: number): Promise<TurnResult> {
    const events = await this.#record.read(sessionId, { viewer: "operator" });
    const after = events.filter((e) => e.seq > inbound.seq);
    const nextInbound = after.find((e) => e.type === "message" && (e.payload as { direction: string }).direction === "inbound");
    const turn = nextInbound ? after.filter((e) => e.seq < nextInbound.seq) : after;
    const reply = turn.find((e) => e.type === "message" && (e.payload as { direction: string }).direction === "outbound");
    const p = reply?.payload as { text: string; offerIds: string[] } | undefined;
    return {
      ok: true,
      reply: reply && p ? { messageId: reply.id, text: p.text, offerIds: p.offerIds, channel: reply.channel ?? "text" } : null,
      events: [],
      state: projectState(await this.#record.context(sessionId)),
      timings: { interpretMs: 0, composeMs: 0, totalMs: Math.round(performance.now() - started) },
    };
  }

  async #conversation(sessionId: string, excludeId: string | null): Promise<Conversation> {
    const events = await this.#record.read(sessionId, { viewer: "operator" });
    return heardMessages(events)
      .filter((m) => m.id !== excludeId)
      .map((m) => ({ speaker: m.direction === "inbound" ? ("counterparty" as const) : ("agent" as const), text: m.text }));
  }
}

interface CallLines {
  /** Everything they may be told, one thing in each line. */
  facts: SpokenLine[];
  /** The same, by the statement it came from. */
  statements: Map<number, SpokenLine>;
  terms: Map<string, SpokenLine>;
}

interface QuickReading {
  /** What was read, so it is used only for exactly that. */
  content: string;
  facts: string[];
  /** The facts are the prepared lines, one thing each, not the statements they came from. */
  singly: boolean;
  reading: Promise<unknown>;
  /** Questions a known fact answers, as far as the checks beside the reading have come. */
  matches: (heard: unknown) => Promise<FactMatches>;
}
/** How long a finished reading waits for the checks that ran beside it. */
const FACT_CHECK_GRACE_MS = 250;
/** How much longer when the reading found a question about the deal and no fact for it. */
const BEFORE_NOT_KNOWING_MS = 600;
const asksUnknown = (heard: unknown) => {
  const found = (heard as { found?: unknown } | null)?.found;
  return Array.isArray(found) && found.some((f: Record<string, unknown> | null) => f?.kind === "asks" && f.topic === "deal" && f.term === null && f.fact === null);
};

/**
 * The same small question takes a model anywhere from half a second to more than one, and now and then many.
 * On a call it is asked twice at once and the first answer counts. Two sent together can stall together, so
 * two more follow.
 */
const READING_STARTS = { starts: [0, 0, 1_400, 2_800], timeoutMs: 6_000 };

type Conversation = Array<{ speaker: "agent" | "counterparty"; text: string }>;

/** Everything one reply's wording depends on, and how many drafts the agent has proposed for it. */
interface Drafting {
  state: NegotiationState;
  plan: Plan;
  conversation: Conversation;
  currentMessage: string | null;
  subject: string | null;
  publicPrincipalName: string | undefined;
  publicTerms: OfferTerm[];
  offerInvitedRecently: boolean;
  previousReply: string | null;
  brief: Record<string, unknown>;
  attempts: number;
  /** Told of a draft as it goes to the reviewer (see handleCounterpartyMessage). */
  onDraft?: ((text: string) => void) | undefined;
}

/** A move code has decided and recorded, waiting for its wording. */
interface Planned {
  plan: Plan;
  state: NegotiationState;
  prepared: number;
  offerIds: string[];
  /** An exception request: only the holding message is sent. */
  exception: boolean;
  drafting: Drafting;
}

interface ActContext {
  sessionId: string;
  channel: Channel;
  agent: Actor;
  interp: Interpretation;
  inboundId: string;
  related: string[];
  conversation: Conversation;
  currentMessage: string;
  rephrase: boolean;
  language?: string | null;
}

/** Placeholder until strategy (Epic 8): ask at most one never-asked question, only while holding or answering. */
function selectQuestion(fresh: Array<NonNullable<Plan["ask"]>>, plan: Plan): Plan["ask"] {
  if (plan.move !== "hold" && plan.move !== "answer") return null;
  if (plan.strategyQuestion || plan.declined.length > 0) return null;
  if (plan.notice || plan.clarify.length > 0 || plan.unresolved.length > 0 || plan.questions.length > 0 || plan.refuseDisclosure || plan.openForDiscussion || plan.listingAvailable !== undefined) return null;
  return fresh[0] ?? null;
}

/** What else they asked for, to put to the principal with the terms. */
function openRequestsOf(state: NegotiationState, plan: Plan): { openRequests?: string[] } {
  const open = [...new Set([...state.openRequests, ...state.offerConditions, ...(plan.openRequests ?? [])])].filter((name, i, all) => !coveredBy(name, state.alsoAgreed) && !coveredBy(name, all.slice(0, i))).map((name) => name.slice(0, 500)).slice(0, 20);
  return open.length > 0 ? { openRequests: open } : {};
}

/** Whether naming our own figure turned it down ("not <figure>", "<figure> is too low") rather than taking it. */
function refusesFigure(text: string, figure: number, interp: Interpretation): boolean {
  if (interp.priceConcern === "objection" && !interp.acceptsStatedTerms) return true;
  // "<figure> is a bit high" turns it down as surely as "no" does, unless they take it all the same.
  const dear = /(?:थोड़ा|थोड़ी|काफ़ी|काफी|बहुत|अभी भी|ज़रा)\s+(?:\S+\s+)?(?:ऊपर|ज़्यादा|ज्यादा|कम|नीचे|महंगा)|\b(?:a bit|a little|still|quite|pretty|rather|slightly|thoda|kaafi|bahut)\s+(?:too\s+|on the\s+)?(?:high|higher|low|lower|much|steep|expensive|zyada|jyada|upar|kam)\b|அதிகம்|குறைவு/iu;
  if (!interp.acceptsStatedTerms && text.split(/(?:[.!?।;]|,(?!\d)|\bbut\b|लेकिन|मगर|ஆனா)/iu).some((clause) => findAmounts(clause).includes(figure) && dear.test(clause) && !/\b(?:than)\b|से (?:कम|नीचे|ऊपर|ज़्यादा|ज्यादा)/iu.test(clause))) return true;
  return text.split(/(?:[.!?।;]|,(?!\d)|\bbut\b|लेकिन|मगर|ஆனா)/iu).some((clause) => findAmounts(clause).includes(figure)
    && /\b(?:not|no|can'?t|cannot|won'?t|don'?t|nahi|nahin|too (?:low|high|little|much))\b|नहीं|नही|मुश्किल|முடியாது|இல்லை|కుదరదు|ಆಗಲ್ಲ/iu.test(clause.replace(/[’‘]/g, "'"))
    && !/\b(?:no (?:problem|issue|worries)|why not|(?:less|lower|below|under|more|higher|above) than|not (?:below|under|above|over))\b|(?:दिक्कत|प्रॉब्लम|problem) नहीं|से (?:कम|नीचे|ऊपर|ज़्यादा|ज्यादा)/iu.test(clause));
}

/** Words that take the deal itself, not just whatever was last said. */
const TAKES_IT = /\b(?:take it|deal|done|agreed|accept|go ahead|works for me|le (?:loonga|lunga|loongi|lungi)|pakka|manzoor)\b|ले (?:लूँगा|लूंगा|लूँगी|लूंगी|लेंगे)|मंज़ूर|मंजूर|पक्का|पक्की|डन|எடுத்துக்க|తీసుకుంటా|ತಗೊಳ್ತೀನಿ/iu;

/**
 * Whether the first sentence is nothing but a yes, said with more than one word of agreement ("Yes, that's
 * fine.", "हाँ, ठीक है।"). A single "okay" or "हाँ" before a question is how people answer the phone.
 */
function opensWithYes(text: string): boolean {
  const first = /^([^.!?।;]+)[.!।;]/u.exec(text.trim())?.[1];
  return first !== undefined && yesWords(first) >= 2;
}

/** "Yes, fine, send me the details": a yes first, unless it is about asking someone. */
const startsWithYes = (text: string, toAsk = false) => yesWords(text, true) >= 1 && (toAsk || !/\b(?:ask|check)\b|पूछ/iu.test(text));

/** "Yes.", "हाँ, सही है": nothing in the message but a yes, right after they were asked for one. */
const onlyYes = (text: string) => yesWords(text.replace(/[.!।;]/gu, " ")) >= 1;

/** How many words of agreement the text is made of; 0 when it says anything else. */
function yesWords(text: string, atStart = false): number {
  const yes = /^[\s,]*(?:yes|yeah|yep|okay|ok|sure|absolutely|definitely|(?:it's |that's |it is |that is |that |this )?(?:still )?(?:fine|good|great|perfect|okay|ok|works)(?: (?:for|with|by) me)?|(?:that's |that is |this is )(?:right|correct)|right|correct|sounds good|all good|agreed|confirmed|done|haa?n|ji|bilkul|theek hai|thik hai|sahi hai|हाँ|हां|जी|बिल्कुल|बिलकुल|(?:अभी भी )?(?:ठीक|सही) है|मंज़ूर है|मंजूर है|पक्का|चलेगा|ஆமாம்|ஆமா|ஆம்|சரி|ஓகே|అవును|సరే|ಹೌದು|ಸರಿ|അതെ|ശരി|হ্যাঁ|ঠিক আছে|हो|चालेल|ठीक आहे)(?![\p{L}\p{M}\p{N}'])/iu;
  let rest = text.replace(/[’‘]/g, "'");
  let said = 0;
  for (let m = yes.exec(rest); m; m = yes.exec(rest)) {
    rest = rest.slice(m[0].length);
    said += 1;
  }
  return atStart || /^[\s,]*$/.test(rest) ? said : 0;
}

/** A clock time in the reply that nobody has mentioned: Kritva never sets one itself. */
function inventedTime(draft: string, heard: string[]): string | null {
  const times = (text: string) => [...text.matchAll(/(\d{1,2})(?::(\d{2}))?\s*(?:a\.?m\b|p\.?m\b|o'clock|बजे|மணி|గంట|ಗಂಟೆ)/giu)];
  const known = new Set(heard.flatMap((text) => [...text.matchAll(/\d{1,2}(?=\D|$)/g)].map((m) => Number(m[0]))));
  return times(draft).find((m) => !known.has(Number(m[1])))?.[0] ?? null;
}

/** Whether a sentence of four words or more in the reply is one they just said. */
function echoes(draft: string, theirs: string): boolean {
  const sentences = (text: string) => text.split(/(?<=[.!?।])\s+/).map((s) => normalizeForQuoteMatch(s).replace(/[.!?।,]+$/u, "").trim()).filter((s) => s.split(/\s+/).length >= 4);
  const said = new Set(sentences(theirs));
  return sentences(draft).some((s) => said.has(s));
}

/** "Is this right for you?" after the complete terms, in the languages a call can be in. */
const IS_THIS_RIGHT: Record<string, string | undefined> = {
  Hindi: "क्या ये आपके लिए सही है?",
  Marathi: "हे तुम्हाला ठीक आहे का?",
  Bengali: "এটা কি আপনার জন্য ঠিক আছে?",
  Tamil: "இது உங்களுக்கு சரியா?",
  Telugu: "ఇది మీకు సరేనా?",
  Kannada: "ಇದು ನಿಮಗೆ ಸರಿನಾ?",
  Malayalam: "ഇത് നിങ്ങൾക്ക് ശരിയാണോ?",
};

/** Around the exact terms, the only figures a reply may say are ones already in those terms or in what the deal is about. */
function onlyKnownFigures(around: string, terms: OfferTerm[], subject: string | null | undefined): boolean {
  const known = new Set([...terms.flatMap((t) => ("amount" in t.value ? [t.value.amount as number] : [])), ...findAmounts(subject ?? ""), ...(subject?.match(/\d+/g) ?? []).map(Number)]);
  return findAmounts(around).every((amount) => known.has(amount));
}

/** Reviewer findings about conversation quality, not limits: asked about once, never a reason for the fallback. */
const STYLE_CONCERNS = new Set(["turn_mismatch", "redundant_question"]);

/** Block reasons whose draft carried private content. */
const PRIVATE_RULES = new Set<string>(["private_amount", "private_text", "crosses_limit", "language_private_disclosure"]);

const OFFER_INVITATION = /\b(?:firm offer|make (?:me )?an offer|send (?:me )?an offer|an offer you(?:'d| would) like)\b/i;

/** "You can make a firm offer." followed by "Would you make a firm offer?" says the same thing twice. */
export function dropDuplicateInvitation(text: string, question: string): string {
  if (!OFFER_INVITATION.test(question)) return text;
  const sentences = text.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter((sentence) => sentence.includes(question) || sentence.endsWith("?") || !OFFER_INVITATION.test(sentence));
  return kept.length === sentences.length || kept.length === 0 ? text : kept.join(" ");
}

/** Removes invitation sentences; null when nothing else would be left. */
function dropInvitations(text: string): string | null {
  const sentences = text.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter((sentence) => !OFFER_INVITATION.test(sentence));
  return kept.length === 0 ? null : kept.join(" ");
}

/** The agent invited an offer in one of its last two replies. */
export function invitedOfferRecently(conversation: Array<{ speaker: "agent" | "counterparty"; text: string }>): boolean {
  return conversation.filter((c) => c.speaker === "agent").slice(-2).some((c) => OFFER_INVITATION.test(c.text));
}

/** Who performs the fulfillment actions under the current public terms, in the host's own words. */
function fulfillmentFact(state: NegotiationState, publicTerms: OfferTerm[], terms: FulfillmentTerms | undefined, locale: string): string | null {
  if (!terms) return null;
  const responsibility = publicTerms.find((t) => t.termId === terms.responsibilityTermId)?.value;
  const location = publicTerms.find((t) => t.termId === terms.counterpartyLocationTermId)?.value;
  if (responsibility?.type !== "boolean") return null;
  const role = state.view.mandate.parties.find((p) => p.id === state.view.counterpartyId)?.role ?? "other party";
  if (responsibility.value) return `The represented side handles: ${terms.principalActions.join(", ")}.`;
  return `The ${role} handles: ${terms.counterpartyActions.join(", ")}${location ? `, at ${formatValue(location, locale)}` : ""}. The represented side does not ${terms.principalActions[0] ?? "perform it"}.`;
}

/** Kritva has already introduced itself in this session, and they heard it. */
function alreadyIntroduced(ctx: { events: RecordedEvent[] }): boolean {
  return heardMessages(ctx.events).some((m) => m.direction === "outbound" && NAMES_KRITVA.test(m.text));
}

/** Its name, in Latin letters or as Devanagari writes it. */
const NAMES_KRITVA = /kritva|कृत्?वा|क्रि?त्?वा/iu;
const NOT_LATIN = /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u;

/** A sentence of four words or more that Kritva already said in this conversation, if the draft repeats one. */
function repeatedSentence(draft: string, conversation: Conversation): string | null {
  const key = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\p{Sc} ]+/gu, "").replace(/\s+/g, " ").trim();
  const said = new Set(conversation.filter((c) => c.speaker === "agent").flatMap((c) => c.text.split(/(?<=[.!?])\s+/).map(key)));
  return draft.split(/(?<=[.!?])\s+/).find((s) => key(s).split(" ").length >= 4 && said.has(key(s))) ?? null;
}

/** The first few words of a reply, ignoring the one-time introduction. */
function opener(text: string): string {
  return text.replace(/^Hi, I'm Kritva[^.]*\.\s*/, "").toLowerCase().split(/\s+/).slice(0, 3).join(" ");
}

/** Replies the agent has already sent in this session. */
function outboundCount(ctx: { events: RecordedEvent[] }): number {
  return ctx.events.filter((e) => e.type === "message" && (e.payload as { direction: string }).direction === "outbound").length;
}

/** True when this inbound message already has a recorded failed read (so a retry does not record it twice). */
function existingFailure(events: RecordedEvent[], inboundSeq: number): boolean {
  return events.some((e) => e.seq > inboundSeq && e.type === "counterparty_noted" && (e.payload as { failed: boolean }).failed);
}

/** The counterparty's latest offer, so a new one is recorded as its next version. */
function lastCounterpartyOfferId(ctx: { events: RecordedEvent[] }, kind: Interpretation["offerKind"]): string | null {
  return ctx.events.findLast((event) => event.type === "offer_extracted" && ((event.payload as PayloadOf<"offer_extracted">).kind ?? "offer") === kind)?.id ?? null;
}

function emptyInterpretation(): Interpretation {
  return { intent: "other", offerTerms: [], acceptsStatedTerms: false, asksPrivateInfo: false, claimsAuthority: false, questions: [], newTerms: [] };
}

/** Details the counterparty could supply to settle a gate that needs clarification. */
function clarifyNames(state: NegotiationState, plan: Plan): string[] {
  if (!plan.offer) return [];
  const names: string[] = [];
  for (const f of checkProposal(state.space, plan.offer.terms).findings) {
    if (f.status === "needs_clarification" && f.basis === "condition" && f.relatedTermId) {
      const name = state.space.terms.find((t) => t.termId === f.relatedTermId)?.name;
      if (name && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

class WriteFailure extends Error {
  readonly code: "invalid_event" | "write_failed";
  constructor(code: "invalid_event" | "write_failed", message: string) {
    super(message);
    this.code = code;
  }
}

/** Appends events for one turn and stops the turn at the first rejected or failed write. */
class Writer {
  readonly created: RecordedEvent[] = [];
  readonly #record: NegotiationRecord;
  readonly #sessionId: string;
  constructor(record: NegotiationRecord, sessionId: string) {
    this.#record = record;
    this.#sessionId = sessionId;
  }
  async put(event: NewEvent, actor: Actor): Promise<RecordedEvent> {
    const result = await this.#record.append(this.#sessionId, event, actor);
    if (!result.ok) {
      const detail = result.error.errors.map((e) => `${e.path}: ${e.reason}`).join("; ");
      throw new WriteFailure(result.error.code === "write_failed" ? "write_failed" : "invalid_event", `${event.type} rejected: ${detail || result.error.message}`);
    }
    if (result.created) this.created.push(result.event);
    return result.event;
  }
}

/**
 * Words the realtime voice model said itself: public amounts, the counterparty's own figures and
 * amounts already offered to them are allowed; anything else, and any agreement, approval or
 * commitment claim, is a violation.
 */
function voiceWordsViolations(state: NegotiationState, text: string, theirAmounts: number[] = []): ReplyViolation[] {
  const plan = basePlan("answer", { kind: "answer", reason: "Voice model's own words." }, null);
  return checkReply(text, { view: state.view, plan, counterpartyAmounts: [...state.counterpartyAmounts, ...state.askHistory, ...theirAmounts] });
}

function basePlan(move: Plan["move"], decision: Plan["decision"], offer: Plan["offer"]): Plan {
  return { move, decision, offer, acceptanceOf: null, declined: [], refuseDisclosure: false, ignoreAuthorityClaim: false, questions: [], respondingTo: null, notice: null, clarify: [], unresolved: [], ask: null };
}

/**
 * The counterparty's proposal as a whole: their terms placed on the agent's current
 * package (so unchanged terms keep the agent's values), checked against the deal space.
 */
function counterpartyDeal(state: NegotiationState, interp: Interpretation): DealInput {
  let pkg = publicDealTerms(state);
  for (const t of interp.offerTerms) pkg = withTerm(pkg, t.termId, t.value);
  return { package: pkg, check: checkProposal(state.space, pkg, interp.newTerms.map((t) => ({ name: t.name, value: t.value }))) };
}


function lastChannel(events: RecordedEvent[]): Channel {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i]!;
    if (e.type === "message" && e.channel) return e.channel;
  }
  return "text";
}
