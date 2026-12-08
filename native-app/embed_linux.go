//go:build linux

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func loadModelBytes(modelID EngineModelID) ([]byte, error) {
	fileMap := map[EngineModelID]string{
		ModelFastEnhancerS: "fastenhancer_s.onnx",
		ModelFastEnhancerT: "fastenhancer_t.onnx",
		ModelGTCRN:         "gtcrn_simple.onnx",
	}
	name, ok := fileMap[modelID]
	if !ok {
		return nil, fmt.Errorf("unknown model %s", modelID)
	}
	exe, _ := os.Executable()
	exeDir := filepath.Dir(exe)
	candidates := []string{
		filepath.Join(exeDir, "../share/clearspeech/models", name),
		filepath.Join(exeDir, "models", name),
		filepath.Join(exeDir, "../models/permissive", name),
		filepath.Join("models/permissive", name),
	}
	for _, c := range candidates {
		if b, err := os.ReadFile(c); err == nil && len(b) > 0 {
			return b, nil
		}
	}
	return nil, fmt.Errorf("model file %s not found", name)
}

func loadLicenseNotices() string {
	exe, _ := os.Executable()
	exeDir := filepath.Dir(exe)
	docBases := []string{
		filepath.Join(exeDir, "../share/doc/clearspeech"),
		filepath.Join(exeDir, ".."),
		".",
	}
	var sb strings.Builder
	for _, base := range docBases {
		noticesPath := filepath.Join(base, "THIRD_PARTY_NOTICES.md")
		licPath := filepath.Join(base, "LICENSE")
		if b, err := os.ReadFile(noticesPath); err == nil && len(b) > 0 {
			sb.WriteString("=== THIRD_PARTY_NOTICES.md ===\n")
			sb.Write(b)
			sb.WriteString("\n\n")
			if lb, err := os.ReadFile(licPath); err == nil {
				sb.WriteString("=== LICENSE ===\n")
				sb.Write(lb)
				sb.WriteString("\n")
			}
			return sb.String()
		}
	}
	return "ClearSpeech Local (MIT) - see LICENSE and THIRD_PARTY_NOTICES.md in repository.\n"
}
