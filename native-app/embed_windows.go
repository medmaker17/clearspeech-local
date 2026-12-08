//go:build windows

package main

import (
	"embed"
	"fmt"
	"strings"
)

//go:embed embedded/onnxruntime.dll
var embeddedOrtDll []byte

//go:embed embedded/fastenhancer_s.onnx
var embeddedFastEnhancerS []byte

//go:embed embedded/fastenhancer_t.onnx
var embeddedFastEnhancerT []byte

//go:embed embedded/gtcrn_simple.onnx
var embeddedGtcrn []byte

//go:embed embedded/LICENSE
var embeddedAppLicense string

//go:embed embedded/THIRD_PARTY_NOTICES.md
var embeddedThirdPartyNotices string

//go:embed embedded/licenses
var embeddedLicenseFiles embed.FS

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

func loadLicenseNotices() string {
	var sb strings.Builder
	sb.WriteString("=== THIRD_PARTY_NOTICES.md ===\n")
	sb.WriteString(embeddedThirdPartyNotices)
	sb.WriteString("\n\n=== LICENSE ===\n")
	sb.WriteString(embeddedAppLicense)
	sb.WriteString("\n")
	return sb.String()
}
