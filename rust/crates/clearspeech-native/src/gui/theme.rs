//! Warm Studio Charcoal + Amber theme and RTL/LTR layout helpers for `iced`.

use crate::settings::UiLang;
use iced::widget::{button, container, progress_bar, slider, text};
use iced::{Border, Color, Element, Font, Padding, Theme};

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

/// Text widget always using `Shaping::Advanced` for crisp Arabic RTL + English LTR shaping.
pub fn txt<'a>(s: impl Into<String>) -> text::Text<'a> {
    text(s.into())
        .font(FONT_REGULAR)
        .shaping(text::Shaping::Advanced)
}

/// Semibold text widget with `Shaping::Advanced`.
pub fn txt_bold<'a>(s: impl Into<String>) -> text::Text<'a> {
    text(s.into())
        .font(FONT_SEMIBOLD)
        .shaping(text::Shaping::Advanced)
}

/// Direction-aware label that fills available width so `cosmic-text` never shifts RTL glyphs out of bounds.
/// Label helper (keeps `Length::Shrink` + `Horizontal::Left` so `cosmic-text` never double-offsets RTL glyphs).
pub fn lbl<'a>(_lang: UiLang, s: impl Into<String>) -> text::Text<'a> {
    txt(s)
}

/// Semibold label helper (keeps `Length::Shrink` + `Horizontal::Left` for RTL safety).
pub fn lbl_bold<'a>(_lang: UiLang, s: impl Into<String>) -> text::Text<'a> {
    txt_bold(s)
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
