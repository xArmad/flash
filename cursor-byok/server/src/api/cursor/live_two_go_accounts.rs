//! §178 live end-to-end proof, run by hand against the real provider.
//!
//! It exercises the production path that failed: `PreEventRetryProvider`
//! wrapping the real `OpenAiChatProvider`, with the real OpenCode Go keys, a
//! real HTTP call, and the real store. Only the store is temporary, so the live
//! engine is untouched.
//!
//! Ignored by default so `cargo test` stays offline. Run with:
//!
//!   cargo test -p cursor-server --lib live_two_go_accounts -- --ignored --nocapture
//!
//! It prints which model row each attempt used, in order. A pass is:
//!   turn 1: [dry 402] then [second account answers]
//!   turn 2: [second account answers] with no attempt on the dry row at all.
//!
//! No key is printed: only the last four characters, read from the row.

#[cfg(test)]
mod live_two_go_accounts {
    use std::sync::{Arc, Mutex};

    use futures_util::StreamExt;
    use tokio_util::sync::CancellationToken;

    use crate::{
        api::cursor::inference::PreEventRetryProvider,
        config::ProviderKind,
        model::{ModelInvocation, ModelRequest, ModelSpec, PromptSpec},
        provider::{OpenAiChatProvider, Provider, ProviderStream},
        store::Store,
    };

    const LIVE_DB: &str = r"C:\Users\armad\.cursor-byok-v3\cursor-byok.db";

    /// The real keys, read straight from the live DB without touching it (the
    /// engine holds the write lock). The store the turn records into is a
    /// temporary one, so the live engine is untouched.
    async fn live_rows() -> (Store, crate::model::ModelConfig, crate::model::ModelConfig) {
        let raw = Store::connect(&format!("sqlite://{LIVE_DB}?mode=ro&immutable=1"))
            .await;
        let (dry, live) = match raw {
            Ok(store) => (
                store.model("2d8a5bfb585a2eb4").await.unwrap().expect("account 1 row"),
                store.model("b9211897b00b0c1a").await.unwrap().expect("account 2 row"),
            ),
            Err(_) => {
                // A read-only handle cannot migrate; read the two rows with a
                // plain sqlite query instead.
                let (dry, live) = read_rows_with_python();
                (dry, live)
            }
        };
        (retry_test_store_for_live().await, dry, live)
    }

    async fn retry_test_store_for_live() -> Store {
        let directory = tempfile::tempdir().expect("temp dir").keep();
        Store::connect(&format!("sqlite://{}", directory.join("live.db").display()))
            .await
            .expect("temp store")
    }

    fn read_rows_with_python() -> (crate::model::ModelConfig, crate::model::ModelConfig) {
        let script = r#"
import json, sqlite3
con = sqlite3.connect("file:C:/Users/armad/.cursor-byok-v3/cursor-byok.db?mode=ro&immutable=1", uri=True)
con.row_factory = sqlite3.Row
out = []
for h in ("2d8a5bfb585a2eb4", "b9211897b00b0c1a"):
    row = con.execute("select * from model_configs where model_hash=?", (h,)).fetchone()
    out.append(dict(row))
print(json.dumps(out))
"#;
        let result = std::process::Command::new("python")
            .args(["-c", script])
            .output()
            .expect("python");
        let text = String::from_utf8_lossy(&result.stdout);
        let rows: Vec<serde_json::Value> =
            serde_json::from_str(text.trim()).expect("model rows json");
        (
            model_from_json(&rows[0]),
            model_from_json(&rows[1]),
        )
    }

