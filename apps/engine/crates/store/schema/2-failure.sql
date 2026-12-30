-- Why the last turn failed, for whoever opens the conversation later.
ALTER TABLE session ADD COLUMN completed_error TEXT;
