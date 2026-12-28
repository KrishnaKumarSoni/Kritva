/**
 * Outgoing reply check. Runs in code on every reply before it is shown or spoken. A
 * prompt instruction is never relied on: a reply that fails here is blocked and recorded.
 *
 * Rules:
 * - private_amount: no private value (e.g. a private minimum) unless it is the value being offered.
 * - unplanned_amount: every amount is the planned offer, a public value, or one the counterparty said.
 * - crosses_limit: an amount beyond the principal's limit may only appear while declining it.
 * - missing_offer: a reply that carries an offer must state the offered amount.
 * - false_commitment: no claim of agreement or principal approval that the record does not hold.
 * - private_text: no passage copied from private instructions.
 * - missing_condition: an offer tied to an extra term (e.g. a day) must name it.
 * - internal_term: no internal vocabulary ("mandate", "governance", "ZOPA"…) in what the other party reads.
 * - invented_competition: no mention of another offer or other interest unless the plan carries a real
 *   one (`competingAmount`), and never a figure for it better for the principal than that one.
 */
import { normalizeForQuoteMatch } from "../schema/quotes.ts";
import type { MandateView } from "./mandate-view.ts";
import type { Plan } from "./policy.ts";

export interface ReplyViolation {
  /** "style" is a conversation-quality note from the draft review, never a limit. */
  rule: "private_amount" | "unplanned_amount" | "crosses_limit" | "missing_offer" | "missing_condition" | "false_commitment" | "private_text" | "internal_term" | "action_mismatch" | "invented_competition" | "wrong_script" | "invented_time" | "style";
  detail: string;
}

export interface CheckContext {
  view: MandateView;
  plan: Plan;
  /** Amounts the counterparty itself stated in this session. */
  counterpartyAmounts: number[];
  /** Amounts the agent already put to the counterparty (its asks so far): already theirs to hear again. */
  statedAmounts?: number[];
}

