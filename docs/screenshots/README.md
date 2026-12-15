# Verified screenshots (synthetic data)

Captured from the running app (`next start`) against an ephemeral seeded database, right after the E2E pilot day ran on that same database. The data is real records produced through the UI, using synthetic identities only.

To regenerate:
```bash
npm run build && npm run screenshots
```

| File | Persona | View |
|---|---|---|
| 01-landing | public | landing, coverage check, interest form |
| 02-hq-command-center | founder | command center (live records; money labelled simulated) |
| 03-simulator | founder | pilot digital twin |
| 04-agents | founder | agent roster, kill switches, runs |
| 05-crm | founder | merchant pipeline |
| 06-network | founder | coverage, capacity, expansion gates |
| 07-readiness | founder | R01–R30 register |
| 08-ops | dispatcher | planning, routes, exceptions |
| 09-merchant | merchant | deliveries |
| 10-courier / 14-courier-mobile | courier | eligibility, offers, route, availability (desktop / 390 px) |
| 11-finance | finance | trial balance, settlement |
| 12-customer | customer | B2C orders |
| 13-fleet | fleet partner | couriers and routes |
| 15-founder-economics | founder | operating models, calculators, reconciliation (all SIMULATED) |
| 16-system-health | ops / founder | readiness checks, heartbeats, alerts, dead letters |
| 17-readiness-gates | founder | R01–R50 with provenance, 10 GO/NO-GO gates (all NO-GO) |
| 18-disabled-workspace | territory operator | disabled-mode explanation (D-003) |
| 19-route-guard-refusal | merchant dispatcher | `/app/finance` refused by the route guard (D-028) |
| 20-courier-offline-sync-360 | courier (fleet) | offline-capable courier workspace at 360 px |
| 21-merchant-statement-360 | merchant owner | statement download at 360 px |

Screens 15–21 were captured on 2026-12-15 from the B21–B35 branch (Chromium, deviceScaleFactor 2, reduced motion).
