//! External OpenAI and Anthropic compatible API.
mod context;
mod direct;
mod models;
mod output;
mod protocol;
mod task;
mod tool_results;

use std::sync::Arc;

use axum::{
    extract::{DefaultBodyLimit, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::{
    model::ModelInvocation, plugin::PluginRegistry, provider::Provider, store::Store, Error,
};

pub(crate) use self::protocol::Protocol;
pub use direct::NativeForwarder;
pub(crate) use task::shape_task_tools;

/// The one provider-neutral quality layer for every native wire protocol.
/// `/byok` calls it directly; each real Bidi provider adapter calls it before
/// recording and sending. A Pi-slot request must not call it again: the bridge
/// already owns those passes for that route.
pub(crate) fn shape_native_body(protocol: Protocol, body: &mut Value) {
    context::shape_body(protocol, body);
    tool_results::shape_body(protocol, body);
    normalize_tool_schemas(protocol, body);
}

/// Cursor wraps MCP/tool input schemas as `{"jsonSchema": {...}}`. Anthropic
/// requires the schema itself at `input_schema`, with a top-level `type`.
/// OpenAI Chat and Responses use the same wrapper under `parameters`. Repair
/// it once here so every native adapter and the website fallback agree.
fn normalize_tool_schemas(protocol: Protocol, body: &mut Value) {
    let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) else {
        return;
    };
    for tool in tools {
        let schema = match protocol {
            Protocol::Messages => tool.get_mut("input_schema"),
            Protocol::Chat => tool
                .get_mut("function")
                .and_then(Value::as_object_mut)
                .and_then(|function| function.get_mut("parameters")),
            Protocol::Responses => tool.get_mut("parameters"),
        };
        if let Some(schema) = schema {
            normalize_tool_schema(schema);
        }
    }
}

fn normalize_tool_schema(schema: &mut Value) {
    // Unwrap the Cursor envelope. A second pass handles an older nested form.
    for _ in 0..2 {
        let Some(inner) = schema
            .get("jsonSchema")
            .filter(|inner| inner.is_object())
            .cloned()
        else {
            break;
        };
        *schema = inner;
    }
    let Some(object) = schema.as_object_mut() else {
        *schema = json!({"type": "object", "properties": {}});
        return;
    };
    if object
        .get("type")
        .and_then(Value::as_str)
        .map_or(true, str::is_empty)
    {
        object.insert("type".into(), json!("object"));
    }
    if object.get("type").and_then(Value::as_str) == Some("object")
        && !object.contains_key("properties")
    {
        object.insert("properties".into(), json!({}));
    }
}

#[derive(Clone)]
struct ApiState {
    store: Store,
    plugins: PluginRegistry,
    provider: Arc<dyn Provider>,
    native: Option<NativeForwarder>,
}

pub fn router(
    store: Store,
    plugins: PluginRegistry,
    provider: Arc<dyn Provider>,
    native: Option<NativeForwarder>,
) -> Router {
    Router::new()
        .route("/byok/v1/models", get(list_models))
        .route("/byok/v1/chat/completions", post(chat))
        .route("/byok/v1/responses", post(responses))
        .route("/byok/v1/messages", post(messages))
        .layer(DefaultBodyLimit::disable())
        .with_state(ApiState {
            store,
            plugins,
            provider,
            native,
        })
}

fn api_error(status: StatusCode, message: impl std::fmt::Display) -> Response {
    (status, Json(json!({"error":{"message":message.to_string(),"type":if status.is_client_error() { "invalid_request_error" } else { "server_error" }}}))).into_response()
}

async fn authorized(
    state: &ApiState,
    headers: &HeaderMap,
) -> std::result::Result<(), Box<Response>> {
    let settings = state
        .store
        .external_api_settings()
        .await
        .map_err(|error| Box::new(api_error(StatusCode::INTERNAL_SERVER_ERROR, error)))?;
    if !settings.enabled {
        return Err(Box::new(api_error(
            StatusCode::FORBIDDEN,
            "external API is disabled",
        )));
    }
    let supplied = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .or_else(|| {
            headers
                .get("x-api-key")
                .and_then(|value| value.to_str().ok())
        })
        .unwrap_or_default();
    if supplied.is_empty() || !constant_time_eq(supplied.as_bytes(), settings.api_key.as_bytes()) {
        return Err(Box::new(api_error(
            StatusCode::UNAUTHORIZED,
            "invalid API key",
        )));
    }
    Ok(())
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let difference = left
        .iter()
        .zip(right)
        .fold(0_u8, |difference, (left, right)| {
            difference | (left ^ right)
        });
    difference == 0
}

async fn list_models(State(state): State<ApiState>, headers: HeaderMap) -> Response {
    if let Err(error) = authorized(&state, &headers).await {
        return *error;
    }
    match models::list(&state.store, &state.plugins).await {
        Ok(models) => Json(models::response(&models)).into_response(),
        Err(error) => api_error(StatusCode::CONFLICT, error),
    }
}

async fn chat(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    generate(state, headers, body, Protocol::Chat).await
}

async fn responses(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    generate(state, headers, body, Protocol::Responses).await
}

async fn messages(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    generate(state, headers, body, Protocol::Messages).await
}

async fn generate(
    state: ApiState,
    headers: HeaderMap,
    body: Value,
    protocol: Protocol,
) -> Response {
    if let Err(error) = authorized(&state, &headers).await {
        return *error;
    }
    let Some(public_model_id) = body
        .get("model")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
    else {
        return api_error(StatusCode::BAD_REQUEST, "model is required");
    };
    let models = match models::list(&state.store, &state.plugins).await {
        Ok(models) => models,
        Err(error) => return api_error(StatusCode::CONFLICT, error),
    };
    let Some(model) = models
        .iter()
        .find(|model| model.public_id == public_model_id)
    else {
        return api_error(StatusCode::NOT_FOUND, "model not found");
    };
    if let Some(native) = &state.native {
        match state.store.model(&model.internal_id).await {
            Ok(Some(config)) if protocol.provider_type() == config.provider_type() => {
                return match native.forward(protocol, &headers, body, &config).await {
                    Ok(response) => response,
                    Err(error) => api_error(StatusCode::BAD_GATEWAY, error),
                };
            }
            Ok(_) => {}
            Err(error) => return api_error(StatusCode::INTERNAL_SERVER_ERROR, error),
        }
    }
    let parsed = match protocol::parse(protocol, &body) {
        Ok(parsed) => parsed,
        Err(error) => return api_error(StatusCode::BAD_REQUEST, error),
    };
    let id = format!("external-api:{}", uuid::Uuid::new_v4());
    let mut request = parsed.request;
    request.model.model_id = model.internal_id.clone();
    let invocation = ModelInvocation {
        call_id: id.clone(),
        run_id: id.clone(),
        conversation_id: id.clone(),
        provider_call_index: 0,
        request,
    };
    let cancellation = CancellationToken::new();
    let stream = state.provider.stream(invocation, cancellation.clone());
    if parsed.stream {
        output::streamed(protocol, stream, cancellation, id, parsed.public_model_id)
    } else {
        match output::complete(protocol, stream, &id, &parsed.public_model_id).await {
            Ok(response) => response.into_response(),
            Err(Error::Protocol(message)) => api_error(StatusCode::BAD_REQUEST, message),
            Err(error) => api_error(StatusCode::BAD_GATEWAY, error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn repairs_cursor_json_schema_wrappers_in_every_native_tool_shape() {
        let wrapped = json!({
            "jsonSchema": {
                "properties": {"path": {"type": "string"}},
                "required": ["path"]
            }
        });

        let mut messages = json!({ "tools": [
            {"name": "Read", "input_schema": wrapped.clone()},
            {"type": "web_search_20250305", "name": "web_search"}
        ]});
        normalize_tool_schemas(Protocol::Messages, &mut messages);
        assert_eq!(messages["tools"][0]["input_schema"]["type"], "object");
        assert_eq!(
            messages["tools"][0]["input_schema"]["properties"]["path"]["type"],
            "string"
        );
        assert!(messages["tools"][0]["input_schema"]
            .get("jsonSchema")
            .is_none());
        assert!(messages["tools"][1].get("input_schema").is_none());

        let mut chat = json!({ "tools": [{
            "type": "function",
            "function": {"name": "Read", "parameters": wrapped.clone()}
        }]});
        normalize_tool_schemas(Protocol::Chat, &mut chat);
        assert_eq!(chat["tools"][0]["function"]["parameters"]["type"], "object");
        assert!(chat["tools"][0]["function"]["parameters"]
            .get("jsonSchema")
            .is_none());

        let mut responses = json!({ "tools": [{
            "type": "function", "name": "Read", "parameters": wrapped
        }]});
        normalize_tool_schemas(Protocol::Responses, &mut responses);
        assert_eq!(responses["tools"][0]["parameters"]["type"], "object");
        assert!(responses["tools"][0]["parameters"]
            .get("jsonSchema")
            .is_none());
    }

    #[test]
    fn missing_tool_schema_becomes_a_valid_empty_object() {
        let mut body = json!({ "tools": [{"name": "NoArgs", "input_schema": null}] });
        normalize_tool_schemas(Protocol::Messages, &mut body);
        assert_eq!(
            body["tools"][0]["input_schema"],
            json!({"type": "object", "properties": {}})
        );
    }
}
