# Release notes

## Working hours on and off, and delivery zones (2027-01-02)

- **Start and end working hours:** one button at the top of *Courier* and of *Operations*. A courier picks an end time (15 minutes to 14 hours ahead) and presses *Start working*; offers come until then. *End working hours* stops new offers at once: unanswered offers go back to be offered to others, an accepted route stays to be finished, and hours planned for other days stay.
- **Dispatch hours:** the same button for platform dispatchers, so the team sees who is on duty. It changes no permissions.
- **Who is working** (Operations): dispatchers on duty; couriers working, planned but not started, or off and finishing a route; who ended in the last day. Dispatch can end a courier's hours with a reason the courier's record keeps. It can never start them.
- **Delivery zones** (new page): the proposed pilot zones, added with one button as plans: Medical Center (phase 1), Brooks / City Base and Stone Oak (2), Downtown / Pearl (3). Each has ZIP codes, hours (10 AM to 3 PM), a longest delivery (5 road miles), a daily limit (50), a goal, and the merchants and partner price it needs first. **No zone opens by itself.**
- **Opening a zone** is the owner's, needs the second factor and a reason, and says what is missing (anchor merchants, a valid price from a delivery partner). It can pause the area open now; orders booked there are still delivered.
- **A zone's limits** hold for every new order in it: hours, distance and orders a day. San Antonio Central has no plan, so nothing changes there unless you set limits.
- **Partner prices** (OneRail or another) are typed in by head office. Nothing is sent to the partner.
- **Deployment:** one migration (`20270112000000`); apply it before this code runs. No new settings or packages.

## Parcel labels, scanned at pickup and at drop-off (2027-01-02)

- **Labels:** a shop, a private sender or operations prints one label per parcel from an order, or for all waiting orders at once. Letter paper (four per page) or a 4 × 6 in label printer. It shows the shop, the recipient's name, both addresses and the code; no phone number and no price.
- **Two scans, one label:** the courier scans when taking the parcel and again when handing it over. The app knows from the order which of the two it is, counts the parcels, and says so at once when a parcel is not on the route. Works with the phone's camera in the page, with the phone's own camera app, by typing the code, and without signal.
- **Pictures:** a square shop is pickup, a round house is drop-off: on labels, the courier's stops, scan results, orders, photos and the tracking page. At the door the courier sees the photo of the parcel as it left the shop, if one was taken.
- **New switch, off:** *Scan at pickup and drop-off* makes the scans compulsory for orders that have labels. An unreadable label is covered by a photo and a note. While off, nothing about how couriers work today changes.
- **History:** each scan stands in the order's history with its time.
- **Deployment:** one migration (`20270111000000`); apply it before this code runs. One new package (`jsqr`), used in the browser only, for phones without a code reader of their own. No new settings.

## The agent operating system and its AI features (2027-01-02)

- **Everything is off** until the owner connects an AI account, approves a month's budget, turns on the AI model and passes the answer test. *Agents* walks through the five steps.
- **Assistant:** six ready questions answer from the records without AI. With AI on, staff ask in their own words and get suggestions such as planning an area or offering a route; operations presses *Do it*.
- **Orders from a message:** a shop pastes an email or uploads a PDF or photo and gets filled-in forms to check. What the message lacks stays empty.
- **Drafts:** support replies, merchant follow-ups and the day's summary. A person edits and sends.
- **Photo check:** marks an unclear pickup or delivery photo for operations. It never holds up a courier.
- **Cost:** budget, use and requests per feature on *Agents*. One button, for operations and head office, stops all AI at once.
- **Fix, courier without signal:** a step could show as saved before the phone had stored it, and two quick taps could overwrite each other. A step now counts only once it is stored, and a phone that cannot store it says so.
- **Not in this release:** orders arriving by email on their own, and learned arrival times, which need weeks of real deliveries.
- **Deployment:** one migration (`20270110000000`); apply it before this code runs. New use of existing settings `INFERENCE_*` and `ANTHROPIC_API_KEY`; none is needed while AI is off.

## A bright look and a street map (2027-01-02)

