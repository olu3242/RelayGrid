# Merchant discovery kit (materials only; no outreach)

**Authorization:**
- **Allowed:** merchant discovery materials.
- **Not allowed:** external communications and automated outreach (NO-GO).

Every conversation is founder-led and personal. Nothing here is sent by the system: CLARA and NEXUS produce reviewable drafts only. **No commitments, interviews or price acceptances have been recorded.** The counts below are targets (D-030).

## Validation targets
| Measure | Target | Recorded | Readiness |
|---|---|---|---|
| Discovery interviews | 10 | 0 | merchant_discovery gate |
| Price conversations on pricing v2 | 3 | 0 | R16, R36 |
| Written merchant commitments | 3 | 0 | R37 |
| Anchor deliveries per day (across commitments) | 9–15 | 0 | R41 |

## Interview guide (30 minutes)
1. **Current delivery.** Ask how they deliver today, how often, to whom, and within what windows. Ask what goes wrong.
2. **Cost today.** Ask what they pay per delivery, including staff time, mileage and failed attempts.
3. **Proof and returns.** Ask what happens when a recipient is not home, and who pays.
4. **Scheduling.** Ask which deliveries could be scheduled: same day before 2 pm, or a recurring day.
5. **Price test.** Show the v2 quote for one of their real routes. Ask: "At $X, would you book this next week?" Record the exact answer: yes, no, or the price at which they would.
6. **Commitment.** Ask: "Would you commit to N scheduled deliveries per week for 4 weeks at this price?" Record only an explicit written yes.

## Recording rules
- **CRM.** Record each conversation in `/app/crm` as an activity: stage, date and notes.
- **Price acceptance.** Record a price acceptance only with the merchant's own words. Never infer it.
- **Commitments.** A commitment needs a written confirmation reference attached to the prospect. Without one it is not a commitment.
- **Readiness.** R36 and R37 are recorded in `/app/readiness` with `production` evidence by the founder. Engineering never records them.

## One-page value sheet (draft for founder review)
- **Price.** A transparent quote before booking, with the policy version shown, and no surge.
- **Proof.** Every delivery carries photo proof with a checksum. Every failed attempt carries attempt evidence.
- **Returns.** Billing follows responsibility: platform faults never charge the merchant (D-023).
- **Tracking.** Live tracking links with no recipient personal data.
- **Couriers.** Paid at least $20/h net before tips; tips go 100% to the courier.
