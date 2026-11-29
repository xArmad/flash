//! Loads and validates process-level server configuration.
use std::{env, fs, net::SocketAddr, path::PathBuf, time::Duration};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

use crate::{Error, Result};

const DATA_DIR_NAME: &str = ".cursor-byok-v3";
const DATABASE_FILE_NAME: &str = "cursor-byok.db";
const V0049_DATA_DIR_NAME: &str = ".cursor-local-assistant-v2";
const V0049_CONFIG_FILE_NAME: &str = "config.yaml";
const DEFAULT_PROVIDER_REQUEST_TIMEOUT: Duration = Duration::from_secs(60 * 60);
// Bound a provider stream that has started but then stops producing events.
// Thirty minutes left Cursor chats in a permanent-looking "Planning next
// moves" state for most of a work session before the engine could retry it.
const DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);

pub fn managed_data_dir() -> Result<PathBuf> {
    let home_dir = dirs::home_dir()
        .ok_or_else(|| Error::Config("cannot resolve user home directory".into()))?;
    let data_dir = home_dir.join(DATA_DIR_NAME);
    fs::create_dir_all(&data_dir)?;
    #[cfg(unix)]
    fs::set_permissions(&data_dir, fs::Permissions::from_mode(0o700))?;
    Ok(data_dir)
}

