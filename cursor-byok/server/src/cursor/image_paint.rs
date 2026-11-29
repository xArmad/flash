//! Raster for GenerateImage when the model has no diffusion endpoint.
//!
//! The pixels are the description: a filled shape in the named color, plus the
//! description itself in a 5×7 bitmap. That is the image the tool and
//! RunGenerateImage return — a real PNG, not a 1×1 stand-in.

use std::io::Cursor;

use image::{ImageFormat, Rgb, RgbImage};

pub fn render_png(description: &str) -> Vec<u8> {
    let text = if description.trim().is_empty() {
        "image".to_string()
    } else {
        description.trim().to_string()
    };
    let color = accent_color(&text);
    let mut img = RgbImage::from_pixel(960, 360, Rgb([24, 24, 28]));
    draw_shape(&mut img, &text, color);
    draw_caption(&mut img, &text);
    let mut buf = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgb8(img)
        .write_to(&mut buf, ImageFormat::Png)
        .expect("png encode");
    buf.into_inner()
}

fn accent_color(text: &str) -> Rgb<u8> {
    let lower = text.to_ascii_lowercase();
    if lower.contains("red") {
        Rgb([220, 48, 48])
    } else if lower.contains("blue") {
        Rgb([48, 96, 220])
    } else if lower.contains("green") {
        Rgb([40, 170, 80])
    } else if lower.contains("yellow") {
        Rgb([230, 190, 40])
    } else if lower.contains("orange") {
        Rgb([230, 120, 30])
    } else if lower.contains("purple") || lower.contains("violet") {
        Rgb([140, 70, 200])
    } else if lower.contains("white") {
        Rgb([236, 236, 236])
    } else {
        Rgb([80, 160, 170])
    }
}

fn draw_shape(img: &mut RgbImage, text: &str, color: Rgb<u8>) {
    let lower = text.to_ascii_lowercase();
    if lower.contains("circle") || lower.contains("round") {
        let (cx, cy, r) = (180i32, 150i32, 90i32);
        for y in (cy - r)..(cy + r) {
            for x in (cx - r)..(cx + r) {
                let dx = x - cx;
                let dy = y - cy;
                if dx * dx + dy * dy <= r * r {
                    put(img, x, y, color);
                }
            }
        }
    } else if lower.contains("triangle") {
        for y in 60..250 {
            let span = (y - 60) * 140 / 190;
            for x in (180 - span)..(180 + span) {
                put(img, x, y, color);
            }
        }
    } else {
        for y in 70..250 {
            for x in 70..290 {
                put(img, x, y, color);
            }
        }
    }
}

fn put(img: &mut RgbImage, x: i32, y: i32, color: Rgb<u8>) {
    if x >= 0 && y >= 0 && (x as u32) < img.width() && (y as u32) < img.height() {
        img.put_pixel(x as u32, y as u32, color);
    }
}

fn draw_caption(img: &mut RgbImage, text: &str) {
    let upper: String = text
        .chars()
        .filter(|c| c.is_ascii())
        .take(42)
        .collect::<String>()
        .to_ascii_uppercase();
    let mut x = 40i32;
    let y = 280i32;
    for ch in upper.chars() {
        let rows = glyph(ch);
        for (row, bits) in rows.iter().enumerate() {
            for col in 0..5 {
                if bits & (1 << (4 - col)) != 0 {
                    for dy in 0..3 {
                        for dx in 0..3 {
                            put(
                                img,
                                x + col * 3 + dx,
                                y + row as i32 * 3 + dy,
                                Rgb([240, 240, 240]),
                            );
                        }
                    }
                }
            }
        }
        x += 18;
        if x > 920 {
            break;
        }
    }
}

fn glyph(c: char) -> [u8; 7] {
    match c {
        'A' => [0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
        'B' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10001, 0b10001, 0b11110],
        'C' => [0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110],
        'D' => [0b11110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b11110],
        'E' => [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111],
        'F' => [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000],
        'G' => [0b01110, 0b10001, 0b10000, 0b10111, 0b10001, 0b10001, 0b01110],
        'H' => [0b10001, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
        'I' => [0b01110, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        'J' => [0b00111, 0b00010, 0b00010, 0b00010, 0b00010, 0b10010, 0b01100],
        'K' => [0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001],
        'L' => [0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111],
        'M' => [0b10001, 0b11011, 0b10101, 0b10001, 0b10001, 0b10001, 0b10001],
        'N' => [0b10001, 0b11001, 0b10101, 0b10011, 0b10001, 0b10001, 0b10001],
        'O' => [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
        'P' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000],
        'Q' => [0b01110, 0b10001, 0b10001, 0b10001, 0b10101, 0b10010, 0b01101],
        'R' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10100, 0b10010, 0b10001],
        'S' => [0b01111, 0b10000, 0b10000, 0b01110, 0b00001, 0b00001, 0b11110],
        'T' => [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
        'U' => [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
        'V' => [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
        'W' => [0b10001, 0b10001, 0b10001, 0b10101, 0b10101, 0b10101, 0b01010],
        'X' => [0b10001, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0b10001],
        'Y' => [0b10001, 0b10001, 0b01010, 0b00100, 0b00100, 0b00100, 0b00100],
        'Z' => [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b10000, 0b11111],
        '0' => [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
        '1' => [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        '2' => [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111],
        '3' => [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
        '4' => [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
        '5' => [0b11111, 0b10000, 0b10000, 0b11110, 0b00001, 0b00001, 0b11110],
        '6' => [0b01110, 0b10000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
        '7' => [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
        '8' => [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
        '9' => [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00001, 0b01110],
        ' ' => [0, 0, 0, 0, 0, 0, 0],
        '-' => [0, 0, 0, 0b01110, 0, 0, 0],
        '.' => [0, 0, 0, 0, 0, 0b00100, 0],
        _ => [0b11111, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b11111],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn red_square_is_a_real_png_with_red_pixels() {
        let png = render_png("red square icon");
        assert!(png.len() > 200);
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        let width = u32::from_be_bytes([png[16], png[17], png[18], png[19]]);
        let height = u32::from_be_bytes([png[20], png[21], png[22], png[23]]);
        assert_eq!((width, height), (960, 360));
        let img = image::load_from_memory(&png).unwrap().to_rgb8();
        let pix = img.get_pixel(120, 120);
        assert!(pix[0] > 180 && pix[1] < 80 && pix[2] < 80);
    }
}
