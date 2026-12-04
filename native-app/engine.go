package main

import (
	"fmt"
	"math"
	"time"
)

type EngineModelID string

const (
	ModelFastEnhancerS EngineModelID = "fastenhancer_s"
	ModelFastEnhancerT EngineModelID = "fastenhancer_t"
	ModelGTCRN         EngineModelID = "gtcrn"
)

type cacheSpec struct {
	inName  string
	outName string
	shape   []int64
	size    int
}

var feSCaches = []cacheSpec{
	{"cache_in_0", "cache_out_0", []int64{1, 512}, 512},
	{"cache_in_1", "cache_out_1", []int64{1, 512}, 512},
	{"cache_in_2", "cache_out_2", []int64{1, 48, 48}, 48 * 48},
	{"cache_in_3", "cache_out_3", []int64{1, 48, 48}, 48 * 48},
	{"cache_in_4", "cache_out_4", []int64{1, 48, 48}, 48 * 48},
}

var feTCaches = []cacheSpec{
	{"cache_in_0", "cache_out_0", []int64{1, 512}, 512},
	{"cache_in_1", "cache_out_1", []int64{1, 512}, 512},
	{"cache_in_2", "cache_out_2", []int64{1, 24, 20}, 24 * 20},
	{"cache_in_3", "cache_out_3", []int64{1, 24, 20}, 24 * 20},
}

var gtcrnCaches = []cacheSpec{
	{"conv_cache", "conv_cache_out", []int64{2, 1, 16, 16, 33}, 2 * 1 * 16 * 16 * 33},
	{"tra_cache", "tra_cache_out", []int64{2, 3, 1, 1, 16}, 2 * 3 * 1 * 1 * 16},
	{"inter_cache", "inter_cache_out", []int64{2, 1, 33, 16}, 2 * 1 * 33 * 16},
}

type NeuralEngine struct {
	ModelID          EngineModelID
	WorkletHopSize   int
	DelaySamples48k  int
	sess             OrtSession
	cachesL          [][]float32
	cachesR          [][]float32
	specs            []cacheSpec
	inNames          []string
	outNames         []string
	inShapes         [][]int64
	outSizes         []int

	// GTCRN STFT + 3:1 resampler buffers
	fft       *Fft512
	win       []float32
	resampler *Resampler3to1
	inBufL    [fftLen512]float32
	inBufR    [fftLen512]float32
	outBufL   [fftLen512]float32
	outBufR   [fftLen512]float32
	windowed  [fftLen512]float32
	specRi    []float32
	timeFrame [fftLen512]float32
	engInL    [256]float32
	engInR    [256]float32
	engOutL   [256]float32
	engOutR   [256]float32
}

func NewNeuralEngine(ort OrtBackend, modelID EngineModelID, modelBytes []byte) (*NeuralEngine, error) {
	e := &NeuralEngine{ModelID: modelID}

	switch modelID {
	case ModelFastEnhancerS:
		e.WorkletHopSize = 512
		e.DelaySamples48k = 512
		e.specs = feSCaches
		e.inNames = []string{"wav_in"}
		e.outNames = []string{"wav_out"}
		e.inShapes = [][]int64{{1, 512}}
		e.outSizes = []int{512}
	case ModelFastEnhancerT:
		e.WorkletHopSize = 512
		e.DelaySamples48k = 512
		e.specs = feTCaches
		e.inNames = []string{"wav_in"}
		e.outNames = []string{"wav_out"}
		e.inShapes = [][]int64{{1, 512}}
		e.outSizes = []int{512}
	case ModelGTCRN:
		e.WorkletHopSize = 768
		e.DelaySamples48k = 256*3 + 24
		e.specs = gtcrnCaches
		e.inNames = []string{"mix"}
		e.outNames = []string{"enh"}
		e.inShapes = [][]int64{{1, freqBins512, 1, 2}}
		e.outSizes = []int{freqBins512 * 2}
		e.fft = NewFft512()
		e.win = createSqrtHannWindow512()
		e.resampler = NewResampler3to1()
		e.specRi = make([]float32, freqBins512*2)
	default:
		return nil, fmt.Errorf("unsupported model: %s", modelID)
	}

	for _, c := range e.specs {
		e.inNames = append(e.inNames, c.inName)
		e.outNames = append(e.outNames, c.outName)
		e.inShapes = append(e.inShapes, c.shape)
		e.outSizes = append(e.outSizes, c.size)
	}

	sess, err := ort.NewSession(modelBytes, e.inNames, e.outNames)
	if err != nil {
		return nil, err
	}
	e.sess = sess
	e.Reset()
	return e, nil
}

