# Test Audio Licenses & Provenance

## Real Licensed Spoken Dialogue + Instrumental Music (`test-audio/real/`)
1. **Spoken Human Dialogue:** `test01_20s.wav`
   - **Source:** [voxserv/audio_quality_testing_samples](https://github.com/voxserv/audio_quality_testing_samples/blob/master/testaudio/48000/test01_20s.wav)
   - **SHA-256:** `a1deea3c0c2c1335361531ccb4dc5d46bf5182605237c5200e63eaf1c2863a7f`
   - **License & Attribution:** Creative Commons recordings from Freesound.org compiled by Sevana (`acclivity`, `blaukreuz`, `Speedenza`, `kennysvoice`, `Scott Simpson`, `Corsica_S` — see upstream `README.md`).
2. **Instrumental Background Music:** `collectathon.wav` (*Collectathon — Opening Theme*)
   - **Source:** [pdx-cs-sound/wavs](https://github.com/pdx-cs-sound/wavs/blob/main/collectathon.wav)
   - **SHA-256:** `12ccc0a4d9cbcff3410a1c970ceea4b618e251e9a441a5c7d1a91d70ef2b3918`
   - **Artist:** Tovatronica (<https://steviasphere.bandcamp.com/album/collectathon>)
   - **License:** Creative Commons Attribution (**CC BY**) as documented in `pdx-cs-sound/wavs/README.md`.

## Deterministic Synthetic Suite (`test-audio/synthetic/`)
- Generated 100% locally using `espeak-ng` (GPL-3.0 tool output) and Python numpy harmonic/percussive synthesis. Released to public domain / CC0 for automated regression testing.
