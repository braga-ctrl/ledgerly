-- Sprint 2 (Phase 0): control and reporting.
--   P0-7 users + attribution      P0-8 period close      P0-10 database-level ledger invariants
--   P0-11 stock adjustments (account 6100 + stale guard)
-- Additive only: 0001, 0002 and 0003 are untouched. Money is integer cents.

-- ---------------------------------------------------------------------------
-- P0-7: named users. Each user has their own key (stored in api_keys with user_id set).
-- Users are never deleted, only deactivated, so "who did this" stays answerable forever.
-- ---------------------------------------------------------------------------
CREATE TABLE users (
  id             TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL REFERENCES orgs(id),
  name           TEXT NOT NULL,
  email          TEXT,
  role           TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  active         INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  deactivated_at TEXT
);
CREATE UNIQUE INDEX idx_users_org_name ON users(org_id, lower(name));

CREATE TRIGGER users_no_delete BEFORE DELETE ON users
BEGIN SELECT RAISE(ABORT, 'users cannot be deleted, only deactivated'); END;

-- NULL user_id = the shared workspace key (the way things worked before this migration).
ALTER TABLE api_keys     ADD COLUMN user_id TEXT REFERENCES users(id);
ALTER TABLE oauth_codes  ADD COLUMN user_id TEXT REFERENCES users(id);
ALTER TABLE oauth_tokens ADD COLUMN user_id TEXT REFERENCES users(id);

-- When 1, the shared workspace key can no longer post or change anything: only named users can.
ALTER TABLE org_settings ADD COLUMN require_named_users INTEGER NOT NULL DEFAULT 0 CHECK (require_named_users IN (0,1));

-- Who created each record. NULL on older rows and on actions done with the shared workspace key.
ALTER TABLE orders          ADD COLUMN created_by TEXT REFERENCES users(id);
ALTER TABLE invoices        ADD COLUMN created_by TEXT REFERENCES users(id);
-- invoices had no creation timestamp; SQLite cannot add a column with a non-constant default, so the app sets it
-- (older rows stay NULL and are shown at their issue date)
ALTER TABLE invoices        ADD COLUMN created_at TEXT;
ALTER TABLE payments        ADD COLUMN created_by TEXT REFERENCES users(id);
ALTER TABLE stock_movements ADD COLUMN created_by TEXT REFERENCES users(id);
ALTER TABLE stock_movements ADD COLUMN note TEXT;
ALTER TABLE journal_entries ADD COLUMN created_by TEXT REFERENCES users(id);
ALTER TABLE credit_notes    ADD COLUMN created_by TEXT REFERENCES users(id);
ALTER TABLE audit_log       ADD COLUMN user_id TEXT REFERENCES users(id);

-- Payments, stock movements and credit notes are written once. Orders and invoices keep changing
-- status, but who made them and when never changes, and none of them can be deleted.
CREATE TRIGGER payments_append_only_u BEFORE UPDATE ON payments
BEGIN SELECT RAISE(ABORT, 'payments are append-only'); END;
CREATE TRIGGER payments_append_only_d BEFORE DELETE ON payments
BEGIN SELECT RAISE(ABORT, 'payments are append-only'); END;

CREATE TRIGGER stock_movements_append_only_u BEFORE UPDATE ON stock_movements
BEGIN SELECT RAISE(ABORT, 'stock movements are append-only'); END;
CREATE TRIGGER stock_movements_append_only_d BEFORE DELETE ON stock_movements
BEGIN SELECT RAISE(ABORT, 'stock movements are append-only'); END;

CREATE TRIGGER credit_notes_append_only_u BEFORE UPDATE ON credit_notes
BEGIN SELECT RAISE(ABORT, 'credit notes are append-only'); END;
CREATE TRIGGER credit_notes_append_only_d BEFORE DELETE ON credit_notes
BEGIN SELECT RAISE(ABORT, 'credit notes are append-only'); END;

CREATE TRIGGER orders_keep_attribution BEFORE UPDATE OF org_id, created_by, created_at ON orders
BEGIN SELECT RAISE(ABORT, 'who created an order, and when, cannot be changed'); END;
CREATE TRIGGER orders_no_delete BEFORE DELETE ON orders
BEGIN SELECT RAISE(ABORT, 'orders cannot be deleted; cancel them instead'); END;