    fn model_from_json(row: &serde_json::Value) -> crate::model::ModelConfig {
        crate::model::ModelConfig {
            model_hash: row["model_hash"].as_str().unwrap_or_default().into(),
            sort_order: row["sort_order"].as_i64().unwrap_or(0),
            display_name: row["display_name"].as_str().unwrap_or_default().into(),
            group_name: row["group_name"].as_str().map(str::to_owned),
            hidden: row["hidden"].as_i64().unwrap_or(0) != 0,
            model_type: crate::model::ModelType::OpenAi,
            base_url: row["base_url"].as_str().unwrap_or_default().into(),
            use_full_url: row["use_full_url"].as_i64().unwrap_or(0) != 0,
            api_key: row["api_key"].as_str().unwrap_or_default().into(),
            tooltip_data: row["tooltip_data"].as_str().unwrap_or_default().into(),
            model_id: row["model_id"].as_str().unwrap_or_default().into(),
            reasoning_effort: row["reasoning_effort"].as_str().map(str::to_owned),
            openai_endpoint: row["openai_endpoint"].as_str().unwrap_or_default().into(),
            openai_extra_params_enabled: false,
            openai_extra_params: serde_json::json!({}),
            custom_headers_enabled: false,
            custom_headers: serde_json::json!({}),
            anthropic_extra_params_enabled: false,
            anthropic_extra_params: serde_json::json!({}),
            context_window_tokens: row["context_window_tokens"].as_u64(),
            max_completion_tokens: row["max_completion_tokens"].as_u64(),
            anthropic_max_tokens: None,
            anthropic_thinking_effort: None,
            thinking_budget_tokens: None,
            reasoning_levels_json: row["reasoning_levels_json"].as_str().map(str::to_owned),

            context_options_json: None,
            created_at_ms: row["created_at_ms"].as_i64().unwrap_or(0),
            updated_at_ms: row["updated_at_ms"].as_i64().unwrap_or(0),
        }
    }

    struct Recording {
        seen: Arc<Mutex<Vec<String>>>,
        inner: Arc<dyn Provider>,
    }

    impl Provider for Recording {
        fn stream(
            &self,
            invocation: ModelInvocation,
            cancellation: CancellationToken,
        ) -> ProviderStream {
            self.seen
                .lock()
                .unwrap()
                .push(invocation.request.model.model_id.clone());
            self.inner.stream(invocation, cancellation)
        }
    }

    fn row_provider(row: &crate::model::ModelConfig) -> OpenAiChatProvider {
        let request_url = row.request_url().unwrap();
        let mut headers = reqwest::header::HeaderMap::new();
        // The live router adds Go's session header; without it Go answers
        // 400 MissingSessionID before it ever looks at the account.
        crate::config::ensure_opencode_go_session_header(
            &mut headers,
            &request_url,
            "live-178",
        )
        .expect("session header");
        let config = crate::config::ProviderConfig {
            kind: ProviderKind::OpenAiChat,
            request_url,
            api_key: row.api_key.clone(),
            custom_headers: headers,
            max_output_tokens: row.max_output_tokens(),
            request_timeout: std::time::Duration::from_secs(60),
            allowed_body_fields: None,
            task_models: None,
        };
        OpenAiChatProvider::new(reqwest::Client::new(), config)
    }

    fn tiny_invocation(row_hash: &str) -> ModelInvocation {
        ModelInvocation {
            call_id: "live-178".into(),
            run_id: "live-178".into(),
            conversation_id: "live-178".into(),
            provider_call_index: 0,
            request: ModelRequest {
                prompt: PromptSpec {
                    instructions: "Reply with the single word: ok".into(),
                    tools: Vec::new(),
                },
                model: ModelSpec::new(row_hash),
                history: Vec::new(),
            },
        }
    }

