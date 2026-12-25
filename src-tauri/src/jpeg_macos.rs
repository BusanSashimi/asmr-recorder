//! JPEG encoding with macOS ImageIO: straight from the captured BGRA pixels, and
//! several times faster than the `image` crate.

use objc2_core_foundation::{CFDictionary, CFMutableData, CFNumber, CFString};
use objc2_core_graphics::{
    CGBitmapInfo, CGColorRenderingIntent, CGColorSpace, CGDataProvider, CGImage, CGImageAlphaInfo,
    CGImageByteOrderInfo, kCGColorSpaceSRGB,
};
use objc2_image_io::{CGImageDestination, kCGImageDestinationLossyCompressionQuality};

use crate::screen::ScreenFrame;

/// Encode `frame` at its own size. `quality` runs from 0 to 1.
pub fn encode(frame: &ScreenFrame, quality: f64) -> Option<Vec<u8>> {
    let (width, height) = (frame.width as usize, frame.height as usize);
    if frame.stride < width * 4 || frame.data.len() < frame.stride * height {
        return None;
    }
    // SAFETY: the provider reads `frame.data` in place, within the bounds checked
    // above, and everything that refers to it is dropped before this returns.
    unsafe {
        let pixels = CGDataProvider::with_data(
            std::ptr::null_mut(),
            frame.data.as_ptr().cast(),
            frame.data.len(),
            None,
        )?;
        let image = CGImage::new(
            width,
            height,
            8,
            32,
            frame.stride,
            // The values are passed on unchanged; untagged JPEGs are read as sRGB too.
            CGColorSpace::with_name(Some(kCGColorSpaceSRGB)).as_deref(),
            // Little-endian xRGB is B, G, R, x in memory.
            CGBitmapInfo(CGImageAlphaInfo::NoneSkipFirst.0 | CGImageByteOrderInfo::Order32Little.0),
            Some(&pixels),
            std::ptr::null(),
            false,
            CGColorRenderingIntent::RenderingIntentDefault,
        )?;
        let jpeg = CFMutableData::new(None, 0)?;
        let destination = CGImageDestination::with_data(
            &jpeg,
            &CFString::from_static_str("public.jpeg"),
            1,
            None,
        )?;
        let options = CFDictionary::from_slices(
            &[kCGImageDestinationLossyCompressionQuality],
            &[&*CFNumber::new_f64(quality)],
        );
        destination.add_image(&image, Some(options.as_opaque()));
        destination.finalize().then(|| jpeg.to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_colors_and_ignores_row_padding() {
        let (width, height, stride) = (64, 32, 64 * 4 + 32);
        // Left half orange, right half blue, padding bright green.
        let mut data = [0, 255, 0, 255].repeat(stride / 4 * height);
        for row in data.chunks_mut(stride) {
            for (x, pixel) in row[..width * 4].chunks_mut(4).enumerate() {
                pixel.copy_from_slice(if x < 32 { &[20, 120, 230, 255] } else { &[200, 60, 10, 255] });
            }
        }
        let mut frame = ScreenFrame {
            data,
            width: width as u32,
            height: height as u32,
            stride,
            timestamp: std::time::Duration::ZERO,
        };
        let decoded = image::load_from_memory(&encode(&frame, 0.8).unwrap())
            .unwrap()
            .into_rgb8();
        assert_eq!(decoded.dimensions(), (64, 32));
        for (x, expected) in [(8, [230, 120, 20]), (56, [10, 60, 200])] {
            for (got, want) in decoded.get_pixel(x, 16).0.iter().zip(expected) {
                assert!(got.abs_diff(want) <= 6, "{:?} at {x}", decoded.get_pixel(x, 16));
            }
        }
        frame.data.truncate(100);
        assert!(encode(&frame, 0.8).is_none());
    }
}
