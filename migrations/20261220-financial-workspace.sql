ALTER TABLE financial_transaction ADD COLUMN IF NOT EXISTS "workspaceUserId" uuid;
CREATE INDEX IF NOT EXISTS financial_workspace_user_idx ON financial_transaction ("workspaceUserId");
