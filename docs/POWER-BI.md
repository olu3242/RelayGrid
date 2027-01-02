# Power BI

Set it up in the app: *Insights* → *Power BI*. The page makes the key and holds the queries, relationships and measures to paste.

| Question | Answer |
|---|---|
| How does it connect? | Power BI reads `/api/reports/<table>` over HTTPS with Basic sign-in. The password is a report key (`rgr_…`). It never connects to the database. |
| What can it read? | `deliveries`, `routes`, `merchants`, `couriers`, `dates`. By default the last two years up to today; `from` and `to` choose other days, at most three years. |
| What can it never read? | Recipient names, phone numbers, addresses, notes, photos and coordinates. A courier is a code that stays the same. |
| How is it stopped? | Turn off one key, or the switch "Reports for Power BI" for all of them at once. A key also ends with the access of the person who made it. |
| Limits | 60 requests a minute for each key, 5,000 rows a page (the query follows the pages), five keys. |

**The site must be reachable.** While the hosted site sits behind Vercel's own login, Power BI gets that login page instead of data. It works once that login is lifted or the site has its public address.

**Sharing** a report with other people needs a paid Power BI licence; see Microsoft's pricing page.

**Same numbers.** The Insights page and the feed read the same two functions (`app_private.report_deliveries`, `app_private.report_routes`), and a test holds them against the weekly report. An order counts from the moment it was booked; returns are not deliveries.

**A new column:** add it to the function in a new migration and to `src/domains/reporting/model.ts`. A test fails when the two differ or when a name suggests personal data.

Not checked: the queries and measures were not run in Power BI itself. Refresh one table first, then add the rest.
