//go:build windows

package main

import (
	_ "embed"
	"fmt"
)

//go:embed embedded/onnxruntime.dll
var embeddedOrtDll []byte

//go:embed embedded/fastenhancer_s.onnx
var embeddedFastEnhancerS []byte

//go:embed embedded/fastenhancer_t.onnx
var embeddedFastEnhancerT []byte

//go:embed embedded/gtcrn_simple.onnx
var embeddedGtcrn []byte

func loadModelBytes(modelID EngineModelID) ([]byte, error) {
	switch modelID {
	case ModelFastEnhancerS:
		return embeddedFastEnhancerS, nil
	case ModelFastEnhancerT:
		return embeddedFastEnhancerT, nil
	case ModelGTCRN:
		return embeddedGtcrn, nil
	default:
		return nil, fmt.Errorf("unknown model %s", modelID)
	}
}
