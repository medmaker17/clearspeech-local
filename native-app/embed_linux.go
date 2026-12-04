//go:build linux

package main

import (
	"fmt"
	"os"
	"path/filepath"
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
