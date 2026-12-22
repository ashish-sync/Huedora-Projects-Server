# Healthcare worker scorecard

Performance (`/performance`, API `/api/v1/performance/hcw?month=YYYY-MM`). Admin and Super Admin only; Team Leaders are left out because they see only their own programmes. **On trial: for coaching, not pay.**

Scores are worked out from the camps each time the page opens; nothing is stored. The rules are in `src/modules/performance/hcwScore.js`.

| Measure | Weight | Floor to target | From |
|---|---|---|---|
| Camps kept | 30 | 85 to 98% | Cancelled by Tylo for HCW Backout, Punctuality, Compliance & Knowledge or Grooming Issue |
| Punctuality | 25 | 70 to 95% | Selfie's server time on the camp day; In Time only when there is none |
| In Selfie | 15 | 70 to 95% | Within 5 minutes of the start and 250 m of the clinic |
| Attire and lab coat | 15 | 80 to 100% | No Issues marked |
| No escalation | 15 | 85 to 100% | Punctuality Related, Grooming & Knowledge, SOP Not Followed |

- The floor earns 0 points, the target 100. Bands: 85 Strong, 70 On track, below that Needs support.
- Missing details are left out, never zero. A measure needs details from half the worker's camps; a score needs 5 camps and 60 of the 100 weight.
- A lost camp counts against the worker in the assignment history, not whoever is on the camp now. The history starts on 23 Dec 2026; older lost camps without a name are counted on the page but against nobody.
- Archived camps still count.

## Needed before scores affect pay

Month locking with saved evidence, disputes, two-person approval of target changes, and approved exceptions for poor signal.
