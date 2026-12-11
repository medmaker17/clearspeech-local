//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

type winOrtBackend struct {
	dll     *syscall.LazyDLL
	api     uintptr
	env     uintptr
	memInfo uintptr
}

type winOrtSession struct {
	b        *winOrtBackend
	sess     uintptr
	inNames  []*byte
	outNames []*byte
}

func ortFn(api uintptr, idx int) uintptr {
	return *(*uintptr)(unsafe.Pointer(api + uintptr(idx)*unsafe.Sizeof(uintptr(0))))
}

func (b *winOrtBackend) statusErr(st uintptr) error {
	if st == 0 {
		return nil
	}
	msgPtr, _, _ := syscall.SyscallN(ortFn(b.api, ortIdxGetErrorMessage), st)
	msg := cstrToString(msgPtr)
	syscall.SyscallN(ortFn(b.api, ortIdxReleaseStatus), st)
	return fmt.Errorf("ORT: %s", msg)
}

func cstrToString(p uintptr) string {
	if p == 0 {
		return ""
	}
	var bs []byte
	for i := uintptr(0); i < 1024; i++ {
		ch := *(*byte)(unsafe.Pointer(p + i))
		if ch == 0 {
			break
		}
		bs = append(bs, ch)
	}
	return string(bs)
}

func makeCString(s string) *byte {
	b := make([]byte, len(s)+1)
	copy(b, s)
	return &b[0]
}

func ensureWindowsOrtDll() (string, error) {
	base := os.Getenv("LOCALAPPDATA")
	if base == "" {
		base = os.TempDir()
	}
	dir := filepath.Join(base, "ClearSpeechLocal", "runtime", "0.2.4")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	_ = os.WriteFile(filepath.Join(dir, "LICENSE"), []byte(embeddedAppLicense), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "THIRD_PARTY_NOTICES.md"), []byte(embeddedThirdPartyNotices), 0o644)
	licDir := filepath.Join(dir, "licenses")
	if err := os.MkdirAll(licDir, 0o755); err == nil {
		if entries, err := embeddedLicenseFiles.ReadDir("embedded/licenses"); err == nil {
			for _, e := range entries {
				if !e.IsDir() {
					if data, err := embeddedLicenseFiles.ReadFile("embedded/licenses/" + e.Name()); err == nil {
						_ = os.WriteFile(filepath.Join(licDir, e.Name()), data, 0o644)
					}
				}
			}
		}
	}
	dllPath := filepath.Join(dir, "onnxruntime.dll")
	if info, err := os.Stat(dllPath); err == nil && info.Size() == int64(len(embeddedOrtDll)) {
		return dllPath, nil
	}
	if err := os.WriteFile(dllPath, embeddedOrtDll, 0o755); err != nil {
		return "", err
	}
	return dllPath, nil
}

func NewOrtBackend() (OrtBackend, error) {
	dllPath, err := ensureWindowsOrtDll()
	if err != nil {
		return nil, err
	}
	dll := syscall.NewLazyDLL(dllPath)
	if err := dll.Load(); err != nil {
		return nil, err
	}
	getApiBase := dll.NewProc("OrtGetApiBase")
	basePtr, _, _ := getApiBase.Call()
	if basePtr == 0 {
		return nil, fmt.Errorf("OrtGetApiBase returned NULL")
	}
	getApiFn := *(*uintptr)(unsafe.Pointer(basePtr))
	apiPtr, _, _ := syscall.SyscallN(getApiFn, 21)
	if apiPtr == 0 {
		return nil, fmt.Errorf("GetApi(21) returned NULL")
	}

	b := &winOrtBackend{dll: dll, api: apiPtr}
	logId := makeCString("ClearSpeech")
	st, _, _ := syscall.SyscallN(ortFn(apiPtr, ortIdxCreateEnv), 2, uintptr(unsafe.Pointer(logId)), uintptr(unsafe.Pointer(&b.env)))
	if err := b.statusErr(st); err != nil {
		return nil, err
	}
	st, _, _ = syscall.SyscallN(ortFn(apiPtr, ortIdxCreateCpuMemoryInfo), 1, 0, uintptr(unsafe.Pointer(&b.memInfo)))
	if err := b.statusErr(st); err != nil {
		syscall.SyscallN(ortFn(apiPtr, ortIdxReleaseEnv), b.env)
		return nil, err
	}
	return b, nil
}

func (b *winOrtBackend) Close() {
	if b.memInfo != 0 {
		syscall.SyscallN(ortFn(b.api, ortIdxReleaseMemoryInfo), b.memInfo)
		b.memInfo = 0
	}
	if b.env != 0 {
		syscall.SyscallN(ortFn(b.api, ortIdxReleaseEnv), b.env)
		b.env = 0
	}
}

