-- Migration 0006: contacts.linkedin_thread_id (D11, tasks.md § 8.5).
--
-- Stores the LinkedIn messaging thread id for a contact once known, so the
-- MCP reply poller can read the conversation directly by thread id —
-- get_conversation(thread_id) is a single navigation, whereas lookup by
-- username click-enumerates the whole inbox sidebar (slow, and it marks
-- rows as read). Mirrors gmail_thread_id for the email channel.
--
-- Populated by: the inbox poll matching conversation references to contact
-- names (phase-8.5), and later by send_message results which return the
-- thread id directly (phase-8.6).

BEGIN;

ALTER TABLE contacts ADD COLUMN IF NOT EXISTS linkedin_thread_id VARCHAR(255);

CREATE INDEX IF NOT EXISTS idx_contacts_linkedin_thread
  ON contacts(linkedin_thread_id)
  WHERE linkedin_thread_id IS NOT NULL;

COMMIT;