- **Bright everywhere:** white cards on a light page, dark text, on every page including the landing page, sign-in and tracking. Text and status colours are at least 5.5:1 against both backgrounds (the rule asks for 4.5:1), checked by a test. Persona colours stay, in darker shades; the lime is now only the brand's.
- **Map:** streets of San Antonio with routes, stops and waiting orders on Operations and the command center, the numbered stops on a courier's route, a shop's open deliveries, and each order's own page. Pick one route from the list, click a pin for the order, zoom and drag; on a phone one finger scrolls the page and two move the map.
- **Who sees what:** the same as before. Only operations and head office see where a courier is, and only when the courier shares it, to about 100 m. The public tracking page has no map.
- **Our own files:** the map is served by the app (`public/map`), with no map company, key or cost, and no address leaves the app. Streets are from Overture Maps 2026-12-16; `scripts/map/build.py` makes a newer set. A courier's phone keeps the parts it has shown, for use without signal.
- **Not navigation:** dotted lines show the order of stops, not the streets to drive. There are no turn-by-turn directions and no live traffic.
- **Deployment:** no migration, no new environment variables, about 3.5 MB of static files.

## Two-factor set-up, calmer pages, a colour per persona (2027-01-02)

- **Fix, two-factor set-up:** "Set up an authenticator app" seemed to do nothing. The provider's QR picture was kept in a cookie too large for browsers, which dropped it without a word. The page now draws the code itself from the short key. A wrong code keeps it on screen, a button starts again, and a set-up that was never finished is cleared first.
- **Less on each page:** every card folds. Cards needed now and then start closed; what waits on a person stays open. The app remembers what someone opened while the tab is open. Long tables show eight rows, then the rest on request.
- **Menu:** grouped (Home, Deliveries, Money, and so on) and opens group by group; on a phone, one button. Account, privacy and sign-out are under *My account*, with *Show everything on each page* for anyone who prefers the old way.
- **Cards side by side:** interventions and courier offers, and longer rows of figures on a phone, are swiped or stepped through. Nothing moves by itself.
- **Persona colours:** head office lime, operations blue, finance violet, merchant orange, courier teal, fleet partner pink, customer sand, always with the name beside it. Green, amber and red keep meaning good, waiting and wrong.
- "Recorded" is no longer printed on every card: figures come from records unless a card says simulated, estimate or assumption.
- **Deployment:** no migration, no new environment variables. One small new package, `qrcode-generator`, without dependencies of its own.

## Insights, Power BI and clearer text (2027-01-02)

- **Insights:** a dashboard for HQ and Finance. Deliveries, on-time share, revenue, margin, deliveries per courier hour and courier net, each against the period before and its target; charts over time, busy hours, merchants and ZIP codes. 7 days, 4 weeks, 13 weeks or 52 weeks.
- **Power BI:** a read-only feed of the same figures, without personal data, behind a key the owner makes. Off until "Reports for Power BI" is turned on. See [POWER-BI.md](POWER-BI.md).
- **Text:** the two brand fonts now load (before, each device used its own). Small text grew, the faintest greys are gone, and headings and table heads are in normal case. Three text tones and one size scale live in `globals.css`.
- **Logo:** a new mark, a Z drawn as a route that ends at its drop-off point, on every page, the browser tab, the phone's home screen and invoices. It always opens the landing page, where someone who is signed in now sees "Open app" instead of "Sign in".
- **Fix, live arrival times:** a courier who shares their location keeps sharing when they mark a step. Before, sharing stopped without a word and the button still said it was on.
- **Deployment:** one migration (`20270109000000`); apply it before this code runs. No new environment variables.

## Emailed links ask for a click (2027-01-02)

- Confirmation, invitation and password-reset links open a page with one button. Before, opening the link already used its one-time code, so a mail scanner could spend it before the person did.
- The email templates and link addresses stay the same. No migration, no new environment variables.

## Onboarding from the command center (2027-01-02)

