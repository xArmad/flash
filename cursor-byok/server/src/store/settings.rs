//! Persists application settings.
use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer, Serialize};

use crate::Result;

use super::{now_ms, Store};

const PORT_SETTINGS_KEY: &str = "network_ports";
const PROXY_SETTINGS_KEY: &str = "outbound_proxy";
const TAB_SETTINGS_KEY: &str = "cursor_tab";
const INSTALLATION_ID_KEY: &str = "installation_id";
const DESKTOP_SETTINGS_KEY: &str = "desktop_lifecycle";
const COMMIT_SETTINGS_KEY: &str = "commit_settings";
const CURSOR_TAKEOVER_ENABLED_KEY: &str = "cursor_takeover_enabled";
const PRICING_SETTINGS_KEY: &str = "token_pricing";
const EXTERNAL_API_SETTINGS_KEY: &str = "external_api";
const WORK_LANE_SETTINGS_KEY: &str = "work_lane";
const MODEL_FALLBACKS_KEY: &str = "model_fallbacks";
/// Where a model goes when every row of its chain is cooling: a stored
/// divert, never a hand-written list (contract `hold-or-divert.md`). Keyed by
/// the primary row's hash or its request host, valued by the target row's
/// hash, exactly like `model_fallbacks`; the coordinator seeds it.
const MODEL_RESCUES_KEY: &str = "model_rescues";
/// One row per route the engine has put in cooldown: which row, why, and
/// until when. Written by the hand-over (a refusal) and by the first event
/// that proves the route serves again. It lives in the database rather than
/// in the process because the process is restarted often (an engine swap
/// happened eight times on 2026-11-17): losing the table made every new
/// process address the exhausted account first and spend a 402 on it, which
/// is the owner's "why aren't the subagents using the 2nd account" on
/// 2026-11-18 (13,149 refusals on row 1 versus 12,664 answers on row 2).
const ROUTE_COOLDOWNS_KEY: &str = "route_cooldowns";

/// Embedded default system prompts for commit message generation.
pub const DEFAULT_COMMIT_PROMPT_ZH_CN: &str = include_str!("../../prompt/cursor/commit/zh-CN.md");
pub const DEFAULT_COMMIT_PROMPT_EN_US: &str = include_str!("../../prompt/cursor/commit/en-US.md");

pub const PUBLIC_TAB_SERVICE_URL: &str = "https://tab.leokun.cn";

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct PortSettings {
    pub proxy_port: u16,
    pub service_port: u16,
}

