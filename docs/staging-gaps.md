# RelayGrid staging decisions and open work

Updated December 12, 2026. Times are Central. A checked item identifies a verified slice only. Keep live dispatch, payments, territory sales and commercial production off.

## Design and strategy timeline

| Date and time | Decision or evidence | What must carry forward |
|---|---|---|
| Dec 11, 4:16 pm | The VeloCity territory operator model was distinguished from referrals. | Central technology and standards, independent local territory businesses with responsibility for local performance. San Antonio starts corporate-operated. Independent operation is a future capability. |
| Dec 11, 6:10 pm | The design brief called for distinct persona colors **and layouts**. | Use a shared identity with a distinct task hierarchy for each role. |
| Dec 11, 11:12–11:13 pm | Baseline 847bb02 and design e8e95ad recorded territory-aware infrastructure, three brand colors, two type families and twelve persona themes. | Preserve the baseline. The initial CSS omits parts of the broader proposal. |
| Dec 11, 11:25 pm | 800ccf6 introduced a functional shared workspace shell. | Workflow tests alone cannot establish design conformity. |
| Dec 12, 2:23–2:27 am | The five-workspace request led to 6f1279c. The homepage and shared order cards became the visible product. | Five immediate workflows are a delivery priority. The other themes and territory strategy remain in scope. |

The earlier concept proposed three stacked forms, the lowercase wordmark **relaygrid.**, the line “Everything moves better together.” and IBM Plex Mono for data. Treat these as prior proposals pending final asset confirmation. The repository specifies Carbon #101010, Signal #B8F53C, Cloud #F5F5F0, Space Grotesk display and Inter body. Staging hardcodes matching main colors but uses an arrow, Arial, inline spacing and independent radii. The workspace references Inter without loading it. No deployed page uses the display family or persona surface variables. The original direction included a moving route, persona journeys and prelaunch interest capture. Current sign-in links serve existing testers.

### Design acceptance checks still open

- [ ] B03: establish one source for typography, color, spacing, radii and motion. Verify loaded fonts and reduced motion at mobile and desktop widths.
- [ ] B03: distinguish public-facing prelaunch information and audience journeys from protected pilot sign-in. Keep interest capture synthetic during testing. Explain future territory participation without offering territory sales.
- [ ] B04: customer booking and tracking, merchant order queue, courier next stop, fleet assignment board, HQ territory and exception overview. Give each a distinct layout. Keep finance access separate.
- [ ] B04: retain the territory, enterprise, compliance, support, developer and services themes in role planning. Theme names do not grant database permissions.
- [ ] B11: preserve 70/18/12 as a simulated, provisional allocation. Version and configure policies before any commercial decision.

## Tracked delivery gaps

| Batch | Verified slice | Remaining work |
|---|---|---|
| B01 | Baseline and decision timeline | Keep release evidence tied to each tested revision |
| B02 | Membership checks, seven synthetic Auth identities | Account recovery, MFA, revocation and lifecycle |
| B03–04 | Static homepage and six role paths in mocked Chrome | Design checks above and hosted browser journeys |
| B05 | Customer and merchant orders, 2–20 merchant orders per transaction (007) | Scheduled orders and hosted browser verification |
| B06 | Zone validation and pilot checks | Package eligibility and time windows |
| B07 | Single active reservation within an organization, two-session CI | Hosted overlap evidence and capacity under sustained load |
| B08 | Nine-zone route simulator | Time and vehicle constraints in assignment decisions |
| B09 | Assignment, pickup and delivery evidence IDs | Verifiable handoff evidence |
| B10 | Incident hold, return, retry | Exception aging and escalation |
| B11 | Balanced idempotent simulated settlement | Configurable policy and adjustment review |
| B12 | Read-only symbolic recommendations | Evaluation and feedback tracking |
| B13 | Four SQL suites, mocked Chrome and two-session contention | Load, accessibility and security review |
| B14 | Protected staging and hosted API checks | Authenticated browser-to-hosted-service certification and release decision |

## Evidence

- [Protected staging](https://relaygrid-staging-5lvku1km8-eduradiusllc.vercel.app) serves 6f1279c. The Vercel connector retrieved the homepage, token file and workspace script and each matched the repository content after trimming surrounding whitespace. This verifies source delivery, not browser rendering.
- [Hosted API and UI evidence](../pilot/README.md) describes migration 005 and synthetic test scope.
- [PostgreSQL contention CI](https://github.com/olu3242/RelayGrid/actions/runs/48953643432) for bbb6dc4 used PostgreSQL 16, stubbed Auth claims, real migrations 001–005 and two independent sessions. Both leaders observed an advisory-lock waiter. One assignment won, the other was refused. Two identical finance requests succeeded with one settlement event and one balanced 1,237-cent journal. No remaining reservation.
- The same scenario on hosted Supabase returned the expected results, but neither leader observed a waiting peer. Do not count it as verified hosted concurrency. Cleanup left zero synthetic users and events, and removed the test schema. No persistent migration or runtime deployment was needed.
- To reproduce in isolated CI, see [the harness](../tests/contention/ci.sh). In dedicated staging use setup.sql, run rg_race.attempt('assign',true) and rg_race.attempt('assign',false) in overlapping independent transactions in that order, run deliver.sql, repeat with 'settle', then check.sql. Always run cleanup.sql after a successful setup even if a later check fails. A false blocked_peer for a leader is inconclusive.

## Branch reconciliation and B05

The default branch at e8e95ad contains only the initial README, SQL and tokens. Staging at 582cf5b added the pilot, invitation acceptance, VeloCity positioning, role-specific styling and tests. Earlier design observations describe the pre-restoration build. Six operational role paths exist. The remaining theme names do not constitute implemented workspaces. Staging authorization excludes a production merge.

Migration 007 supports 2–20 merchant zone pairs. Each row uses the existing pilot_step creation checks and remains independently quoted. Hosted authenticated SQL tests passed before and after migration for customer denial, all-or-nothing rejection and replay with identical ticket IDs. Reloading the page generates new IDs. Roll back by restoring the previous UI and revoking authenticated execute on public.pilot_batch(uuid,jsonb). No commercial integration was activated.

## B03 — Interactive landing page acceptance criteria

User clarification, December 12, 2026. Preserve the original interactive landing experience across future revisions. These are release criteria, not claims of completion.

- [ ] Imagery. Include relevant, approved delivery and network imagery across the page. Use responsive sizing, intentional cropping and useful alternative text. Keep the stacked mark and existing brand tokens.
- [ ] Cascading features. Reveal related features sequentially as each section enters view. Keep content accessible without JavaScript.
- [ ] Carousel. Make the image and persona journeys browsable on desktop and mobile with visible controls, touch gestures, keyboard navigation and an accessible current-slide indicator. If slides advance automatically, provide pause and resume.
- [ ] Coordinated motion. Use shared timing tokens for route animation, section entrances, carousel changes and interaction feedback. Honor reduced motion and avoid hiding content or moving focus.
- [ ] Verification. Test image loading, feature reveals, carousel navigation, reduced motion, responsive layout and workspace entry. Compare staging screenshots with approved reference material before declaring visual fidelity.

Audit at 91459cb: the page has an inline route illustration, a path trace, staggered card entrances and mobile scroll snapping. The full image-led carousel and scroll-triggered feature sequence remain open. No original photographic assets were found in the branch.
