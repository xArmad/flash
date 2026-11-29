//! Local stubs for Background Composer list/settings RPCs under takeover.
//!
//! Wave 16: these used to `proxy::forward` to api2 silently. Empty local
//! responses keep the UI from hanging on cloud. Multitask Task is the real
//! parallel-work path.

use axum::{
    body::Body,
    http::{header, HeaderValue, Response, StatusCode},
    routing::post,
    Router,
};

use crate::cursor::transport::TransportRegistry;

pub const BC_PATHS: [&str; 4] = [
    "/aiserver.v1.BackgroundComposerService/ListBackgroundComposers",
    "/aiserver.v1.BackgroundComposerService/GetBackgroundComposerUserSettings",
    "/aiserver.v1.BackgroundComposerService/ListTeamEnvironments",
    "/aiserver.v1.BackgroundComposerService/ListPersonalEnvironments",
];

pub fn is_bc_path(path: &str) -> bool {
    BC_PATHS.contains(&path)
}

pub fn router() -> Router<TransportRegistry> {
    Router::<TransportRegistry>::new()
        .route(
            "/aiserver.v1.BackgroundComposerService/ListBackgroundComposers",
            post(empty_ok),
        )
        .route(
            "/aiserver.v1.BackgroundComposerService/GetBackgroundComposerUserSettings",
            post(empty_ok),
        )
        .route(
            "/aiserver.v1.BackgroundComposerService/ListTeamEnvironments",
            post(empty_ok),
        )
        .route(
            "/aiserver.v1.BackgroundComposerService/ListPersonalEnvironments",
            post(empty_ok),
        )
}

fn stub_message() -> &'static str {
    "background composer RPC stubbed locally (empty; use Multitask Task)"
}

async fn empty_ok() -> Response<Body> {
    tracing::info!("{}", stub_message());
    let mut response = Response::new(Body::from(Vec::<u8>::new()));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/proto"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_stub_message_does_not_name_pi() {
        let message = stub_message();
        assert!(message.contains("Multitask Task"), "{message}");
        assert!(!message.to_ascii_lowercase().contains("pi"), "{message}");
    }
}
