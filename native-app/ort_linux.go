//go:build linux

package main

/*
#cgo LDFLAGS: -ldl
#include <stdlib.h>
#include <stdint.h>

void* cs_ort_init(const char* so_path, char* errbuf, size_t errlen);
void cs_ort_close(void* handle);
void* cs_ort_new_session(void* handle, const void* model_bytes, size_t model_len,
  const char** in_names, size_t num_in, const char** out_names, size_t num_out,
  char* errbuf, size_t errlen);
void cs_ort_free_session(void* shandle);
int cs_ort_run(void* shandle, const float** in_ptrs, const size_t* in_elems,
  const int64_t* flat_shapes, const size_t* shape_lens, float** out_ptrs,
  const size_t* out_elems, char* errbuf, size_t errlen);
*/
import "C"
import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"unsafe"
)

type linuxOrtBackend struct {
	handle unsafe.Pointer
}

type linuxOrtSession struct {
	shandle unsafe.Pointer
}

func resolveLinuxOrtPath() string {
	exe, _ := os.Executable()
	exeDir := filepath.Dir(exe)
	candidates := []string{
		filepath.Join(exeDir, "../lib/libonnxruntime.so"),
		filepath.Join(exeDir, "libonnxruntime.so"),
		filepath.Join(exeDir, "../.native-cache/ort-1.22.0/linux-x64/libonnxruntime.so"),
		"libonnxruntime.so",
	}
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			return c
		}
	}
	return "libonnxruntime.so"
}

func NewOrtBackend() (OrtBackend, error) {
	soPath := resolveLinuxOrtPath()
	cPath := C.CString(soPath)
	defer C.free(unsafe.Pointer(cPath))

	var errBuf [512]C.char
	h := C.cs_ort_init(cPath, &errBuf[0], 512)
	if h == nil {
		return nil, fmt.Errorf("%s", C.GoString(&errBuf[0]))
	}
	return &linuxOrtBackend{handle: h}, nil
}

func (b *linuxOrtBackend) Close() {
	if b.handle != nil {
		C.cs_ort_close(b.handle)
		b.handle = nil
	}
}

func (b *linuxOrtBackend) NewSession(modelBytes []byte, inputNames, outputNames []string) (OrtSession, error) {
	cIn := make([]*C.char, len(inputNames))
	for i, s := range inputNames {
		cIn[i] = C.CString(s)
		defer C.free(unsafe.Pointer(cIn[i]))
	}
	cOut := make([]*C.char, len(outputNames))
	for i, s := range outputNames {
		cOut[i] = C.CString(s)
		defer C.free(unsafe.Pointer(cOut[i]))
	}

	var errBuf [512]C.char
	sh := C.cs_ort_new_session(
		b.handle,
		unsafe.Pointer(&modelBytes[0]),
		C.size_t(len(modelBytes)),
		&cIn[0],
		C.size_t(len(cIn)),
		&cOut[0],
		C.size_t(len(cOut)),
		&errBuf[0],
		512,
	)
	if sh == nil {
		return nil, fmt.Errorf("%s", C.GoString(&errBuf[0]))
	}
	return &linuxOrtSession{shandle: sh}, nil
}

func (s *linuxOrtSession) Close() {
	if s.shandle != nil {
		C.cs_ort_free_session(s.shandle)
		s.shandle = nil
	}
}

func (s *linuxOrtSession) Run(inputs [][]float32, inputShapes [][]int64, outputSizes []int) ([][]float32, error) {
	nIn := len(inputs)
	nOut := len(outputSizes)

	var pinner runtime.Pinner
	defer pinner.Unpin()

	inPtrs := (*[64]*C.float)(C.malloc(C.size_t(nIn) * C.size_t(unsafe.Sizeof((*C.float)(nil)))))
	defer C.free(unsafe.Pointer(inPtrs))
	inElems := make([]C.size_t, nIn)
	shapeLens := make([]C.size_t, nIn)
	var flatShapes []C.int64_t

	for i := 0; i < nIn; i++ {
		pinner.Pin(&inputs[i][0])
		inPtrs[i] = (*C.float)(unsafe.Pointer(&inputs[i][0]))
		inElems[i] = C.size_t(len(inputs[i]))
		shapeLens[i] = C.size_t(len(inputShapes[i]))
		for _, d := range inputShapes[i] {
			flatShapes = append(flatShapes, C.int64_t(d))
		}
	}

	outs := make([][]float32, nOut)
	outPtrs := (*[64]*C.float)(C.malloc(C.size_t(nOut) * C.size_t(unsafe.Sizeof((*C.float)(nil)))))
	defer C.free(unsafe.Pointer(outPtrs))
	outElems := make([]C.size_t, nOut)
	for i := 0; i < nOut; i++ {
		outs[i] = make([]float32, outputSizes[i])
		pinner.Pin(&outs[i][0])
		outPtrs[i] = (*C.float)(unsafe.Pointer(&outs[i][0]))
		outElems[i] = C.size_t(outputSizes[i])
	}

	var errBuf [512]C.char
	rc := C.cs_ort_run(
		s.shandle,
		(**C.float)(unsafe.Pointer(inPtrs)),
		&inElems[0],
		&flatShapes[0],
		&shapeLens[0],
		(**C.float)(unsafe.Pointer(outPtrs)),
		&outElems[0],
		&errBuf[0],
		512,
	)
	if rc != 0 {
		return nil, fmt.Errorf("%s", C.GoString(&errBuf[0]))
	}
	return outs, nil
}