func (e *NeuralEngine) Reset() {
	e.cachesL = make([][]float32, len(e.specs))
	e.cachesR = make([][]float32, len(e.specs))
	for i, c := range e.specs {
		e.cachesL[i] = make([]float32, c.size)
		e.cachesR[i] = make([]float32, c.size)
	}
	if e.resampler != nil {
		e.resampler.Reset()
		e.inBufL = [fftLen512]float32{}
		e.inBufR = [fftLen512]float32{}
		e.outBufL = [fftLen512]float32{}
		e.outBufR = [fftLen512]float32{}
	}
}

func (e *NeuralEngine) Close() {
	if e.sess != nil {
		e.sess.Close()
		e.sess = nil
	}
}

func isDualMono(l, r []float32) bool {
	for i := 0; i < len(l); i++ {
		if math.Abs(float64(l[i]-r[i])) > 1e-6 {
			return false
		}
	}
	return true
}

func (e *NeuralEngine) runFeChannel(caches [][]float32, inHop, outHop []float32) error {
	inputs := make([][]float32, 1+len(caches))
	inputs[0] = inHop
	copy(inputs[1:], caches)
	outs, err := e.sess.Run(inputs, e.inShapes, e.outSizes)
	if err != nil {
		return err
	}
	copy(outHop, outs[0])
	for i := range caches {
		copy(caches[i], outs[i+1])
	}
	return nil
}

func (e *NeuralEngine) runGtcrnChannel(caches [][]float32, inBuf, outBuf *[fftLen512]float32, inHop, outHop []float32) error {
	copy(inBuf[:256], inBuf[256:])
	copy(inBuf[256:], inHop)
	for i := 0; i < fftLen512; i++ {
		e.windowed[i] = inBuf[i] * e.win[i]
	}
	e.fft.Rfft(e.windowed[:], e.specRi[:])

	inputs := make([][]float32, 1+len(caches))
	inputs[0] = e.specRi[:]
	copy(inputs[1:], caches)
	outs, err := e.sess.Run(inputs, e.inShapes, e.outSizes)
	if err != nil {
		return err
	}
	for i := range caches {
		copy(caches[i], outs[i+1])
	}
	e.fft.Irfft(outs[0], e.timeFrame[:])
	for i := 0; i < fftLen512; i++ {
		outBuf[i] += e.timeFrame[i] * e.win[i]
	}
	copy(outHop, outBuf[:256])
	copy(outBuf[:256], outBuf[256:])
	for i := 256; i < fftLen512; i++ {
		outBuf[i] = 0
	}
	return nil
}

func (e *NeuralEngine) ProcessHop(inL, inR, outL, outR []float32) (float64, error) {
	t0 := time.Now()
	mono := isDualMono(inL, inR)

	if e.ModelID == ModelGTCRN {
		e.resampler.Downsample768To256(inL, inR, e.engInL[:], e.engInR[:])
		if err := e.runGtcrnChannel(e.cachesL, &e.inBufL, &e.outBufL, e.engInL[:], e.engOutL[:]); err != nil {
			return 0, err
		}
		if mono {
			copy(e.engOutR[:], e.engOutL[:])
		} else {
			if err := e.runGtcrnChannel(e.cachesR, &e.inBufR, &e.outBufR, e.engInR[:], e.engOutR[:]); err != nil {
				return 0, err
			}
		}
		e.resampler.Upsample256To768(e.engOutL[:], e.engOutR[:], outL, outR)
	} else {
		if err := e.runFeChannel(e.cachesL, inL, outL); err != nil {
			return 0, err
		}
		if mono {
			copy(outR, outL)
		} else {
			if err := e.runFeChannel(e.cachesR, inR, outR); err != nil {
				return 0, err
			}
		}
	}

	return float64(time.Since(t0).Microseconds()) / 1000.0, nil
}
