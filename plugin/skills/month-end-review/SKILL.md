---
name: month-end-review
description: Review the health of the business in Ledgerly: who owes money, whether the books balance, profit and loss, and low stock. Use for questions like how are we doing, month-end close, who has not paid us, what is our profit this month, or is everything balanced.
---

Use the Ledgerly connector. Report only what the data returns; do not estimate or fill gaps.

## Quick health check

Call `get_dashboard` and summarize in a few lines: cash, receivables, overdue amount, payables, this month's revenue, expenses and net income, plus anything needing attention (overdue invoices, low stock, orders waiting to ship, clients stuck in onboarding and what is blocking them, credit held for clients).

Always report everything in the dashboard's `warnings` list first, in plain words. Negative cash is the one to take seriously: it usually means stock or expenses were paid in cash that was never put into the business. Offer to record owner funding (`record_owner_investment`) only if the user confirms the money really went in. Do not record it on your own.

## Month-end close

Work through these in order and stop to tell the user if any check fails:

1. `get_trial_balance`: confirm `balanced` is true. If it is not, say so first and show the totals; do not continue as if the books were fine.
1b. `get_balance_sheet` as of the last day of the month: report assets, liabilities and equity, and confirm `balanced` and `ties_to_trial_balance` are both true (assets equal liabilities plus equity, and the figures reconcile to the trial balance).
2. `get_profit_and_loss` with `from` and `to` for the month: revenue, cost of goods sold, gross profit, expenses, net income.
3. `get_ar_aging`: list clients with balances past 30 days, largest first.
4. `get_low_stock`: list products at or below their reorder level.
5. `get_journal` if the user wants to audit something specific. Entries carry ids; an entry that was reversed shows `reversed_by`, and a reversing entry shows what it reverses and why.
6. `get_audit_log` to see who did what and when. It covers every order, invoice, payment, stock movement, credit note and journal entry (with the person who made it) as well as edits and corrections. Filter with `user`, `from` and `to`, or `document` (an id or an invoice or credit note number: shows the document and everything that belongs to it).
7. When the user is happy with the month, offer `close_period` for it. Closing is an admin action: nothing dated inside a closed month can be posted afterwards, so only close when the user says the month is final. Only finished months can be closed. Never close a period on your own.

## Closed months

`list_periods` shows which months are closed. If something needs posting into a closed month, say so and explain the options: date it in an open month (a correction dated today can reverse an older entry), or have an admin reopen the month with `reopen_period` and a real reason. The reason is recorded and shown on the period and in the audit log. Never reopen a month without the user asking, and never invent a reason.

## People and who did what

Every record carries the name of the user who created it (`whoami` shows who you are signed in as). If the user wants each person's actions separated, an admin can add people with `create_user`: each gets their own key, shown once, so pass it to them privately and never repeat it back. `reset_user_key` replaces a lost key and `deactivate_user` switches someone off; their name stays on what they did. Only admins can use these. `update_settings` with `require_named_users` stops the shared workspace key from posting once everyone has their own, and it needs an admin user first.

## Correcting the books

Posted entries are never edited. To fix a wrong entry (an expense, owner investment or supplier payment), use `reverse_journal_entry` with its id and a real reason, then post the correct entry. Say plainly what will be reversed and get a yes first. Entries that belong to an invoice, payment, stock receipt or shipped order are refused: for an invoice use `issue_credit_note` (see the order-to-cash skill) or `void_invoice`.

## Chasing late payers

For each overdue invoice, offer to draft a short, polite reminder with the invoice number, amount, due date and days overdue. Draft the text for the user to send. Do not claim to have sent anything.

## Be careful about

- Ledgerly records transactions; it does not file taxes or give tax or legal advice. If asked, say so and suggest an accountant.
- The profit and loss defaults to the current month. If the user says "last month" or "this quarter", pass explicit dates.
- Voided invoices, fully paid invoices and invoices settled by credit notes do not appear in aging, and credit notes reduce what an invoice still owes.