/// Flash (2026-11-29): a store with no saved ports used the derived default,
/// 0/0, so a NEW machine bound random ports: the proxy never landed on 54370,
/// the port Cursor's settings and the Flash switch check, and the switch
/// reported "did not become ready". The fixed ports are the default now; a
/// busy port still falls back to a free one (bind_proxy_listener,
/// bind_service_listener) and that choice is saved as before.
impl Default for PortSettings {
    fn default() -> Self {
        Self { proxy_port: 54370, service_port: 56374 }
    }
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
pub struct ExternalApiSettings {
    pub enabled: bool,
    pub api_key: String,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
pub struct TokenPricingSettings {
    pub input_per_million: f64,
    pub output_per_million: f64,
    pub cache_read_per_million: f64,
    pub cache_write_per_million: f64,
}

impl Default for TokenPricingSettings {
    fn default() -> Self {
        Self {
            input_per_million: 5.0,
            output_per_million: 25.0,
            cache_read_per_million: 0.5,
            cache_write_per_million: 6.25,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProxyMode {
    #[default]
    Default,
    Custom,
}

impl ProxyMode {
    pub fn is_custom(self) -> bool {
        self == Self::Custom
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TabMode {
    #[default]
    Public,
    Direct,
    Custom,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
pub struct TabSettings {
    pub mode: TabMode,
    pub address: String,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct DesktopSettings {
    #[serde(default)]
    pub silent_start: bool,
    #[serde(default = "default_true")]
    pub show_dock_icon: bool,
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            silent_start: false,
            show_dock_icon: true,
        }
    }
}

fn default_true() -> bool {
    true
}

impl TabSettings {
    pub fn service_url(&self) -> Option<&str> {
        match self.mode {
            TabMode::Public => Some(PUBLIC_TAB_SERVICE_URL),
            TabMode::Direct => None,
            TabMode::Custom => Some(&self.address),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub enum CommitPromptLocale {
    #[default]
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "en-US")]
    EnUs,
}

impl CommitPromptLocale {
    pub fn from_interface_language(value: &str) -> Self {
        if value.eq_ignore_ascii_case("zh-CN") {
            Self::ZhCn
        } else {
            Self::EnUs
        }
    }

    pub fn default_prompt(self) -> &'static str {
        match self {
            Self::ZhCn => DEFAULT_COMMIT_PROMPT_ZH_CN.trim(),
            Self::EnUs => DEFAULT_COMMIT_PROMPT_EN_US.trim(),
        }
    }
}

impl<'de> Deserialize<'de> for CommitPromptLocale {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = String::deserialize(deserializer)?;
        Ok(Self::from_interface_language(&value))
    }
}

/// User preferences for Git commit message generation.
///
/// Empty `model_id` means ç›´è¿ž: forward the original Cursor RPC unchanged.
/// A non-empty value is the stable identifier of a configured built-in or
/// plugin model, and the request is generated locally through that model.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
pub struct CommitSettings {
    #[serde(default)]
    pub model_id: String,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub prompt_locale: CommitPromptLocale,
}

impl CommitSettings {
    pub fn is_direct(&self) -> bool {
        self.model_id.trim().is_empty()
    }

    pub fn effective_prompt(&self) -> &str {
        let trimmed = self.prompt.trim();
        if trimmed.is_empty() {
            self.prompt_locale.default_prompt()
        } else {
            trimmed
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
pub struct ProxySettingsInput {
    pub mode: ProxyMode,
    pub address: String,
    pub auth_enabled: bool,
    pub username: String,
    pub password: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct ProxySettings {
    pub mode: ProxyMode,
    pub address: String,
    pub auth_enabled: bool,
    pub username: String,
    pub has_password: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub(crate) struct ProxySettingsSecret {
    pub mode: ProxyMode,
    pub address: String,
    pub auth_enabled: bool,
    pub username: String,
    pub password: String,
}

/// Reads the persisted outbound proxy row, falling back to "no proxy" when it
/// no longer parses.
///
/// `mode` is a closed enum whose stored wire value has already changed once, so
/// a row written by an older build can be unreadable by this one. Propagating
/// that error would be unrecoverable rather than merely noisy: every outbound
/// client is built from this value, and `set_proxy_settings` reads the row
/// before it writes, so the settings page could neither load nor replace the
/// row that broke it.
fn read_proxy_settings(value: &str) -> ProxySettingsSecret {
    serde_json::from_str(value).unwrap_or_else(|error| {
        tracing::warn!(%error, "ignoring unreadable outbound proxy settings");
        ProxySettingsSecret::default()
    })
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
pub struct WorkLaneSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub workspaces: Vec<String>,
    #[serde(default)]
    pub serve_model_hash: Option<String>,
    #[serde(default)]
    pub work_model_hash: Option<String>,
}

impl Store {
    /// Service settings are written by the control panel while chats are
    /// running. They must use the same write turn as run persistence; a pool
    /// write here can collide with the dedicated writer's BEGIN IMMEDIATE.
    async fn write_setting(&self, key: &str, value_json: &str) -> Result<()> {
        let mut write = self.writes.lock().await;
        let mut transaction = write.transaction().await?;
        sqlx::query(
            "INSERT INTO service_settings(setting_key, value_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms",
        )
        .bind(key)
        .bind(value_json)
        .bind(now_ms())
        .execute(&mut *transaction)
        .await?;
        transaction.commit().await?;
        Ok(())
    }

    async fn write_setting_if_missing(&self, key: &str, value_json: &str) -> Result<()> {
        let mut write = self.writes.lock().await;
        let mut transaction = write.transaction().await?;
        sqlx::query(
            "INSERT INTO service_settings(setting_key, value_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO NOTHING",
        )
        .bind(key)
        .bind(value_json)
        .bind(now_ms())
        .execute(&mut *transaction)
        .await?;
        transaction.commit().await?;
        Ok(())
    }

    pub async fn work_lane_settings(&self) -> Result<WorkLaneSettings> {
        let value = sqlx::query_scalar::<_, String>(
            "SELECT value_json FROM service_settings WHERE setting_key = ?",
        )
        .bind(WORK_LANE_SETTINGS_KEY)
        .fetch_optional(&self.pool)
        .await?;
        value
            .map(|value| serde_json::from_str(&value).map_err(Into::into))
            .unwrap_or_else(|| Ok(WorkLaneSettings::default()))
    }

    pub async fn set_work_lane_settings(
        &self,
        settings: WorkLaneSettings,
    ) -> Result<WorkLaneSettings> {
        let value_json = serde_json::to_string(&settings)?;
        self.write_setting(WORK_LANE_SETTINGS_KEY, &value_json).await?;
        Ok(settings)
    }

    /// Which configured row serves a request that another row refused for
    /// quota, keyed by the refusing row's hash. It lives beside the models
    /// instead of on the row so editing a model in the panel cannot drop it:
    /// the panel saves a whole `ModelConfigInput`, which would write the
    /// column back as null.
    pub async fn model_fallbacks(&self) -> Result<BTreeMap<String, String>> {
        let value = sqlx::query_scalar::<_, String>(
            "SELECT value_json FROM service_settings WHERE setting_key = ?",
        )
        .bind(MODEL_FALLBACKS_KEY)
        .fetch_optional(&self.pool)
        .await?;
        Ok(value
            .as_deref()
            .map(|value| {
                serde_json::from_str(value).unwrap_or_else(|error| {
                    tracing::warn!(%error, "ignoring unreadable model fallbacks");
                    BTreeMap::new()
                })
            })
            .unwrap_or_default())
    }

    pub async fn set_model_fallbacks(&self, fallbacks: BTreeMap<String, String>) -> Result<()> {
        let value_json = serde_json::to_string(&fallbacks)?;
        self.write_setting(MODEL_FALLBACKS_KEY, &value_json).await
    }

    /// The configured rescue row per model, keyed by the primary row's hash or
    /// its request host. It is consulted only when the whole chain is cooling:
    /// a rescue that is cooling, already tried, or names no configured row
    /// yields no divert. An unreadable row reads as no rescue, never as an
    /// invented target.
    pub async fn model_rescues(&self) -> Result<BTreeMap<String, String>> {
        let value = sqlx::query_scalar::<_, String>(
            "SELECT value_json FROM service_settings WHERE setting_key = ?",
        )
        .bind(MODEL_RESCUES_KEY)
        .fetch_optional(&self.pool)
        .await?;
        Ok(value
            .as_deref()
            .map(|value| {
                serde_json::from_str(value).unwrap_or_else(|error| {
                    tracing::warn!(%error, "ignoring unreadable model rescue rows");
                    BTreeMap::new()
                })
            })
            .unwrap_or_default())
    }

    pub async fn set_model_rescues(&self, rescues: BTreeMap<String, String>) -> Result<()> {
        let value_json = serde_json::to_string(&rescues)?;
        self.write_setting(MODEL_RESCUES_KEY, &value_json).await
    }

    /// The persisted cooldown table, keyed by model row hash. A row with an
    /// unexpired `until_ms` is skipped by the hand-over chain, in this process
    /// and in the next one. An unreadable row is dropped rather than allowed
    /// to cool a healthy account.
    pub async fn route_cooldowns(&self) -> Result<BTreeMap<String, PersistedCooldown>> {
        let value = sqlx::query_scalar::<_, String>(
            "SELECT value_json FROM service_settings WHERE setting_key = ?",
        )
        .bind(ROUTE_COOLDOWNS_KEY)
        .fetch_optional(&self.pool)
        .await?;
        let parsed = value
            .as_deref()
            .map(|value| {
                serde_json::from_str(value).unwrap_or_else(|error| {
                    tracing::warn!(%error, "ignoring an unreadable route cooldown table");
                    BTreeMap::new()
                })
            })
            .unwrap_or_default();
        Ok(parsed)
    }

    pub async fn set_route_cooldowns(
        &self,
        cooldowns: BTreeMap<String, PersistedCooldown>,
    ) -> Result<()> {
        let value_json = serde_json::to_string(&cooldowns)?;
        self.write_setting(ROUTE_COOLDOWNS_KEY, &value_json).await
    }
}

/// One remembered refusal. `until_ms` is compared against wall-clock Unix ms,
/// so it survives a restart; `class` and `message` are what the panel and the
/// fail-fast sentence read.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
pub struct PersistedCooldown {
    pub class: String,
    pub until_ms: u64,
    pub message: String,
    /// `refusal`, `default` or `meter`. A meter instant may be cleared as soon
    /// as a fresh reading says the row is available; a refusal's instant is
    /// the provider's own answer and stays. Older rows default to `default`.
    #[serde(default)]
    pub source: String,
    /// Whether an expired instant may be probed. A meter names the exact
    /// instant, so it is not probed before then.
    #[serde(default = "default_probes")]
    pub probes: bool,
}

fn default_probes() -> bool {
    true
}

impl Store {
    pub async fn external_api_settings(&self) -> Result<ExternalApiSettings> {
        let value = sqlx::query_scalar::<_, String>(
            "SELECT value_json FROM service_settings WHERE setting_key = ?",
        )
        .bind(EXTERNAL_API_SETTINGS_KEY)
        .fetch_optional(&self.pool)
        .await?;
        value
            .map(|value| serde_json::from_str(&value).map_err(Into::into))
            .unwrap_or_else(|| Ok(ExternalApiSettings::default()))
    }

    pub async fn set_external_api_settings(
        &self,
        mut settings: ExternalApiSettings,
    ) -> Result<ExternalApiSettings> {
        settings.api_key = settings.api_key.trim().to_owned();
        if settings.enabled && settings.api_key.is_empty() {
            return Err(crate::Error::Config(
                "external API key is required when enabled".into(),
            ));
        }
        let value_json = serde_json::to_string(&settings)?;
        self.write_setting(EXTERNAL_API_SETTINGS_KEY, &value_json).await?;
        Ok(settings)
    }

    pub(crate) async fn cursor_takeover_enabled(&self) -> Result<bool> {
        let value = sqlx::query_scalar::<_, String>(
            "SELECT value_json FROM service_settings WHERE setting_key = ?",
        )
        .bind(CURSOR_TAKEOVER_ENABLED_KEY)
        .fetch_optional(&self.pool)
        .await?;
        value
            .map(|value| serde_json::from_str(&value).map_err(Into::into))
            .unwrap_or(Ok(true))
    }

    pub(crate) async fn set_cursor_takeover_enabled(&self, enabled: bool) -> Result<()> {
        let value_json = serde_json::to_string(&enabled)?;
        self.write_setting(CURSOR_TAKEOVER_ENABLED_KEY, &value_json).await?;
        Ok(())
    }

    pub(crate) async fn installation_id(&self) -> Result<String> {
        let generated = uuid::Uuid::new_v4().to_string();
        self.write_setting_if_missing(INSTALLATION_ID_KEY, &serde_json::to_string(&generated)?)
            .await?;
        let value = sqlx::query_scalar::<_, String>(
            "SELECT value_json FROM service_settings WHERE setting_key = ?",
        )
        .bind(INSTALLATION_ID_KEY)
        .fetch_one(&self.pool)
        .await?;
        let installation_id = serde_json::from_str::<String>(&value)?;
        uuid::Uuid::parse_str(&installation_id).map_err(|error| {
            crate::Error::Store(format!("invalid persisted installation ID: {error}"))
        })?;
        Ok(installation_id)
    }

    pub(crate) async fn proxy_settings_secret(&self) -> Result<ProxySettingsSecret> {
        let value = sqlx::query_scalar::<_, String>(
            "SELECT value_json FROM service_settings WHERE setting_key = ?",
        )
        .bind(PROXY_SETTINGS_KEY)
        .fetch_optional(&self.pool)
        .await?;
        Ok(value
            .as_deref()
            .map_or_else(ProxySettingsSecret::default, read_proxy_settings))
    }

    pub async fn proxy_settings(&self) -> Result<ProxySettings> {
        let settings = self.proxy_settings_secret().await?;
        Ok(ProxySettings {
            mode: settings.mode,
            address: settings.address,
            auth_enabled: settings.auth_enabled,
            username: settings.username,
            has_password: !settings.password.is_empty(),
        })
    }

    pub async fn set_proxy_settings(&self, input: ProxySettingsInput) -> Result<ProxySettings> {
        let existing = self.proxy_settings_secret().await?;
        let address = input.address.trim().to_owned();
        if input.mode.is_custom() {
            let parsed = url::Url::parse(&address)
                .map_err(|error| crate::Error::Config(format!("invalid proxy address: {error}")))?;
            if !matches!(parsed.scheme(), "http" | "https" | "socks5" | "socks5h") {
                return Err(crate::Error::Config(
                    "proxy address must use http, https, socks5, or socks5h".into(),
                ));
            }
            reqwest::Proxy::all(&address)?;
        }
        let password = if input.auth_enabled {
            input
                .password
                .filter(|password| !password.is_empty())
                .unwrap_or(existing.password)
        } else {
            String::new()
        };
        let settings = ProxySettingsSecret {
            mode: input.mode,
            address,
            auth_enabled: input.auth_enabled,
            username: input.username.trim().to_owned(),
            password,
        };
        let value_json = serde_json::to_string(&settings)?;
        self.write_setting(PROXY_SETTINGS_KEY, &value_json).await?;
        self.proxy_settings().await
    }

    pub async fn tab_settings(&self) -> Result<TabSettings> {
        let value = sqlx::query_scalar::<_, String>(
            "SELECT value_json FROM service_settings WHERE setting_key = ?",
        )
        .bind(TAB_SETTINGS_KEY)
        .fetch_optional(&self.pool)
        .await?;
        value
            .map(|value| serde_json::from_str(&value).map_err(Into::into))
            .unwrap_or_else(|| Ok(TabSettings::default()))
    }

    pub async fn set_tab_settings(&self, mut settings: TabSettings) -> Result<TabSettings> {
        settings.address = settings.address.trim().trim_end_matches('/').to_owned();
        if settings.mode == TabMode::Custom {
            let parsed = url::Url::parse(&settings.address).map_err(|error| {
                crate::Error::Config(format!("invalid TAB service address: {error}"))
            })?;
            if !matches!(parsed.scheme(), "http" | "https") {
                return Err(crate::Error::Config(
                    "TAB service address must use http or https".into(),
                ));
            }
            if parsed.host_str().is_none()
                || parsed.query().is_some()
                || parsed.fragment().is_some()
            {
                return Err(crate::Error::Config(
                    "TAB service address must be a base URL without a query or fragment".into(),
                ));
            }
        }
        let value_json = serde_json::to_string(&settings)?;
        self.write_setting(TAB_SETTINGS_KEY, &value_json).await?;
        Ok(settings)
    }

    pub async fn port_settings(&self) -> Result<PortSettings> {
        let value = sqlx::query_scalar::<_, String>(
            "SELECT value_json FROM service_settings WHERE setting_key = ?",
        )
        .bind(PORT_SETTINGS_KEY)
        .fetch_optional(&self.pool)
        .await?;
        value
            .map(|value| serde_json::from_str(&value).map_err(Into::into))
            .unwrap_or_else(|| Ok(PortSettings::default()))
    }

    pub async fn set_port_settings(&self, settings: PortSettings) -> Result<()> {
        let value_json = serde_json::to_string(&settings)?;
        self.write_setting(PORT_SETTINGS_KEY, &value_json).await?;
        Ok(())
    }

    pub async fn set_service_port(&self, port: u16) -> Result<()> {
        let mut settings = self.port_settings().await?;
        settings.service_port = port;
        self.set_port_settings(settings).await
    }

    pub async fn set_proxy_port(&self, port: u16) -> Result<()> {
        let mut settings = self.port_settings().await?;
        settings.proxy_port = port;
        self.set_port_settings(settings).await
    }

    pub async fn desktop_settings(&self) -> Result<DesktopSettings> {
        let value = sqlx::query_scalar::<_, String>(
            "SELECT value_json FROM service_settings WHERE setting_key = ?",
        )
        .bind(DESKTOP_SETTINGS_KEY)
        .fetch_optional(&self.pool)
        .await?;
        value
            .map(|value| serde_json::from_str(&value).map_err(Into::into))
            .unwrap_or_else(|| Ok(DesktopSettings::default()))
    }

    pub async fn set_desktop_settings(&self, settings: DesktopSettings) -> Result<()> {
        let value_json = serde_json::to_string(&settings)?;
        self.write_setting(DESKTOP_SETTINGS_KEY, &value_json).await?;
        Ok(())
    }

    pub async fn commit_settings(&self) -> Result<CommitSettings> {
        let value = sqlx::query_scalar::<_, String>(
            "SELECT value_json FROM service_settings WHERE setting_key = ?",
        )
        .bind(COMMIT_SETTINGS_KEY)
        .fetch_optional(&self.pool)
        .await?;
        value
            .map(|value| serde_json::from_str(&value).map_err(Into::into))
            .unwrap_or_else(|| Ok(CommitSettings::default()))
    }

    pub async fn set_commit_settings(&self, settings: CommitSettings) -> Result<CommitSettings> {
        let settings = CommitSettings {
            model_id: settings.model_id.trim().to_owned(),
            prompt: settings.prompt.trim().to_owned(),
            prompt_locale: settings.prompt_locale,
        };
        let value_json = serde_json::to_string(&settings)?;
        self.write_setting(COMMIT_SETTINGS_KEY, &value_json).await?;
        Ok(settings)
    }

    pub async fn pricing_settings(&self) -> Result<TokenPricingSettings> {
        let value = sqlx::query_scalar::<_, String>(
            "SELECT value_json FROM service_settings WHERE setting_key = ?",
        )
        .bind(PRICING_SETTINGS_KEY)
        .fetch_optional(&self.pool)
        .await?;
        value
            .map(|value| serde_json::from_str(&value).map_err(Into::into))
            .unwrap_or_else(|| Ok(TokenPricingSettings::default()))
    }

    pub async fn set_pricing_settings(
        &self,
        settings: TokenPricingSettings,
    ) -> Result<TokenPricingSettings> {
        let value_json = serde_json::to_string(&settings)?;
        self.write_setting(PRICING_SETTINGS_KEY, &value_json).await?;
        Ok(settings)
    }
}

#[cfg(test)]
mod tests {
    use super::{
        read_proxy_settings, CommitPromptLocale, CommitSettings, ExternalApiSettings,
        PersistedCooldown, ProxyMode, ProxySettingsInput, ProxySettingsSecret, Store,
        TokenPricingSettings, DEFAULT_COMMIT_PROMPT_EN_US, DEFAULT_COMMIT_PROMPT_ZH_CN,
        PROXY_SETTINGS_KEY,
    };
    use std::collections::BTreeMap;

    /// The `outbound_proxy` row exactly as builds before the `system` -> `default`
    /// rename wrote it.
    const LEGACY_PROXY_ROW: &str =
        r#"{"mode":"system","address":"","auth_enabled":false,"username":"","password":""}"#;

    #[test]
    fn commit_prompt_locale_maps_unknown_interface_languages_to_english() {
        assert_eq!(
            serde_json::from_str::<CommitPromptLocale>(r#""zh-CN""#).unwrap(),
            CommitPromptLocale::ZhCn
        );
        assert_eq!(
            serde_json::from_str::<CommitPromptLocale>(r#""en-US""#).unwrap(),
            CommitPromptLocale::EnUs
        );
        assert_eq!(
            serde_json::from_str::<CommitPromptLocale>(r#""pt-BR""#).unwrap(),
            CommitPromptLocale::EnUs
        );
        assert_eq!(
            serde_json::to_string(&CommitPromptLocale::EnUs).unwrap(),
            r#""en-US""#
        );
    }

    #[test]
    fn default_commit_prompt_follows_its_saved_locale() {
        for (prompt_locale, expected) in [
            (CommitPromptLocale::ZhCn, DEFAULT_COMMIT_PROMPT_ZH_CN),
            (CommitPromptLocale::EnUs, DEFAULT_COMMIT_PROMPT_EN_US),
        ] {
            let settings = CommitSettings {
                prompt_locale,
                ..CommitSettings::default()
            };
            assert_eq!(settings.effective_prompt(), expected.trim());
        }
    }

    #[test]
    fn custom_commit_prompt_does_not_change_with_locale() {
        for prompt_locale in [CommitPromptLocale::ZhCn, CommitPromptLocale::EnUs] {
            let settings = CommitSettings {
                prompt: "custom prompt".into(),
                prompt_locale,
                ..CommitSettings::default()
            };
            assert_eq!(settings.effective_prompt(), "custom prompt");
        }
    }

    #[test]
    fn default_proxy_mode_uses_the_default_wire_value() {
        assert_eq!(ProxyMode::default(), ProxyMode::Default);
        assert_eq!(
            serde_json::to_string(&ProxyMode::default()).unwrap(),
            "\"default\""
        );
        assert_eq!(
            serde_json::from_str::<ProxyMode>("\"default\"").unwrap(),
            ProxyMode::Default
        );
        assert!(serde_json::from_str::<ProxyMode>("\"system\"").is_err());
    }

    #[test]
    fn an_unreadable_proxy_row_reads_as_no_proxy() {
        assert!(serde_json::from_str::<ProxySettingsSecret>(LEGACY_PROXY_ROW).is_err());

        let settings = read_proxy_settings(LEGACY_PROXY_ROW);
        assert_eq!(settings.mode, ProxyMode::Default);
        assert!(settings.address.is_empty());
        assert!(!settings.auth_enabled);
    }

    #[tokio::test]
    async fn a_proxy_row_from_an_older_build_stays_replaceable() {
        let directory = tempfile::tempdir().unwrap();
        let url = format!("sqlite://{}", directory.path().join("test.db").display());
        let store = Store::connect(&url).await.unwrap();
        sqlx::query(
            "INSERT INTO service_settings(setting_key, value_json, updated_at_ms) VALUES (?, ?, 0)",
        )
        .bind(PROXY_SETTINGS_KEY)
        .bind(LEGACY_PROXY_ROW)
        .execute(store.pool())
        .await
        .unwrap();

        // Reading must not fail: every outbound client is built from this value.
        assert_eq!(
            store.proxy_settings().await.unwrap().mode,
            ProxyMode::Default
        );

        // And the settings page must be able to overwrite the row that broke it.
        let saved = store
            .set_proxy_settings(ProxySettingsInput {
                mode: ProxyMode::Custom,
                address: "http://127.0.0.1:7890".into(),
                auth_enabled: false,
                username: String::new(),
                password: None,
            })
            .await
            .unwrap();
        assert_eq!(saved.mode, ProxyMode::Custom);
        assert_eq!(saved.address, "http://127.0.0.1:7890");
    }

    #[tokio::test]
    async fn model_fallbacks_read_back_and_an_unreadable_row_reads_empty() {
        let directory = tempfile::tempdir().unwrap();
        let url = format!("sqlite://{}", directory.path().join("test.db").display());
        let store = Store::connect(&url).await.unwrap();

        assert!(store.model_fallbacks().await.unwrap().is_empty());

        let mut fallbacks = BTreeMap::new();
        fallbacks.insert("go-row".into(), "direct-row".into());
        store.set_model_fallbacks(fallbacks.clone()).await.unwrap();
        assert_eq!(store.model_fallbacks().await.unwrap(), fallbacks);

        sqlx::query("UPDATE service_settings SET value_json = 'not json' WHERE setting_key = ?")
            .bind("model_fallbacks")
            .execute(store.pool())
            .await
            .unwrap();
        assert!(store.model_fallbacks().await.unwrap().is_empty());
    }

    /// The rescue mapping reads back, and an unreadable row reads as no
    /// rescue: an invalid config must never invent a divert target.
    #[tokio::test]
    async fn model_rescues_read_back_and_an_unreadable_row_reads_empty() {
        let directory = tempfile::tempdir().unwrap();
        let url = format!("sqlite://{}", directory.path().join("test.db").display());
        let store = Store::connect(&url).await.unwrap();

        assert!(store.model_rescues().await.unwrap().is_empty());

        let mut rescues = BTreeMap::new();
        rescues.insert("go-row".into(), "subq-row".into());
        store.set_model_rescues(rescues.clone()).await.unwrap();
        assert_eq!(store.model_rescues().await.unwrap(), rescues);

        sqlx::query("UPDATE service_settings SET value_json = 'not json' WHERE setting_key = ?")
            .bind("model_rescues")
            .execute(store.pool())
            .await
            .unwrap();
        assert!(store.model_rescues().await.unwrap().is_empty());
    }

    /// The cooldown table is what makes a refusal survive a restart: the next
    /// process must read back the same routes, their class and their instant,
    /// and an unreadable row must cool nothing.
    #[tokio::test]
    async fn route_cooldowns_read_back_and_an_unreadable_row_cools_nothing() {
        let directory = tempfile::tempdir().unwrap();
        let url = format!("sqlite://{}", directory.path().join("test.db").display());
        let store = Store::connect(&url).await.unwrap();

        assert!(store.route_cooldowns().await.unwrap().is_empty());

        let mut cooldowns = BTreeMap::new();
        cooldowns.insert(
            "2d8a5bfb585a2eb4".to_string(),
            PersistedCooldown {
                class: "balance".into(),
                until_ms: 1_797_000_000_000,
                message: "OpenAI Chat 402 Payment Required: insufficient balance".into(),
                source: "refusal".into(),
                probes: true,
            },
        );
        store.set_route_cooldowns(cooldowns.clone()).await.unwrap();
        assert_eq!(store.route_cooldowns().await.unwrap(), cooldowns);

        sqlx::query("UPDATE service_settings SET value_json = 'not json' WHERE setting_key = ?")
            .bind("route_cooldowns")
            .execute(store.pool())
            .await
            .unwrap();
        assert!(store.route_cooldowns().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn token_pricing_settings_persists_and_reads_back() {
        let directory = tempfile::tempdir().unwrap();
        let url = format!("sqlite://{}", directory.path().join("test.db").display());
        let store = Store::connect(&url).await.unwrap();

        assert_eq!(
            store.pricing_settings().await.unwrap(),
            TokenPricingSettings::default()
        );

        let custom = TokenPricingSettings {
            input_per_million: 3.0,
            output_per_million: 15.0,
            cache_read_per_million: 0.3,
            cache_write_per_million: 3.75,
        };
        let saved = store.set_pricing_settings(custom).await.unwrap();
        assert_eq!(saved, custom);

        assert_eq!(store.pricing_settings().await.unwrap(), custom);
    }

    #[tokio::test]
    async fn external_api_requires_a_key_and_persists_its_switch() {
        let directory = tempfile::tempdir().unwrap();
        let url = format!("sqlite://{}", directory.path().join("test.db").display());
        let store = Store::connect(&url).await.unwrap();

        assert_eq!(
            store.external_api_settings().await.unwrap(),
            ExternalApiSettings::default()
        );
        assert!(store
            .set_external_api_settings(ExternalApiSettings {
                enabled: true,
                api_key: String::new(),
            })
            .await
            .is_err());
        let settings = ExternalApiSettings {
            enabled: true,
            api_key: "local-test-key".into(),
        };
        assert_eq!(
            store
                .set_external_api_settings(settings.clone())
                .await
                .unwrap(),
            settings
        );
        assert_eq!(
            Store::connect(&url)
                .await
                .unwrap()
                .external_api_settings()
                .await
                .unwrap(),
            settings
        );
    }
}
