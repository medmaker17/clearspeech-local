//! Live Dual-Engine Studio Oscilloscope rendered with `iced::widget::canvas` (`tiny-skia`).

use crate::gui::theme::{ACCENT_AMBER, BG_BASE, BORDER_SUBTLE, OK_EMERALD, SFX_GOLD, TEXT_SECONDARY};
use crate::state::WAVE_HIST_LEN;
use iced::widget::canvas::{self, Frame, Geometry, Path, Stroke};
use iced::{Color, Point, Rectangle, Renderer, Size, Theme};

/// Snapshot of the lock-free visualizer ring buffer passed to the canvas.
#[derive(Debug, Clone)]
pub struct ScopeSnapshot {
    pub dry: [f32; WAVE_HIST_LEN],
    pub out: [f32; WAVE_HIST_LEN],
    pub red_db: [f32; WAVE_HIST_LEN],
    pub sfx: [f32; WAVE_HIST_LEN],
    pub pos: usize,
    pub running: bool,
    pub bypass: bool,
}

impl Default for ScopeSnapshot {
    fn default() -> Self {
        Self {
            dry: [0.0; WAVE_HIST_LEN],
            out: [0.0; WAVE_HIST_LEN],
            red_db: [0.0; WAVE_HIST_LEN],
            sfx: [0.0; WAVE_HIST_LEN],
            pos: 0,
            running: false,
            bypass: false,
        }
    }
}

pub struct DualEngineScope<'a> {
    pub snap: &'a ScopeSnapshot,
}

impl<Message> canvas::Program<Message> for DualEngineScope<'_> {
    type State = ();

    fn draw(
        &self,
        _state: &Self::State,
        renderer: &Renderer,
        _theme: &Theme,
        bounds: Rectangle,
        _cursor: iced::mouse::Cursor,
    ) -> Vec<Geometry> {
        let mut frame = Frame::new(renderer, bounds.size());
        let w = bounds.width;
        let h = bounds.height;

        // Background & subtle grid
        frame.fill_rectangle(Point::ORIGIN, bounds.size(), BG_BASE);
        let mid_y = h * 0.5;
        let grid_stroke = Stroke::default().with_color(BORDER_SUBTLE).with_width(1.0);
        frame.stroke(
            &Path::line(Point::new(0.0, mid_y), Point::new(w, mid_y)),
            grid_stroke,
        );
        frame.stroke(
            &Path::rectangle(Point::new(0.5, 0.5), Size::new(w - 1.0, h - 1.0)),
            grid_stroke,
        );

        let n = WAVE_HIST_LEN;
        let step_x = w / (n as f32);

        for i in 0..n {
            let idx = (self.snap.pos + i) % n;
            let x = i as f32 * step_x;
            let bar_w = (step_x - 1.0).max(1.5);

            let dry_amp = if self.snap.running {
                (self.snap.dry[idx] * 2.8).clamp(0.0, 1.0)
            } else {
                0.02
            };
            let out_amp = if self.snap.running {
                (self.snap.out[idx] * 2.8).clamp(0.0, 1.0)
            } else {
                0.02
            };
            let red_norm = if self.snap.running && !self.snap.bypass {
                (self.snap.red_db[idx] / 36.0).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let sfx_norm = if self.snap.running && !self.snap.bypass {
                self.snap.sfx[idx].clamp(0.0, 1.0)
            } else {
                0.0
            };

            // 1. Gold highlight column when SFX protection is active
            if sfx_norm > 0.15 {
                frame.fill_rectangle(
                    Point::new(x, 2.0),
                    Size::new(bar_w, h - 4.0),
                    Color {
                        a: 0.18 * sfx_norm,
                        ..SFX_GOLD
                    },
                );
            }

            // 2. Dry input ghost envelope (muted gray)
            let dry_h = (dry_amp * (h * 0.44)).max(2.0);
            frame.fill_rectangle(
                Point::new(x, mid_y - dry_h),
                Size::new(bar_w, dry_h * 2.0),
                Color {
                    a: 0.25,
                    ..TEXT_SECONDARY
                },
            );

            // 3. Cleaned output waveform (emerald, or amber when bypassed)
            let out_h = (out_amp * (h * 0.44)).max(2.0);
            let wave_col = if self.snap.bypass {
                ACCENT_AMBER
            } else {
                OK_EMERALD
            };
            frame.fill_rectangle(
                Point::new(x, mid_y - out_h),
                Size::new(bar_w, out_h * 2.0),
                Color { a: 0.85, ..wave_col },
            );

            // 4. Bottom amber bar showing music suppression depth (-dB)
            if red_norm > 0.02 {
                let r_h = (red_norm * 10.0).max(2.0);
                frame.fill_rectangle(
                    Point::new(x, h - r_h - 1.0),
                    Size::new(bar_w, r_h),
                    Color {
                        a: 0.78,
                        ..ACCENT_AMBER
                    },
                );
            }
        }

        vec![frame.into_geometry()]
    }
}
