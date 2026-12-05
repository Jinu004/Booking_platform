-- Reminder claims: lets the reminder job record a claim BEFORE it sends, so one booking cannot be reminded twice.
--   claimed_at     when the claim was taken (UTC wall-clock, like sent_at)
--   attempts       send attempts for this row (0 for every existing row)
--   wa_message_id  WhatsApp message id of a sent reminder
--   error_code     short code for a failed or uncertain send, never an error message
--   notifications_reminder_one_per_booking: at most one row of type 'reminder' per booking. Rows of every other type
--   (including 'reminder_24h') are outside the index.
-- Safe to run twice (IF NOT EXISTS everywhere). Additive only: no data is changed or deleted.
BEGIN;

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS claimed_at timestamp;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS wa_message_id text;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS error_code text;

CREATE UNIQUE INDEX IF NOT EXISTS notifications_reminder_one_per_booking ON notifications (booking_id) WHERE type = 'reminder';

COMMIT;
