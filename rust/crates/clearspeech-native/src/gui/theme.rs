//! Warm Studio Charcoal + Amber theme and RTL/LTR layout helpers for `iced`.

use crate::settings::UiLang;
use iced::alignment::Horizontal;
use iced::widget::{button, container, progress_bar, slider, text};
use iced::{Border, Color, Element, Font, Length, Padding, Theme};

pub const BG_BASE: Color = Color::from_rgb(0.078, 0.075, 0.067); // #141311
pub const BG_CARD: Color = Color::from_rgb(0.114, 0.106, 0.094); // #1d1b18
pub const BG_RAISED: Color = Color::from_rgb(0.149, 0.137, 0.122); // #26231f
pub const BORDER_SUBTLE: Color = Color::from_rgb(0.204, 0.188, 0.165); // #34302a
pub const TEXT_PRIMARY: Color = Color::from_rgb(0.949, 0.929, 0.894); // #f2ede4
pub const TEXT_SECONDARY: Color = Color::from_rgb(0.663, 0.635, 0.584); // #a9a295
pub const ACCENT_AMBER: Color = Color::from_rgb(0.886, 0.627, 0.247); // #e2a03f
pub const ACCENT_TEXT: Color = Color::from_rgb(0.102, 0.075, 0.031); // #1a1308
pub const OK_EMERALD: Color = Color::from_rgb(0.322, 0.718, 0.533); // #52b788
pub const SFX_GOLD: Color = Color::from_rgb(0.910, 0.765, 0.494); // #e8c37e
pub const DANGER_CORAL: Color = Color::from_rgb(0.878, 0.353, 0.278); // #e05a47

pub const FONT_REGULAR: Font = Font::with_name("Readex Pro");
pub const FONT_SEMIBOLD: Font = Font {
    weight: iced::font::Weight::Semibold,
    ..Font::with_name("Readex Pro")
};

/// Creates the Warm Studio `iced::Theme`.
pub fn studio_theme() -> Theme {
    Theme::custom(
        "Warm Studio".to_string(),
        iced::theme::Palette {
            background: BG_BASE,
            text: TEXT_PRIMARY,
            primary: ACCENT_AMBER,
            success: OK_EMERALD,
            danger: DANGER_CORAL,
        },
    )
}