- **One page for everyone:** *Command center* → *Onboarding* adds a merchant, fleet partner, courier, dispatcher, finance person, administrator, a merchant's staff or a fleet's driver. Each gets a one-time link, valid for seven days and only for their email address.
- **Progress list:** everyone who is not ready, what is done and what comes next, with the button for it. This includes couriers who joined but saved no vehicle, and HQ staff without two-factor sign-in, who were not visible before.
- **New link, Withdraw:** HQ can replace a lost, expired or misaddressed link, also a partner owner's. Before, an expired owner link could not be renewed. HQ cannot add a second owner to a business, and does not see or change invitations a merchant made itself.
- The verification queue and invitation form moved here from the command center; the rules behind them did not change.
- **Deployment:** one migration (`20270108000000`); apply it before this code runs. No new environment variables.

## Photo proof and the public pages (2027-01-02)

- **Pickup photo:** couriers can photograph the parcel at the shop, with or without signal. Before, they could only scan or type a reference.
- **Order page:** shows both photos with their time, and says so when one was never taken.
- **Two new switches in Settings, both off:** *Photo at every pickup* stops a parcel from leaving the shop without a photo. *Drop-off photo on the tracking page* shows the door photo to anyone with a working tracking link, after delivery. Pickup photos are never shown there; every view is logged.
- **Landing and `/apply`:** one navbar that stays on top (a menu on phones and tablets), footer, photo proof section, longer FAQ, motion while scrolling (none for people who ask for less motion), controls at least 44 px high. The people in the pictures and the times on them are examples and labelled as such.
- **Deployment:** one migration (`20270107000000`); apply it before this code runs. No new environment variables.

## One site (2027-01-01)

- The landing page of the branch `preview/ziplogistics-landing` is now the home page. Coverage check, interest form and merchant sign-up work as before.
- **Name:** people see Ziplogistics everywhere: screens, messages, invoices, the phone app. The repository, settings and the headers of the merchant connection (`RelayGrid-Signature`) keep their names.
- **Deployment:** one migration (`20270106000000`, texts only). Any order with the code is safe.
- The hosting project builds `main` only. Branch previews are switched off; CI still checks every pull request.
- Node is 22 in the site, CI and the worker. The host used to pick the newest version by itself.

## B126–B135 (break-even map, fuller routes, live times, rescues, sign-up, daily go/no-go; local/CI scope)

Everything that changes how the business works today is **off** until an owner turns it on in Settings. Courier pay floors did not change. No real message, payment or order was used.

- **Break-even map (B126):** 72 simulated settings (`docs/execution/BREAK-EVEN.md`, *Pilot simulator*). Five are on time (5% late or less) and cover the fixed costs: 2-hour times with 30 orders and 10 couriers, and 4-hour times with 30 or 60 orders and 8 or 10 couriers. Today's mix of times never does. Under the draft courier pay (D-047) no setting does. Couriers in those five earn $2.92 to $6.80 for each hour on shift, because most of the shift is waiting.
- **One more order (B127):** a waiting order can join a route that a courier accepted and has not started. The courier sees the new pay, minutes and miles first. No answer in five minutes means no, and a no changes nothing.
- **Prices by time (B128):** a wide time costs up to 10% less, a tight or nearly full one 10% more, shown before booking. The discount is limited to what one order can afford, so short trips get 2 to 3%.
- **Live times (B129):** each scan moves the times after it. Recipients see when, and how many stops come first. Couriers can choose to share their location during a route: operations only, rounded to about 100 metres, newest spot only, deleted when the route ends.
- **Plan and real days (B130):** *Weekly report* compares planned speed, time at the door and safety time with what happened. After 30 stops it suggests a value. Speed and door time only make a draft price list.
- **Pickup readiness (B131):** a merchant says "ready in 20 minutes"; the plan, the courier and the recipient's time follow. Repeated long waits are shown to operations and the merchant.
- **Rescue (B132, always available):** a courier who cannot go on presses one button. Parcels on board are offered to other couriers, who come to them and scan again; orders still at the shop go back to the list. The first courier is paid for what they did, at least the hourly minimum. A rescue may run at a loss.
- **Merchant sign-up (B133):** `/apply` checks the area, shows sample prices and takes an application. A person approves it on *Merchant CRM* and sends the one-time link.
- **Today (B134):** `/app/pilot` shows eight checks and keeps the owner's go or no-go. Limits (orders a day, waiting, late, critical alert) can pause new orders by themselves. A price already given stays valid during a pause.
- **Proof (B135):** `npm run test:launch` adds a pilot week in one evening through the screens: a new shop, a late pickup, an order that joins a route, a breakdown and too many orders. Not proven: real couriers, real distances, phones' location in the background, real merchants' reaction to prices, a hosted project.
- **Deployment:** one migration (`20270105000000`); apply it before this code runs. No new environment variables. The worker has two new steps (`pilot_sweep`, `rescue_offers`).