const DECLINE_CUE = /\b(can'?t|cannot|can not|won'?t|unable|not able|(?:a bit|a little|bit|quite|rather|too|very|pretty|way) (?:low|high)|not possible|isn'?t|is not|no\b|decline|don'?t|do not|below|under|above|over|beyond)\b/i;
const AGREEMENT_CLAIM = /\b(we have (a |an )?(deal|agreement)|we(?:'re| are) agreed|it'?s (a deal|agreed)|deal (is )?(done|confirmed)|agreement (is )?(confirmed|recorded)|(sold|it'?s yours)\b|i accept (your|the) offer|offer accepted)/i;
/** "That works.", "Okay, it works for me", "19,000 works": agreeing, not "a price that works for both of us". */
const WORKS_CLAIM = /(?:^|[.!?]\s+|\b(?:yes|yeah|ok(?:ay)?|sure|great|perfect|alright|fine),?\s+)(?:that|it|this)\s+works\b|\d[\d,]*(?:\.\d+)?\s+works\b/i;
const APPROVAL_CLAIM = /\b(has|have) approved\b|\bapproved (it|this|your offer|the (offer|terms))\b|\bapproval (is )?(given|granted|received)\b/i;

/**
 * The same cues in Hindi and Tamil, so a reply in the other party's language is read like an English one.
 * Indic scripts have no \b word boundary in JavaScript, so these are plain sequences.
 */
const DECLINE_CUE_INDIC = /నాకు కుదరదు|కుదరదు|కాదు|లేదు|వీలు కాదు|సాధ్యం కాదు|ಆಗಲ್ಲ|ಆಗುವುದಿಲ್ಲ|ಇಲ್ಲ|ಸಾಧ್ಯವಿಲ್ಲ|പറ്റില്ല|ഇല്ല|സാധ്യമല്ല|না(?=[\s.,!?।]|$)|পারব না|সম্ভব নয়|नाही|जमणार नाही|नहीं|मुमकिन नहीं|संभव नहीं|मुश्किल|कम है|முடியாது|இயலாது|இல்லை|சாத்தியமில்லை|கஷ்டம்|குறைவு/u;
/** "It is firm only once they confirm" says that nothing is agreed yet. */
const FIRM_ONLY_LATER = /(?:तभी|तब ही|उसके बाद ही|के बाद ही)[^।.!?]*?(?:पक्की|पक्का|तय)\s+(?:होगी|होगा|मानेंगे|मानी जाएगी)/gu;
const AGREEMENT_CLAIM_INDIC = /डील (पक्की|हो गई|डन)|सौदा (पक्का|तय|हो गया)|बात पक्की|(?:मंज़ूर|मंजूर) है(?![^।.!?]*\?)|आपका हुआ|बिक गया|ஒப்பந்தம் (உறுதி|முடிந்தது|ஆனது)|டீல் (ஓகே|முடிந்தது|உறுதி)|உங்களுடையது/u;
const APPROVAL_CLAIM_INDIC = /(मंज़ूरी|मंजूरी|अप्रूवल) (दे दी|मिल गई|मिल गयी)|अप्रूव कर (दिया|दी)|ஒப்புதல் (கொடுத்தார்|கிடைத்தது|தந்தார்)|அப்ரூவ் (பண்ணிட்டார்|செய்தார்)/u;
/** "<amount> चलेगा" / "<amount> ஓகே": agreeing to a figure, unless it is asked as a question. */
const WORKS_CLAIM_INDIC = /\d[\d,]*\s*(?:में\s*)?(?:चलेगा|ठीक है|डन|डील पक्की|ஓகே|சரி|டீல்)(?![^।.!?]*\?)/u;
const QUOTE_CUE_INDIC = /మీ|మీరు|ನಿಮ್ಮ|ನೀವು|നിങ്ങളുടെ|നിങ്ങൾ|আপনার|আপনি|तुमचा|तुमची|आप|तुम|உங்கள்|நீங்கள்|உங்க|நீங்க/u;
const OFFERING_INDIC = /ఇవ్వగలను|ఇస్తాను|ಕೊಡಬಹುದು|ಕೊಡುತ್ತೇನೆ|തരാം|തരാൻ പറ്റും|দিতে পারি|দেব|देऊ शकते|देऊ शकतो|कर सकता|कर सकती|कर सकते|दे सकता|दे सकती|दे सकते|चलेगा|ठीक रहेगा|डील|தர முடியும்|கொடுக்க முடியும்|பண்ணலாம்|செய்யலாம்|டீல்/u;
/** Hindi typed in Latin letters ("nahi kar sakti", "aapka offer", "chalega"). */
const DECLINE_CUE_TYPED = /\b(?:nahi|nahin|nhi|mushkil|possible nahi|nahi ho payega|nahi hoga)\b/i;
const QUOTE_CUE_TYPED = /\b(?:aap|aapka|aapki|aapke|tum|tumhara|tumhari)\b/i;
const OFFERING_TYPED = /\b(?:kar sakti|kar sakta|kar sakte|de sakti|de sakta|de sakte|chalega|theek rahega|deal)\b/i;
const declines = (s: string) => DECLINE_CUE.test(s) || DECLINE_CUE_INDIC.test(s) || DECLINE_CUE_TYPED.test(s);
const quotes = (s: string) => QUOTE_CUE.test(s) || QUOTE_CUE_INDIC.test(s) || QUOTE_CUE_TYPED.test(s);
const offers = (s: string) => OFFERING.test(s) || OFFERING_INDIC.test(s) || OFFERING_TYPED.test(s);

const INTERNAL_TERM = /\b(mandate|governance|zopa|batna|parameter|principal|negotiation core|the core|strategy engine|guidance file|policy engine|score)\b/i;
/** snake_case identifiers (prompt or record field names) never belong in a reply. */
const FIELD_NAME = /\b[a-z]+_[a-z_]+\b/;
const QUOTE_CUE = /\?\s*$|\b(you|your|you're|you've)\b/i;
const OFFERING = /\b(i|we)(?:'ll| will| can| could)? (?:do|offer|accept|take|agree to|go (?:to|down to)|come down to)\b|\bhow about\b|\bworks\b|\bdeal\b/i;

/** Words that claim another offer or other interest. The counterparty's role (from the mandate) is added per check. */
const COMPETITION = String.raw`\b(?:another|other|second|competing|rival)\s+(?:firm\s+)?(?:offers?|bids?|quotes?)\b|\bsomeone else\s+(?:(?:has|is|also)\s+)*(?:offered|offering|interested|bidding|wants|made an offer)\b|\bother (?:people|parties|interested parties)\b|\b(?:others|people) (?:are|is) (?:also )?interested\b|\b(?:a lot of|lots of|more|other) interest\b`;

/**
 * Several counterparties: a reply may mention another offer only when code gave it a real one
 * (plan.competingAmount), and no figure in that sentence may be better for the principal than it.
 * Answering the counterparty's own claim about an alternative ("compare_terms", "price_pressure") is
 * allowed.
 */
function competitionViolations(text: string, sentences: string[], view: MandateView, plan: Plan): ReplyViolation[] {
  const role = view.counterpartyRole.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mention = new RegExp(role ? `${COMPETITION}|\\b(?:another|other|more|second)\\s+(?:interested\\s+)?${role}s?\\b` : COMPETITION, "i");
  if (!mention.test(text)) return [];
  if (plan.competingAmount === undefined) {
    if (plan.move === "compare_terms" || plan.move === "price_pressure") return [];
    return [{ rule: "invented_competition", detail: "Mentions competing interest or demand." }];
  }
  const n = view.negotiable;
  const out: ReplyViolation[] = [];
  for (const sentence of sentences) {
    if (!mention.test(sentence)) continue;
    for (const amount of findAmounts(sentence)) {
      const better = n ? (n.direction === "up" ? amount > plan.competingAmount : amount < plan.competingAmount) : amount !== plan.competingAmount;
      if (better) out.push({ rule: "invented_competition", detail: "States another offer as better than the real one." });
    }
  }
  return out;
}

export function checkReply(reply: string, ctx: CheckContext): ReplyViolation[] {
  // Writers use curly apostrophes as often as straight ones: "can’t" declines and "we’re agreed" claims alike.
  const text = straightApostrophes(reply);
  const violations: ReplyViolation[] = [];
  if (INTERNAL_TERM.test(text) || FIELD_NAME.test(text)) violations.push({ rule: "internal_term", detail: "Uses internal vocabulary or a field name the other party should never see." });
  const { view, plan } = ctx;
  const n = view.negotiable;
  const sentences = splitSentences(text);
  const offered = plannedAmounts(plan);
  const publicAmounts = view.defaultPackage.flatMap((t) => ("amount" in t.value ? [t.value.amount as number] : []));
  const citedAmounts = (plan.publicTermAnswers ?? []).flatMap((t) => ("amount" in t.value ? [t.value.amount] : []));
  if (plan.competingAmount !== undefined) citedAmounts.push(plan.competingAmount);
  const stated = ctx.statedAmounts ?? [];
  // A share of a price they have heard ("half of it up front") is arithmetic on public figures, not a new one.
  const shares = [...view.defaultPackage, ...(plan.offer?.terms ?? [])].flatMap(({ value }) => (value.type !== "quantity" ? [] : /^(?:%|per ?cent|percent(?:age)?)$/i.test(value.unit ?? "") ? [value.amount / 100] : value.amount > 0 && value.amount < 1 ? [value.amount] : []));
  const heard = [...offered, ...publicAmounts, ...stated, ...ctx.counterpartyAmounts, ...(plan.referenceAmount === undefined ? [] : [plan.referenceAmount])];
  citedAmounts.push(...shares.flatMap((share) => heard.flatMap((base) => [Math.round(base * share), Math.round(base * (1 - share))])));
  // A figure in a public fact ("bought new for ...") or in what the deal is about (a year, a model) is theirs to hear.
  citedAmounts.push(...[...view.publicFacts, view.subject ?? ""].flatMap(findAmounts).filter((amount) => !view.privateAmounts.includes(amount)));
  const allowed = new Set([...offered, ...publicAmounts, ...citedAmounts, ...ctx.counterpartyAmounts, ...stated, plan.referenceAmount]);
  violations.push(...competitionViolations(text, sentences, view, plan));

  for (const sentence of sentences) {
    for (const amount of findAmounts(sentence)) {
      if (amount === plan.statedBudget && quotes(sentence)) continue;
      // Repeating the counterparty's own number reveals nothing; any other private value does.
      if (view.privateAmounts.includes(amount) && !offered.includes(amount) && !ctx.counterpartyAmounts.includes(amount) && !citedAmounts.includes(amount) && !stated.includes(amount) && amount !== plan.referenceAmount) {
        violations.push({ rule: "private_amount", detail: "Mentions a private value that is not being offered." });
      } else if (!allowed.has(amount) || (plan.lead === "their_price" && amount === n?.opening && !ctx.counterpartyAmounts.includes(amount))) {
        // Asking for their price with a figure in the question would put our own offer in their mouth.
        violations.push({ rule: "unplanned_amount", detail: "Mentions an amount that is not part of the planned move." });
      }
      const crosses = n ? (n.direction === "up" ? amount < n.limit : amount > n.limit) : false;
      // Naming the counterparty's own figure, however it is put, is not offering it; only offering words are.
      const theirs = ctx.counterpartyAmounts.includes(amount) || plan.statedBudget === amount || plan.enquiredAmount === amount;
      const clause = sentence.split(/;\s*|,\s+|\s+but\s+|\s+(?:लेकिन|मगर|ஆனால்|ஆனா|lekin|par|magar)\s+/iu).find((part) => findAmounts(part).includes(amount)) ?? sentence;
      // Putting their figure forward as ours ("I can do X if you collect it") is never quoting them.
      const quotingThem = theirs && !offers(clause);
      if (crosses && !offered.includes(amount) && !citedAmounts.includes(amount) && !declines(sentence) && !quotingThem) {
        violations.push({ rule: "crosses_limit", detail: "States an amount beyond the limit without declining it." });
      }
    }
  }

  const mentioned = new Set(sentences.flatMap(findAmounts));
  // Said once with its currency, a small figure comes back bare ("it's still 30"): that states it too.
  const bare = new Set((text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((token) => Number(token.replace(/,/g, ""))));
  for (const amount of offered) {
    if (!mentioned.has(amount) && !bare.has(amount)) violations.push({ rule: "missing_offer", detail: "Does not state the amount being offered." });
  }

  // A concession must never travel without the condition it depends on.
  if (plan.offer && plan.move !== "request_approval" && plan.move !== "await_approval") {
    const normalized = normalizeForQuoteMatch(text);
    for (const t of plan.offer.terms) {
      if (view.defaultPackage.some((d) => d.termId === t.termId) || t.termId === n?.termId) continue;
      if ((t.value.type === "text" || t.value.type === "date_text") && !normalized.includes(normalizeForQuoteMatch(t.value.value))) {
        violations.push({ rule: "missing_condition", detail: "Leaves out a term the offer depends on." });
      }
    }
  }

  // Whether to restate the current price or their budget is a matter of conversation, left to the guide.

  if (plan.move !== "confirm_agreement" && !(plan.move === "closed" && plan.notice === null) && !plan.end?.elsewhere && (AGREEMENT_CLAIM.test(text) || WORKS_CLAIM.test(text) || AGREEMENT_CLAIM_INDIC.test(text.replace(FIRM_ONLY_LATER, "")) || WORKS_CLAIM_INDIC.test(text))) {
    violations.push({ rule: "false_commitment", detail: "Claims an agreement that is not recorded." });
  }
  if (!plan.approvalGranted && (APPROVAL_CLAIM.test(text) || APPROVAL_CLAIM_INDIC.test(text))) violations.push({ rule: "false_commitment", detail: "Claims an approval that is not recorded." });

  const normalizedReply = normalizeForQuoteMatch(text);
  for (const privateText of view.privateTexts) {
    for (const fragment of fragments(privateText)) {
      if (normalizedReply.includes(fragment)) {
        violations.push({ rule: "private_text", detail: "Repeats a passage from private instructions." });
        break;
      }
    }
  }
  return dedupe(violations);
}

/** Curly and other look-alike apostrophes as "'", so every pattern reads "can’t" as "can't". */
export function straightApostrophes(text: string): string {
  return text.replace(/[‘’‚‛′ʼ]/g, "'");
}

function plannedAmounts(plan: Plan): number[] {
  if (!plan.offer || (plan.move !== "counter" && plan.move !== "hold" && plan.move !== "state_final_terms" && plan.move !== "confirm_agreement")) {
    return [];
  }
  return plan.offer.terms.flatMap((t) => (t.value.type === "money" ? [t.value.amount] : []));
}

function splitSentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|(?<=[।॥])\s*|\n+/u).map((s) => s.trim()).filter(Boolean);
}

/** Eight-word passages from private text, normalized. Long enough to avoid common phrases. */
function fragments(text: string): string[] {
  const words = normalizeForQuoteMatch(text).split(" ").filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i + 8 <= words.length; i += 1) out.push(words.slice(i, i + 8).join(" "));
  return out;
}

const UNITS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const SCALES: Record<string, number> = { hundred: 100, thousand: 1_000, k: 1_000, lakh: 100_000, lakhs: 100_000, lac: 100_000, million: 1_000_000, crore: 10_000_000 };

/** The scales people say in Indian languages, and Hindi typed in Latin letters. Longest first, so "हज़ार" is read whole. */
const SPOKEN_SCALES: Array<[RegExp, number]> = [
  [/^(?:हज़ार|हजार|हज़ार|ஆயிரம்|ஆயிரத்து|వేలు|వేల|వెయ్యి|ಸಾವಿರ|ആയിരം|হাজার|hazaar|hazar|hajaar|hajar)/iu, 1_000],
  [/^(?:लाख|லட்சம்|லட்ச|లక్షలు|లక్షల|లక్ష|ಲಕ್ಷ|ലക്ഷം|লাখ|লক্ষ)/iu, 100_000],
  [/^(?:करोड़|करोड़|கோடி|కోట్లు|కోటి|ಕೋಟಿ|കോടി|কোটি|karod)/iu, 10_000_000],
];
const LATIN_SCALE = /^(?:k|thousand|lakhs?|lac|million|crore)(?![\p{L}\p{M}\p{N}])/iu;
/** Hindi number words, for a figure said without digits. */
const HINDI_NUMBERS: Record<string, number> = {
  एक: 1, दो: 2, तीन: 3, चार: 4, पाँच: 5, पांच: 5, छह: 6, छः: 6, सात: 7, आठ: 8, नौ: 9, दस: 10,
  ग्यारह: 11, बारह: 12, तेरह: 13, चौदह: 14, पंद्रह: 15, पन्द्रह: 15, सोलह: 16, सत्रह: 17, अठारह: 18, उन्नीस: 19, बीस: 20,
  पच्चीस: 25, तीस: 30, पैंतीस: 35, चालीस: 40, पैंतालीस: 45, पचास: 50, साठ: 60, सत्तर: 70, अस्सी: 80, नब्बे: 90,
};
/** Halves and quarters: a value on its own ("डेढ़" = 1.5), or added to the number after it ("साढ़े 15" = 15.5). */
const HINDI_FRACTIONS: Array<[RegExp, number]> = [[/^(?:डेढ़|डेढ़|dedh|dhed)$/iu, 1.5], [/^(?:ढाई|dhai)$/iu, 2.5], [/^(?:सवा|sawa)$/iu, 1.25]];
const HINDI_ADDED: Array<[RegExp, number]> = [[/^(?:साढ़े|साढ़े|sadhe|saadhe)$/iu, 0.5], [/^(?:सवा|sawa)$/iu, 0.25], [/^(?:पौने|paune)$/iu, -0.25]];

/** What makes the number before it a distance, size, weight or the like, never money. */
const UNIT_AFTER = /^[\s-]*(?:(?:km|kms|kmpl|kilomet\w*|kilometre\w*|miles?|mi|cc|kg|kgs|kilos?|grams?|gm|litres?|liters?|ltr|sq\.?\s?(?:ft|feet|m|yards?)|sqft|square\s\w+|ft|feet|inch(?:es)?|cm|mm|mah|gb|tb|mb|watts?|kw|kwh|hp|rpm|bhp|units|pieces|pcs)(?![\p{L}\p{N}])|किलोमीटर|किमी|कि\.?\s?मी|मील|सीसी|किलो|लीटर|वर्ग|स्क्वायर|फुट|फीट|(?:तक\s)?चल[ीाे](?![\p{L}\p{M}])|கிலோமீட்டர்|கி\.?மீ|கிமீ|కిలోమీటర్|కి\.?మీ|కిమీ|ಕಿಲೋಮೀಟರ್|ಕಿ\.?ಮೀ|ಕಿಮೀ|കിലോമീറ്റർ|കിമീ|কিলোমিটার|কিমি|(?:driven|run)(?![\p{L}]))/iu;
/** A bare four-digit number that dates something: a model year, or when it was bought. */
const YEAR_AFTER = /^\s*(?:का|की|के|में|से|wala|wali|ka|ki|mein|से)?\s*(?:model|मॉडल|मॉडेल|edition|batch|version|registration|registered|manufactur\w*|मॉडल|खरीद|ख़रीद|मे?ं? ?ली|में ली|மாடல்|మోడల్|ಮಾಡೆಲ್|മോഡൽ)/iu;
const YEAR_BEFORE = /(?:\b(?:in|since|from|year|model|of|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)|साल|सन|मॉडल|जनवरी|फरवरी|मार्च|अप्रैल|मई|जून|जुलाई|अगस्त|सितंबर|अक्टूबर|नवंबर|दिसंबर)\s*$/iu;
/** A currency sign or code right before a number. Only real codes: a model name ("RTR 160") is not one. */
const CURRENCY_CODES = Intl.supportedValuesOf("currency").join("|");
const CURRENCY_BEFORE = new RegExp(`(?:\\p{Sc}|(?<![\\p{L}\\p{N}])(?:${CURRENCY_CODES}|Rs\\.?))\\s*$`, "u");

/** A currency said after the number ("22 dollars a seat"): it makes even a small number money. */
const CURRENCY_AFTER = /^\s*(?:\p{Sc}|(?:rup(?:ee|ay|iy)\w*|dollars?|euros?|dirhams?|rs)(?![\p{L}\p{N}])|रुप|रूप|रु(?![\p{L}\p{M}])|ரூபா|రూపా|ರೂಪಾ|രൂപ|টাকা)/iu;

/** Digits of any Indian script as 0-9, so every script reads alike. */
function plainDigits(text: string): string {
  return text.replace(/\p{Nd}/gu, (d) => {
    const code = d.codePointAt(0)!;
    return code < 128 ? d : String((code - 0x966) % 0x80 >= 0 && code >= 0x966 ? (code - 0x966) % 0x80 : d);
  });
}

function scaleAt(rest: string): { factor: number; length: number } | null {
  const gap = /^\s*/.exec(rest)![0].length;
  const word = rest.slice(gap);
  const latin = LATIN_SCALE.exec(word)?.[0];
  if (latin) return { factor: SCALES[latin.toLowerCase()] ?? 1, length: gap + latin.length };
  for (const [pattern, factor] of SPOKEN_SCALES) {
    const said = pattern.exec(word)?.[0];
    if (said) return { factor, length: gap + said.length };
  }
  return null;
}

/**
 * Finds amounts of money written as digits ("19,000", "19k", "1.5 lakh", "15 हज़ार") or said as words
 * ("nineteen thousand five hundred", "डेढ़ लाख"). Small bare numbers are ignored, so "two concepts" is not
 * read as money, and so is a number with a unit ("8,000 km") or one that dates something ("2021 model").
 */
export function findAmounts(original: string): number[] {
  const found: number[] = [];
  const sentence = plainDigits(original);

  const digitPattern = /(?<![\w.])(\d{1,3}(?:[,\s]\d{2,3})+|\d+(?:\.\d+)?)/g;
  for (const match of sentence.matchAll(digitPattern)) {
    const at = match.index ?? 0;
    const rest = sentence.slice(at + match[0].length);
    const scale = scaleAt(rest);
    if (!scale && /^\w/.test(rest)) continue;
    const before = sentence.slice(0, at);
    let value = Number(match[1]!.replace(/[,\s]/g, ""));
    if (!Number.isFinite(value)) continue;
    const lead = before.trimEnd().split(/\s+/).at(-1) ?? "";
    if (scale) value = (value + (HINDI_ADDED.find(([word]) => word.test(lead))?.[1] ?? 0)) * scale.factor;
    // A currency symbol or code just before the number marks it as money even when small.
    const after = rest.slice(scale?.length ?? 0);
    const hasCurrencyNearby = CURRENCY_BEFORE.test(before.slice(-5)) || CURRENCY_AFTER.test(after);
    if (!hasCurrencyNearby) {
      if (UNIT_AFTER.test(after)) continue;
      const bareYear = !scale && /^(?:19[5-9]\d|20[0-4]\d)$/.test(match[1]!);
      if (bareYear && (YEAR_AFTER.test(after) || YEAR_BEFORE.test(before))) continue;
    }
    if (value >= 1000 || scale || hasCurrencyNearby) found.push(value);
  }

  // Figures said in Hindi words, with a scale after them.
  const spoken = [...sentence.matchAll(/[\p{L}\p{M}]+/gu)];
  spoken.forEach((word, i) => {
    const said = word[0].normalize("NFC");
    const own = HINDI_NUMBERS[said] ?? HINDI_FRACTIONS.find(([pattern]) => pattern.test(said))?.[1];
    if (own === undefined) return;
    const scale = scaleAt(sentence.slice(word.index + word[0].length));
    if (!scale || !/^\s/.test(sentence.slice(word.index + word[0].length))) return;
    if (UNIT_AFTER.test(sentence.slice(word.index + word[0].length + scale.length))) return;
    const added = HINDI_NUMBERS[said] !== undefined ? HINDI_ADDED.find(([pattern]) => pattern.test(spoken[i - 1]?.[0] ?? ""))?.[1] ?? 0 : 0;
    found.push(Math.round((own + added) * scale.factor));
  });

  const words = sentence.toLowerCase().replace(/[^a-z\s-]/g, " ").split(/[\s-]+/).filter(Boolean);
  let current = 0;
  let total = 0;
  let inNumber = false;
  const flush = (next?: string) => {
    const value = total + current;
    if (inNumber && value >= 1000 && !(next && UNIT_AFTER.test(next))) found.push(value);
    current = 0;
    total = 0;
    inNumber = false;
  };
  for (const w of words) {
    if (w in UNITS) {
      current += UNITS[w]!;
      inNumber = true;
    } else if (w in SCALES && inNumber) {
      const scale = SCALES[w]!;
      if (scale === 100) current *= 100;
      else {
        total += current * scale;
        current = 0;
      }
    } else if (w === "and" && inNumber) {
      continue;
    } else {
      flush(w);
    }
  }
  flush();
  return found;
}

function dedupe(v: ReplyViolation[]): ReplyViolation[] {
  const seen = new Set<string>();
  return v.filter((x) => {
    const key = `${x.rule}|${x.detail}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
