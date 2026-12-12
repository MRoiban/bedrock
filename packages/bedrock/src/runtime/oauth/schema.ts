// Every secret is stored as a SHA-256 hash. Access tokens are ordinary rows in
// _bedrock_tokens (one per grant, hash rotated on refresh), so ctx.token,
// profiles, access policy and ctx.tokens.revoke apply to them unchanged.
export const oauthMigration = `
CREATE TABLE IF NOT EXISTS _bedrock_oauth_clients (
 id TEXT PRIMARY KEY, secret_hash TEXT, name TEXT NOT NULL, redirect_uris TEXT NOT NULL,
 auth_method TEXT NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE IF NOT EXISTS _bedrock_oauth_codes (
 hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_json TEXT NOT NULL, redirect_uri TEXT NOT NULL,
 challenge TEXT NOT NULL, scope TEXT NOT NULL, resource TEXT NOT NULL, expires_at INTEGER NOT NULL,
 used_at INTEGER, grant_id TEXT);
CREATE TABLE IF NOT EXISTS _bedrock_oauth_grants (
 id TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id TEXT NOT NULL, token_id TEXT NOT NULL UNIQUE,
 refresh_hash TEXT NOT NULL UNIQUE, redirect_uri TEXT NOT NULL, scope TEXT NOT NULL, resource TEXT NOT NULL,
 created_at INTEGER NOT NULL, refresh_expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS _bedrock_oauth_retry (
 grant_id TEXT PRIMARY KEY REFERENCES _bedrock_oauth_grants(id) ON DELETE CASCADE,
 previous_hash TEXT NOT NULL, salt TEXT NOT NULL, until INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS _bedrock_oauth_grants_user ON _bedrock_oauth_grants (user_id);`;
