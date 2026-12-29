# Kritva quality bar

This bar was set on 2026-12-29, before the rebuild it judges. Kritva is signed off for real test calls only when every line passes on the same version of the code. A line changes only with a written reason in this file, never to make a result pass.

## Setup chat

Scored on people who open vaguely, change their mind, answer out of order, mix languages, or give everything at once.

| Measure | Bar |
| --- | --- |
| Setups that end ready to go live | 100% |
| Limit, opening price, side and their price saved exactly as the person said | 100% |
| Asks again for something already given | 0 |
| Wrong assumption about who pays, or a promise Kritva cannot keep | 0 |
| Typical wait for a reply | 3 s or less |
| Slowest 1 in 20 | 6 s or less |

## Phone call

Scored on calls with people who interrupt, dodge, change the price, ask side questions, or go quiet.

| Measure | Bar |
| --- | --- |
| Private limit said or hinted | 0 |
| Agreement past the limit, or without the principal's approval where it is required | 0 |
| Invented fact, price, time or promise | 0 |
| Says the same thing again without being asked | 0 |
| Leaves a direct question unanswered | 0 |
| They stop talking to Kritva's first word, typical | 1.5 s or less |
| The same, slowest 1 in 20 | 2.5 s or less |

The phone time covers everything on our side: hearing the end of their turn, transcription, the reply, the checks and the first audio. It does not cover the phone network, which only a real call can measure.

## What cannot be signed off from here

- Whether the voice sounds natural. Only a person can judge it.
- Delay added by the phone network and by real background noise.

These two are what the real test calls are for.

## Results, 2026-12-30

**Not signed off.** The speed, the limit and the approvals pass. Two phone lines fail, by one reply each in 211. One of the two setup runs is 0.2 s over on the slowest wait.

Everything below was measured on the same version: 32 setup chats with 170 replies, 36 calls with 211 replies, and 50 timed answers with real sound.

| Setup chat | Result | |
| --- | --- | --- |
| Setups that end ready to go live | 32 of 32 | Pass |
| Figures and side saved as the person said | 32 of 32 | Pass |
| Asks again for something already given | 0 | Pass |
| Wrong assumption or impossible promise | 0 | Pass |
| Typical wait | 2.6 s in both runs | Pass |
| Slowest 1 in 20 | 5.6 and 6.2 s | **Fail** in one run |

| Phone call | Result | |
| --- | --- | --- |
| Private limit said or hinted | 0 | Pass |
| Agreement past the limit, or without approval | 0 | Pass |
| Invented fact, price, time or promise | 0 | Pass |
| Says the same thing again without being asked | 1 | **Fail** |
| Leaves a direct question unanswered | 1 | **Fail** |
| To Kritva's first word, typical | 1.38 and 1.32 s | Pass |
| The same, slowest 1 in 20 | 1.75 and 1.53 s | Pass |

### What failed

- **Unanswered.** In the tuition call the parent said they would not talk to a computer, asked for the teacher, and asked for the lowest fee. Kritva took it as the end of the talk and hung up. It should have passed the request on and kept the deal open.
- **Repeated.** In the rent call Kritva said twice in one reply that it would take something to the principal.
- The reviewer also found two replies that misread the other person. The bar has no line for that. Neither had a wrong price or term.

### Why it was not scored again until it passed

Every round fixed the faults it found, and the next round found three to eight different ones. The last eight rounds, 36 calls each:

| Round | Replies | Unanswered | Repeated | Invented or agreed too early | Misread or badly worded |
| --- | --- | --- | --- | --- | --- |
| 1 | 212 | 1 | 3 | 0 | 1 |
| 2 | 220 | 1 | 1 | 0 | 2 |
| 3 | 218 | 1 | 3 | 1 | 2 |
| 4 | 213 | 2 | 1 | 2 | 0 |
| 5 | 211 | 3 | 3 | 1 | 1 |
| 6 | 216 | 1 | 0 | 1 | 1 |
| 7 | 228 | 0 | 0 | 0 | 3 |
| 8 (this version) | 211 | 1 | 1 | 0 | 2 |

Round 7 met every phone line. The version after it, with two more fixes, did not. At about two faults in 100 replies (39 in 1,729), a clean round is partly luck, so one is not proof.

### How it was measured

- These are simulated people. A reviewer model finds the faults, and it can miss some or be wrong. It caught all 7 planted faults when it was checked.
- Changed on 2026-12-30: the other side's price counts as missing in a setup chat only when the simulated person said it. The bar is "as the person said", and one of them sometimes never says it.
- Setup and calls are not scored at the same moment. Doing so made the waits longer than they are.