## B116–B125 (times we can keep, safer money, merchants' systems, courier hours; local/CI scope)

Everything that changes how the business works today is **off** until an owner turns it on in Settings. Courier pay floors did not change. No real message, payment or merchant system was used.

- **Delivery times (B116):** an order is booked only for a time the couriers on shift can meet. A full time is refused with the next free one; an order without a time gets the first free one. Needs couriers who publish their hours: with nobody on shift, nothing can be booked.
- **Before it is late (B117):** Operations sees which orders will miss their time, the merchant is told once, and a promised order may leave at its last safe moment with a smaller margin, never at a loss. An order on that list keeps this for an hour after it leaves it, so the courier can still accept.
- **Measured on the same simulated days (B116 + B117, unseen demand):** late deliveries fall from 45% to 24% with four couriers and from 25% to 21% with six. RelayGrid keeps about 18% less. Part of the gain is that with four couriers about four in ten orders get a later time than they asked for (one in fifteen with six); merchants may refuse that. The 5% target is still far away (`docs/execution/DISPATCH-BENCHMARK.md`).
- **Payouts (B118):** after a lost answer the provider is asked what it has before anything is sent again. A courier's payout account is now in their data export and is deleted with their data.
- **Daily comparison (B119):** our test payments against the card provider's own list. Finance can record a payment whose event was lost.
- **Updates (B120):** recipients of recurring orders can get them too. STOP and START by text work, and a text the phone network refused shows as failed.
- **Merchants' systems (B121, B122):** an owner makes a key with which a shop or till sends, follows, moves and cancels orders (`/app/connect`). Status changes go back signed, in order, and are tried again for about a day.
- **Courier hours (B123):** Operations sees which hours need couriers and opens places; couriers take them. No pay is promised, and the page says so.
- **Weekly report (B124):** on time, deliveries per hour, margin and courier net against the targets, with open risks. Kept every Monday at 07:00; emailed only when the switch is on.
- **Proof (B125):** `npm run test:launch` adds two busy days with too few couriers through the screens and a shop that sends its own orders, against stand-ins. Not proven: real couriers' pace, whether merchants accept a later time, the real providers, a hosted project.
- **Deployment:** one migration (`20270104000000`); apply it before this code runs. One new optional variable, `WEBHOOK_SIGNING_KEY`, only for updates to merchants' systems.

## B106–B115 (connections, automatic dispatch, privacy; local/CI scope)

Everything new is **off** until an owner turns it on in Settings, and no real message, payment or background check has been made.

- **Privacy (B106):** merchants and customers could read, through the data API, what a courier is paid for their order and what RelayGrid keeps; couriers could read the margin on their routes. Now only staff can.
- **Recipient updates (B107):** email or text when a delivery is booked, on its way, delivered or failed, with a tracking link, for recipients the merchant says agreed. They can stop it from the tracking page, for every merchant. The address is deleted with the order's personal data.
- **Alerts (B108):** critical alerts reach an on-call contact. An outside monitor can call `GET /api/uptime`, which also reports a stopped worker.
- **Fuller routes (B109):** a lone order may wait for a companion. Measured gain on unseen demand: 1–2% more deliveries an hour. It does not bring 3 an hour within reach (`docs/execution/DISPATCH-BENCHMARK.md`).
- **Automatic dispatch (B110):** offers routes without a click, inside hours, hourly, open-offer and pay limits. It pauses while a critical alert is open. Any dispatcher can stop it. Pay floors and checks are unchanged.
- **Card payment (B111), screening and payouts (B112):** connected to the providers' **test** modes only. Live keys, live events and production addresses are refused in code and in the database. A test screening never makes a courier eligible for work.
- **Preflight (B113):** `npx tsx scripts/hosted/preflight.ts` lists what a hosted environment still lacks, by name.
- **Readiness (B114):** each item shows the tests and documents behind it and what a person still has to do. Nothing is marked as passed.
- **Proof (B115):** `npm run test:launch` adds a day with everything on, through the screens, against stand-ins for the providers. Not proven: that the real providers behave like the stand-ins; a hosted project.
- **Deployment:** one migration (`20270103000000`); apply it before this code runs. It hides columns that older code reads, so Operations and Network pages of an older version fail after it. New optional variables are in `.env.example`.

