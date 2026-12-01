// Proves the DATABASE enforces the ledger rules on its own, with the application layer bypassed:
// every statement below is raw SQL run straight against the local D1 database with `wrangler d1 execute`.
//
//   npm run db:migrate:local
//   node scripts/db-invariants-test.mjs
//
// It only ever touches the local database (--local) and creates its own throwaway workspace.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const DB = process.env.D1_NAME || "ledgerly-db";
let passed = 0;
const failures = [];

/** Run SQL against the local database. Returns { ok, rows, error }. */
function sql(command) {
  try {
    const out = execFileSync("npx", ["wrangler", "d1", "execute", DB, "--local", "--json", "--command", command], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const json = JSON.parse(out.slice(out.indexOf("[")));
    return { ok: true, rows: json.flatMap((r) => r.results ?? []), error: "" };
  } catch (e) {
    return { ok: false, rows: [], error: `${e.stdout ?? ""}${e.stderr ?? ""}${e.message ?? ""}` };
  }
}
const mustWork = (label, command) => {
  const r = sql(command);
  if (!r.ok) {
    console.error(`SETUP FAILED: ${label}\n${r.error}`);
    process.exit(2);
  }
  return r.rows;
};
/** The statement must be REFUSED by the database with a message matching `re`. */
function refused(label, command, re) {
  const r = sql(command);
  if (!r.ok && re.test(r.error)) passed++;
  else failures.push(`${label} -> ${r.ok ? "the database ACCEPTED it" : "wrong error: " + r.error.slice(0, 300)}`);
}
function accepted(label, command) {
  const r = sql(command);
  if (r.ok) passed++;
  else failures.push(`${label} -> refused: ${r.error.slice(0, 300)}`);
  return r;
}
const check = (label, cond, detail = "") => (cond ? passed++ : failures.push(`${label}${detail ? " -> " + detail : ""}`));

// ---- a throwaway workspace with the accounts we need, written with plain SQL
const org = "inv-" + randomUUID();
const other = "inv-" + randomUUID();
const id = () => randomUUID();
const q = (v) => (v === null ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
mustWork("org", `INSERT INTO orgs (id, name) VALUES (${q(org)}, 'DB invariants'), (${q(other)}, 'DB invariants other');
  INSERT INTO accounts (org_id, code, name, type) VALUES (${q(org)}, '1000', 'Cash', 'asset'), (${q(org)}, '3000', 'Equity', 'equity'), (${q(other)}, '1000', 'Cash', 'asset');`);

const entry = (eid, date, status = "pending") => `INSERT INTO journal_entries (id, org_id, date, memo, status) VALUES (${q(eid)}, ${q(org)}, ${q(date)}, 'raw', ${q(status)})`;
const line = (eid, account, debit, credit, o = org) => `INSERT INTO journal_lines (entry_id, org_id, account_code, debit, credit) VALUES (${q(eid)}, ${q(o)}, ${q(account)}, ${debit}, ${credit})`;
const post = (eid) => `UPDATE journal_entries SET status='posted' WHERE id=${q(eid)}`;
const statusOf = (eid) => mustWork("status", `SELECT status FROM journal_entries WHERE id=${q(eid)}`)[0]?.status ?? null;

// ---- 1. unbalanced and malformed entries cannot be posted
const bad1 = id();
refused("an unbalanced entry cannot be posted", `${entry(bad1, "2026-01-05")}; ${line(bad1, "1000", 100, 0)}; ${line(bad1, "3000", 0, 50)}; ${post(bad1)}`, /not balanced/i);
check("...and it is not posted afterwards", statusOf(bad1) !== "posted", String(statusOf(bad1)));
const bad2 = id();
refused("an entry with a single line cannot be posted", `${entry(bad2, "2026-01-05")}; ${line(bad2, "1000", 100, 0)}; ${post(bad2)}`, /not balanced|fewer than two/i);
const bad3 = id();
refused("an entry with no lines cannot be posted", `${entry(bad3, "2026-01-05")}; ${post(bad3)}`, /not balanced|fewer than two/i);
const bad4 = id();
mustWork("entry for bad lines", entry(bad4, "2026-01-05"));
refused("a line that is both debit and credit is refused", line(bad4, "1000", 5, 5), /either a debit or a credit/i);
refused("a line that is neither is refused", line(bad4, "1000", 0, 0), /either a debit or a credit/i);
refused("a line on an account that does not exist is refused", line(bad4, "9999", 5, 0), /does not exist/i);
refused("a line cannot use another workspace's id", line(bad4, "1000", 5, 0, other), /same workspace|pending entry/i);
refused("negative amounts are refused", line(bad4, "1000", -5, 0), /CHECK constraint/i);
refused("an entry cannot be inserted already posted", entry(id(), "2026-01-05", "posted"), /created pending/i);

// ---- 2. a good entry posts (positive control)
const good = id();
accepted("a balanced entry posts", `${entry(good, "2026-01-10")}; ${line(good, "1000", 100, 0)}; ${line(good, "3000", 0, 100)}; ${post(good)}`);
check("...and is posted", statusOf(good) === "posted");

// ---- 3. posted entries and their lines are immutable
refused("a posted line's amount cannot be edited", `UPDATE journal_lines SET debit=999 WHERE entry_id=${q(good)} AND debit=100`, /cannot be edited/i);
refused("a posted line's account cannot be edited", `UPDATE journal_lines SET account_code='3000' WHERE entry_id=${q(good)}`, /cannot be edited/i);
refused("a posted line cannot be deleted", `DELETE FROM journal_lines WHERE entry_id=${q(good)}`, /cannot be deleted/i);
refused("a line cannot be added to a posted entry", line(good, "1000", 1, 0), /pending entry/i);
refused("a posted entry's memo cannot be edited", `UPDATE journal_entries SET memo='tampered' WHERE id=${q(good)}`, /cannot be edited/i);
refused("a posted entry's date cannot be moved", `UPDATE journal_entries SET date='2026-02-01' WHERE id=${q(good)}`, /cannot be edited/i);
refused("a posted entry cannot be un-posted", `UPDATE journal_entries SET status='pending' WHERE id=${q(good)}`, /cannot be edited/i);
refused("a posted entry cannot be deleted", `DELETE FROM journal_entries WHERE id=${q(good)}`, /cannot be deleted/i);
refused("a whole workspace's lines cannot be wiped", `DELETE FROM journal_lines WHERE org_id=${q(org)}`, /cannot be deleted/i);
const kept = mustWork("lines", `SELECT debit, credit FROM journal_lines WHERE entry_id=${q(good)} ORDER BY id`);
check("the posted entry is exactly as it was", kept.length === 2 && kept[0].debit === 100 && kept[1].credit === 100, JSON.stringify(kept));

// ---- 4. reports only see posted entries: a pending entry is invisible
const pend = id();
mustWork("pending", `${entry(pend, "2026-01-11")}; ${line(pend, "1000", 7, 0)}`);
const seen = mustWork("posted_lines", `SELECT SUM(debit) AS d, SUM(credit) AS c FROM posted_lines WHERE org_id=${q(org)}`)[0];
check("an unfinished (pending) entry never reaches the reports", seen.d === 100 && seen.c === 100, JSON.stringify(seen));
accepted("a pending entry may be discarded", `DELETE FROM journal_lines WHERE entry_id=${q(pend)}; DELETE FROM journal_entries WHERE id=${q(pend)}`);

// ---- 5. closed periods
accepted("close a month", `INSERT INTO periods (org_id, period, status, closed_at, closed_by_name) VALUES (${q(org)}, '2025-06', 'closed', datetime('now'), 'raw')`);
const inClosed = id();
refused("an entry dated inside a closed period cannot be posted", `${entry(inClosed, "2025-06-15")}; ${line(inClosed, "1000", 10, 0)}; ${line(inClosed, "3000", 0, 10)}; ${post(inClosed)}`, /period is closed/i);
check("...and is not posted afterwards", statusOf(inClosed) !== "posted");
const otherMonth = id();
accepted("the neighbouring month is still open", `${entry(otherMonth, "2025-07-01")}; ${line(otherMonth, "1000", 10, 0)}; ${line(otherMonth, "3000", 0, 10)}; ${post(otherMonth)}`);
refused("reopening needs a reason", `UPDATE periods SET status='open' WHERE org_id=${q(org)} AND period='2025-06'`, /requires a reason/i);
refused("a blank reason does not count", `UPDATE periods SET status='open', reopen_reason='   ' WHERE org_id=${q(org)} AND period='2025-06'`, /requires a reason/i);
refused("a period row cannot be deleted", `DELETE FROM periods WHERE org_id=${q(org)}`, /cannot be deleted/i);
refused("a period must be a real month", `INSERT INTO periods (org_id, period) VALUES (${q(org)}, '2025-13')`, /CHECK constraint/i);
accepted("reopening with a reason works", `UPDATE periods SET status='open', reopened_at=datetime('now'), reopened_by_name='raw', reopen_reason='late invoice' WHERE org_id=${q(org)} AND period='2025-06'`);
accepted("...and then the entry can be posted", `${entry(inClosed, "2025-06-15").replace("INSERT", "INSERT OR IGNORE")}; ${line(inClosed, "1000", 10, 0)}; ${line(inClosed, "3000", 0, 10)}; ${post(inClosed)}`);

// ---- 6. the audit trail and the documents behind it cannot be rewritten
const cl = id(), inv = id(), prod = id(), pay = id(), cn = id();
mustWork("documents", `
  INSERT INTO clients (id, org_id, name) VALUES (${q(cl)}, ${q(org)}, 'C');
  INSERT INTO products (id, org_id, sku, name, unit_price) VALUES (${q(prod)}, ${q(org)}, 'S', 'P', 100);
  INSERT INTO invoices (id, org_id, number, client_id, issue_date, due_date, total) VALUES (${q(inv)}, ${q(org)}, 'INV-1', ${q(cl)}, '2026-01-01', '2026-01-31', 100);
  INSERT INTO payments (id, org_id, invoice_id, amount, date) VALUES (${q(pay)}, ${q(org)}, ${q(inv)}, 10, '2026-01-02');
  INSERT INTO stock_movements (org_id, product_id, qty_change, reason) VALUES (${q(org)}, ${q(prod)}, 5, 'purchase');
  INSERT INTO credit_notes (id, org_id, number, invoice_id, client_id, date, reason, total, applied, client_credit) VALUES (${q(cn)}, ${q(org)}, 'CN-1', ${q(inv)}, ${q(cl)}, '2026-01-03', 'r', 5, 5, 0);
  INSERT INTO audit_log (org_id, action, entity_type, entity_id, detail) VALUES (${q(org)}, 'update', 'product', ${q(prod)}, '{}');
  INSERT INTO orders (id, org_id, client_id) VALUES ('ord-${org}', ${q(org)}, ${q(cl)});
  INSERT INTO users (id, org_id, name) VALUES ('usr-${org}', ${q(org)}, 'Raw User');`);
refused("audit_log rows cannot be edited", `UPDATE audit_log SET actor='someone else' WHERE org_id=${q(org)}`, /append-only/i);
refused("audit_log rows cannot be deleted", `DELETE FROM audit_log WHERE org_id=${q(org)}`, /append-only/i);
refused("payments cannot be edited", `UPDATE payments SET amount=1 WHERE id=${q(pay)}`, /append-only/i);
refused("payments cannot be deleted", `DELETE FROM payments WHERE id=${q(pay)}`, /append-only/i);
refused("stock movements cannot be edited", `UPDATE stock_movements SET qty_change=500 WHERE org_id=${q(org)}`, /append-only/i);
refused("stock movements cannot be deleted", `DELETE FROM stock_movements WHERE org_id=${q(org)}`, /append-only/i);
refused("credit notes cannot be edited", `UPDATE credit_notes SET total=1 WHERE id=${q(cn)}`, /append-only/i);
refused("credit notes cannot be deleted", `DELETE FROM credit_notes WHERE id=${q(cn)}`, /append-only/i);
refused("invoices cannot be deleted", `DELETE FROM invoices WHERE id=${q(inv)}`, /cannot be deleted/i);
refused("an invoice's number cannot be changed", `UPDATE invoices SET number='INV-9' WHERE id=${q(inv)}`, /cannot be changed/i);
refused("who created an invoice cannot be changed", `UPDATE invoices SET created_by='usr-${org}' WHERE id=${q(inv)}`, /cannot be changed/i);
refused("orders cannot be deleted", `DELETE FROM orders WHERE org_id=${q(org)}`, /cannot be deleted/i);
refused("who created an order cannot be changed", `UPDATE orders SET created_by='usr-${org}' WHERE org_id=${q(org)}`, /cannot be changed/i);
refused("users cannot be deleted", `DELETE FROM users WHERE org_id=${q(org)}`, /cannot be deleted/i);
accepted("an order's status may still move (the business needs that)", `UPDATE orders SET status='cancelled' WHERE org_id=${q(org)}`);

// ---- 7. the books still balance, to the cent
const tot = mustWork("totals", `SELECT SUM(debit) AS d, SUM(credit) AS c FROM posted_lines WHERE org_id=${q(org)}`)[0];
check("after all of that, posted debits equal posted credits", tot.d === tot.c && tot.d === 120, JSON.stringify(tot));
const everyEntry = mustWork("every posted entry", `
  SELECT e.id FROM journal_entries e WHERE e.status='posted' AND e.org_id=${q(org)}
  AND (SELECT COALESCE(SUM(debit),0) FROM journal_lines WHERE entry_id=e.id) <> (SELECT COALESCE(SUM(credit),0) FROM journal_lines WHERE entry_id=e.id)`);
check("no posted entry is individually unbalanced", everyEntry.length === 0);

console.log(`\n${passed} database checks passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log("  FAIL:", f);
  process.exit(1);
}
