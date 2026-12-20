-- My Bin account directory. File bytes and file manifests are NOT stored in D1;
-- they remain private JSONBin records. D1 stores only account authentication
-- metadata and the JSONBin catalogue ID belonging to each account.
CREATE TABLE IF NOT EXISTS accounts (
  account_id TEXT PRIMARY KEY,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  index_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_accounts_created_at ON accounts(created_at);

-- Database-backed throttling protects public account creation and sign-in.
-- IP/account identifiers are HMACed before being stored in this table.
CREATE TABLE IF NOT EXISTS auth_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_started INTEGER NOT NULL,
  request_count INTEGER NOT NULL
);