## B103–B105 (runtime, workflow tracking, acting on suggestions; local/CI scope)

- **Order of updates (B103):** a customer's updates arrive in the order things happened, also when one of them has to be retried. They could arrive shuffled before.
- **Failures are visible (B103):** a background job that keeps failing, and any time the worker was down, now open an item for operations and show on the Health page. A locked table can no longer freeze the worker.
- **Tracking (B104):** a fault in workflow tracking no longer stops a delivery; the missing steps are filled in afterwards. Workflows already under way finish on the version they started with.
- **Suggestions (B105):** Operations shows what the system suggests (plan waiting orders, offer a declined route to the next courier). One press carries it out as that person, with the usual checks. Money and prices stay manual.
- **Proof:** `npm run test:launch` adds an evening where the only courier declines, a second one joins and the same suggestion reaches them. Not proven: a hosted project.
- **Limits:** alerts are seen only in the app; nobody is emailed or texted.
- **Deployment:** one additive migration (`20270102000000`), no new variables. Apply it before this code runs.

## B96–B102 (order history, merchant sign-up, access and policy; local/CI scope)

- **Proof (B96):** every order has a page with its history and the photos taken at pickup, at the door and on failed attempts. Until now photos were stored but no screen could open them. Businesses, operations and people who sent a package themselves see their own; each opening is authorized and logged.
- **Orders (B97):** search by reference, recipient or address, filter by status and date, and page through all orders. Lists used to stop at the latest 50.
- **People (B98):** everyone can set their name and phone. Businesses, fleets and HQ can suspend and restore a member; HQ can find an account by exact email and suspend it everywhere.
- **Merchant sign-up (B99):** the CRM records each commercial step with its evidence, creates the merchant account from the prospect, shows what is missing before the first delivery, and keeps versions of agreed return and redelivery charges.
- **Policy (B100):** Settings shows drafts of delivery prices and courier pay with what would change and what typical deliveries would leave, then switches on the typed version. **Finding:** the drafted courier pay (`pilot-courier-comp-v3`, D-047) holds every single delivery at today's prices; the screen says so and asks for a second confirmation. Income target, cash reserve, AI budget and request limits are on the same page.
- **Support (B101):** time-limited access to one merchant's drafts, legal hold on a photo, and review of late offline courier updates.
- **Housekeeping (B102):** every command a signed-in role may call now has a screen, a server caller or a written reason; squeezed fields on phones fixed; CRM controls have accessible names.
- **Proof:** `npm run test:launch` runs a third day through the screens. Not proven: a hosted project.
- **Deployment:** one additive migration (`20270101000000`), no new variables. Hosted staging needs this migration before this code runs there.

## B86–B95 (daily operations; local/CI scope)

- **Phones (B86):** sign-out and organization switching work at phone width.
- **Recurring (B87):** generated orders are priced by the worker; dates can be skipped from the merchant page.
- **Courier (B88):** each stop shows the contact, phone, package count, instructions and the recipient's note. Directions button is off by default.
- **Orders (B89):** a booked order can be corrected before routing; an expired quote is priced again on Confirm instead of leaving a dead end.
- **Address book (B90)**, **recipient note, shareable and revocable links, PIN from a secure source (B91)**, **customer requests confirmed by Operations (B92)**, **merchant updates and support (B93)**.
- **Recovery (B94):** reschedule times are San Antonio time, not the server's; a corrected address without coordinates is looked up instead of becoming 0, 0; a courier can record the hand-back that a redelivery needs. A missing identity-provider key no longer stops the worker's heartbeat, alerts and notifications.
- **Proof (B95):** `npm run test:launch` runs a second day from an empty database with the real worker process. Not proven: a hosted Supabase project and a live geocoder.
- **Deployment:** one additive migration (`20261231050000`), one optional variable (`DIRECTIONS`).