/// Wraps lines containing RTL characters with LRM + RLI..PDI (`\u{200E}\u{2067}...\u{2069}`).
///
/// This works around a `cosmic-text` 0.12 + `iced` 0.13 bug where paragraphs whose base
/// direction is RTL set `start_x = line_width`, shifting Arabic glyphs outside widget bounds
/// and leaving `softbuffer` damage ghosts. LRM forces `start_x = 0.0` (matching `iced`'s
/// layout box), while RLI..PDI preserves true Arabic RTL ligatures and BiDi reading order.
pub fn shape_safe(s: impl Into<String>) -> String {
    let raw = s.into();
    let has_rtl = raw
        .chars()
        .any(|c| ('\u{0590}'..='\u{08FF}').contains(&c) || ('\u{FB1D}'..='\u{FEFC}').contains(&c));
    if !has_rtl {
        return raw;
    }
    raw.split('\n')
        .map(|line| {
            if line.is_empty() {
                String::new()
            } else {
                format!("\u{200E}\u{2067}{line}\u{2069}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Text widget always using `Shaping::Advanced` + `shape_safe` for crisp Arabic RTL + English LTR shaping.
pub fn txt<'a>(s: impl Into<String>) -> text::Text<'a> {
    text(shape_safe(s))
        .font(FONT_REGULAR)
        .shaping(text::Shaping::Advanced)
}

/// Semibold text widget with `Shaping::Advanced` + `shape_safe`.
pub fn txt_bold<'a>(s: impl Into<String>) -> text::Text<'a> {
    text(shape_safe(s))
        .font(FONT_SEMIBOLD)
        .shaping(text::Shaping::Advanced)
}

/// Centers a `Text` widget inside its parent button or container without triggering
/// `cosmic-text`'s RTL alignment offset bug.
pub fn centered_text<'a, M: 'a>(t: text::Text<'a>) -> Element<'a, M> {
    container(t)
        .width(Length::Fill)
        .align_x(Horizontal::Center)
        .into()
}

/// Aligns a standalone heading or paragraph flush-right (Arabic) or flush-left (English).
pub fn dir_heading<'a, M: 'a>(lang: UiLang, t: text::Text<'a>) -> Element<'a, M> {
    container(t)
        .width(Length::Fill)
        .align_x(if lang == UiLang::Ar {
            Horizontal::Right
        } else {
            Horizontal::Left
        })
        .into()
}



/// Orders a horizontal list of elements in RTL (`ar`) or LTR (`en`) visual order.
pub fn dir_row<'a, M: 'a>(
    lang: UiLang,
    mut items: Vec<Element<'a, M>>,
    spacing: u16,
) -> iced::widget::Row<'a, M> {
    if lang == UiLang::Ar {
        items.reverse();
    }
    iced::widget::Row::with_children(items)
        .spacing(spacing)
        .align_y(iced::Alignment::Center)
}

pub fn card_style(_theme: &Theme) -> container::Style {
    container::Style {
        background: Some(BG_CARD.into()),
        border: Border {
            color: BORDER_SUBTLE,
            width: 1.0,
            radius: 12.0.into(),
        },
        text_color: Some(TEXT_PRIMARY),
        ..Default::default()
    }
}

pub fn raised_style(_theme: &Theme) -> container::Style {
    container::Style {
        background: Some(BG_RAISED.into()),
        border: Border {
            color: BORDER_SUBTLE,
            width: 1.0,
            radius: 8.0.into(),
        },
        text_color: Some(TEXT_PRIMARY),
        ..Default::default()
    }
}

pub fn badge_style(color: Color) -> impl Fn(&Theme) -> container::Style {
    move |_theme: &Theme| container::Style {
        background: Some(Color { a: 0.16, ..color }.into()),
        border: Border {
            color: Color { a: 0.48, ..color },
            width: 1.0,
            radius: 6.0.into(),
        },
        text_color: Some(color),
        ..Default::default()
    }
}

pub fn primary_btn_style(active_danger: bool) -> impl Fn(&Theme, button::Status) -> button::Style {
    move |_theme: &Theme, status: button::Status| {
        let base = if active_danger {
            DANGER_CORAL
        } else {
            ACCENT_AMBER
        };
        let bg = match status {
            button::Status::Hovered => Color {
                r: (base.r * 1.08).min(1.0),
                g: (base.g * 1.08).min(1.0),
                b: (base.b * 1.08).min(1.0),
                a: 1.0,
            },
            button::Status::Pressed => Color {
                r: base.r * 0.9,
                g: base.g * 0.9,
                b: base.b * 0.9,
                a: 1.0,
            },
            _ => base,
        };
        button::Style {
            background: Some(bg.into()),
            text_color: if active_danger {
                Color::WHITE
            } else {
                ACCENT_TEXT
            },
            border: Border {
                color: bg,
                width: 1.0,
                radius: 8.0.into(),
            },
            ..Default::default()
        }
    }
}

pub fn seg_btn_style(selected: bool) -> impl Fn(&Theme, button::Status) -> button::Style {
    move |_theme: &Theme, status: button::Status| {
        let (bg, border, fg) = if selected {
            (
                Color {
                    a: 0.20,
                    ..ACCENT_AMBER
                },
                ACCENT_AMBER,
                ACCENT_AMBER,
            )
        } else {
            let hover = matches!(status, button::Status::Hovered);
            (
                if hover {
                    Color::from_rgb(0.18, 0.165, 0.145)
                } else {
                    BG_RAISED
                },
                if hover { ACCENT_AMBER } else { BORDER_SUBTLE },
                TEXT_SECONDARY,
            )
        };
        button::Style {
            background: Some(bg.into()),
            text_color: fg,
            border: Border {
                color: border,
                width: 1.0,
                radius: 8.0.into(),
            },
            ..Default::default()
        }
    }
}

pub fn tab_btn_style(selected: bool) -> impl Fn(&Theme, button::Status) -> button::Style {
    move |_theme: &Theme, status: button::Status| {
        let hover = matches!(status, button::Status::Hovered);
        button::Style {
            background: Some(
                if selected {
                    ACCENT_AMBER
                } else if hover {
                    BG_RAISED
                } else {
                    BG_CARD
                }
                .into(),
            ),
            text_color: if selected {
                ACCENT_TEXT
            } else if hover {
                TEXT_PRIMARY
            } else {
                TEXT_SECONDARY
            },
            border: Border {
                color: if selected { ACCENT_AMBER } else { BORDER_SUBTLE },
                width: 1.0,
                radius: 8.0.into(),
            },
            ..Default::default()
        }
    }
}

pub fn meter_bar_style(fill: Color) -> impl Fn(&Theme) -> progress_bar::Style {
    move |_theme: &Theme| progress_bar::Style {
        background: BG_RAISED.into(),
        bar: fill.into(),
        border: Border {
            color: BORDER_SUBTLE,
            width: 1.0,
            radius: 4.0.into(),
        },
    }
}

pub fn studio_slider_style(_theme: &Theme, _status: slider::Status) -> slider::Style {
    slider::Style {
        rail: slider::Rail {
            backgrounds: (ACCENT_AMBER.into(), BG_RAISED.into()),
            width: 5.0,
            border: Border {
                color: BORDER_SUBTLE,
                width: 1.0,
                radius: 4.0.into(),
            },
        },
        handle: slider::Handle {
            shape: slider::HandleShape::Circle { radius: 7.0 },
            background: ACCENT_AMBER.into(),
            border_width: 1.5,
            border_color: BG_BASE,
        },
    }
}

pub fn card_pad() -> Padding {
    Padding::from([12, 14])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shape_safe_leaves_ltr_untouched_and_isolates_rtl_lines() {
        assert_eq!(shape_safe("EN"), "EN");
        assert_eq!(shape_safe("ClearSpeech Local"), "ClearSpeech Local");
        assert_eq!(shape_safe("عربي"), "\u{200E}\u{2067}عربي\u{2069}");
        assert_eq!(
            shape_safe("سطر أول\nسطر ثاني"),
            "\u{200E}\u{2067}سطر أول\u{2069}\n\u{200E}\u{2067}سطر ثاني\u{2069}"
        );
    }
}
