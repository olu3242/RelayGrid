# Role and permission matrix

Derived from the RPC guards in `supabase/migrations/` (state at 4b2693d).
- **Enforcement point:** every write is an RPC. Clients hold no table write grants; CI asserts this. Reads go through RLS.
- **"Service"** means the trusted server path (`service_role`, no `auth.uid()`). It is used by the planner, the RELAY offer path, the quote recorder and the worker.
- **"Privileged"** means the action also requires an MFA (aal2) session where MFA is enforced.

Personas:
- **HQ** = platform owner/admin.
- **Ops** = platform dispatcher.
- **Fin** = platform finance.
- **Merchant** = merchant org owner/admin/dispatcher.
- **Courier** = assigned courier (the route is theirs and they are eligible).
- **Fleet** = fleet org owner/admin.
- **Customer** = the order's customer.
- **Anon** = unauthenticated.

| Capability (RPC) | HQ | Ops | Fin | Merchant | Courier | Fleet | Customer | Anon | Service |
|---|---|---|---|---|---|---|---|---|---|
| Invitations / member roles | own org (privileged) | — | — | own org owner/admin | — | own org | — | — | — |
| Account suspension, org verification, HQ cross-org grant | ✓ privileged | — | — | — | — | — | — | — | — |
| Create order / recurring schedule | ✓ | ✓ | — | own org | — | — | `create_customer_order` | — | ✓ (recurring) |
| Record quote | — | — | — | — | — | — | — | — | ✓ |
| Order transitions | per state machine scope `ops` | `ops` | — | `merchant` | `courier` (assigned) | — | `customer` | — | `system` |
| Activate pricing policy | ✓ privileged | — | — | — | — | — | — | — | ✓ |
| Courier verification | ✓ privileged | — | — | — | — | — | — | — | ✓ |
| Courier status (suspend) | ✓ | ✓ | — | — | — | own couriers | — | — | — |
| Own courier profile / availability | — | — | — | — | own | — | — | — | — |
| Route plan create | — | — | — | — | — | — | — | — | ✓ |
| Offers, expire, reassign, candidate feed, economics preview | ✓ | ✓ | — | — | — | — | — | — | ✓ |
| Accept / reject offer, release route | — | — | — | — | own offers | — | — | — | — |
| Custody events, PIN verify, failure report | — | — | — | — | assigned | — | — | — | — |
| Exceptions: open | ✓ | ✓ | — | own orders | assigned | — | own orders | — | ✓ |
| Exceptions: ack / recover / resolve / late detection | ✓ | ✓ | — | — | — | — | — | — | ✓ |
| Settle, returns, tips, batches, reconcile, adjust, reverse, disputes | ✓ | — | ✓ | — | — | — | — | — | ✓ (all require `payments_mode='simulation'`) |
| Trial balance / journal export | ✓ | — | ✓ | — | — | — | — | — | ✓ |
| Payment callback ingest (signature verified upstream) | — | — | — | — | — | — | — | — | ✓ |
| Simulation runs | ✓ | — | ✓ | — | — | — | — | — | — |
| Agent kill switch | ✓ privileged | — | — | — | — | — | — | — | — |
| Agent run record | — | — | — | — | — | — | — | — | ✓ |
| Agent run review | ✓ | ✓ | ✓ | — | — | — | — | — | — |
| CRM prospects | ✓ | ✓ | — | — | — | — | — | — | — |
| Merchant interest | — | — | — | — | — | — | — | ✓ (consent, rate cap) | — |
| Tracking link create/revoke | ✓ | ✓ | — | own orders | — | — | own orders | — | — |
| Tracking read / feedback | — | — | — | — | — | — | — | ✓ (token) | — |
| Saved addresses | — | — | — | — | — | — | own | — | — |
| Notification capture | — | — | — | — | — | — | — | — | ✓ (capture mode only) |
| Fixed costs | owner | — | ✓ | — | — | — | — | — | — |
| Founder targets | owner | — | — | — | — | — | — | — | — |
| Command center | ✓ | ✓ | ✓ | — | — | — | — | — | — |
| Readiness status | ✓ privileged (PASS needs evidence) | — | — | — | — | — | — | — | — |
| Coverage check | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

**Read isolation (RLS):**
- Merchants see only their own organization's rows.
- Platform ops see merchant orders only once they are submitted for fulfilment (D-014).
- Couriers see an order only through an assignment, and see no order PII before accepting.
- Fleet partners see their own couriers and routes.
- Anonymous tracking returns no recipient name, address or phone.

## B21–B35 additions
| Capability (RPC / route) | HQ (owner/admin) | Ops | Fin | Merchant owner/admin/finance | Merchant dispatcher | Courier | Customer | Anon | Service |
|---|---|---|---|---|---|---|---|---|---|
| `record_readiness_evidence`, `record_gate_decision` (privileged) | ✓ | — | — | — | — | — | — | — | — |
| `readiness_gate_status` | ✓ | — | — | — | — | — | — | — | — |
| `merchant_statement` / `/app/merchant/statement` | — | — | ✓ (any org) | own org | — | — | — | — | — |
| `export_journal` / `/app/finance/export` | ✓ | — | ✓ | — | — | — | — | — | ✓ |
| `ops_health`, `list_dead_letters`, `acknowledge_alert` / `/app/health` | ✓ | ✓ | ✓ | — | — | — | — | — | — |
| `requeue_dead_letter` (privileged) | ✓ | — | — | — | — | — | — | — | — |
| `worker_heartbeat`, `evaluate_alerts` | — | — | — | — | — | — | — | — | ✓ only |
| `apply_offline_transition` / `/api/courier/sync` | — | ✓ (ops scope) | — | — | — | assigned only; former assignee gets `conflict:reassigned` | — | — | — |
| `record_identity_event` | — | — | — | — | — | — | — | — | ✓ only |
| `session_gate` | any signed-in user (own account) | | | | | | | — | |
| `start_work`, `end_work` (own courier hours) | — | — | — | — | eligible to start | — | — | — | — |
| `start_work`, `end_work` (own dispatch hours) | ✓ | ✓ | — | — | — | — | — | — | — |
| `end_courier_work`, `work_board`, `zone_board` | ✓ | ✓ | — | — | — | — | — | — | — |
| `save_zone`, `add_proposed_zones`, `record_zone_quote`, `pause_zone` (privileged) | ✓ | — | — | — | — | — | — | — | — |
| `open_zone` (privileged) | owner only | — | — | — | — | — | — | — | — |
| `/api/health`, `/api/ready` | public liveness/readiness (no data) | | | | | | | ✓ | |

**Route guard (D-028):** a workspace page under `/app/*` renders only if the route is in the signed-in persona's navigation. Otherwise the page shows "This workspace is not available to you". RLS and the RPC guards above remain the enforcement layer.
