//! Publishes the configured model catalog to Cursor.
use axum::{
    body::{Body, Bytes},
    extract::{Extension, State},
    http::{header, HeaderValue, Request, Response, StatusCode},
};
use bytes::{BufMut, BytesMut};
use prost::Message;

use crate::{
    api::cursor::proxy::{self, CursorProxy},
    cursor::{protocol::proto::agent::v1 as agent, transport::TransportRegistry},
    model::{for_model, ModelConfig, UNKNOWN_CONTEXT},
    plugin::PluginModelDescriptor,
    Error, Result,
};

#[derive(Clone, PartialEq, Message)]
struct AvailableModelsAddition {
    #[prost(string, repeated, tag = "1")]
    model_names: Vec<String>,
    #[prost(message, repeated, tag = "2")]
    models: Vec<AvailableModel>,
}

#[derive(Clone, PartialEq, Message)]
struct AvailableModel {
    #[prost(string, tag = "1")]
    name: String,
    #[prost(bool, tag = "2")]
    default_on: bool,
    #[prost(bool, optional, tag = "5")]
    supports_agent: Option<bool>,
    #[prost(int32, optional, tag = "6")]
    degradation_status: Option<i32>,
    #[prost(message, optional, tag = "8")]
    tooltip_data: Option<TooltipData>,
    #[prost(bool, optional, tag = "9")]
    supports_thinking: Option<bool>,
    #[prost(bool, optional, tag = "10")]
    supports_images: Option<bool>,
    #[prost(bool, optional, tag = "14")]
    supports_max_mode: Option<bool>,
    #[prost(string, optional, tag = "17")]
    client_display_name: Option<String>,
    #[prost(string, optional, tag = "18")]
    server_model_name: Option<String>,
    #[prost(bool, optional, tag = "19")]
    supports_non_max_mode: Option<bool>,
    #[prost(message, optional, tag = "20")]
    tooltip_data_for_max_mode: Option<TooltipData>,
    #[prost(bool, optional, tag = "21")]
    is_recommended_for_background_composer: Option<bool>,
    #[prost(bool, optional, tag = "22")]
    supports_plan_mode: Option<bool>,
    #[prost(string, optional, tag = "24")]
    inputbox_short_model_name: Option<String>,
    #[prost(bool, optional, tag = "25")]
    supports_sandboxing: Option<bool>,
    #[prost(bool, optional, tag = "26")]
    supports_cmd_k: Option<bool>,
    #[prost(message, repeated, tag = "29")]
    parameter_definitions: Vec<ModelParameterDefinition>,
    #[prost(message, repeated, tag = "30")]
    variants: Vec<ModelVariant>,
    #[prost(string, repeated, tag = "36")]
    legacy_slugs: Vec<String>,
    #[prost(int32, optional, tag = "38")]
    named_model_section_index: Option<i32>,
    #[prost(string, optional, tag = "41")]
    vendor_name: Option<String>,
    #[prost(message, optional, tag = "42")]
    vendor: Option<AvailableModelVendor>,
    #[prost(message, repeated, tag = "48")]
    model_picker_badges: Vec<ModelPickerBadge>,
}

#[derive(Clone, PartialEq, Message)]
struct TooltipData {
    #[prost(string, optional, tag = "7")]
    markdown_content: Option<String>,
}

#[derive(Clone, PartialEq, Message)]
struct ModelParameterDefinition {
    #[prost(string, tag = "1")]
    id: String,
    #[prost(string, tag = "2")]
    name: String,
    #[prost(string, optional, tag = "3")]
    markdown_tooltip: Option<String>,
    #[prost(message, optional, tag = "4")]
    parameter_type: Option<ModelParameterType>,
    #[prost(bool, optional, tag = "5")]
    is_cycleable_by_hotkey: Option<bool>,
}

#[derive(Clone, PartialEq, Message)]
struct ModelParameterType {
    #[prost(message, optional, tag = "1")]
    boolean_parameter: Option<BooleanParameter>,
    #[prost(message, optional, tag = "2")]
    enum_parameter: Option<EnumParameter>,
}

#[derive(Clone, PartialEq, Message)]
struct BooleanParameter {
    #[prost(message, repeated, tag = "1")]
    values: Vec<BooleanParameterValue>,
}

#[derive(Clone, PartialEq, Message)]
struct BooleanParameterValue {
    #[prost(string, tag = "1")]
    value: String,
    #[prost(string, optional, tag = "2")]
    display_name: Option<String>,
    #[prost(bool, optional, tag = "3")]
    increases_model_cost: Option<bool>,
}

#[derive(Clone, PartialEq, Message)]
struct EnumParameter {
    #[prost(message, repeated, tag = "1")]
    values: Vec<EnumParameterValue>,
}

#[derive(Clone, PartialEq, Message)]
struct EnumParameterValue {
    #[prost(string, tag = "1")]
    value: String,
    #[prost(string, optional, tag = "2")]
    display_name: Option<String>,
}

#[derive(Clone, PartialEq, Message)]
struct ModelVariant {
    #[prost(message, repeated, tag = "1")]
    parameter_values: Vec<ModelParameterValue>,
    #[prost(string, tag = "2")]
    display_name: String,
    #[prost(bool, tag = "3")]
    is_max_mode: bool,
    #[prost(bool, optional, tag = "4")]
    is_default_max_config: Option<bool>,
    #[prost(bool, optional, tag = "5")]
    is_default_non_max_config: Option<bool>,
    #[prost(message, optional, tag = "6")]
    tooltip_data: Option<TooltipData>,
    #[prost(string, optional, tag = "8")]
    display_name_outside_picker: Option<String>,
    #[prost(string, optional, tag = "9")]
    variant_string_representation: Option<String>,
    #[prost(string, optional, tag = "11")]
    legacy_slug: Option<String>,
}

#[derive(Clone, PartialEq, Message)]
struct ModelParameterValue {
    #[prost(string, tag = "1")]
    id: String,
    #[prost(string, tag = "2")]
    value: String,
}

