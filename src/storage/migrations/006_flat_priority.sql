-- Flat priority: every account now defaults to priority 1 so all of a
-- provider's accounts share one routing tier and round-robin actually
-- rotates. Lower numbers still win when an account's priority is edited by
-- hand. Application code (api-accounts, api-oauth, the importer) writes 1
-- for new accounts; the column default stays 0 because SQLite cannot ALTER
-- a column default without rebuilding the table.
UPDATE accounts SET priority = 1;
