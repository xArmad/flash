-- What the provider publishes for this row's model: its reasoning levels and
-- the default level, as JSON {"levels":[...],"default":"..."}. Written by the
-- bridge sync that reads the provider (Anthropic /v1/models capabilities,
-- OpenCode's catalogue, Oathbreaker's own validator). NULL means the provider
-- published none, and the picker then invents none.
ALTER TABLE model_configs ADD COLUMN reasoning_levels_json TEXT;
