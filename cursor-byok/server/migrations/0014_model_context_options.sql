-- A row's own Context menu options, as JSON:
--   [{"value":"dynamic","label":"Dynamic"},{"value":"131072","label":"128K"}, ...]
-- Written by a bridge sync for a provider that offers more than one context
-- choice (the local Qwen4 server: no cap, or a fixed cap). NULL keeps the
-- single choice derived from `context_window_tokens` (the provider's published
-- window) - no row without this column offers anything more than it did.
ALTER TABLE model_configs ADD COLUMN context_options_json TEXT;