CREATE TRIGGER invoices_keep_attribution BEFORE UPDATE OF org_id, created_by, created_at, number, issue_date ON invoices
BEGIN SELECT RAISE(ABORT, 'who created an invoice, its number and its date cannot be changed'); END;
CREATE TRIGGER invoices_no_delete BEFORE DELETE ON invoices
BEGIN SELECT RAISE(ABORT, 'invoices cannot be deleted; void them or issue a credit note'); END;

-- ---------------------------------------------------------------------------
-- P0-8: closed accounting periods (one row per workspace and month, YYYY-MM).
-- The history of closing and reopening lives in the append-only audit_log.
-- ---------------------------------------------------------------------------
CREATE TABLE periods (
  org_id           TEXT NOT NULL REFERENCES orgs(id),
  period           TEXT NOT NULL CHECK (period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]' AND substr(period, 6, 2) BETWEEN '01' AND '12'),
  status           TEXT NOT NULL DEFAULT 'closed' CHECK (status IN ('open','closed')),
  closed_at        TEXT,
  closed_by_name   TEXT,
  reopened_at      TEXT,
  reopened_by_name TEXT,
  reopen_reason    TEXT,
  PRIMARY KEY (org_id, period)
);

CREATE TRIGGER periods_reopen_needs_reason BEFORE UPDATE ON periods
WHEN OLD.status = 'closed' AND NEW.status = 'open' AND (NEW.reopen_reason IS NULL OR trim(NEW.reopen_reason) = '')
BEGIN SELECT RAISE(ABORT, 'reopening a period requires a reason'); END;

CREATE TRIGGER periods_no_delete BEFORE DELETE ON periods
BEGIN SELECT RAISE(ABORT, 'periods cannot be deleted'); END;

-- ---------------------------------------------------------------------------
-- P0-11: Inventory Adjustments expense account, and a stale-read tripwire (same idea as cash_guard)
-- so an adjustment priced from an out-of-date unit cost rolls back instead of posting a wrong value.
-- ---------------------------------------------------------------------------
INSERT INTO accounts (org_id, code, name, type)
SELECT id, '6100', 'Inventory Adjustments', 'expense' FROM orgs
WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.org_id = orgs.id AND a.code = '6100');

CREATE TABLE stale_guard (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  unchanged INTEGER NOT NULL CHECK (unchanged = 1)
);

-- ---------------------------------------------------------------------------
-- P0-10: the database itself enforces the ledger rules.
-- An entry is created 'pending', its lines are added, then it is flipped to 'posted' in the same
-- batch. The flip is only allowed when the entry balances, has at least two lines and its month
-- is open. After that, neither the entry nor its lines can be changed or deleted.
-- Every report reads the posted_lines view, so a half-written entry can never show up.
-- ---------------------------------------------------------------------------
ALTER TABLE journal_entries ADD COLUMN status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','posted'));
UPDATE journal_entries SET status = 'posted';   -- everything that exists today was posted

CREATE TRIGGER journal_entries_start_pending BEFORE INSERT ON journal_entries
WHEN NEW.status <> 'pending'
BEGIN SELECT RAISE(ABORT, 'a journal entry must be created pending and then posted'); END;

CREATE TRIGGER journal_entries_posted_is_final BEFORE UPDATE ON journal_entries
WHEN OLD.status = 'posted'
BEGIN SELECT RAISE(ABORT, 'posted journal entries cannot be edited; reverse them instead'); END;

CREATE TRIGGER journal_entries_no_delete BEFORE DELETE ON journal_entries
WHEN OLD.status = 'posted'
BEGIN SELECT RAISE(ABORT, 'posted journal entries cannot be deleted; reverse them instead'); END;

CREATE TRIGGER journal_entries_post_checks BEFORE UPDATE OF status ON journal_entries
WHEN OLD.status = 'pending' AND NEW.status = 'posted'
BEGIN
  SELECT RAISE(ABORT, 'journal entry is not balanced or has fewer than two lines')
  WHERE (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.id) < 2
     OR (SELECT COALESCE(SUM(debit), 0) FROM journal_lines WHERE entry_id = NEW.id)
        <> (SELECT COALESCE(SUM(credit), 0) FROM journal_lines WHERE entry_id = NEW.id);
  SELECT RAISE(ABORT, 'accounting period is closed')
  WHERE EXISTS (SELECT 1 FROM periods p WHERE p.org_id = NEW.org_id AND p.period = substr(NEW.date, 1, 7) AND p.status = 'closed');
END;