#[derive(Clone, PartialEq, Message)]
struct ModelPickerBadge {
    #[prost(string, tag = "1")]
    label: String,
    #[prost(int32, tag = "2")]
    variant: i32,
    #[prost(bool, tag = "3")]
    dismiss_on_selection: bool,
}

#[derive(Clone, PartialEq, Message)]
struct AvailableModelVendor {
    #[prost(int32, tag = "1")]
    id: i32,
    #[prost(string, tag = "2")]
    display_name: String,
}

#[derive(Clone, PartialEq, Message)]
struct UsableModelsAddition {
    #[prost(message, repeated, tag = "1")]
    models: Vec<agent::ModelDetails>,
}

#[derive(Clone, PartialEq, Message)]
struct DefaultModelResponse {
    #[prost(string, tag = "1")]
    model: String,
    #[prost(string, tag = "2")]
    thinking_model: String,
    #[prost(bool, tag = "3")]
    max_mode: bool,
    #[prost(string, tag = "4")]
    next_default_set_date: String,
}

#[derive(Clone, PartialEq, Message)]
struct DefaultModelNudgeDataResponse {
    #[prost(string, tag = "1")]
    nudge_date: String,
    #[prost(bool, tag = "2")]
    should_default_switch_on_new_chat: bool,
    #[prost(string, repeated, tag = "3")]
    models_with_no_default_switch: Vec<String>,
    #[prost(string, tag = "4")]
    conversion_model_override: String,
}

const CLI_LOCAL_MODEL_API_KEY: &str = "cursor-byok-local";


pub async fn available_models(
    State(registry): State<TransportRegistry>,
    Extension(proxy): Extension<CursorProxy>,
    request: Request<Body>,
) -> Result<Response<Body>> {
    let models = registry.store().visible_models().await?;
    let plugin_models = match registry.plugins() {
        Some(plugins) => plugins.configured_models().await,
        None => Vec::new(),
    };
    tracing::info!(
        model_count = models.len(),
        plugin_model_count = plugin_models.len(),
        "appending BYOK models to Cursor AvailableModels"
    );
    let mut available_models = models.iter().map(available_model).collect::<Vec<_>>();
    available_models.extend(plugin_models.iter().map(available_plugin_model));
    let local = AvailableModelsAddition {
        model_names: models
            .iter()
            .map(|model| model.model_hash.clone())
            .chain(plugin_models.iter().map(|model| model.id.clone()))
            .collect(),
        models: available_models,
    }
    .encode_to_vec();
    match proxy::forward_buffered(&proxy, request).await {
        Ok(upstream) => merge_response(upstream, local),
        Err(error) => {
            tracing::warn!(%error, "Cursor AvailableModels upstream unavailable; using local catalog");
            Ok(local_response(local))
        }
    }
}

pub async fn usable_models(
    State(registry): State<TransportRegistry>,
    Extension(proxy): Extension<CursorProxy>,
    request: Request<Body>,
) -> Result<Response<Body>> {
    let models = registry.store().visible_models().await?;
    let plugin_models = match registry.plugins() {
        Some(plugins) => plugins.configured_models().await,
        None => Vec::new(),
    };
    tracing::info!(
        model_count = models.len(),
        plugin_model_count = plugin_models.len(),
        "appending BYOK models to Cursor GetUsableModels"
    );
    let local = UsableModelsAddition {
        models: models
            .iter()
            .map(usable_model)
            .chain(plugin_models.iter().map(usable_plugin_model))
            .collect(),
    }
    .encode_to_vec();
    match proxy::forward_buffered(&proxy, request).await {
        Ok(upstream) => merge_response(upstream, local),
        Err(error) => {
            tracing::warn!(%error, "Cursor GetUsableModels upstream unavailable; using local catalog");
            Ok(local_response(local))
        }
    }
}

pub async fn default_model_for_cli(
    State(registry): State<TransportRegistry>,
) -> Result<Response<Body>> {
    let models = registry.store().visible_models().await?;
    let plugin_models = configured_plugin_models(&registry).await;
    Ok(local_response(
        agent::GetDefaultModelForCliResponse {
            model: default_model_details(&models, &plugin_models),
        }
        .encode_to_vec(),
    ))
}

pub async fn default_model(State(registry): State<TransportRegistry>) -> Result<Response<Body>> {
    let models = registry.store().visible_models().await?;
    let plugin_models = configured_plugin_models(&registry).await;
    Ok(local_response(
        default_model_response(&models, &plugin_models).encode_to_vec(),
    ))
}

pub async fn default_model_nudge(
    State(registry): State<TransportRegistry>,
) -> Result<Response<Body>> {
    let models = registry.store().visible_models().await?;
    let plugin_models = configured_plugin_models(&registry).await;
    Ok(local_response(
        default_model_nudge_response(&models, &plugin_models).encode_to_vec(),
    ))
}

async fn configured_plugin_models(registry: &TransportRegistry) -> Vec<PluginModelDescriptor> {
    match registry.plugins() {
        Some(plugins) => plugins.configured_models().await,
        None => Vec::new(),
    }
}

fn default_model_details(
    models: &[ModelConfig],
    plugin_models: &[PluginModelDescriptor],
) -> Option<agent::ModelDetails> {
    models
        .first()
        .map(usable_model)
        .or_else(|| plugin_models.first().map(usable_plugin_model))
}

fn default_model_id<'a>(
    models: &'a [ModelConfig],
    plugin_models: &'a [PluginModelDescriptor],
) -> &'a str {
    models
        .first()
        .map(|model| model.model_hash.as_str())
        .or_else(|| plugin_models.first().map(|model| model.id.as_str()))
        .unwrap_or_default()
}

fn default_model_response(
    models: &[ModelConfig],
    plugin_models: &[PluginModelDescriptor],
) -> DefaultModelResponse {
    let model = default_model_id(models, plugin_models).to_owned();
    DefaultModelResponse {
        thinking_model: model.clone(),
        model,
        max_mode: false,
        next_default_set_date: String::new(),
    }
}

