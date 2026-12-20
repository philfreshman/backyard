//! The tray icon, drawn as pixels: the app icon's prompt, a chevron and a bar (`>▮`). The bar is
//! filled while the device is online and hollow while it is offline.

use crate::connection::ConnectionStatus;

/// The image has two pixels per point, so it stays sharp on Retina displays.
pub const PIXELS_PER_POINT: f64 = 2.0;

/// For macOS template images: the system uses only their alpha and picks the colour itself.
pub const TEMPLATE_INK: Ink = [0, 0, 0];

/// The app icon's sky blue, for systems that show the icon in its own colour.
pub const PROMPT_INK: Ink = [0x6c, 0xc7, 0xff];

/// Red, green and blue.
pub type Ink = [u8; 3];

/// RGBA, four bytes a pixel, row after row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayImage {
    pub rgba: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

const WIDTH: u32 = 36;
const HEIGHT: u32 = 32;

/// A point in pixels of the image.
#[derive(Clone, Copy)]
struct Point {
    x: f64,
    y: f64,
}

/// A rectangle of pixels: from `left` and `top`, up to but not with `right` and `bottom`.
struct Area {
    left: u32,
    right: u32,
    top: u32,
    bottom: u32,
}

impl Area {
    const fn shrunk_by(&self, pixels: u32) -> Self {
        Self {
            left: self.left + pixels,
            right: self.right - pixels,
            top: self.top + pixels,
            bottom: self.bottom - pixels,
        }
    }

    fn contains(&self, x: u32, y: u32) -> bool {
        (self.left..self.right).contains(&x) && (self.top..self.bottom).contains(&y)
    }
}

// The shapes are those of the app icon (desktop/src-tauri/icons/icon.svg), scaled by 24/320 so
// the bar is 24 pixels high. The bar is 12 pixels wide instead of 11.25, so its edges fall on
// whole pixels and stay sharp. With its left edge at 22 the mark is centred in the image.

const BAR: Area = Area {
    left: 22,
    right: 34,
    top: 4,
    bottom: 28,
};
const BAR_OUTLINE: u32 = 3;
const BAR_INSIDE: Area = BAR.shrunk_by(BAR_OUTLINE);

const CHEVRON_TOP: Point = Point { x: 3.4, y: 5.5 };
const CHEVRON_TIP: Point = Point { x: 15.4, y: 16.0 };
const CHEVRON_BOTTOM: Point = Point { x: 3.4, y: 26.5 };
const CHEVRON_HALF_STROKE: f64 = 2.4;

/// How many pixels the chevron's edge fades over, so its slanted arms look smooth.
const CHEVRON_SMOOTHING: f64 = 1.0;

/// The icon for `status`, drawn in `ink` on a transparent background.
pub fn draw(status: ConnectionStatus, ink: Ink) -> TrayImage {
    let [red, green, blue] = ink;
    let rgba = (0..HEIGHT)
        .flat_map(|y| (0..WIDTH).map(move |x| (x, y)))
        .flat_map(|(x, y)| [red, green, blue, alpha(status, x, y)])
        .collect();
    TrayImage {
        rgba,
        width: WIDTH,
        height: HEIGHT,
    }
}

fn alpha(status: ConnectionStatus, x: u32, y: u32) -> u8 {
    if is_on_bar(status, x, y) {
        u8::MAX
    } else {
        (chevron_cover(x, y) * f64::from(u8::MAX)).round() as u8
    }
}

fn is_on_bar(status: ConnectionStatus, x: u32, y: u32) -> bool {
    let is_cut_out = match status {
        ConnectionStatus::Online => false,
        ConnectionStatus::Offline => BAR_INSIDE.contains(x, y),
    };
    BAR.contains(x, y) && !is_cut_out
}

/// How much of the pixel the chevron covers, from 0 to 1.
fn chevron_cover(x: u32, y: u32) -> f64 {
    let centre = Point {
        x: f64::from(x) + 0.5,
        y: f64::from(y) + 0.5,
    };
    let distance = distance_to_line(centre, CHEVRON_TOP, CHEVRON_TIP).min(distance_to_line(
        centre,
        CHEVRON_TIP,
        CHEVRON_BOTTOM,
    ));
    let cover = CHEVRON_HALF_STROKE + CHEVRON_SMOOTHING / 2.0 - distance;
    (cover / CHEVRON_SMOOTHING).clamp(0.0, 1.0)
}

