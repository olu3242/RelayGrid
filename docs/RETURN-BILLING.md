# Return billing (D-023, B29)

Billing follows responsibility. The decision function is `app_private.return_decision`. Each assessment snapshots:
- the agreement version;
- the policy version and parameters;
- the source of the amount.

Assessments are append-only; a later decision supersedes an earlier one by reference.

| Scenario | Responsibility | Decision | Amount |
|---|---|---|---|
| A | merchant supplied a wrong address | charge merchant | agreement terms, else `return-billing-v1`; hold if neither prices it |
| B | merchant requested the return | charge merchant | as A |
| C | recipient unavailable | charge per merchant agreement if the agreement prices it; otherwise **hold for adjudication** | agreement only |
| D | courier error | platform review; merchant **not** charged; courier pay unaffected | 0 |
| E | RelayGrid operational failure | no charge | 0 |
| F | unclear | hold for adjudication | 0 |

**Further rules:**
- **Courier pay.** In every scenario the courier is paid for the attempt and the return, posted once.
- **Adjudication.** A finance adjudication can supersede a hold with an agreement-priced charge (G43).
- **Evidence.** SQL `tests/db/70_b27_b29_b24.sql` covers G30–G35 and G43; `tests/integration/scenarios.test.ts` covers G30–G33.
- **Open item.** Merchant agreement terms need counsel review before any real use (R21, BLK-002).
