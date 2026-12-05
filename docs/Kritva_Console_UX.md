# Kritva console: structure and words (2026-12-05)

The console had three top tabs (Deals, Negotiations, Mandates) and an Admin tab beside them. A new
user could not tell where to start, "mandate" meant nothing to them, and one thing (a deal) lived in
two tabs: its setup under Mandates and its counterparties under Deals. This note records the redesign.

## Who and what for

The principal is a procurement lead, a sales desk or a broker. Their job: "When I need the best price
from several counterparties, I want Kritva to negotiate with each within my limits, so I only approve
the final offer." Everything in the console serves that one loop: describe, go live, add
counterparties, watch, approve.

## One object: the deal

- **Deal** replaces "mandate" everywhere a person reads it. A deal is the saved mandate plus its
  counterparties and negotiations. Code and API keep the word `mandate`.
- A deal's setup is its **Instructions**: what Kritva knows, its price, its limits and what it may do.
- A deal moves through **Draft, Live, Paused, Closed**.

## Navigation

A left sidebar (navigation only, per the action-hierarchy rule):

1. **Deals** (`/deals`): every deal, in a table, with status, side, negotiations and who needs you.
   "New deal" is the page's one orange action.
2. **Negotiations** (`/negotiations`): every conversation across deals, with a "Needs you" filter and
   a badge in the sidebar. "New negotiation" is the page's one orange action.

Live deals are listed under Deals in the sidebar for one-click access, each with a count of what needs
you. The account row (name, email) sits at the bottom; admins see "Admin panel" in its menu.

## New negotiation

One dialog, opened from the Negotiations page (any live deal) or a deal's header (that deal chosen):

1. **Deal**: which live deal. Without one, the dialog says so and offers "New deal".
2. **Who with**: a real counterparty (name, optional phone), or "Play the {side} yourself".
3. Kritva calls the phone number when the server may dial it; otherwise it makes a private link and
   shows it to copy and send. The person is added to the deal's counterparty list either way.

Practice always belongs to a deal. The practice page opens on a brief: which deal, what the
counterparty sees (terms and facts) and suggested openers, so the principal knows what to say.

## The deal page (`/deals/<id>`)

- Header: breadcrumb, title, status, side, listing code; "New negotiation" (live deals) and a "More" menu
  (pause, resume, close, reopen, reset, delete).
- **Steps rail**: five steps (Describe, Go live, Add counterparties, Negotiate, Approve). The current
  step says in one line what to do next and where. This is the main answer to "what do I do now?".
- Two tabs:
  - **Counterparties**: one table for everyone, listed or walked in, with status, latest offer, gap to
    the limit and row actions. Approvals wait above the table. "Call N counterparties" is the orange
    action when it can run.
  - **Instructions**: the setup chat, with a checklist beside it of what Kritva still needs.
- Drafts open on Instructions; live deals open on Counterparties.

## Admin

`/admin` is its own app with its own shell (Overview, Access requests, People), not a tab in the
console. It loads its own code chunk.

## Visual rules

- Flat, hairline structure: tables and bordered sections, not floating cards.
- Buttons and inputs have an 8px radius; badges 6px. No pill buttons.
- Geist Serif for the wordmark and headings (project rule), at console sizes; Geist for everything
  else; Geist Mono only for codes.
- One filled orange action per view. Orange also marks "live" and the current step.
