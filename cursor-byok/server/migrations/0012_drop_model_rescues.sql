-- A chat is never answered by another model (owner, 2026-12-16): the
-- model_rescues setting pointed every DeepSeek row at SubQ Savant and is gone
-- from the engine. Remove the stored copy so nothing can read it again.
DELETE FROM service_settings WHERE setting_key = 'model_rescues';
