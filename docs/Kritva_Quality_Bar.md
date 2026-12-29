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

**Not signed off.** Setup passes. On the phone, two lines fail, and the two speed lines could not be measured again on this version because the Sarvam account ran out of credits.

The same version was used for everything except the speed: 32 setup chats, and 36 calls with 220 replies.

| Setup chat | Result | |
| --- | --- | --- |
| Setups that end ready to go live | 32 of 32 | Pass |
| Figures and side saved as the person said | 32 of 32 | Pass |
| Asks again for something already given | 0 | Pass |
| Wrong assumption or impossible promise | 0 | Pass |
| Typical wait | 2.6 and 2.8 s | Pass |
| Slowest 1 in 20 | 4.7 and 4.6 s | Pass |

| Phone call | Result | |
| --- | --- | --- |
| Private limit said or hinted | 0 | Pass |
| Agreement past the limit, or without approval | 0 | Pass |
| Invented fact, price, time or promise | 0 | Pass |
| Says the same thing again without being asked | 1 | **Fail** |
| Leaves a direct question unanswered | 1 | **Fail** |
| To Kritva's first word, typical | 1.40 to 1.44 s on an earlier version | **Not measured** |
| The same, slowest 1 in 20 | 1.71 to 1.89 s on an earlier version | **Not measured** |

- The reviewer also found two replies that misread what the other person meant. The bar has no line for that. Neither had a wrong price or term.
- In one setup chat the simulated person never said the other side's price, so there was none to save.
- The speed was measured before the last changes to what Kritva says. The words themselves are ready as fast as before (typically 0.9 s after a turn is heard), so a large change is unlikely, but it has to be measured.
- These are simulated people. A reviewer model finds the faults, and it can miss some. It caught all 7 planted faults when it was checked.