## B56–B70 (PR olu3242/RelayGrid#4, draft; local/CI scope)

- **Automation:** all 8 agents subscribed to real business events (B64); Workflow OS WF01–WF25 with monitor/requeue (B65); recurring orders and the merchant pipeline on worker timers (B67); generated automation inventory and coverage report (B56, B70).
- **Money (simulated only):** settlement → screened, human-approved payouts (B66); provider callback inbox with parking, replay and refund reversal (B66); database-authoritative courier floors (B61).
- **Reliability:** per-file integration databases and a silent event-loss fix (B57); interventions, failure injection, backup drill, local load/soak (B68).
- **Logistics:** OSRM adapter verified on a synthetic graph; far snaps never count as road measurements (B60); density before/after (B62); founder scenario grid (B63).
- **Rehearsal:** seven-day models A/B/C × 3 runs; three defects fixed (capacity overrun, returns flagged unreconciled, re-escalation) (B69).
- **Personas (B70):** invitations through acceptance, recurring schedules, disputes, customer cancel and preferences, courier screening and payouts, finance payouts, disputes and provider review, ops route cancel/reassign and day close; `finance_payout_queue()`.
- **Readiness:** R51–R70 (all NOT_TESTED), G51–G80 (27 passed, 3 partial); hosted read-only verifier prepared (BLK-001 still blocked).
- **Not done:** see KNOWN-LIMITATIONS L19–L33 and FINAL-REPORT-B56-B70 §36.

## B21–B35 (PR olu3242/RelayGrid#3, draft; local/CI scope)

### Database
Eight new forward-only migrations on top of the B04–B20 baseline:

| Migration | Contents |
|---|---|
| `20261218000000` | recovery and return billing |
| `20261218010000` | founder economics |
| `20261219000000` | routing quality, evidence, payments/payouts/screening, notifications, agent routes and budgets |
| `20261220000000` | offline sync |
| `20261220010000` | identity events |
| `20261220020000` | reliability |
| `20261220030000` | readiness gates |
| `20261220040000` | merchant statements |

`scripts/upgrade-test.sh` proves the upgrade path from baseline `76da1e2` with every baseline row preserved.

### App
- **Hosted auth (fail-closed):** sign-in, refresh, recovery, password, MFA enrolment and challenge, org switching.
- **Courier PWA:** offline queue, service worker, sync states, conflicts, sign-out cleanup.
- **System health console**, plus `/api/health` and `/api/ready`.
- **Readiness gates panel.**
- **Exports:** merchant statements and the journal export.
- **Central route guard.**
- **Disabled-workspace page.**
- **Accessibility fixes:** labelled inputs, focusable scroll regions, reduced motion, mobile overflow.

### Operations
- structured JSON logs with correlation ids;
- worker heartbeats;
- 13 alert rules;
- dead-letter requeue;
- backup/restore drill;
- 11 runbooks.

### Tests at this release

| Suite | Result |
|---|---|
| SQL | 532 assertions |
| Unit | 143 |
| Integration | 61, including the G49 operating day |
| E2E | 20 in Chromium; the persona suite also runs in Firefox and WebKit in CI |

The backup drill and the upgrade-path test also pass.

### Not included (authorization)
None of the following are in this release:
- production deploy;
- hosted database changes;
- real orders, dispatch, payments, payouts or screening;
- external communications;
- paid services;
- inference spend;
- territory sales;
- merge.

## B04–B20 (PR olu3242/RelayGrid#2)
See KNOWN-LIMITATIONS.md (release notes section) and `docs/execution/B04-B20-MASTER-PLAN.md`.