func (b *winOrtBackend) NewSession(modelBytes []byte, inputNames, outputNames []string) (OrtSession, error) {
	var opts uintptr
	st, _, _ := syscall.SyscallN(ortFn(b.api, ortIdxCreateSessionOptions), uintptr(unsafe.Pointer(&opts)))
	if err := b.statusErr(st); err != nil {
		return nil, err
	}
	defer syscall.SyscallN(ortFn(b.api, ortIdxReleaseSessionOptions), opts)

	syscall.SyscallN(ortFn(b.api, ortIdxSetIntraOpNumThreads), opts, 1)
	syscall.SyscallN(ortFn(b.api, ortIdxSetSessionGraphOptimizationLevel), opts, 99)

	var sess uintptr
	st, _, _ = syscall.SyscallN(
		ortFn(b.api, ortIdxCreateSessionFromArray),
		b.env,
		uintptr(unsafe.Pointer(&modelBytes[0])),
		uintptr(len(modelBytes)),
		opts,
		uintptr(unsafe.Pointer(&sess)),
	)
	if err := b.statusErr(st); err != nil {
		return nil, err
	}

	s := &winOrtSession{
		b:        b,
		sess:     sess,
		inNames:  make([]*byte, len(inputNames)),
		outNames: make([]*byte, len(outputNames)),
	}
	for i, n := range inputNames {
		s.inNames[i] = makeCString(n)
	}
	for i, n := range outputNames {
		s.outNames[i] = makeCString(n)
	}
	return s, nil
}

func (s *winOrtSession) Close() {
	if s.sess != 0 {
		syscall.SyscallN(ortFn(s.b.api, ortIdxReleaseSession), s.sess)
		s.sess = 0
	}
}

func (s *winOrtSession) Run(inputs [][]float32, inputShapes [][]int64, outputSizes []int) ([][]float32, error) {
	nIn := len(inputs)
	nOut := len(outputSizes)
	inVals := make([]uintptr, nIn)
	outVals := make([]uintptr, nOut)

	for i := 0; i < nIn; i++ {
		st, _, _ := syscall.SyscallN(
			ortFn(s.b.api, ortIdxCreateTensorWithDataAsOrtValue),
			s.b.memInfo,
			uintptr(unsafe.Pointer(&inputs[i][0])),
			uintptr(len(inputs[i])*4),
			uintptr(unsafe.Pointer(&inputShapes[i][0])),
			uintptr(len(inputShapes[i])),
			1, // ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT
			uintptr(unsafe.Pointer(&inVals[i])),
		)
		if err := s.b.statusErr(st); err != nil {
			for j := 0; j < i; j++ {
				syscall.SyscallN(ortFn(s.b.api, ortIdxReleaseValue), inVals[j])
			}
			return nil, err
		}
	}

	st, _, _ := syscall.SyscallN(
		ortFn(s.b.api, ortIdxRun),
		s.sess,
		0,
		uintptr(unsafe.Pointer(&s.inNames[0])),
		uintptr(unsafe.Pointer(&inVals[0])),
		uintptr(nIn),
		uintptr(unsafe.Pointer(&s.outNames[0])),
		uintptr(nOut),
		uintptr(unsafe.Pointer(&outVals[0])),
	)
	for i := 0; i < nIn; i++ {
		syscall.SyscallN(ortFn(s.b.api, ortIdxReleaseValue), inVals[i])
	}
	if err := s.b.statusErr(st); err != nil {
		for i := 0; i < nOut; i++ {
			if outVals[i] != 0 {
				syscall.SyscallN(ortFn(s.b.api, ortIdxReleaseValue), outVals[i])
			}
		}
		return nil, err
	}

	outs := make([][]float32, nOut)
	for i := 0; i < nOut; i++ {
		var rawPtr uintptr
		st, _, _ := syscall.SyscallN(ortFn(s.b.api, ortIdxGetTensorMutableData), outVals[i], uintptr(unsafe.Pointer(&rawPtr)))
		if err := s.b.statusErr(st); err != nil {
			for j := i; j < nOut; j++ {
				if outVals[j] != 0 {
					syscall.SyscallN(ortFn(s.b.api, ortIdxReleaseValue), outVals[j])
				}
			}
			return nil, err
		}
		outs[i] = make([]float32, outputSizes[i])
		src := unsafe.Slice((*float32)(unsafe.Pointer(rawPtr)), outputSizes[i])
		copy(outs[i], src)
		syscall.SyscallN(ortFn(s.b.api, ortIdxReleaseValue), outVals[i])
	}
	return outs, nil
}
