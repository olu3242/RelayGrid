# Founder economics (B32)

All figures here are **SIMULATED** from versioned assumptions (`financial_assumption_versions`, one active version). They are targets and hypotheses, not results.

| Item | Value | Source |
|---|---|---|
| Founder income target | $6,500/month (presets $3k / $5k / $8k / $10k), D-030 | `/app/economics` |
| Break-even | about 12 deliveries/day (mixed model) | `src/domains/economics/founder.ts` |
| 50/day claim check | does **not** hold. Operating profit is $4,539.63 and founder economic income $4,667.34, short of the claim | reconciliation (L11), G46 |
| Density benchmark | operating profit $3,819.93 → $5,515.70; 2.19 → 2.58 deliveries/h; deadhead 27% → 13% | G25 |
| Operating models | A founder-only (capacity-bound, cannot reach the target), B mixed, C non-driving | G45, G46 |

**Rules:**
- **Separate income figures.** Founder driving pay and owner distribution capacity are reported separately and never double-counted.
- **Expense propagation.** Changing the active assumption version propagates to every consumer (G47).
- **CSV exports.** Every CSV export from `/app/economics/export` starts with a `# SIMULATED` header.
- **Real evidence still needed:** R42 (income reconciled against the ledger), R43 (expenses against invoices) and R44 (working capital). All three need production evidence.
