//! Shrink screenshots for OpenAI-compatible providers (DeepSeek through
//! OpenCode Go) before they travel in a request body.
//!
//! Measured 2026-11-22: a long chat sent 53 MB of screenshots and OpenCode
//! answered `413 Payload Too Large: request bodies must be at most 64 MiB`, so
//! the turn ended on the spot. The same chat on Claude worked because an
//! earlier change moves screenshots to file references there; that storage is
//! Anthropic-only, so these rows still carry base64 images.
//!
//! The shrink is deterministic (same bytes in, same bytes out), so a retry or
//! the next turn re-encodes to exactly the same base64 and the provider's
//! prompt cache keeps hitting.
//!
//! Nothing is dropped: every image stays in the request, only its encoding
//! changes. A screenshot's long edge is capped at [`MAX_EDGE`]; an image that
//! is already small enough, or that the decoder cannot read, is passed through
//! untouched.

use crate::model::ContentPart;

/// Long edge cap. A screenshot is read for layout and text at roughly this
/// size; larger pixels are thrown away by the model's own downscaling anyway.
pub const MAX_EDGE: u32 = 1_568;
/// JPEG quality for the re-encode.
pub const QUALITY: u8 = 80;
/// Images at or below this size are not re-encoded: the win is small and the
/// original bytes keep their exact quality.
pub const MIN_BYTES_TO_SHRINK: usize = 64 * 1024;

/// Shrunk encoding of one image, or `None` when it must stay as it is.
pub fn shrink_image(mime_type: &str, data: &[u8]) -> Option<(String, Vec<u8>)> {
    if data.len() <= MIN_BYTES_TO_SHRINK {
        return None;
    }
    let format = image::ImageFormat::from_mime_type(mime_type)?;
    // Decoding a huge PNG can allocate a lot; a failure or a panic-free error
    // simply leaves the original bytes in place.
    let decoded = image::load_from_memory_with_format(data, format).ok()?;
    let (width, height) = (decoded.width(), decoded.height());
    let long_edge = width.max(height);
    let scale = if long_edge > MAX_EDGE {
        MAX_EDGE as f32 / long_edge as f32
    } else {
        1.0
    };
    // Re-encoding a PNG screenshot to JPEG is the bigger win; a large JPEG is
    // simply re-encoded at the lower quality.
    let resized = if scale < 1.0 {
        let target_w = ((width as f32 * scale).round() as u32).max(1);
        let target_h = ((height as f32 * scale).round() as u32).max(1);
        decoded.resize_exact(target_w, target_h, image::imageops::FilterType::Triangle)
    } else {
        decoded
    };
    let mut jpeg = Vec::new();
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, QUALITY);
    encoder.encode_image(&resized.to_rgb8()).ok()?;
    if jpeg.len() >= data.len() {
        // Re-encoding did not help; keep the original quality and bytes.
        return None;
    }
    Some(("image/jpeg".to_owned(), jpeg))
}

/// Shrinks every image in one part list in place. Returns how many changed.
pub fn shrink_parts(parts: &mut [ContentPart]) -> usize {
    let mut changed = 0;
    for part in parts.iter_mut() {
        let ContentPart::Image { mime_type, data } = part else { continue };
        if let Some((new_mime, new_data)) = shrink_image(mime_type, data) {
            *mime_type = new_mime;
            *data = new_data;
            changed += 1;
        }
    }
    changed
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::ImageEncoder;
    use image::{Rgb, RgbImage};

    fn png_screenshot(width: u32, height: u32) -> Vec<u8> {
        // A noisy gradient so the PNG does not compress to nothing.
        let mut img = RgbImage::new(width, height);
        for (x, y, pixel) in img.enumerate_pixels_mut() {
            *pixel = Rgb([(x % 251) as u8, (y % 241) as u8, ((x * y) % 239) as u8]);
        }
        let mut out = Vec::new();
        image::codecs::png::PngEncoder::new(&mut out)
            .write_image(img.as_raw(), width, height, image::ExtendedColorType::Rgb8)
            .unwrap();
        out
    }

    /// A flat image, so a small canvas really encodes under the threshold.
    fn png_flat(width: u32, height: u32) -> Vec<u8> {
        let img = RgbImage::from_pixel(width, height, Rgb([30, 60, 90]));
        let mut out = Vec::new();
        image::codecs::png::PngEncoder::new(&mut out)
            .write_image(img.as_raw(), width, height, image::ExtendedColorType::Rgb8)
            .unwrap();
        out
    }

    #[test]
    fn a_large_screenshot_is_shrunk_and_stays_readable() {
        let original = png_screenshot(3_000, 1_800);
        assert!(original.len() > MIN_BYTES_TO_SHRINK);
        let (mime, shrunk) = shrink_image("image/png", &original).expect("large image shrinks");
        assert_eq!(mime, "image/jpeg");
        assert!(shrunk.len() < original.len(), "shrunk {} vs {}", shrunk.len(), original.len());
        let decoded = image::load_from_memory(&shrunk).expect("still a valid image");
        assert_eq!(decoded.width().max(decoded.height()), MAX_EDGE);
        assert!(decoded.width() > 800, "the layout must stay legible");
    }

    #[test]
    fn the_same_image_always_shrinks_to_the_same_bytes() {
        let original = png_screenshot(2_400, 1_400);
        let first = shrink_image("image/png", &original).expect("shrinks");
        let second = shrink_image("image/png", &original).expect("shrinks");
        assert_eq!(first.1, second.1, "a retry must produce identical bytes for the cache");
    }

    #[test]
    fn a_small_image_is_left_alone() {
        let small = png_flat(200, 120);
        assert!(small.len() <= MIN_BYTES_TO_SHRINK, "fixture must be small: {}", small.len());
        assert!(shrink_image("image/png", &small).is_none());
    }

    #[test]
    fn unreadable_bytes_are_left_alone() {
        assert!(shrink_image("image/png", &vec![7u8; 200_000]).is_none());
        assert!(shrink_image("application/pdf", &vec![7u8; 200_000]).is_none());
    }

    #[test]
    fn parts_shrink_every_image_and_keep_text() {
        let mut parts = vec![
            ContentPart::Text { text: "frame".into() },
            ContentPart::Image { mime_type: "image/png".into(), data: png_screenshot(2_600, 1_500) },
            ContentPart::Image { mime_type: "image/png".into(), data: png_flat(300, 200) },
        ];
        let changed = shrink_parts(&mut parts);
        assert_eq!(changed, 1);
        assert!(matches!(&parts[0], ContentPart::Text { text } if text == "frame"));
        assert!(matches!(&parts[1], ContentPart::Image { mime_type, .. } if mime_type == "image/jpeg"));
        assert!(matches!(&parts[2], ContentPart::Image { mime_type, .. } if mime_type == "image/png"));
    }
}
