//! Some Cursor 3.30.x clients poll local Agent Runs through
//! `AgentService/RunPoll`.
//!
//! `RunSSE` streams `AgentServerMessage` frames directly. `RunPoll` expects each
//! frame wrapped in a `BidiPollResponse` with a sequence number and hex-encoded
//! payload. Without this bridge the transport emits tool calls into its output
//! hub, but the editor never receives them and the chat waits forever on
//! "Taking longer than expected".

use axum::{
    body::Body,
    http::{header, HeaderValue, Response, StatusCode},
};
use bytes::Bytes;
use std::convert::Infallible;
use tokio::sync::mpsc;

use crate::{
    cursor::{
        protocol::{
            connect::{self, END_STREAM_FLAG},
            proto::agent::v1 as agent,
        },
        transport::TransportRegistry,
    },
    Result,
};

pub async fn stream(registry: &TransportRegistry, request_id: &str) -> Result<Response<Body>> {
    let handle = registry.get_or_create(request_id).await?;
    tracing::info!(request_id, "Cursor RunPoll subscribed");
    let receiver = handle.subscribe();
    let body_stream = poll_body_stream(receiver);

    let mut response = Response::new(Body::from_stream(body_stream));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/connect+proto"),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    response
        .headers_mut()
        .insert("connect-protocol-version", HeaderValue::from_static("1"));
    Ok(response)
}

fn poll_body_stream(
    mut receiver: mpsc::UnboundedReceiver<Bytes>,
) -> impl tokio_stream::Stream<Item = std::result::Result<Bytes, Infallible>> {
    async_stream::stream! {
        let mut seqno = 0_i64;
        let mut ended = false;
        while let Some(frame) = receiver.recv().await {
            let terminal = frame
                .first()
                .is_some_and(|flags| flags & END_STREAM_FLAG != 0);
            let fields = connect::decode_frames(&frame).unwrap_or_default();
            for (flags, payload) in fields {
                seqno += 1;
                let response = if flags & END_STREAM_FLAG != 0 {
                    ended = true;
                    agent::BidiPollResponse {
                        seqno,
                        data: String::new(),
                        eof: Some(true),
                    }
                } else {
                    agent::BidiPollResponse {
                        seqno,
                        data: hex::encode(payload),
                        eof: None,
                    }
                };
                if let Ok(bytes) = connect::encode_message(&response) {
                    yield Ok::<Bytes, Infallible>(bytes);
                }
            }
            if terminal {
                return;
            }
        }
        if !ended {
            seqno += 1;
            if let Ok(bytes) = connect::encode_message(&agent::BidiPollResponse {
                seqno,
                data: String::new(),
                eof: Some(true),
            }) {
                yield Ok::<Bytes, Infallible>(bytes);
            }
        }
    }
}