CREATE TRIGGER journal_lines_only_into_pending BEFORE INSERT ON journal_lines
BEGIN
  SELECT RAISE(ABORT, 'journal lines can only be added to a pending entry of the same workspace')
  WHERE NOT EXISTS (SELECT 1 FROM journal_entries e WHERE e.id = NEW.entry_id AND e.org_id = NEW.org_id AND e.status = 'pending');
  SELECT RAISE(ABORT, 'journal line uses an account that does not exist in this workspace')
  WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.org_id = NEW.org_id AND a.code = NEW.account_code);
  SELECT RAISE(ABORT, 'a journal line must be either a debit or a credit')
  WHERE (NEW.debit > 0 AND NEW.credit > 0) OR (NEW.debit = 0 AND NEW.credit = 0);
END;

CREATE TRIGGER journal_lines_no_update BEFORE UPDATE ON journal_lines
BEGIN SELECT RAISE(ABORT, 'journal lines cannot be edited; reverse the entry instead'); END;

CREATE TRIGGER journal_lines_no_delete BEFORE DELETE ON journal_lines
WHEN (SELECT status FROM journal_entries WHERE id = OLD.entry_id) = 'posted'
BEGIN SELECT RAISE(ABORT, 'posted journal lines cannot be deleted; reverse the entry instead'); END;

CREATE VIEW posted_lines AS
SELECT l.id, l.entry_id, l.org_id, l.account_code, l.debit, l.credit, e.date, e.ref_type, e.ref_id
FROM journal_lines l
JOIN journal_entries e ON e.id = l.entry_id
WHERE e.status = 'posted';

-- ---------------------------------------------------------------------------
-- P0-7: one place to ask "who did what, when". Business records contribute a 'create' row each
-- (from their own created_by / created_at, which cannot be edited), the audit_log contributes
-- edits and corrections (credit notes write their own audit_log row, so they are not repeated here). ref_id is the related document (the invoice a payment belongs to, ...).
-- ---------------------------------------------------------------------------
-- (D1 limits how many SELECTs one UNION can join, hence two half-views and a view over both)
CREATE VIEW audit_events_a AS
SELECT org_id, at, user_id, actor, action, entity_type, entity_id, NULL AS ref_id, detail, id AS seq FROM audit_log
UNION ALL
SELECT o.org_id, o.created_at, o.created_by, COALESCE(u.name, 'workspace'), 'create', 'order', o.id, NULL,
       json_object('client_id', o.client_id), o.rowid
FROM orders o LEFT JOIN users u ON u.id = o.created_by
UNION ALL
SELECT i.org_id, COALESCE(i.created_at, i.issue_date || ' 00:00:00'), i.created_by, COALESCE(u.name, 'workspace'), 'create', 'invoice', i.id, i.order_id,
       json_object('number', i.number, 'total', i.total, 'client_id', i.client_id), i.rowid
FROM invoices i LEFT JOIN users u ON u.id = i.created_by;

CREATE VIEW audit_events_b AS
SELECT p.org_id, p.created_at, p.created_by, COALESCE(u.name, 'workspace'), 'create', 'payment', p.id, p.invoice_id,
       json_object('amount', p.amount, 'method', p.method, 'date', p.date), p.rowid
FROM payments p LEFT JOIN users u ON u.id = p.created_by
UNION ALL
SELECT s.org_id, s.created_at, s.created_by, COALESCE(u.name, 'workspace'), 'create', 'stock_movement', CAST(s.id AS TEXT), s.ref_id,
       json_object('product_id', s.product_id, 'qty_change', s.qty_change, 'reason', s.reason, 'note', s.note), s.id
FROM stock_movements s LEFT JOIN users u ON u.id = s.created_by
UNION ALL
SELECT e.org_id, e.created_at, e.created_by, COALESCE(u.name, 'workspace'), 'post', 'journal_entry', e.id, e.ref_id,
       json_object('memo', e.memo, 'date', e.date, 'ref_type', e.ref_type, 'reverses_entry_id', e.reverses_entry_id, 'reason', e.reason), e.rowid
FROM journal_entries e LEFT JOIN users u ON u.id = e.created_by
WHERE e.status = 'posted';

CREATE VIEW audit_events AS
SELECT * FROM audit_events_a
UNION ALL
SELECT * FROM audit_events_b;

CREATE INDEX idx_journal_org_date ON journal_entries(org_id, date);
CREATE INDEX idx_invoices_org_issue ON invoices(org_id, issue_date);
CREATE INDEX idx_orders_org_created ON orders(org_id, created_at);
