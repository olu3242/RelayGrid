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
