# StemgenRT Model Weights Notice (`CC BY-NC-SA 4.0`)

The **source code** of ClearSpeech Local is licensed under the **MIT License** (`LICENSE`).
The **StemgenRT neural network weights** (`stemgen_rt_vocals.onnx`) are **NOT** covered by the MIT License and are **NOT** included in the permissive `dist/` build.

## Provenance & Upstream License
- **Upstream Project:** [sweetspotsoundsystem/stemgen-rt](https://github.com/sweetspotsoundsystem/stemgen-rt) (`v0.7.0`, `model.onnx`)
- **Upstream Code License:** MIT License (`licenses/MIT-StemgenRT-code.txt`)
- **Upstream Weights License:** Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (**CC BY-NC-SA 4.0**, full text in `licenses/CC-BY-NC-SA-4.0-StemgenRT-weights.txt`)
- **Training Datasets:** `MUSDB18-HQ` (non-commercial research/educational terms) and `MoisesDB` (`CC BY-NC-SA 4.0`). No commercial clearance is granted for the trained weights.

## Attribution & Identification of Changes
- **Original Author / Publisher:** Axel Delafosse / StemgenRT (`sweetspotsoundsystem/stemgen-rt`)
- **Modification Made in This Project:** Using `onnx.utils.extract_model`, only the **Vocals** branch subgraph (`audio_chunk` + 4 `vocals_*` states -> `/vocals/Div_2_output_0` + 4 `next_vocals_*` states) was extracted from the official `v0.7.0` `model.onnx` (verified bit-identical `max |diff| == 0.0` against the full graph's vocals output over 300 hops). The Drums and Bass branches were omitted to reduce model size (~30.5 MB -> ~10.6 MB) and inference cost for speech/vocal preservation.

## Terms Summary
1. **Non-Commercial:** You may NOT use these weights for commercial purposes.
2. **Attribution:** You must give appropriate credit, provide a link to the license, and indicate if changes were made.
3. **ShareAlike:** If you remix, transform, or build upon the weights, you must distribute your contributions under the same `CC BY-NC-SA 4.0` license.