/// The distance from `point` to the nearest point of the line between `from` and `to`.
fn distance_to_line(point: Point, from: Point, to: Point) -> f64 {
    let (dx, dy) = (to.x - from.x, to.y - from.y);
    let along = ((point.x - from.x) * dx + (point.y - from.y) * dy) / (dx * dx + dy * dy);
    let along = along.clamp(0.0, 1.0);
    (point.x - (from.x + along * dx)).hypot(point.y - (from.y + along * dy))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ops::Range;

    const BOTH: [ConnectionStatus; 2] = [ConnectionStatus::Online, ConnectionStatus::Offline];
    const OPAQUE: u8 = u8::MAX;

    /// The columns the bar takes; the chevron is left of them.
    const BAR: Range<usize> = 22..34;
    const MIDDLE_ROW: usize = 16;

    /// The alpha of each pixel, row after row.
    fn alphas(status: ConnectionStatus) -> Vec<Vec<u8>> {
        let image = draw(status, TEMPLATE_INK);
        let alphas: Vec<u8> = image
            .rgba
            .as_chunks::<4>()
            .0
            .iter()
            .map(|pixel| pixel[3])
            .collect();
        alphas
            .chunks_exact(image.width as usize)
            .map(<[u8]>::to_vec)
            .collect()
    }

    /// The bar's pixels in `row` and one more on each side: `#` inked, `.` empty.
    fn bar_row(status: ConnectionStatus, row: usize) -> String {
        alphas(status)[row][BAR.start - 1..BAR.end + 1]
            .iter()
            .map(|&alpha| if alpha == OPAQUE { '#' } else { '.' })
            .collect()
    }

    fn chevron(status: ConnectionStatus) -> Vec<Vec<u8>> {
        alphas(status)
            .into_iter()
            .map(|row| row[..BAR.start].to_vec())
            .collect()
    }

    /// The chevron's mostly inked columns in `row`.
    fn chevron_columns(status: ConnectionStatus, row: usize) -> Vec<usize> {
        (0..BAR.start)
            .filter(|&x| alphas(status)[row][x] >= OPAQUE / 2)
            .collect()
    }

    #[test]
    fn is_18_by_16_points_at_two_pixels_per_point() {
        for status in BOTH {
            let image = draw(status, TEMPLATE_INK);
            assert_eq!((image.width, image.height), (36, 32));
            assert_eq!(image.rgba.len(), 36 * 32 * 4);
            assert_eq!(f64::from(image.width) / PIXELS_PER_POINT, 18.0);
        }
    }

    #[test]
    fn puts_the_ink_in_the_red_green_and_blue_bytes() {
        for ink in [TEMPLATE_INK, PROMPT_INK] {
            let image = draw(ConnectionStatus::Online, ink);
            assert!(!image.rgba.is_empty());
            assert!(image
                .rgba
                .as_chunks::<4>()
                .0
                .iter()
                .all(|pixel| pixel[..3] == ink));
        }
    }

    #[test]
    fn the_bar_is_filled_while_online() {
        assert_eq!(
            bar_row(ConnectionStatus::Online, MIDDLE_ROW),
            ".############."
        );
    }

    #[test]
    fn the_bar_is_hollow_while_offline() {
        assert_eq!(
            bar_row(ConnectionStatus::Offline, MIDDLE_ROW),
            ".###......###."
        );
    }

    #[test]
    fn the_hollow_bar_keeps_its_top_and_bottom_edges() {
        for (row, expected) in [
            (3, ".............."),
            (4, ".############."),
            (6, ".############."),
            (7, ".###......###."),
            (24, ".###......###."),
            (25, ".############."),
            (27, ".############."),
            (28, ".............."),
        ] {
            assert_eq!(
                bar_row(ConnectionStatus::Offline, row),
                expected,
                "row {row}"
            );
        }
    }

    #[test]
    fn the_chevron_points_at_the_bar() {
        for status in BOTH {
            let arm = chevron_columns(status, 6);
            let tip = chevron_columns(status, MIDDLE_ROW);
            assert!(*arm.first().unwrap() < 4, "{arm:?}");
            assert!(*arm.last().unwrap() < 10, "{arm:?}");
            assert!(*tip.last().unwrap() > 14, "{tip:?}");

            let rows = chevron(status);
            let upside_down: Vec<_> = rows.iter().rev().cloned().collect();
            assert_eq!(rows, upside_down);
        }
    }

    #[test]
    fn the_chevron_is_the_same_in_both_states() {
        assert_eq!(
            chevron(ConnectionStatus::Online),
            chevron(ConnectionStatus::Offline)
        );
    }

    #[test]
    fn a_gap_separates_the_chevron_from_the_bar() {
        const GAP: Range<usize> = 18..BAR.start;
        for status in BOTH {
            assert!(alphas(status)
                .iter()
                .all(|row| row[GAP].iter().all(|&alpha| alpha == 0)));
        }
    }

    #[test]
    fn the_chevron_is_smoothed_and_the_bar_stays_sharp() {
        let is_partial = |alpha: &u8| !matches!(*alpha, 0 | OPAQUE);
        for status in BOTH {
            assert!(chevron(status).iter().flatten().any(is_partial));
            assert!(!alphas(status)
                .iter()
                .flat_map(|row| &row[BAR.start..])
                .any(is_partial));
        }
    }

    #[test]
    fn the_mark_is_centred() {
        for status in BOTH {
            let rows = alphas(status);
            let inked: Vec<usize> = (0..rows[0].len())
                .filter(|&x| rows.iter().any(|row| row[x] > 0))
                .collect();
            let left = *inked.first().unwrap();
            let right = rows[0].len() - 1 - inked.last().unwrap();
            assert!(left.abs_diff(right) <= 1, "{left} left, {right} right");
        }
    }
}