fn default_model_nudge_response(
    models: &[ModelConfig],
    plugin_models: &[PluginModelDescriptor],
) -> DefaultModelNudgeDataResponse {
    DefaultModelNudgeDataResponse {
        nudge_date: "0".into(),
        should_default_switch_on_new_chat: false,
        models_with_no_default_switch: models
            .iter()
            .map(|model| model.model_hash.clone())
            .chain(plugin_models.iter().map(|model| model.id.clone()))
            .collect(),
        conversion_model_override: String::new(),
    }
}

fn merge_response(upstream: proxy::BufferedResponse, extra: Vec<u8>) -> Result<Response<Body>> {
    if !upstream.status.is_success() {
        tracing::warn!(status = %upstream.status, "Cursor model catalog upstream rejected request; using local catalog");
        return Ok(local_response(extra));
    }
    let (framed, payload) = unary_payload(&upstream.body)?;
    let body = if framed {
        let mut merged = BytesMut::with_capacity(5 + payload.len() + extra.len());
        merged.put_u8(0);
        merged.put_u32((payload.len() + extra.len()) as u32);
        merged.extend_from_slice(payload);
        merged.extend_from_slice(&extra);
        merged.freeze()
    } else {
        let mut merged = BytesMut::with_capacity(payload.len() + extra.len());
        merged.extend_from_slice(payload);
        merged.extend_from_slice(&extra);
        merged.freeze()
    };
    Ok(upstream.with_body(body))
}

fn local_response(body: Vec<u8>) -> Response<Body> {
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/proto"),
    );
    response
}

fn unary_payload(body: &Bytes) -> Result<(bool, &[u8])> {
    if body.len() < 5 {
        return Ok((false, body));
    }
    let flags = body[0];
    let length = u32::from_be_bytes([body[1], body[2], body[3], body[4]]) as usize;
    if length != body.len() - 5 {
        return Ok((false, body));
    }
    if flags != 0 {
        return Err(Error::Protocol(format!(
            "cannot merge compressed or terminal model catalog frame: flags={flags}"
        )));
    }
    Ok((true, &body[5..]))
}

fn available_model(model: &ModelConfig) -> AvailableModel {
    let tuning = for_model(model);
    let provider = provider_label(model);
    // Cursor 3.30 renders a provider badge, not a provider suffix. Strip a
    // stored suffix such as "Fable 5.2 — Claude" so the row does not repeat
    // the badge, then put the recorded snapshot in the row name.
    let catalog_name = model_row_name(&model.display_name, &provider, &model.tooltip_data);
    let tooltip = model_tooltip(model, &provider);
    // Context and Effort are exactly what the provider published for this row
    // (tuning.rs). A row with no published levels has no Effort menu; Fast is
    // never offered because no transport here sends a service tier.
    let thinking = !tuning.efforts.is_empty();
    let include_fast = false;
    let variants = model_variants(
        &model.model_hash,
        &catalog_name,
        &tooltip,
        &tuning.contexts,
        thinking,
        include_fast,
        &tuning.efforts,
        &tuning.default_context,
        &tuning.default_effort,
    );
    let legacy_slugs = variants
        .iter()
        .filter_map(|variant| variant.legacy_slug.clone())
        .collect();
    AvailableModel {
        name: model.model_hash.clone(),
        default_on: true,
        supports_agent: Some(true),
        degradation_status: Some(0),
        tooltip_data: Some(tooltip.clone()),
        supports_thinking: Some(thinking),
        supports_images: Some(true),
        supports_max_mode: Some(true),
        client_display_name: Some(catalog_name.clone()),
        server_model_name: Some(model.model_hash.clone()),
        supports_non_max_mode: Some(true),
        tooltip_data_for_max_mode: Some(tooltip),
        is_recommended_for_background_composer: Some(false),
        supports_plan_mode: Some(true),
        inputbox_short_model_name: Some(catalog_name),
        supports_sandboxing: Some(true),
        // Owner 2026-10-22: Cmd-K is local via cmdk.rs → same BYOK/Pi provider.
        supports_cmd_k: Some(true),
        parameter_definitions: model_parameters(
            &tuning.contexts,
            thinking,
            include_fast,
            &tuning.efforts,
            &tuning.effort_tooltip,
            &tuning.context_tooltip,
        ),
        variants,
        legacy_slugs,
        named_model_section_index: Some(1),
        vendor_name: Some("cursor".into()),
        vendor: Some(AvailableModelVendor {
            id: 6,
            display_name: "Cursor".into(),
        }),
        model_picker_badges: vec![ModelPickerBadge {
            label: provider,
            variant: 1,
            dismiss_on_selection: false,
        }],
    }
}

/// Rows already carry a provider badge; drop a provider suffix stored in the
/// display name so Cursor does not render the provider twice.
fn cleaned_display_name(display_name: &str, provider: &str) -> String {
    let name = display_name.trim();
    for separator in [" — ", " – ", " - ", " · "] {
        let suffix = format!("{separator}{provider}");
        if let Some(prefix) = name.strip_suffix(&suffix) {
            let prefix = prefix.trim();
            if !prefix.is_empty() {
                return prefix.to_owned();
            }
        }
    }
    name.to_owned()
}

/// The row name Cursor shows beside the provider badge: the stored name with
/// any redundant provider suffix removed, plus the snapshot recorded in the
/// note when the model id is a floating alias.
fn model_row_name(display_name: &str, provider: &str, note: &str) -> String {
    let row_name = cleaned_display_name(display_name, provider);
    match recorded_snapshot(note) {
        Some(tag) if !row_name.contains(&tag) => format!("{row_name} {tag}"),
        _ => row_name,
    }
}

fn provider_label(model: &ModelConfig) -> String {
    model
        .group_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| provider_host(&model.base_url))
}

/// 徽章回退标签:base_url 的主机名。入库时已校验为带主机的 HTTP(S) URL,
/// 解析失败仅是理论分支,此时原样返回 base_url。
fn provider_host(base_url: &str) -> String {
    reqwest::Url::parse(base_url.trim())
        .ok()
        .and_then(|url| url.host_str().map(str::to_lowercase))
        .unwrap_or_else(|| base_url.trim().into())
}

