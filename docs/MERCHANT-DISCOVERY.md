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

---

## B67 merchant pipeline (how evidence moves a prospect)

The stage is **derived by the database** (`merchant_prospects.pipeline_stage`) and cannot be written. Each entry runs the automation chain: a work item in the CRM work queue, a pipeline activity, a WF01 step and the `prospect.pipeline_changed` event. The worker subscribes to that event to record drafts and the pricing assessment. Nothing is ever sent.

| Stage | Entered when (recorded fact) | Automation on entry | Who acts next |
|---|---|---|---|
| PROSPECT | manual record, no consent, still `lead` | — | ops |
| INTEREST_RECEIVED | landing-page interest, consent recorded, or CRM contact | qualification task (2 days); **worker:** follow-up draft (review item; "sendable" only with consent) | ops: qualify |
| QUALIFIED | `qualify_prospect`: decision maker, need, window fit (human) + service area and volume (computed); in area + decision maker + need and ≥ 4/5 | interview task (7 days); **worker:** indicative pricing assessment from the active policies (planning bands, labelled) | founder: interview |
| INTERVIEWED | `record_validation_step INTERVIEWED` (notes ≥ 20 chars) | interview task closes | founder |
| PRICING_REVIEW | interviewed **and** an assessment exists | pricing-conversation task with the recommendation | founder: price conversation |
| PRICE_ACCEPTED | `PRICE_ACCEPTED` with price, accepted-by and an evidence reference | commitment review carrying the **onboarding recommendation** | founder |
| PILOT_COMMITTED | `PILOT_COMMITTED` with a signed reference | onboarding task | ops |
| ONBOARDING | the merchant organization is linked | activation-gate task (missing gates listed) | ops |
| ACTIVE | **all activation gates** (price accepted, committed, organization linked and verified, admin, active agreement) **and** a completed delivery — picked up by the worker sweep | activation task closes | — |
| AT_RISK | ACTIVE and no submitted order for `pipeline_at_risk_days` (14) | retention review; **worker:** check-in draft | founder |
| INACTIVE | no order for `pipeline_inactive_days` (30), or lost / declined | open work cancelled; inactive review (if it had been active) | founder |

A new order returns an AT_RISK or INACTIVE merchant to ACTIVE on the next tick. Evidence: `tests/db/99_b67_pipeline.sql`, `tests/integration/wave-g-merchant-pipeline.test.ts` → `docs/execution/evidence/merchant-pipeline.json`.

## Ten-interview workbook

One row per interview; copy into the interview notes (`record_validation_step INTERVIEWED`). Target: 10 interviews before any pricing change.

| # | Business | Category | ZIP | Interviewed on | Deliveries/week today | How they deliver today | Cost today (stated) | Windows | Pain (their words) | Would pay (stated) | Follow-up |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1–10 | | | | | | | | | | | |

Per interview, capture without leading: last week's deliveries (count, not estimate), the worst delivery last month and why, who decides, what "on time" means to their customer, and what they tried before. Record numbers only as stated; mark estimates as estimates.

## Qualification checklist

| Check | Source | Must have |
|---|---|---|
| Contact decides (or names the person who does) | asked | yes |
| Recurring local delivery need (weekly or more) | asked | yes |
| Delivery windows fit pilot operating hours | asked | no (scores) |
| Pickup ZIP inside the pilot service area | computed (`territory_service_areas`) | yes |
| Stated volume ≥ 1/day | computed (`est_daily_orders`) | no (scores) |

Qualified = every must-have **and** ≥ 4 of 5. A failed qualification records its reasons and never closes the prospect.

## Pricing conversation guide

1. Restate their stated volume and windows; confirm or correct them.
2. Show the assessment's 5-mile standalone price and the 3-order batch price. Say plainly they are planning bands, not routed addresses.
3. Ask what they pay today (stated), including staff time.
4. Do not discount below the active policy. If a band is not viable at policy, say so and offer batching windows instead.
5. Record acceptance only with price, accepted-by and an evidence reference (email, signed note). "Sounds good" is not acceptance.

## Pilot commitment template

> **Pilot:** [business] and RelayGrid, [start] to [end] (4–6 weeks). **Volume:** [n] deliveries/week, windows [..]. **Price:** [accepted price] per delivery per the agreement version [v]. **Returns:** billed by responsibility (D-020). **Review:** weekly 15-minute check-in. **Exit:** either party, 7 days' notice. **Signed:** [name, role, date] — reference recorded as `signed_ref`.

## Onboarding checklist

Matches the activation gates; the work queue shows which are missing.

