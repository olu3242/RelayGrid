# Provider integrations

Every adapter fails closed: incomplete configuration stops the app or the adapter, never silently falling back to a fake success.

| Seam | Adapter | Modes | Configuration (env names only) | Hosted state |
|---|---|---|---|---|
| Authentication | `src/server/adapters/supabase-auth.ts` | `AUTH_MODE=local` (local/ci only, D-022) · `AUTH_MODE=supabase` | `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `AUTH_SITE_URL`, `SUPABASE_JWT_SECRET` or `SUPABASE_JWKS`, optional `SUPABASE_EXPECTED_REF` | BLOCKED (BLK-001) |
| Routing | `src/server/adapters/routing.ts` | approximate (haversine × detour) · OSRM (`ROAD_NETWORK_LOCAL`) | `OSRM_URL` | not deployed |
| Evidence storage | `src/server/adapters/storage.ts` | `LocalFsStore` · `SupabaseStorageStore` (private bucket, signed links) | `EVIDENCE_DIR` or the Supabase storage settings in `.env.example` | BLOCKED (BLK-001) |
| Payments / payouts | `src/server/adapters/payments.ts` | simulated provider with signed webhooks; sandbox seam | webhook secret via the secret store | SIMULATED (BLK-003) |
| Screening | `screening_checks` + payments adapter | simulated (never shown as completed) | — | BLOCKED (BLK-004) |
| Notifications | `src/server/services/notifications.ts` | capture only (`notifications_mode='capture'`) | — | NO-GO external comms |
| Inference | `src/server/adapters/inference.ts` | deterministic fallback · model from `INFERENCE_MODEL` within budget | `INFERENCE_MODEL`, provider key via the secret store | NOT_TESTED (no approved spend) |

**Rules:**
- No secret is committed: `.env.example` lists names only.
- Webhooks are verified before parsing state.
- Duplicate and out-of-order callbacks are idempotent (G36).