/// A snapshot tag is the version/date suffix of the upstream model id. A
/// provider alias with no suffix is deliberately reported as unpinned: it can
/// move to a newer build without the local row changing.
fn snapshot_from_model_id(model_id: &str) -> Option<String> {
    let value = model_id.trim();
    if value.len() >= 10 {
        let Some(tail) = value.get(value.len() - 10..) else {
            return None;
        };
        let bytes = tail.as_bytes();
        if bytes[4] == b'-'
            && bytes[7] == b'-'
            && bytes
                .iter()
                .enumerate()
                .all(|(index, byte)| index == 4 || index == 7 || byte.is_ascii_digit())
        {
            return Some(tail.to_owned());
        }
    }
    let token = value.rsplit(['-', '_', '@', '/']).next().unwrap_or(value);
    if token.len() < 4 || !token.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    if token.len() == 8 {
        Some(format!("{}-{}-{}", &token[..4], &token[4..6], &token[6..]))
    } else {
        Some(token.to_owned())
    }
}

/// A free-form note may record the build a floating alias currently serves.
/// Only a full ISO date is trusted; the note feeds both tooltip and row name.
fn date_from_text(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    for window in bytes.windows(10) {
        if window[4] == b'-'
            && window[7] == b'-'
            && window
                .iter()
                .enumerate()
                .all(|(index, byte)| index == 4 || index == 7 || byte.is_ascii_digit())
        {
            return Some(String::from_utf8_lossy(window).into_owned());
        }
    }
    None
}

/// Returns the snapshot line shown in the tooltip.
fn snapshot_details(model_id: &str, note: &str) -> String {
    let id_tag = snapshot_from_model_id(model_id);
    let note_tag = date_from_text(note);
    match (&id_tag, &note_tag) {
        (Some(tag), _) => format!("`{tag}` (from the upstream model id)"),
        (None, Some(date)) => match recorded_snapshot(note) {
            Some(tag) if tag != *date => format!(
                "`{tag}` (recorded in the note as {date}; the model id is a floating alias)"
            ),
            _ => format!("`{date}` (recorded in the note; the model id is a floating alias)"),
        },
        (None, None) => {
            "not pinned — this is a provider alias and may move to a newer build".to_owned()
        }
    }
}

/// The snapshot label written in free-form notes, e.g. "1017 (2026-10-17)".
/// Prefer the short build tag when the note records one; otherwise use the date.
fn recorded_snapshot(note: &str) -> Option<String> {
    let date = date_from_text(note)?;
    let before = note.split(&date).next().unwrap_or_default();
    if let Some(token) = before
        .rsplit(|character: char| !character.is_ascii_digit())
        .find(|token| token.len() == 4)
    {
        Some(token.to_owned())
    } else {
        Some(date)
    }
}

fn model_tooltip(model: &ModelConfig, provider: &str) -> TooltipData {
    let snapshot = snapshot_details(&model.model_id, &model.tooltip_data);
    let mut markdown = format!(
        "- **Provider:** {provider}\n- **Upstream model:** `{}`\n- **Snapshot:** {snapshot}\n- **Endpoint:** `{}`",
        model.model_id, model.base_url
    );
    if !model.tooltip_data.trim().is_empty() {
        markdown.push_str("\n\n");
        markdown.push_str(model.tooltip_data.trim());
    }
    TooltipData {
        markdown_content: Some(markdown),
    }
}

fn model_parameters(
    contexts: &[(String, String)],
    thinking: bool,
    include_fast: bool,
    efforts: &[(&str, &str)],
    effort_tooltip: &str,
    context_tooltip: &str,
) -> Vec<ModelParameterDefinition> {
    let mut parameters = vec![ModelParameterDefinition {
        id: "context".into(),
        name: "Context".into(),
        markdown_tooltip: Some(context_tooltip.into()),
        parameter_type: Some(ModelParameterType {
            boolean_parameter: None,
            enum_parameter: Some(EnumParameter {
                values: contexts
                    .iter()
                    .map(|(value, display_name)| EnumParameterValue {
                        value: value.clone(),
                        display_name: Some(display_name.clone()),
                    })
                    .collect(),
            }),
        }),
        is_cycleable_by_hotkey: Some(false),
    }];
    if thinking {
        parameters.push(ModelParameterDefinition {
            id: "reasoning".into(),
            name: "Effort".into(),
            markdown_tooltip: Some(effort_tooltip.into()),
            parameter_type: Some(ModelParameterType {
                boolean_parameter: None,
                enum_parameter: Some(EnumParameter {
                    values: efforts
                        .iter()
                        .copied()
                        .map(|(value, display_name)| EnumParameterValue {
                            value: value.into(),
                            display_name: Some(display_name.into()),
                        })
                        .collect(),
                }),
            }),
            is_cycleable_by_hotkey: Some(true),
        });
    }
    // Fast intentionally omitted when include_fast is false (Pi→Go ignores it).
    if include_fast {
        parameters.push(ModelParameterDefinition {
            id: "fast".into(),
            name: "Fast".into(),
            markdown_tooltip: Some("Significantly faster but consumes more usage".into()),
            parameter_type: Some(ModelParameterType {
                boolean_parameter: Some(BooleanParameter {
                    values: vec![
                        BooleanParameterValue {
                            value: "false".into(),
                            display_name: None,
                            increases_model_cost: None,
                        },
                        BooleanParameterValue {
                            value: "true".into(),
                            display_name: Some("Fast".into()),
                            increases_model_cost: Some(true),
                        },
                    ],
                }),
                enum_parameter: None,
            }),
            is_cycleable_by_hotkey: Some(false),
        });
    }
    parameters
}

