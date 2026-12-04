//go:build windows

package main

import (
	"fmt"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

type AudioDevice struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

var (
	ole32              = syscall.NewLazyDLL("ole32.dll")
	procCoInitEx       = ole32.NewProc("CoInitializeEx")
	procCoUninit       = ole32.NewProc("CoUninitialize")
	procCoCreateInst   = ole32.NewProc("CoCreateInstance")
	procCoTaskMemFree  = ole32.NewProc("CoTaskMemFree")
	procPropVariantClr = ole32.NewProc("PropVariantClear")
)

type winGUID struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

var (
	clsidMMDeviceEnumerator = winGUID{0xBCDE0395, 0xE52F, 0x467C, [8]byte{0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E}}
	iidIMMDeviceEnumerator  = winGUID{0xA95664D2, 0x9614, 0x4F35, [8]byte{0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6}}
	iidIAudioClient         = winGUID{0x1CB9AD4C, 0xDBFA, 0x4C32, [8]byte{0xB1, 0x78, 0xC2, 0xF5, 0x68, 0xA7, 0x03, 0xB2}}
	iidIAudioCaptureClient  = winGUID{0xC8ADBD64, 0xE71E, 0x48A0, [8]byte{0xA4, 0xDE, 0x18, 0x5C, 0x39, 0x5C, 0xD3, 0x17}}
	iidIAudioRenderClient   = winGUID{0xF294ACFC, 0x3146, 0x4483, [8]byte{0xA7, 0xBF, 0xAD, 0xDC, 0xA7, 0xC2, 0x60, 0xE2}}
	pkeyFriendlyName        = struct {
		fmtid winGUID
		pid   uint32
	}{winGUID{0xA45C254E, 0xDF1C, 0x4EFD, [8]byte{0x80, 0x20, 0x67, 0xD1, 0x46, 0xA8, 0x50, 0xE0}}, 14}
)

type waveFormatExtensible struct {
	WFormatTag      uint16
	NChannels       uint16
	NSamplesPerSec  uint32
	NAvgBytesPerSec uint32
	NBlockAlign     uint16
	WBitsPerSample  uint16
	CbSize          uint16
	WValidBits      uint16
	DwChannelMask   uint32
	SubFormat       winGUID
}

var ksdataformatSubTypeIEEEFloat = winGUID{0x00000003, 0x0000, 0x0010, [8]byte{0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}}

func comMethod(obj uintptr, idx int) uintptr {
	vtbl := *(*uintptr)(unsafe.Pointer(obj))
	return *(*uintptr)(unsafe.Pointer(vtbl + uintptr(idx)*unsafe.Sizeof(uintptr(0))))
}

func comRelease(obj uintptr) {
	if obj != 0 {
		syscall.SyscallN(comMethod(obj, 2), obj)
	}
}

func utf16PtrToString(p uintptr) string {
	if p == 0 {
		return ""
	}
	var u []uint16
	for i := uintptr(0); i < 512; i++ {
		c := *(*uint16)(unsafe.Pointer(p + i*2))
		if c == 0 {
			break
		}
		u = append(u, c)
	}
	return syscall.UTF16ToString(u)
}

func createEnumerator() (uintptr, error) {
	var enumPtr uintptr
	hr, _, _ := procCoCreateInst.Call(
		uintptr(unsafe.Pointer(&clsidMMDeviceEnumerator)),
		0,
		23, // CLSCTX_ALL
		uintptr(unsafe.Pointer(&iidIMMDeviceEnumerator)),
		uintptr(unsafe.Pointer(&enumPtr)),
	)
	if int32(hr) < 0 {
		return 0, fmt.Errorf("CoCreateInstance(MMDeviceEnumerator) failed: 0x%x", uint32(hr))
	}
	return enumPtr, nil
}

func getDeviceByID(enumPtr uintptr, devID string) (uintptr, error) {
	var devPtr uintptr
	if devID == "" {
		// GetDefaultAudioEndpoint(eRender=0, eConsole=0, &dev) -> index 4
		hr, _, _ := syscall.SyscallN(comMethod(enumPtr, 4), enumPtr, 0, 0, uintptr(unsafe.Pointer(&devPtr)))
		if int32(hr) < 0 {
			return 0, fmt.Errorf("GetDefaultAudioEndpoint failed: 0x%x", uint32(hr))
		}
		return devPtr, nil
	}
	u16, err := syscall.UTF16PtrFromString(devID)
	if err != nil {
		return 0, err
	}
	// GetDevice(pwstrId, &dev) -> index 5
	hr, _, _ := syscall.SyscallN(comMethod(enumPtr, 5), enumPtr, uintptr(unsafe.Pointer(u16)), uintptr(unsafe.Pointer(&devPtr)))
	if int32(hr) < 0 {
		return 0, fmt.Errorf("GetDevice failed: 0x%x", uint32(hr))
	}
	return devPtr, nil
}

func ListAudioDevices() ([]AudioDevice, error) {
	procCoInitEx.Call(0, 0)
	defer procCoUninit.Call()

	enumPtr, err := createEnumerator()
	if err != nil {
		return nil, err
	}
	defer comRelease(enumPtr)

	var colPtr uintptr
	// EnumAudioEndpoints(eRender=0, DEVICE_STATE_ACTIVE=1, &col) -> index 3
	hr, _, _ := syscall.SyscallN(comMethod(enumPtr, 3), enumPtr, 0, 1, uintptr(unsafe.Pointer(&colPtr)))
	if int32(hr) < 0 {
		return nil, fmt.Errorf("EnumAudioEndpoints failed: 0x%x", uint32(hr))
	}
	defer comRelease(colPtr)

	var count uint32
	// GetCount -> index 3
	syscall.SyscallN(comMethod(colPtr, 3), colPtr, uintptr(unsafe.Pointer(&count)))
	var devs []AudioDevice
	for i := uint32(0); i < count; i++ {
		var devPtr uintptr
		// Item -> index 4
		hr, _, _ := syscall.SyscallN(comMethod(colPtr, 4), colPtr, uintptr(i), uintptr(unsafe.Pointer(&devPtr)))
		if int32(hr) < 0 || devPtr == 0 {
			continue
		}
		var idPtr uintptr
		// GetId -> index 5
		syscall.SyscallN(comMethod(devPtr, 5), devPtr, uintptr(unsafe.Pointer(&idPtr)))
		id := utf16PtrToString(idPtr)
		if idPtr != 0 {
			procCoTaskMemFree.Call(idPtr)
		}
		name := id
		var propStore uintptr
		// OpenPropertyStore(STGM_READ=0, &store) -> index 4
		hr, _, _ = syscall.SyscallN(comMethod(devPtr, 4), devPtr, 0, uintptr(unsafe.Pointer(&propStore)))
		if int32(hr) >= 0 && propStore != 0 {
			var pv [24]byte
			// GetValue -> index 5
			hr, _, _ = syscall.SyscallN(comMethod(propStore, 5), propStore, uintptr(unsafe.Pointer(&pkeyFriendlyName)), uintptr(unsafe.Pointer(&pv[0])))
			if int32(hr) >= 0 {
				vt := *(*uint16)(unsafe.Pointer(&pv[0]))
				if vt == 31 { // VT_LPWSTR
					pStr := *(*uintptr)(unsafe.Pointer(&pv[8]))
					if s := utf16PtrToString(pStr); s != "" {
						name = s
					}
				}
				procPropVariantClr.Call(uintptr(unsafe.Pointer(&pv[0])))
			}
			comRelease(propStore)
		}
		comRelease(devPtr)
		devs = append(devs, AudioDevice{ID: id, Name: name})
	}
	return devs, nil
}

type AudioRunner struct {
	mu      sync.Mutex
	running bool
	stopCh  chan struct{}
}

func NewAudioRunner() *AudioRunner {
	return &AudioRunner{}
}

func makeFloat48kStereoFormat() waveFormatExtensible {
	return waveFormatExtensible{
		WFormatTag:      0xFFFE,
		NChannels:       2,
		NSamplesPerSec:  48000,
		NAvgBytesPerSec: 48000 * 8,
		NBlockAlign:     8,
		WBitsPerSample:  32,
		CbSize:          22,
		WValidBits:      32,
		DwChannelMask:   3,
		SubFormat:       ksdataformatSubTypeIEEEFloat,
	}
}

func (a *AudioRunner) Start(ort OrtBackend, captureDev, outputDev string, state *AppState) error {
	a.Stop()

	a.mu.Lock()
	a.running = true
	a.stopCh = make(chan struct{})
	stopCh := a.stopCh
	a.mu.Unlock()

	errCh := make(chan error, 1)
	go func() {
		procCoInitEx.Call(0, 0)
		defer procCoUninit.Call()

		enumPtr, err := createEnumerator()
		if err != nil {
			errCh <- err
			return
		}
		defer comRelease(enumPtr)

		capDevPtr, err := getDeviceByID(enumPtr, captureDev)
		if err != nil {
			errCh <- err
			return
		}
		defer comRelease(capDevPtr)

		outDevPtr, err := getDeviceByID(enumPtr, outputDev)
		if err != nil {
			errCh <- err
			return
		}
		defer comRelease(outDevPtr)

		var capClient, outClient uintptr
		// IMMDevice::Activate -> index 3
		hr, _, _ := syscall.SyscallN(comMethod(capDevPtr, 3), capDevPtr, uintptr(unsafe.Pointer(&iidIAudioClient)), 23, 0, uintptr(unsafe.Pointer(&capClient)))
		if int32(hr) < 0 {
			errCh <- fmt.Errorf("Activate capture IAudioClient failed: 0x%x", uint32(hr))
			return
		}
		defer comRelease(capClient)

		hr, _, _ = syscall.SyscallN(comMethod(outDevPtr, 3), outDevPtr, uintptr(unsafe.Pointer(&iidIAudioClient)), 23, 0, uintptr(unsafe.Pointer(&outClient)))
		if int32(hr) < 0 {
			errCh <- fmt.Errorf("Activate render IAudioClient failed: 0x%x", uint32(hr))
			return
		}
		defer comRelease(outClient)

		wfx := makeFloat48kStereoFormat()
		// Initialize(SHARE_MODE=0, flags, hnsBufferDuration=400000 (40ms), 0, &wfx, NULL) -> index 3
		const flagsLoopback = 0x00020000 | 0x80000000 | 0x08000000 // LOOPBACK | AUTOCONVERTPCM | SRC_DEFAULT_QUALITY
		const flagsRender = 0x80000000 | 0x08000000
		hr, _, _ = syscall.SyscallN(comMethod(capClient, 3), capClient, 0, flagsLoopback, 500000, 0, uintptr(unsafe.Pointer(&wfx)), 0)
		if int32(hr) < 0 {
			errCh <- fmt.Errorf("Capture Initialize failed: 0x%x", uint32(hr))
			return
		}
		hr, _, _ = syscall.SyscallN(comMethod(outClient, 3), outClient, 0, flagsRender, 500000, 0, uintptr(unsafe.Pointer(&wfx)), 0)
		if int32(hr) < 0 {
			errCh <- fmt.Errorf("Render Initialize failed: 0x%x", uint32(hr))
			return
		}

		var capSvc, outSvc uintptr
		// GetService -> index 14
		hr, _, _ = syscall.SyscallN(comMethod(capClient, 14), capClient, uintptr(unsafe.Pointer(&iidIAudioCaptureClient)), uintptr(unsafe.Pointer(&capSvc)))
		if int32(hr) < 0 {
			errCh <- fmt.Errorf("GetService(IAudioCaptureClient) failed: 0x%x", uint32(hr))
			return
		}
		defer comRelease(capSvc)

		hr, _, _ = syscall.SyscallN(comMethod(outClient, 14), outClient, uintptr(unsafe.Pointer(&iidIAudioRenderClient)), uintptr(unsafe.Pointer(&outSvc)))
		if int32(hr) < 0 {
			errCh <- fmt.Errorf("GetService(IAudioRenderClient) failed: 0x%x", uint32(hr))
			return
		}
		defer comRelease(outSvc)

		var outBufFrames uint32
		// GetBufferSize -> index 4
		syscall.SyscallN(comMethod(outClient, 4), outClient, uintptr(unsafe.Pointer(&outBufFrames)))

		// Start -> index 10
		syscall.SyscallN(comMethod(capClient, 10), capClient)
		syscall.SyscallN(comMethod(outClient, 10), outClient)
		defer syscall.SyscallN(comMethod(capClient, 11), capClient)
		defer syscall.SyscallN(comMethod(outClient, 11), outClient)

		var eng *NeuralEngine
		var curModel EngineModelID
		mixer := NewDelayMixer(512)
		loadEng := func(id EngineModelID) error {
			b, err := loadModelBytes(id)
			if err != nil {
				return err
			}
			next, err := NewNeuralEngine(ort, id, b)
			if err != nil {
				return err
			}
			if eng != nil {
				eng.Close()
			}
			eng = next
			curModel = id
			mixer.SetDelay(eng.DelaySamples48k)
			return nil
		}
		if err := loadEng(state.GetModel()); err != nil {
			errCh <- err
			return
		}
		defer func() {
			if eng != nil {
				eng.Close()
			}
		}()

		errCh <- nil

		var fifoL, fifoR []float32
		for {
			select {
			case <-stopCh:
				return
			default:
			}

			wantModel := state.GetModel()
			if wantModel != curModel {
				if err := loadEng(wantModel); err != nil {
					state.SetError(err.Error())
				}
			}

			var packetLen uint32
			// IAudioCaptureClient::GetNextPacketSize -> index 5
			syscall.SyscallN(comMethod(capSvc, 5), capSvc, uintptr(unsafe.Pointer(&packetLen)))
			if packetLen == 0 {
				time.Sleep(3 * time.Millisecond)
				continue
			}

			for packetLen > 0 {
				var dataPtr uintptr
				var framesRead, flags uint32
				// GetBuffer -> index 3
				hr, _, _ := syscall.SyscallN(comMethod(capSvc, 3), capSvc, uintptr(unsafe.Pointer(&dataPtr)), uintptr(unsafe.Pointer(&framesRead)), uintptr(unsafe.Pointer(&flags)), 0, 0)
				if int32(hr) < 0 {
					break
				}
				if framesRead > 0 {
					if (flags & 2) != 0 { // AUDCLNT_BUFFERFLAGS_SILENT
						for i := uint32(0); i < framesRead; i++ {
							fifoL = append(fifoL, 0)
							fifoR = append(fifoR, 0)
						}
					} else if dataPtr != 0 {
						samples := unsafe.Slice((*float32)(unsafe.Pointer(dataPtr)), int(framesRead)*2)
						for i := 0; i < int(framesRead); i++ {
							fifoL = append(fifoL, samples[i*2])
							fifoR = append(fifoR, samples[i*2+1])
						}
					}
				}
				// ReleaseBuffer -> index 4
				syscall.SyscallN(comMethod(capSvc, 4), capSvc, uintptr(framesRead))
				syscall.SyscallN(comMethod(capSvc, 5), capSvc, uintptr(unsafe.Pointer(&packetLen)))
			}

			hop := eng.WorkletHopSize
			for len(fifoL) >= hop {
				inL := fifoL[:hop]
				inR := fifoR[:hop]
				wetL := make([]float32, hop)
				wetR := make([]float32, hop)
				outL := make([]float32, hop)
				outR := make([]float32, hop)

				ms, err := eng.ProcessHop(inL, inR, wetL, wetR)
				if err != nil {
					state.SetError(err.Error())
					return
				}
				mixer.SetBypass(state.GetBypass())
				mixer.SetWetMix(state.GetWetMix())
				mixer.Process(inL, inR, wetL, wetR, outL, outR)

				fifoL = fifoL[hop:]
				fifoR = fifoR[hop:]

				// Write to WASAPI render buffer
				var pad uint32
				syscall.SyscallN(comMethod(outClient, 6), outClient, uintptr(unsafe.Pointer(&pad)))
				avail := int(outBufFrames) - int(pad)
				if avail >= hop {
					var rPtr uintptr
					hr, _, _ := syscall.SyscallN(comMethod(outSvc, 3), outSvc, uintptr(hop), uintptr(unsafe.Pointer(&rPtr)))
					if int32(hr) >= 0 && rPtr != 0 {
						dst := unsafe.Slice((*float32)(unsafe.Pointer(rPtr)), hop*2)
						for i := 0; i < hop; i++ {
							dst[i*2] = outL[i]
							dst[i*2+1] = outR[i]
						}
						syscall.SyscallN(comMethod(outSvc, 4), outSvc, uintptr(hop), 0)
					}
				}

				hopMs := float64(hop) / 48.0
				state.UpdateTelemetry(ms, ms/hopMs, float64(eng.DelaySamples48k)/48.0)
			}
		}
	}()

	return <-errCh
}

func (a *AudioRunner) Stop() {
	a.mu.Lock()
	if !a.running {
		a.mu.Unlock()
		return
	}
	a.running = false
	close(a.stopCh)
	a.mu.Unlock()
}