pub fn v0049_config_path() -> Result<PathBuf> {
    let home_dir = dirs::home_dir()
        .ok_or_else(|| Error::Config("cannot resolve user home directory".into()))?;
    Ok(home_dir
        .join(V0049_DATA_DIR_NAME)
        .join(V0049_CONFIG_FILE_NAME))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProviderKind {
    OpenAiChat,
    OpenAiResponses,
    Anthropic,
}

#[derive(Clone)]
pub struct ProviderConfig {
    pub kind: ProviderKind,
    pub request_url: String,
    pub api_key: String,
    pub custom_headers: reqwest::header::HeaderMap,
    pub max_output_tokens: Option<u64>,
    pub request_timeout: Duration,
    pub allowed_body_fields: Option<std::collections::HashSet<String>>,
    /// Visible byok rows for the native Task menu. `None` means this path does
    /// not own a Cursor Task prompt (for example `/byok`); `Some(empty)` means
    /// Flash has no configured models, so Task must not fall back to Cursor's
    /// native model menu.
    pub task_models: Option<Vec<crate::model::TaskModel>>,
}

/// The session header OpenCode Go requires to route one Cursor conversation
/// to one upstream session. `{{SessionId}}` is rendered from the Cursor
/// conversation id on the normal provider path.
pub const OPENCODE_GO_SESSION_HEADER: &str = "x-opencode-session";

/// Whether a provider URL is the OpenCode Go inference endpoint. Go rejects a
/// request without `x-opencode-session`, so the router supplies one only for
/// this host/path; no other upstream gets a Cursor conversation id added.
pub fn is_opencode_go_url(url: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(url) else {
        return false;
    };
    url.host_str() == Some("opencode.ai") && url.path().starts_with("/inference/go/")
}

/// Add the stable Cursor conversation id as Go's session header when the model
/// configuration did not already provide one. An explicit custom header wins,
/// including a constant or a different template.
pub fn ensure_opencode_go_session_header(
    headers: &mut reqwest::header::HeaderMap,
    request_url: &str,
    conversation_id: &str,
) -> Result<()> {
    if !is_opencode_go_url(request_url) || headers.contains_key(OPENCODE_GO_SESSION_HEADER) {
        return Ok(());
    }
    let conversation_id = conversation_id.trim();
    if conversation_id.is_empty() {
        return Err(Error::Config(
            "OpenCode Go requires a non-empty conversation id".into(),
        ));
    }
    let value = reqwest::header::HeaderValue::from_str(conversation_id)
        .map_err(|error| Error::Config(format!("invalid OpenCode Go session id: {error}")))?;
    headers.insert(
        reqwest::header::HeaderName::from_static(OPENCODE_GO_SESSION_HEADER),
        value,
    );
    Ok(())
}

#[derive(Clone)]
pub struct Config {
    pub listen_addr: SocketAddr,
    pub database_url: String,
    pub provider_request_timeout: Duration,
    pub provider_stream_idle_timeout: Duration,
    pub console: Option<ConsoleSource>,
    pub use_persisted_ports: bool,
    /// 面向用户的应用版本;桌面壳会覆盖为自身版本,用于插件 minAppVersion 门控。
    pub app_version: String,
}

#[derive(Clone)]
pub enum ConsoleSource {
    Directory(PathBuf),
    Proxy(url::Url),
}

impl Config {
    pub fn from_env() -> Result<Self> {
        let listen_addr = env::var("CURSOR_LISTEN_ADDR")
            .unwrap_or_else(|_| "127.0.0.1:3000".into())
            .parse()
            .map_err(|error| Error::Config(format!("invalid CURSOR_LISTEN_ADDR: {error}")))?;
        let request_timeout = match env::var("CURSOR_PROVIDER_TIMEOUT_SECONDS") {
            Ok(value) => Duration::from_secs(value.parse().map_err(|error| {
                Error::Config(format!("invalid CURSOR_PROVIDER_TIMEOUT_SECONDS: {error}"))
            })?),
            Err(env::VarError::NotPresent) => DEFAULT_PROVIDER_REQUEST_TIMEOUT,
            Err(error) => {
                return Err(Error::Config(format!(
                    "invalid CURSOR_PROVIDER_TIMEOUT_SECONDS: {error}"
                )))
            }
        };
        let console_dir = env::var_os("CURSOR_CONSOLE_DIR").map(PathBuf::from);
        let console_proxy = env::var("CURSOR_CONSOLE_PROXY")
            .ok()
            .map(|value| {
                value.parse().map_err(|error| {
                    Error::Config(format!("invalid CURSOR_CONSOLE_PROXY: {error}"))
                })
            })
            .transpose()?;
        let console = match (console_dir, console_proxy) {
            (Some(_), Some(_)) => {
                return Err(Error::Config(
                    "CURSOR_CONSOLE_DIR and CURSOR_CONSOLE_PROXY cannot both be set".into(),
                ))
            }
            (Some(directory), None) => Some(ConsoleSource::Directory(directory)),
            (None, Some(proxy)) => Some(ConsoleSource::Proxy(proxy)),
            (None, None) => None,
        };
        Ok(Self {
            listen_addr,
            database_url: database_url_from_env()?,
            provider_request_timeout: request_timeout,
            provider_stream_idle_timeout: DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT,
            console,
            use_persisted_ports: false,
            app_version: env!("CARGO_PKG_VERSION").into(),
        })
    }

    pub fn desktop() -> Result<Self> {
        Ok(Self {
            listen_addr: "127.0.0.1:0"
                .parse()
                .expect("desktop listen address is static"),
            database_url: default_database_url()?,
            provider_request_timeout: DEFAULT_PROVIDER_REQUEST_TIMEOUT,
            provider_stream_idle_timeout: DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT,
            console: None,
            use_persisted_ports: true,
            app_version: env!("CARGO_PKG_VERSION").into(),
        })
    }
}

fn database_url_from_env() -> Result<String> {
    match env::var("CURSOR_DATABASE_URL") {
        Ok(database_url) => Ok(database_url),
        Err(env::VarError::NotPresent) => default_database_url(),
        Err(error) => Err(Error::Config(format!(
            "invalid CURSOR_DATABASE_URL: {error}"
        ))),
    }
}

fn default_database_url() -> Result<String> {
    let data_dir = managed_data_dir()?;
    database_url_for_dir(&data_dir)
}

fn database_url_for_dir(data_dir: &std::path::Path) -> Result<String> {
    let database_path = data_dir.join(DATABASE_FILE_NAME);
    let database_path = database_path
        .to_str()
        .ok_or_else(|| Error::Config("database path is not valid UTF-8".into()))?;
    Ok(format!("sqlite://{database_path}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opencode_go_session_header_uses_the_stable_conversation_id() {
        let mut headers = reqwest::header::HeaderMap::new();
        ensure_opencode_go_session_header(
            &mut headers,
            "https://opencode.ai/inference/go/openai/v1/chat/completions",
            "cursor-conversation-123",
        )
        .unwrap();
        assert_eq!(
            headers.get(OPENCODE_GO_SESSION_HEADER).unwrap(),
            "cursor-conversation-123"
        );

        // An explicit model header (including a constant) is never replaced.
        let mut configured = reqwest::header::HeaderMap::new();
        configured.insert(
            OPENCODE_GO_SESSION_HEADER,
            reqwest::header::HeaderValue::from_static("configured-session"),
        );
        ensure_opencode_go_session_header(
            &mut configured,
            "https://opencode.ai/inference/go/openai/v1/chat/completions",
            "cursor-conversation-123",
        )
        .unwrap();
        assert_eq!(
            configured.get(OPENCODE_GO_SESSION_HEADER).unwrap(),
            "configured-session"
        );
    }

    #[test]
    fn only_the_go_endpoint_gets_the_automatic_session_header() {
        assert!(is_opencode_go_url(
            "https://opencode.ai/inference/go/openai/v1/chat/completions"
        ));
        assert!(!is_opencode_go_url(
            "https://opencode.ai/inference/v1/chat/completions"
        ));
        assert!(!is_opencode_go_url(
            "https://opencode.ai.example/inference/go/v1/chat/completions"
        ));
        let mut headers = reqwest::header::HeaderMap::new();
        ensure_opencode_go_session_header(
            &mut headers,
            "https://api.openai.com/v1/chat/completions",
            "cursor-conversation-123",
        )
        .unwrap();
        assert!(headers.is_empty());
    }

    #[test]
    fn provider_timeout_defaults_match_runtime_boundaries() {
        assert_eq!(
            DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT,
            Duration::from_secs(5 * 60)
        );
        assert_eq!(
            DEFAULT_PROVIDER_REQUEST_TIMEOUT,
            Duration::from_secs(60 * 60)
        );
    }
}