fn model_variants(
    name: &str,
    display_name: &str,
    tooltip: &TooltipData,
    contexts: &[(String, String)],
    thinking: bool,
    include_fast: bool,
    effort_choices: &[(&str, &str)],
    default_context: &str,
    default_effort: &str,
) -> Vec<ModelVariant> {
    // Non-thinking local BYOK: Context only (no Effort, no Fast).
    let efforts: Vec<Option<(&str, &str)>> = if thinking {
        effort_choices.iter().copied().map(Some).collect()
    } else {
        vec![None]
    };
    let fast_opts: &[bool] = if include_fast {
        &[false, true]
    } else {
        &[false]
    };
    let mut variants = Vec::with_capacity(contexts.len() * efforts.len() * fast_opts.len());
    for (context, context_name) in contexts {
        for effort in &efforts {
            for &fast in fast_opts {
                variants.push(model_variant(
                    name,
                    display_name,
                    tooltip,
                    context,
                    context_name,
                    *effort,
                    fast,
                    include_fast,
                    default_context,
                    default_effort,
                ));
            }
        }
    }
    variants
}

fn model_variant(
    name: &str,
    display_name: &str,
    tooltip: &TooltipData,
    context: &str,
    context_name: &str,
    effort: Option<(&str, &str)>,
    fast: bool,
    include_fast: bool,
    default_context: &str,
    default_effort: &str,
) -> ModelVariant {
    let mut suffix = Vec::with_capacity(3);
    if context != default_context {
        suffix.push(context_name);
    }
    if let Some((_, effort_name)) = effort {
        suffix.push(effort_name);
    }
    if fast {
        suffix.push("Fast");
    }
    let suffix = suffix.join(" ");
    let display_name = if suffix.is_empty() {
        display_name.to_owned()
    } else {
        format!(
            "{display_name} <span style=\"color: var(--cursor-text-tertiary);\">{suffix}</span>"
        )
    };
    // Best defaults for Go Flash: 1M, Effort Off (none), Fast off.
    let is_default = context == default_context
        && !fast
        && effort.is_none_or(|(effort, _)| effort == default_effort);
    let mut parameter_values = vec![ModelParameterValue {
        id: "context".into(),
        value: context.into(),
    }];
    if let Some((effort, _)) = effort {
        parameter_values.push(ModelParameterValue {
            id: "reasoning".into(),
            value: effort.into(),
        });
    }
    if include_fast {
        parameter_values.push(ModelParameterValue {
            id: "fast".into(),
            value: fast.to_string(),
        });
    }
    ModelVariant {
        parameter_values,
        display_name: display_name.clone(),
        is_max_mode: false,
        is_default_max_config: is_default.then_some(true),
        is_default_non_max_config: is_default.then_some(true),
        tooltip_data: Some(tooltip.clone()),
        display_name_outside_picker: Some(display_name),
        variant_string_representation: Some(match (effort, include_fast) {
            (Some((effort, _)), true) => {
                format!("{name}[context={context},reasoning={effort},fast={fast}]")
            }
            (Some((effort, _)), false) => {
                format!("{name}[context={context},reasoning={effort}]")
            }
            (None, true) => format!("{name}[context={context},fast={fast}]"),
            (None, false) => format!("{name}[context={context}]"),
        }),
        legacy_slug: Some(format!(
            "{name}-{context}{}{}",
            effort
                .map(|(effort, _)| format!("-{effort}"))
                .unwrap_or_default(),
            if fast { "-fast" } else { "" }
        )),
    }
}

fn plugin_provider_label(model: &PluginModelDescriptor) -> String {
    if !model.plugin_name.trim().is_empty() {
        model.plugin_name.trim().to_owned()
    } else if !model.provider_type.trim().is_empty() {
        model.provider_type.trim().to_owned()
    } else {
        "Plugin".into()
    }
}

fn plugin_tooltip(model: &PluginModelDescriptor, provider: &str) -> TooltipData {
    let description = model.description.as_deref().unwrap_or_default();
    let snapshot = snapshot_details(&model.model_id, description);
    let mut markdown = format!(
        "- **Provider:** {provider}\n- **Upstream model:** `{}`\n- **Snapshot:** {snapshot}",
        model.model_id
    );
    if let Some(description) = model.description.as_deref().map(str::trim) {
        if !description.is_empty() {
            markdown.push_str("\n\n");
            markdown.push_str(description);
        }
    }
    TooltipData {
        markdown_content: Some(markdown),
    }
}

fn available_plugin_model(model: &PluginModelDescriptor) -> AvailableModel {
    let provider = plugin_provider_label(model);
    let description = model.description.as_deref().unwrap_or_default();
    let catalog_name = model_row_name(&model.display_name, &provider, description);
    let tooltip = plugin_tooltip(model, &provider);
    // A plugin descriptor publishes no reasoning levels and no window, so the
    // card offers neither: one "Provider limit" context and no Effort menu.
    let contexts = vec![(UNKNOWN_CONTEXT.to_owned(), "Provider limit".to_owned())];
    let variants = model_variants(
        &model.id,
        &catalog_name,
        &tooltip,
        &contexts,
        false,
        false,
        &[],
        UNKNOWN_CONTEXT,
        "",
    );
    let legacy_slugs = variants
        .iter()
        .filter_map(|variant| variant.legacy_slug.clone())
        .collect();
    AvailableModel {
        name: model.id.clone(),
        default_on: true,
        supports_agent: Some(true),
        degradation_status: Some(0),
        tooltip_data: Some(tooltip.clone()),
        supports_thinking: Some(false),
        supports_images: Some(model.images),
        supports_max_mode: Some(false),
        client_display_name: Some(catalog_name.clone()),
        server_model_name: Some(model.id.clone()),
        supports_non_max_mode: Some(true),
        tooltip_data_for_max_mode: Some(tooltip.clone()),
        is_recommended_for_background_composer: Some(false),
        supports_plan_mode: Some(true),
        inputbox_short_model_name: Some(catalog_name),
        supports_sandboxing: Some(true),
        supports_cmd_k: Some(true),
        parameter_definitions: model_parameters(
            &contexts,
            false,
            false,
            &[],
            "",
            "The plugin publishes no window, so none is claimed. History is kept to the engine's conservative budget.",
        ),
        variants,
        legacy_slugs,
        named_model_section_index: Some(1),
        vendor_name: Some(model.provider_type.clone()),
        vendor: Some(AvailableModelVendor {
            id: 6,
            display_name: model.provider_type.clone(),
        }),
        model_picker_badges: vec![ModelPickerBadge {
            label: provider,
            variant: 1,
            dismiss_on_selection: false,
        }],
    }
}

