//! Zero-allocation, real-time-safe DSP and streaming neural audio framing
//! for ClearSpeech Local (`v0.2.4`).

#![forbid(unsafe_code)]
#![deny(missing_docs)]

pub mod audio_scene;
pub mod auto_leveler;
pub mod clean_speech_guard;
pub mod delay_mix;
pub mod dual_mono;
pub mod fft512;
pub mod fft960;
pub mod model_dsp;
pub mod onnx_meta;
pub mod resampler;
pub mod sanitize;
pub mod sfx_arbiter;
pub mod spatial;
pub mod window;

/// Supported neural speech enhancement / vocal separation model identifiers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ModelId {
    /// DPDFNet-2 HR (48 kHz, hop 480, Apache-2.0).
    DpdfNetHr,
    /// DPDFNet-8 HR (48 kHz, hop 480, Apache-2.0).
    DpdfNet8Hr,
    /// FastEnhancer-S (48 kHz, hop 512, MIT).
    FastEnhancerS,
    /// FastEnhancer-T (48 kHz, hop 512, MIT).
    FastEnhancerT,
    /// FastEnhancer-M (48 kHz, hop 320, MIT).
    FastEnhancerM,
    /// GTCRN (16 kHz native / 48 kHz resampled, hop 256/768, MIT).
    Gtcrn,
    /// StemgenRT Vocals (44.1 kHz, hop 128, MIT code / CC BY-NC-SA 4.0 weights opt-in).
    StemgenRt,
}

/// Licensing classification for a model's weights.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ModelLicense {
    /// Permissive license (MIT / Apache-2.0); safe to bundle.
    Permissive,
    /// Non-commercial ShareAlike (CC BY-NC-SA 4.0); must stay unbundled and opt-in only.
    NonCommercialOptIn,
}

/// Static specification of a model's sample rate, hop size, and algorithmic delay.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelSpec {
    /// Model identifier.
    pub id: ModelId,
    /// Weights license class.
    pub license: ModelLicense,
    /// Native model sample rate in Hz.
    pub sample_rate: u32,
    /// Native model hop size in samples at `sample_rate`.
    pub hop_size: usize,
    /// Recommended host hop size at 48 kHz (or 44.1 kHz for StemgenRT).
    pub host_hop_size: usize,
    /// Native algorithmic delay in samples at `sample_rate`.
    pub native_delay_samples: usize,
    /// Effective algorithmic delay in samples at 48 kHz (or 44.1 kHz for StemgenRT).
    pub algorithmic_delay_samples: usize,
}

impl ModelId {
    /// Returns the static [`ModelSpec`] for this model.
    pub const fn spec(self) -> ModelSpec {
        match self {
            Self::DpdfNetHr => ModelSpec {
                id: Self::DpdfNetHr,
                license: ModelLicense::Permissive,
                sample_rate: 48_000,
                hop_size: 480,
                host_hop_size: 480,
                native_delay_samples: 2400,
                algorithmic_delay_samples: 2400,
            },
            Self::DpdfNet8Hr => ModelSpec {
                id: Self::DpdfNet8Hr,
                license: ModelLicense::Permissive,
                sample_rate: 48_000,
                hop_size: 480,
                host_hop_size: 480,
                native_delay_samples: 2400,
                algorithmic_delay_samples: 2400,
            },
            Self::FastEnhancerS => ModelSpec {
                id: Self::FastEnhancerS,
                license: ModelLicense::Permissive,
                sample_rate: 48_000,
                hop_size: 512,
                host_hop_size: 512,
                native_delay_samples: 512,
                algorithmic_delay_samples: 512,
            },
            Self::FastEnhancerT => ModelSpec {
                id: Self::FastEnhancerT,
                license: ModelLicense::Permissive,
                sample_rate: 48_000,
                hop_size: 512,
                host_hop_size: 512,
                native_delay_samples: 512,
                algorithmic_delay_samples: 512,
            },
            Self::FastEnhancerM => ModelSpec {
                id: Self::FastEnhancerM,
                license: ModelLicense::Permissive,
                sample_rate: 48_000,
                hop_size: 320,
                host_hop_size: 320,
                native_delay_samples: 704,
                algorithmic_delay_samples: 704,
            },
            Self::Gtcrn => ModelSpec {
                id: Self::Gtcrn,
                license: ModelLicense::Permissive,
                sample_rate: 16_000,
                hop_size: 256,
                host_hop_size: 768,
                native_delay_samples: 256,
                algorithmic_delay_samples: 816,
            },
            Self::StemgenRt => ModelSpec {
                id: Self::StemgenRt,
                license: ModelLicense::NonCommercialOptIn,
                sample_rate: 44_100,
                hop_size: 128,
                host_hop_size: 128,
                native_delay_samples: 128,
                algorithmic_delay_samples: 128,
            },
        }
    }

    /// Returns the canonical string identifier for this model.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DpdfNetHr => "dpdfnet_hr",
            Self::DpdfNet8Hr => "dpdfnet8_hr",
            Self::FastEnhancerS => "fastenhancer_s",
            Self::FastEnhancerT => "fastenhancer_t",
            Self::FastEnhancerM => "fastenhancer_m",
            Self::Gtcrn => "gtcrn",
            Self::StemgenRt => "stemgen_rt",
        }
    }
}

/// Strength level for coherent residual music post-filtering and music-only ducking.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum MusicStrength {
    /// Disable coherent post-filter and residual ducking (raw model output).
    #[default]
    Off,
    /// Gentle post-filtering preserving maximum ambience.
    Gentle,
    /// Balanced post-filtering (default for live & preclean).
    Balanced,
    /// Ultra-aggressive music suppression.
    Ultra,
}

impl MusicStrength {
    /// Returns the stable snake_case identifier for JSON/API serialization.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Gentle => "gentle",
            Self::Balanced => "balanced",
            Self::Ultra => "ultra",
        }
    }

    /// Parses a music strength string (`"off"`, `"gentle"`, `"balanced"`, `"ultra"`).
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "off" => Some(Self::Off),
            "gentle" => Some(Self::Gentle),
            "balanced" => Some(Self::Balanced),
            "ultra" => Some(Self::Ultra),
            _ => None,
        }
    }
}

/// Synchronous, zero-allocation inference session abstraction.
///
/// Implementations must write all outputs into the provided pre-allocated
/// mutable slices without allocating on the audio thread.
pub trait NeuralSession {
    /// Session execution error type.
    type Error;

    /// Runs one synchronous inference step using pre-allocated input and output buffers.
    fn run(&mut self, inputs: &[&[f32]], outputs: &mut [&mut [f32]]) -> Result<(), Self::Error>;
}