    #[tokio::test]
    #[ignore = "hits the real OpenCode Go provider with the real keys"]
    async fn two_turns_over_the_real_rows() {
        let (store, dry, live) = live_rows().await;
        // The rows must exist in the temporary store too, or `fallback_for`
        // treats the configured target as a deleted row and does not hop.
        for row in [&dry, &live] {
            let input = crate::model::ModelConfigInput {
                sort_order: row.sort_order,
                display_name: row.display_name.clone(),
                group_name: row.group_name.clone(),
                hidden: true,
                model_type: row.model_type,
                base_url: row.base_url.clone(),
                use_full_url: row.use_full_url,
                api_key: row.api_key.clone(),
                tooltip_data: row.tooltip_data.clone(),
                model_id: row.model_id.clone(),
                reasoning_effort: row.reasoning_effort.clone(),
                openai_endpoint: row.openai_endpoint.clone(),
                openai_extra_params_enabled: false,
                openai_extra_params: serde_json::json!({}),
                custom_headers_enabled: false,
                custom_headers: serde_json::json!({}),
                anthropic_extra_params_enabled: false,
                anthropic_extra_params: serde_json::json!({}),
                context_window_tokens: row.context_window_tokens,
                max_completion_tokens: row.max_completion_tokens,
                anthropic_max_tokens: None,
                anthropic_thinking_effort: None,
                thinking_budget_tokens: None,
            };
            store.create_model(&input).await.expect("row copy");
        }
        println!(
            "account 1 row={} | account 2 row={}",
            dry.model_hash, live.model_hash
        );
        store
            .set_model_fallbacks(std::collections::BTreeMap::from([(
                dry.model_hash.clone(),
                live.model_hash.clone(),
            )]))
            .await
            .unwrap();
        // Start from a clean slate so turn 1 is the honest "nothing remembered".
        store
            .set_route_cooldowns(std::collections::BTreeMap::new())
            .await
            .unwrap();

        let seen = Arc::new(Mutex::new(Vec::new()));
        let inner: Arc<dyn Provider> = Arc::new(RowRoutingProvider {
            dry: row_provider(&dry),
            live: row_provider(&live),
            dry_hash: dry.model_hash.clone(),
            dry_model: dry.model_id.clone(),
            live_model: live.model_id.clone(),
        });
        let provider = PreEventRetryProvider::new(
            Arc::new(Recording {
                seen: seen.clone(),
                inner,
            }),
            store.clone(),
        );

        for turn in 1..=2 {
            seen.lock().unwrap().clear();
            let events = provider
                .stream(tiny_invocation(&dry.model_hash), CancellationToken::new())
                .collect::<Vec<_>>()
                .await;
            let used = seen.lock().unwrap().clone();
            let answered = events
                .iter()
                .any(|event| matches!(event, Ok(crate::provider::ModelEvent::Done(_))));
            println!("turn {turn}: rows used = {used:?}, answered = {answered}");
            if !answered {
                println!("  first error: {:?}", events.iter().find(|e| e.is_err()));
            }
            assert!(answered, "turn {turn} must be served by one of the accounts");
            if turn == 1 {
                assert_eq!(used.first().cloned(), Some(dry.model_hash.clone()));
            } else {
                assert_eq!(
                    used,
                    vec![live.model_hash.clone()],
                    "the second turn must start on the account that has room"
                );
            }
        }
        let table = store.route_cooldowns().await.unwrap();
        println!(
            "persisted cooldown table: {:?}",
            table.keys().collect::<Vec<_>>()
        );
        assert!(table.contains_key(&dry.model_hash));
    }

    /// Dispatches each model hash to that row's own real adapter, the way the
    /// live `ProviderRouter` does after it looks the row up.
    struct RowRoutingProvider {
        dry: OpenAiChatProvider,
        live: OpenAiChatProvider,
        dry_hash: String,
        dry_model: String,
        live_model: String,
    }

    impl Provider for RowRoutingProvider {
        fn stream(
            &self,
            mut invocation: ModelInvocation,
            cancellation: CancellationToken,
        ) -> ProviderStream {
            // The live `ProviderRouter` rewrites the selected hash to the row's
            // own `model_id` before the adapter sees it; mirror that here.
            if invocation.request.model.model_id == self.dry_hash {
                invocation.request.model.model_id = self.dry_model.clone();
                self.dry.stream(invocation, cancellation)
            } else {
                invocation.request.model.model_id = self.live_model.clone();
                self.live.stream(invocation, cancellation)
            }
        }
    }
}
