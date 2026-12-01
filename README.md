# Ledgerly

A multi-tenant B2B accounting app that runs on Cloudflare Workers, ships with its own MCP server so Claude can operate it, and is packaged as a Claude plugin.

One workspace per company. Inside a workspace:

| Area | What it does |
| --- | --- |
| **Client onboarding** | Required document checklist per client (registration, tax ID, signatory). A client can't be sold to or invoiced until every document is approved. |
| **Orders & inventory** | Product catalogue, stock receipts with weighted-average cost, stock reservation on orders, low-stock report. |
| **Invoicing & payments** | Fulfilling an order ships the stock and creates the invoice in one transaction. Partial payments, overdue tracking, receivables aging. |
| **Double-entry ledger** | Every action above posts a balanced journal entry automatically. Trial balance, profit and loss, journal. |
| **Corrections and trust** | Posted entries are never edited. Credit notes (with stock returned at its original cost) correct shipped or paid invoices, and any suitable journal entry can be reversed with a linked, reasoned reversal. Product and client edits go to an append-only audit log. |
| **Control and reporting** | Every record says who created it: each person gets their own user key (admins manage users) and the audit log filters by user, date and document. Finished months can be closed so nothing can be posted into them (reopening needs a reason and is logged). The database itself refuses unbalanced entries and any edit or deletion of posted entries. Balance sheet as of any date, stock adjustments with a required reason, and paged lists with date filters. |
| **Cash policy** | Per workspace: `block`, `warn` (default) or `allow` payments that would take cash below zero. In `block` mode the database re-checks cash inside the same transaction, so concurrent requests can't overdraw it. The dashboard warns whenever cash is negative. |

## How it fits together

```
Claude (chat / Cowork / Claude Code)
   │  OAuth 2.0 + MCP over HTTPS
   ▼
Cloudflare Worker ── src/index.ts ── /mcp         MCP server (Streamable HTTP, stateless)
   │                              ├─ /api/tools/*  same tools as plain JSON (the web UI uses these)
   │                              ├─ /authorize /token /register  OAuth 2.0 server (PKCE, DCR)
   │                              └─ /admin/*      create workspaces, rotate keys (ADMIN_TOKEN)
   ├─ Static assets: public/index.html (web app), public/privacy.html
   └─ D1 (SQLite): migrations/*.sql
```

- `src/services.ts` holds all business logic. Each money-moving action is one D1 batch, so the business change and its journal entry commit together or not at all. Database constraints (`stock >= 0`, `paid <= total`, one invoice per order) back the checks, so concurrent requests can't oversell stock or overpay an invoice.
- `src/tools.ts` is the single tool registry. The MCP server and the REST API both read from it, so they can't drift apart.
- Money is stored as integer cents and crosses the API as decimal numbers.

## Run it locally

```bash
npm install
echo 'ADMIN_TOKEN=local-admin-token' > .dev.vars
npx wrangler d1 migrations apply ledgerly-db --local
npx wrangler dev                      # http://127.0.0.1:8787

# create a workspace and note the api_key it prints
curl -X POST http://127.0.0.1:8787/admin/orgs \
  -H "Authorization: Bearer local-admin-token" -H "Content-Type: application/json" \
  -d '{"name":"My Company"}'

# optional: fill it with demo data
BASE_URL=http://127.0.0.1:8787 API_KEY=lgk_... node scripts/seed-demo.mjs
```

Open http://127.0.0.1:8787, paste the key, and you have the web app.

Run the test suite (374 checks: auth, tenant isolation, onboarding gate, stock reservation, balanced books, concurrency, MCP protocol, full OAuth flow, key rotation, plus the cash policy, edits and audit trail, reversing entries, credit notes, onboarding visibility, named users and attribution, period close, balance sheet, stock adjustments and paging):

```bash
ADMIN_TOKEN=local-admin-token node scripts/smoke-test.mjs
```

A second test proves the **database** enforces the ledger rules on its own. It talks raw SQL to the local database (no application code in between) and checks that unbalanced entries, edits to posted entries and lines, deletion of posted entries, and postings into closed months are all refused:

```bash
npm run db:migrate:local
npm run test:db
```

## Deploy and publish

See **[DEPLOY.md](DEPLOY.md)** for the full path: Cloudflare deploy, plugin configuration, GitHub marketplace, and submission to Anthropic's directory.

## Layout

```
src/            Worker: API, MCP, OAuth, business logic
public/         Web app and privacy policy page (static assets)
migrations/     D1 schema
plugin/         The Claude plugin (manifest, .mcp.json, 3 skills, README, icon)
.claude-plugin/ marketplace.json so this repo doubles as a plugin marketplace
scripts/        configure.mjs, seed-demo.mjs, smoke-test.mjs
```

## Known limits

- **Sign-in is still a pasted key.** Each person can have their own user key (`create_user`) with an admin or member role, and a workspace can require named users, but there is no password, SSO or per-action permission beyond admin/member. Put your real login behind `/authorize` before giving this to teams that need more. Keys are shown once: a lost one is replaced with `reset_user_key`.
- **Actions made before named users existed, or with the shared workspace key, show as "workspace".** Older records have no creator, and invoices created before migration 0004 show at their issue date in the audit log because they had no creation time.
- One currency per deployment (`CURRENCY` in `wrangler.toml`); no tax handling.
- Invoices from fulfilled orders can't be voided: correct them with a credit note. A credit note that exceeds what the client still owed becomes a **client credit** (liability account 2100, shown on the client). There is not yet a way to apply or refund that credit.
- Customer payments can't be reversed yet, and `reverse_journal_entry` refuses entries that belong to an invoice, payment, stock receipt, shipped order or credit note (reversing only the ledger side would put the invoice or stock out of step with the books).
- Invoices issued before migration 0003 have no recorded cost per unit, except single-line orders where it is recovered from the cost-of-goods-sold entry. For the others a credit note can credit the money only (`return_stock: false`).
- Closing a period blocks anything that posts to the ledger (invoices, payments, expenses, stock receipts and adjustments, credit notes, reversals) dated inside it. Creating an order or editing a client or product is not a posting and is not blocked. Only months that have ended can be closed, and only admins can close or reopen.
- The balance sheet shows current earnings (revenue less expenses to date) as part of equity: there is no year-end entry that moves profit into retained earnings yet.
- A stock adjustment is valued at the product's average cost at the moment it is made. If the cost changes at the same instant the adjustment is refused and can be retried.
- No rate limiting is built in. Add Cloudflare rate-limiting rules for `/authorize`, `/token` and `/mcp` before going public.
