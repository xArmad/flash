//! Cursor mic transcription under takeover.
//!
//! Wave 17 returned an empty body so the mic UI would not hang on api2.
//! Wave 29 decodes `TranscribeAudioRequest` and runs Windows Speech
//! (`System.Speech.Recognition` + DictationGrammar) on the posted audio.
//! Empty audio returns an empty transcript immediately. Non-wav bytes are
//! converted with ffmpeg when it is on PATH. There is no cloud STT.

use std::time::Instant;

use axum::{
    body::{to_bytes, Body},
    extract::Request,
    http::{header, HeaderValue, Response, StatusCode},
    routing::post,
    Router,
};
use prost::Message;

use crate::cursor::{protocol::connect, transport::TransportRegistry};

pub const VOICE_PATHS: [&str; 1] = ["/aiserver.v1.AiService/TranscribeAudio"];

pub fn is_voice_path(path: &str) -> bool {
    VOICE_PATHS.contains(&path)
}

pub fn router() -> Router<TransportRegistry> {
    Router::<TransportRegistry>::new().route(
        "/aiserver.v1.AiService/TranscribeAudio",
        post(transcribe),
    )
}

#[derive(Clone, PartialEq, Message)]
struct TranscribeAudioRequest {
    #[prost(bytes = "vec", tag = "1")]
    audio: Vec<u8>,
    #[prost(string, tag = "2")]
    mime_type: String,
    #[prost(string, optional, tag = "3")]
    language: Option<String>,
}

#[derive(Clone, PartialEq, Message)]
struct TranscribeAudioResponse {
    #[prost(string, tag = "1")]
    text: String,
    #[prost(int32, tag = "2")]
    transcription_time_ms: i32,
}

async fn transcribe(request: Request<Body>) -> Response<Body> {
    let started = Instant::now();
    let body = to_bytes(request.into_body(), usize::MAX)
        .await
        .unwrap_or_default();
    let decoded = connect::decode_unary::<TranscribeAudioRequest>(&body).unwrap_or_default();
    let text = if decoded.audio.is_empty() {
        tracing::info!("voice TranscribeAudio empty audio");
        String::new()
    } else {
        match recognize(&decoded.audio, &decoded.mime_type).await {
            Ok(text) => {
                tracing::info!(chars = text.len(), "voice TranscribeAudio recognized");
                text
            }
            Err(error) => {
                tracing::warn!(%error, "voice TranscribeAudio failed");
                String::new()
            }
        }
    };
    let elapsed = i32::try_from(started.elapsed().as_millis()).unwrap_or(i32::MAX);
    proto(TranscribeAudioResponse {
        text,
        transcription_time_ms: elapsed,
    })
}

async fn recognize(audio: &[u8], mime: &str) -> std::result::Result<String, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("rc-stt-{stamp}"));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let raw = dir.join("in.bin");
    std::fs::write(&raw, audio).map_err(|e| e.to_string())?;
    let wav = dir.join("in.wav");
    let looks_wav = mime.to_ascii_lowercase().contains("wav") || audio.starts_with(b"RIFF");
    if looks_wav {
        std::fs::copy(&raw, &wav).map_err(|e| e.to_string())?;
    } else if !ffmpeg_to_wav(&raw, &wav).await {
        let _ = std::fs::remove_dir_all(&dir);
        return Err("audio is not wav and ffmpeg is not available".into());
    }
    let script = dir.join("stt.ps1");
    std::fs::write(&script, STT_PS1).map_err(|e| e.to_string())?;
    let output = tokio::process::Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            &script.to_string_lossy(),
            "-Path",
            &wav.to_string_lossy(),
        ])
        .output()
        .await
        .map_err(|e| e.to_string())?;
    let _ = std::fs::remove_dir_all(&dir);
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(err.trim().to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

async fn ffmpeg_to_wav(input: &std::path::Path, output: &std::path::Path) -> bool {
    let Ok(status) = tokio::process::Command::new("ffmpeg")
        .args([
            "-y",
            "-i",
            &input.to_string_lossy(),
            "-acodec",
            "pcm_s16le",
            "-ar",
            "16000",
            "-ac",
            "1",
            &output.to_string_lossy(),
        ])
        .output()
        .await
    else {
        return false;
    };
    status.status.success() && output.exists()
}

const STT_PS1: &str = r#"
param([Parameter(Mandatory = $true)][string]$Path)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$engines = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
if (-not $engines -or $engines.Count -eq 0) { throw 'no speech recognizer installed' }
$e = New-Object System.Speech.Recognition.SpeechRecognitionEngine($engines[0])
$e.SetInputToWaveFile($Path)
$e.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
$r = $e.Recognize([TimeSpan]::FromSeconds(12))
if ($null -eq $r) { '' } else { $r.Text }
"#;

fn proto(message: impl Message) -> Response<Body> {
    let body = message.encode_to_vec();
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/proto"),
    );
    response
}