fn cli_local_model_credentials() -> agent::model_details::Credentials {
    agent::model_details::Credentials::ApiKeyCredentials(agent::ApiKeyCredentials {
        api_key: CLI_LOCAL_MODEL_API_KEY.into(),
        base_url: None,
    })
}

fn usable_plugin_model(model: &PluginModelDescriptor) -> agent::ModelDetails {
    let provider = plugin_provider_label(model);
    let description = model.description.as_deref().unwrap_or_default();
    let catalog_name = model_row_name(&model.display_name, &provider, description);
    agent::ModelDetails {
        model_id: model.id.clone(),
        display_model_id: model.id.clone(),
        display_name: catalog_name.clone(),
        display_name_short: catalog_name,
        thinking_details: Some(agent::ThinkingDetails::default()),
        credentials: Some(cli_local_model_credentials()),
        ..Default::default()
    }
}

fn usable_model(model: &ModelConfig) -> agent::ModelDetails {
    let provider = provider_label(model);
    let catalog_name = model_row_name(&model.display_name, &provider, &model.tooltip_data);
    agent::ModelDetails {
        model_id: model.model_hash.clone(),
        display_model_id: model.model_hash.clone(),
        display_name: catalog_name.clone(),
        display_name_short: catalog_name,
        thinking_details: Some(agent::ThinkingDetails::default()),
        credentials: Some(cli_local_model_credentials()),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ModelType, OPENAI_CHAT_ENDPOINT};

    fn model() -> ModelConfig {
        ModelConfig {
            model_hash: "local-model-hash".into(),
            sort_order: 0,
            display_name: "Local Model".into(),
            group_name: None,
            hidden: false,
            model_type: ModelType::OpenAi,
            base_url: "https://provider.example/v1/chat/completions".into(),
            use_full_url: true,
            api_key: "provider-secret".into(),
            tooltip_data: "Local Model".into(),
            model_id: "upstream-model".into(),
            reasoning_effort: None,
            openai_endpoint: OPENAI_CHAT_ENDPOINT.into(),
            openai_extra_params_enabled: false,
            openai_extra_params: serde_json::json!({}),
            custom_headers_enabled: false,
            custom_headers: serde_json::json!({}),
            anthropic_extra_params_enabled: false,
            anthropic_extra_params: serde_json::json!({}),
            context_window_tokens: None,
            max_completion_tokens: None,
            anthropic_max_tokens: None,
            anthropic_thinking_effort: None,
            thinking_budget_tokens: None,
            reasoning_levels_json: None,

            context_options_json: None,
            created_at_ms: 0,
            updated_at_ms: 0,
        }
    }

    #[test]
    fn cli_model_details_use_local_routing_credentials() {
        let details = usable_model(&model());
        assert_eq!(details.model_id, "local-model-hash");
        assert_eq!(details.display_name, "Local Model");
        assert_eq!(details.display_name_short, "Local Model");
        let agent::model_details::Credentials::ApiKeyCredentials(credentials) =
            details.credentials.expect("API credentials")
        else {
            panic!("expected API key credentials");
        };
        assert_eq!(credentials.api_key, CLI_LOCAL_MODEL_API_KEY);
        assert_eq!(credentials.base_url, None);
        assert_ne!(credentials.api_key, "provider-secret");
    }

    fn reasoning_values(model: &AvailableModel) -> Vec<String> {
        model
            .parameter_definitions
            .iter()
            .find(|parameter| parameter.id == "reasoning")
            .and_then(|parameter| parameter.parameter_type.as_ref())
            .and_then(|kind| kind.enum_parameter.as_ref())
            .map(|parameter| {
                parameter
                    .values
                    .iter()
                    .map(|value| value.value.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn context_values(model: &AvailableModel) -> Vec<String> {
        model
            .parameter_definitions
            .iter()
            .find(|parameter| parameter.id == "context")
            .and_then(|parameter| parameter.parameter_type.as_ref())
            .and_then(|kind| kind.enum_parameter.as_ref())
            .map(|parameter| {
                parameter
                    .values
                    .iter()
                    .map(|value| value.value.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    #[test]
    fn subq_picker_offers_exactly_the_levels_and_window_its_card_publishes() {
        // OpenCode's /models card for subq-savant-1.4-free (2026-12-08):
        // reasoning low|high|max with high as its default, and a 4,194,304
        // token context with a 4,194,304 token output limit. The picker must
        // not offer Off (the provider refuses it) and must not invent a context
        // menu the model cannot honour.
        let mut subq = model();
        subq.model_hash = "50c3a7ec6f19bdaa".into();
        subq.model_id = "subq-savant-1.4-free".into();
        subq.display_name = "SubQ Savant 1.4 Free".into();
        subq.base_url = "https://opencode.ai/inference/go/openai/v1".into();
        subq.context_window_tokens = Some(4_194_304);
        subq.reasoning_levels_json =
            Some(r#"{"levels":["low","high","max"],"default":"high"}"#.into());
        let card = available_model(&subq);
        assert_eq!(reasoning_values(&card), ["low", "high", "max"]);
        assert_eq!(context_values(&card), ["4194304"]);
        let default = card
            .variants
            .iter()
            .find(|variant| variant.is_default_non_max_config == Some(true))
            .expect("subq default");
        let reasoning = |variant: &ModelVariant| {
            variant
                .parameter_values
                .iter()
                .find(|value| value.id == "reasoning")
                .map(|value| value.value.clone())
        };
        assert_eq!(reasoning(default).as_deref(), Some("high"));
        // The Task menu publishes this same string (TaskModel::slug), and the
        // Task card resolves the child's model back through it.
        let high = card
            .variants
            .iter()
            .find(|variant| reasoning(variant).as_deref() == Some("high"))
            .expect("subq high variant");
        assert_eq!(
            high.legacy_slug.as_deref(),
            Some("50c3a7ec6f19bdaa-4194304-high")
        );
    }

    /// A row that carries its own Context options (the local Qwen4 row:
    /// "dynamic" first, then real fixed caps) shows exactly those values in the
    /// Context menu, keeps the first as its default, and each context gets its
    /// own variants beside the published efforts.
    #[test]
    fn a_rows_own_context_options_become_the_context_menu_and_the_default_variant() {
        let mut row = model();
        row.model_hash = "q4q4q4q4q4q4q4q4".into();
        row.model_id = "qwen4-35b-a3b-uncensored".into();
        row.display_name = "Qwen4 35B A3B Uncensored".into();
        row.base_url = "http://127.0.0.1:8081/v1".into();
        row.context_window_tokens = Some(1_048_576);
        row.context_options_json = Some(
            serde_json::json!([
                {"value": "dynamic", "label": "Dynamic"},
                {"value": "1048576", "label": "1M"},
                {"value": "131072", "label": "128K"}
            ])
            .to_string(),
        );
        row.reasoning_levels_json = Some(
            r#"{"levels":["xhigh","high","low","none"],"default":"xhigh"}"#.into(),
        );
        let card = available_model(&row);
        assert_eq!(context_values(&card), ["dynamic", "1048576", "131072"]);
        let context_labels = |card: &AvailableModel| {
            card.parameter_definitions
                .iter()
                .find(|parameter| parameter.id == "context")
                .and_then(|parameter| parameter.parameter_type.as_ref())
                .and_then(|kind| kind.enum_parameter.as_ref())
                .map(|parameter| {
                    parameter
                        .values
                        .iter()
                        .map(|value| value.display_name.clone().unwrap_or_default())
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
        };
        assert_eq!(context_labels(&card), ["Dynamic", "1M", "128K"]);
        assert_eq!(reasoning_values(&card), ["xhigh", "high", "low", "none"]);
        let context_of = |variant: &ModelVariant| {
            variant
                .parameter_values
                .iter()
                .find(|value| value.id == "context")
                .map(|value| value.value.clone())
        };
        let default = card
            .variants
            .iter()
            .find(|variant| variant.is_default_non_max_config == Some(true))
            .expect("qwen4 default");
        assert_eq!(context_of(default).as_deref(), Some("dynamic"));
        assert_eq!(
            default.legacy_slug.as_deref(),
            Some("q4q4q4q4q4q4q4q4-dynamic-xhigh")
        );
        // every context gets a variant for every published effort
        assert!(card.variants.iter().any(|variant| context_of(variant).as_deref() == Some("131072")));
        assert_eq!(card.variants.len(), 3 * 4);
    }

    /// A row that names its default context can list its menu ascending and
    /// still open on its largest window (the Muse-Glimmer row: 16K, 32K, 64K,
    /// 128K with 128K the default). The Context enum keeps the stored order;
    /// the default variant is the named default, not the first entry.
    #[test]
    fn a_rows_named_context_default_stays_the_default_in_an_ascending_menu() {
        let mut row = model();
        row.model_hash = "msmsmsmsmsmsmsms".into();
        row.model_id = "museglimmer-30b-uncensored".into();
        row.display_name = "Muse-Glimmer 1.5 30B Uncensored".into();
        row.base_url = "http://127.0.0.1:8082/v1".into();
        row.context_window_tokens = Some(131_072);
        row.context_options_json = Some(
            serde_json::json!({
                "default": "131072",
                "options": [
                    {"value": "16384", "label": "16K"},
                    {"value": "32768", "label": "32K"},
                    {"value": "65536", "label": "64K"},
                    {"value": "131072", "label": "128K"}
                ]
            })
            .to_string(),
        );
        row.reasoning_levels_json = Some(
            r#"{"levels":["none","low","medium","high","xhigh"],"default":"xhigh"}"#.into(),
        );
        let card = available_model(&row);
        assert_eq!(context_values(&card), ["16384", "32768", "65536", "131072"]);
        assert_eq!(reasoning_values(&card), ["none", "low", "medium", "high", "xhigh"]);
        let default = card
            .variants
            .iter()
            .find(|variant| variant.is_default_non_max_config == Some(true))
            .expect("muse default");
        let context_of = default
            .parameter_values
            .iter()
            .find(|value| value.id == "context")
            .map(|value| value.value.clone());
        assert_eq!(context_of.as_deref(), Some("131072"));
        assert_eq!(default.legacy_slug.as_deref(), Some("msmsmsmsmsmsmsms-131072-xhigh"));
        assert_eq!(card.variants.len(), 4 * 5);
    }

    #[test]
    fn claude_catalog_uses_sonnet_efforts_and_flash_stays_off() {
        let mut flash = model();
        flash.reasoning_levels_json = crate::model::published::opencode_flash();
        let flash = available_model(&flash);
        let flash_efforts = reasoning_values(&flash);
        assert_eq!(flash_efforts, ["off", "low", "high", "max"]);
        let flash_default = flash
            .variants
            .iter()
            .find(|variant| variant.is_default_non_max_config == Some(true))
            .expect("flash default");
        let flash_reasoning = flash_default
            .parameter_values
            .iter()
            .find(|value| value.id == "reasoning")
            .expect("flash reasoning");
        assert_eq!(flash_reasoning.value, "off");

        let mut claude = model();
        claude.model_id = "claude-sonnet-5-5".into();
        claude.reasoning_levels_json = crate::model::published::claude();
        let card = available_model(&claude);
        assert_eq!(
            reasoning_values(&card),
            ["low", "medium", "high", "xhigh", "max"]
        );
        let default = card
            .variants
            .iter()
            .find(|variant| variant.is_default_non_max_config == Some(true))
            .expect("claude default");
        let reasoning = default
            .parameter_values
            .iter()
            .find(|value| value.id == "reasoning")
            .expect("claude reasoning");
        assert_eq!(reasoning.value, "medium");
    }

    #[test]
    fn catalog_names_the_provider_in_names_and_tooltips() {
        let mut flash = model();
        flash.display_name = "DeepSeek V4.1 Flash".into();
        flash.group_name = Some("OpenCode".into());
        flash.model_id = "deepseek-v4.1-flash".into();
        flash.base_url = "https://opencode.ai/inference/go/openai/v1".into();
        flash.tooltip_data = "DeepSeek V4.1 Flash 1017 (2026-10-17) · thinking off".into();

        let card = available_model(&flash);
        assert_eq!(
            card.client_display_name.as_deref(),
            Some("DeepSeek V4.1 Flash 1017")
        );
        assert_eq!(
            card.inputbox_short_model_name.as_deref(),
            Some("DeepSeek V4.1 Flash 1017")
        );
        let details = usable_model(&flash);
        assert_eq!(details.display_name, "DeepSeek V4.1 Flash 1017");
        assert_eq!(details.display_name_short, "DeepSeek V4.1 Flash 1017");
        assert_eq!(
            card.model_picker_badges
                .first()
                .map(|badge| badge.label.as_str()),
            Some("OpenCode")
        );
        let tooltip = card
            .tooltip_data
            .and_then(|data| data.markdown_content)
            .expect("tooltip markdown");
        assert!(tooltip.contains("**Provider:** OpenCode"), "{tooltip}");
        assert!(tooltip.contains("`deepseek-v4.1-flash`"), "{tooltip}");
        assert!(tooltip.contains("recorded in the note"), "{tooltip}");
        assert!(tooltip.contains("1017"), "{tooltip}");
        assert!(tooltip.contains("2026-10-17"), "{tooltip}");
        assert!(tooltip.contains("thinking off"), "{tooltip}");
        assert!(
            card.variants
                .iter()
                .all(|variant| variant.display_name.contains("1017")),
            "every picker variant must carry the snapshot"
        );
    }

    #[test]
    fn row_names_drop_a_redundant_provider_suffix() {
        let mut claude = model();
        claude.display_name = "Fable 5.2 — Claude".into();
        claude.group_name = Some("Claude".into());
        claude.model_id = "claude-sonnet-5-2".into();
        let card = available_model(&claude);
        assert_eq!(card.client_display_name.as_deref(), Some("Fable 5.2"));
        assert_eq!(card.inputbox_short_model_name.as_deref(), Some("Fable 5.2"));
        assert_eq!(
            card.model_picker_badges
                .first()
                .map(|badge| badge.label.as_str()),
            Some("Claude")
        );
        let details = usable_model(&claude);
        assert_eq!(details.display_name, "Fable 5.2");
        assert_eq!(details.display_name_short, "Fable 5.2");
    }

    #[test]
    fn catalog_extracts_snapshot_tags_from_model_ids() {
        assert_eq!(
            snapshot_from_model_id("deepseek-v41-flash-1017").as_deref(),
            Some("1017")
        );
        assert_eq!(
            snapshot_from_model_id("claude-haiku-4-5-20251001").as_deref(),
            Some("2025-10-01")
        );
        assert_eq!(
            snapshot_from_model_id("model@2026-10-17").as_deref(),
            Some("2026-10-17")
        );
        assert_eq!(snapshot_from_model_id("deepseek-v4.1-flash"), None);
        assert_eq!(snapshot_from_model_id("gpt-4"), None);
        assert_eq!(
            date_from_text("current build 2026-10-17, thinking off").as_deref(),
            Some("2026-10-17")
        );
        assert_eq!(date_from_text("no date here"), None);
        assert_eq!(
            recorded_snapshot("DeepSeek V4.1 Flash 1017 (2026-10-17)").as_deref(),
            Some("1017")
        );
        assert_eq!(
            recorded_snapshot("current build 2026-10-17").as_deref(),
            Some("2026-10-17")
        );
    }

    #[test]
    fn plugin_models_name_the_plugin_as_the_provider() {
        let card = available_plugin_model(&PluginModelDescriptor {
            id: "plugin:test/provider/model".into(),
            plugin_id: "plugin:test".into(),
            plugin_name: "Test Plugin".into(),
            provider_id: "provider".into(),
            model_id: "model-2026-10-17".into(),
            display_name: "Plugin Model".into(),
            description: Some("Plugin description".into()),
            icon: String::new(),
            provider_type: "test".into(),
            max_output_tokens: None,
            images: false,
            enabled: true,
        });
        assert_eq!(card.client_display_name.as_deref(), Some("Plugin Model"));
        assert_eq!(
            card.model_picker_badges
                .first()
                .map(|badge| badge.label.as_str()),
            Some("Test Plugin")
        );
        let tooltip = card
            .tooltip_data
            .and_then(|data| data.markdown_content)
            .expect("tooltip markdown");
        assert!(tooltip.contains("**Snapshot:** `2026-10-17`"), "{tooltip}");
        assert!(tooltip.contains("Plugin description"), "{tooltip}");
    }

    #[test]
    fn cli_plugin_model_details_use_local_routing_credentials() {
        let details = usable_plugin_model(&PluginModelDescriptor {
            id: "plugin:test/provider/model".into(),
            plugin_id: "plugin:test".into(),
            plugin_name: "Test Plugin".into(),
            provider_id: "provider".into(),
            model_id: "model".into(),
            display_name: "Plugin Model".into(),
            description: None,
            icon: String::new(),
            provider_type: "test".into(),
            max_output_tokens: None,
            images: false,
            enabled: true,
        });
        assert_eq!(details.model_id, "plugin:test/provider/model");
        let agent::model_details::Credentials::ApiKeyCredentials(credentials) =
            details.credentials.expect("API credentials")
        else {
            panic!("expected API key credentials");
        };
        assert_eq!(credentials.api_key, CLI_LOCAL_MODEL_API_KEY);
        assert_eq!(credentials.base_url, None);
    }

    #[test]
    fn cli_default_responses_use_the_local_model_hash() {
        let models = vec![model()];
        let details = default_model_details(&models, &[]).expect("default model");
        assert_eq!(details.model_id, "local-model-hash");

        let response = default_model_response(&models, &[]);
        assert_eq!(response.model, "local-model-hash");
        assert_eq!(response.thinking_model, "local-model-hash");

        let nudge = default_model_nudge_response(&models, &[]);
        assert_eq!(
            nudge.models_with_no_default_switch,
            vec!["local-model-hash"]
        );
    }
}