- [ ] `create_partner_organization` (links the prospect; invitation to the merchant owner)
- [ ] Owner accepts the invitation (admin gate)
- [ ] Organization identity verified
- [ ] Merchant agreement active at the accepted price
- [ ] Second user or dispatcher invited
- [ ] First order submitted and delivered (moves the pipeline to ACTIVE)
- [ ] Recurring schedule if volume is regular (see `docs/RECURRING-ORDERS.md`)

## B82 discovery program (10 · 3 · 3)

The founder runs every step personally. The system stores what happened; it does not contact anyone, schedule anything or draft outreach on its own. Targets are not results: the tables below start empty and stay empty until a real conversation happens.

**Sequence.**
1. **Weeks 1–2: interviews.** Ten interviews with no price shown, using the interview guide and workbook above. Qualify each prospect with the checklist.
2. **Week 3: pricing conversations.** Hold three, only with qualified prospects who described a weekly or more frequent need in their own words.
3. **Weeks 3–4: written commitments.** Seek three, only from prospects who accepted a price in writing. Use the pilot commitment template.
4. **Stop rule.** If fewer than 2 of the first 5 interviews describe a weekly recurring need, pause and review the segment before booking more interviews (D-030). Do not lower the price to rescue the count.

**Where each answer goes.** These are the fields `record_validation_step` requires on `/app/crm`. A stage that lacks its evidence is refused.

| Stage | Required evidence fields | Source to keep |
|---|---|---|
| INTERVIEWED | `interviewed_on`, `notes` (≥ 20 characters, their words) | interview notes (dated) |
| INTERESTED | `stated_need` (≥ 10 characters) | the same notes, quoted |
| PRICE_ACCEPTED | `price_cents`, `accepted_by`, `evidence_ref` | their email or signed note naming the price |
| PILOT_COMMITTED | `signed_ref`, `committed_by` | the signed commitment (template above) |

A merchant converted before these gates existed (pre-B67) gets the same evidence through *Record evidence for a legacy merchant*. The entry is dated, names where the original is kept, and is marked legacy and audited. If no original exists, leave the stage missing.

### Pricing conversation tracker (target 3)

| # | Prospect | Qualified on | Volume stated (per week) | Band shown (standalone / 3-batch) | What they pay today (stated) | Answer, in their words | Accepted price (¢) | Evidence ref | Recorded in CRM |
|---|---|---|---|---|---|---|---|---|---|
| 1 | | | | | | | | | |
| 2 | | | | | | | | | |
| 3 | | | | | | | | | |

**Script, 20 minutes.**
1. **Their numbers.** Read back their stated volume, windows and cost today, then ask them to correct anything wrong.
2. **The price.** Show the active-policy price for one real route of theirs, and explain that it is a planning band.
3. **The question.** Ask the single question: *"At this price, would you book these deliveries next week?"* Write down the answer word for word.
4. **If no.** Ask at what price they would book, and what would have to be true. Record that answer. Never counter-offer below policy.
5. **If yes.** Ask them to confirm by email with the price. That email is the `evidence_ref`. Without it, record no acceptance.

### Written commitment tracker (target 3)

| # | Prospect | Accepted price ref | Deliveries / week | Windows | Start – end | Signed by (name, role) | Signed on | `signed_ref` | Recorded in CRM |
|---|---|---|---|---|---|---|---|---|---|
| 1 | | | | | | | | | |
| 2 | | | | | | | | | |
| 3 | | | | | | | | | |

**Rules.**
- **What counts.** A commitment counts only when it is signed or confirmed in writing by someone who can commit the business.
- **Verbal intent.** A verbal "we'll do it" stays INTERESTED.
- **Anchor volume.** Three commitments at 3–5 deliveries a day each give the 9–15 anchor deliveries a day in the validation targets. Record what was signed, not that target.

**After the commitment.**
- Use the onboarding checklist above.
- The CRM *Merchant lifecycle* card then follows the merchant through onboarding, first delivery, recurring fulfillment, statement and retention from recorded facts.

### What the system will not do
- Send, schedule or queue messages to prospects. Notifications to merchants are captured in-app only, and email and SMS are not connected.
- Infer interest, price acceptance or a commitment from activity, page views or orders.
- Raise a readiness gate (R36, R37) from CRM data. The founder records those with production evidence.

## Objections register

| Objection | What to learn | Honest response |
|---|---|---|
| "We already use [service]" | price, reliability, what breaks | Compare on their worst week, not the average |
| "Too expensive" | what they pay including staff time | Show the band and batching; never go below policy |
| "Couriers are not insured / vetted" | which proof they need | State the current screening status exactly; simulated screening is not a background check |
| "You are too small" | who they call when it fails | Name the escalation path and its limits (no backup operator yet — L25) |
| "Volume is seasonal" | the low and high weeks | Recurring schedule with pauses and holiday overrides |
| "We need same-hour delivery" | how often, which orders | Say whether the pilot can do it; do not promise |
