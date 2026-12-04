package main

import "math"

const (
	fftLen512  = 512
	freqBins512 = 257
)

func createSqrtHannWindow512() []float32 {
	w := make([]float32, fftLen512)
	for i := 0; i < fftLen512; i++ {
		hann := 0.5 - 0.5*math.Cos((2.0*math.Pi*float64(i))/float64(fftLen512))
		if hann < 0 {
			hann = 0
		}
		w[i] = float32(math.Sqrt(hann))
	}
	return w
}

type Fft512 struct {
	re     [fftLen512]float64
	im     [fftLen512]float64
	bitRev [fftLen512]uint16
	twCos  [fftLen512 / 2]float64
	twSin  [fftLen512 / 2]float64
}

func NewFft512() *Fft512 {
	f := &Fft512{}
	for i := 0; i < fftLen512; i++ {
		rev := uint16(0)
		for b := 0; b < 9; b++ {
			rev = (rev << 1) | uint16((i>>b)&1)
		}
		f.bitRev[i] = rev
	}
	for k := 0; k < fftLen512/2; k++ {
		ang := (-2.0 * math.Pi * float64(k)) / float64(fftLen512)
		f.twCos[k] = math.Cos(ang)
		f.twSin[k] = math.Sin(ang)
	}
	return f
}

func (f *Fft512) Rfft(in []float32, outRi []float32) {
	for i := 0; i < fftLen512; i++ {
		f.re[i] = float64(in[i])
		f.im[i] = 0
	}
	f.fftComplex(false)
	for k := 0; k < freqBins512; k++ {
		outRi[k*2] = float32(f.re[k])
		outRi[k*2+1] = float32(f.im[k])
	}
}

func (f *Fft512) Irfft(inRi []float32, outReal []float32) {
	f.re[0] = float64(inRi[0])
	f.im[0] = 0
	f.re[256] = float64(inRi[256*2])
	f.im[256] = 0
	for k := 1; k < 256; k++ {
		r := float64(inRi[k*2])
		im := float64(inRi[k*2+1])
		f.re[k] = r
		f.im[k] = im
		f.re[fftLen512-k] = r
		f.im[fftLen512-k] = -im
	}
	f.fftComplex(true)
	const invN = 1.0 / float64(fftLen512)
	for i := 0; i < fftLen512; i++ {
		outReal[i] = float32(f.re[i] * invN)
	}
}

func (f *Fft512) fftComplex(inverse bool) {
	for i := 0; i < fftLen512; i++ {
		j := int(f.bitRev[i])
		if i < j {
			f.re[i], f.re[j] = f.re[j], f.re[i]
			f.im[i], f.im[j] = f.im[j], f.im[i]
		}
	}
	sign := 1.0
	if inverse {
		sign = -1.0
	}
	for size := 2; size <= fftLen512; size <<= 1 {
		half := size >> 1
		step := fftLen512 / size
		for start := 0; start < fftLen512; start += size {
			for k := 0; k < half; k++ {
				twIdx := k * step
				wr := f.twCos[twIdx]
				wi := sign * f.twSin[twIdx]
				evenIdx := start + k
				oddIdx := evenIdx + half
				or := f.re[oddIdx]
				oi := f.im[oddIdx]
				tr := wr*or - wi*oi
				ti := wr*oi + wi*or
				f.re[oddIdx] = f.re[evenIdx] - tr
				f.im[oddIdx] = f.im[evenIdx] - ti
				f.re[evenIdx] += tr
				f.im[evenIdx] += ti
			}
		}
	}
}

const firTaps = 25

func buildLowpassFir25(cutoffNorm float64) [firTaps]float32 {
	var h [firTaps]float32
	half := float64(firTaps-1) / 2.0
	sum := 0.0
	for i := 0; i < firTaps; i++ {
		n := float64(i) - half
		var sinc float64
		if n == 0 {
			sinc = 2.0 * cutoffNorm
		} else {
			sinc = math.Sin(2.0*math.Pi*cutoffNorm*n) / (math.Pi * n)
		}
		hann := 0.5 * (1.0 + math.Cos((math.Pi*n)/half))
		v := sinc * hann
		h[i] = float32(v)
		sum += v
	}
	for i := 0; i < firTaps; i++ {
		h[i] = float32(float64(h[i]) / sum)
	}
	return h
}

type Resampler3to1 struct {
	fir     [firTaps]float32
	decL    [firTaps]float32
	decR    [firTaps]float32
	intL    [firTaps]float32
	intR    [firTaps]float32
}

func NewResampler3to1() *Resampler3to1 {
	return &Resampler3to1{fir: buildLowpassFir25(0.14)}
}

func (r *Resampler3to1) Reset() {
	r.decL = [firTaps]float32{}
	r.decR = [firTaps]float32{}
	r.intL = [firTaps]float32{}
	r.intR = [firTaps]float32{}
}

func (r *Resampler3to1) Downsample768To256(inL, inR, outL, outR []float32) {
	for i := 0; i < 256; i++ {
		for p := 0; p < 3; p++ {
			copy(r.decL[:firTaps-1], r.decL[1:])
			copy(r.decR[:firTaps-1], r.decR[1:])
			r.decL[firTaps-1] = inL[i*3+p]
			r.decR[firTaps-1] = inR[i*3+p]
			if p == 0 {
				var accL, accR float32
				for k := 0; k < firTaps; k++ {
					accL += r.decL[k] * r.fir[k]
					accR += r.decR[k] * r.fir[k]
				}
				outL[i] = accL
				outR[i] = accR
			}
		}
	}
}

func (r *Resampler3to1) Upsample256To768(inL, inR, outL, outR []float32) {
	for i := 0; i < 256; i++ {
		for p := 0; p < 3; p++ {
			copy(r.intL[:firTaps-1], r.intL[1:])
			copy(r.intR[:firTaps-1], r.intR[1:])
			if p == 0 {
				r.intL[firTaps-1] = inL[i] * 3.0
				r.intR[firTaps-1] = inR[i] * 3.0
			} else {
				r.intL[firTaps-1] = 0
				r.intR[firTaps-1] = 0
			}
			var accL, accR float32
			for k := 0; k < firTaps; k++ {
				accL += r.intL[k] * r.fir[k]
				accR += r.intR[k] * r.fir[k]
			}
			outL[i*3+p] = accL
			outR[i*3+p] = accR
		}
	}
}

type DelayMixer struct {
	bufL        []float32
	bufR        []float32
	cap         int
	wr          int
	delay       int
	bypass      bool
	wetMix      float32
	curWetGain  float32
	rampStep    float32
}

func NewDelayMixer(delaySamples int) *DelayMixer {
	cap := 16384
	return &DelayMixer{
		bufL:       make([]float32, cap),
		bufR:       make([]float32, cap),
		cap:        cap,
		delay:      delaySamples,
		wetMix:     1.0,
		curWetGain: 1.0,
		rampStep:   1.0 / 64.0,
	}
}

func (m *DelayMixer) SetDelay(d int) {
	if d < 0 {
		d = 0
	}
	if d >= m.cap {
		d = m.cap - 1
	}
	m.delay = d
}

func (m *DelayMixer) SetBypass(b bool) { m.bypass = b }
func (m *DelayMixer) SetWetMix(w float32) {
	if w < 0 {
		w = 0
	}
	if w > 1 {
		w = 1
	}
	m.wetMix = w
}

func (m *DelayMixer) Process(inL, inR, wetL, wetR, outL, outR []float32) {
	target := m.wetMix
	if m.bypass {
		target = 0
	}
	for i := 0; i < len(inL); i++ {
		m.bufL[m.wr] = inL[i]
		m.bufR[m.wr] = inR[i]
		rd := (m.wr - m.delay + m.cap) % m.cap
		m.wr = (m.wr + 1) % m.cap
		dryL := m.bufL[rd]
		dryR := m.bufR[rd]

		if m.curWetGain < target {
			m.curWetGain += m.rampStep
			if m.curWetGain > target {
				m.curWetGain = target
			}
		} else if m.curWetGain > target {
			m.curWetGain -= m.rampStep
			if m.curWetGain < target {
				m.curWetGain = target
			}
		}

		g := m.curWetGain
		if g == 0 {
			outL[i] = dryL
			outR[i] = dryR
		} else {
			outL[i] = softLimit(dryL*(1-g) + wetL[i]*g)
			outR[i] = softLimit(dryR*(1-g) + wetR[i]*g)
		}
	}
}

func softLimit(x float32) float32 {
	const thr = float32(0.98)
	ax := x
	if ax < 0 {
		ax = -ax
	}
	if ax <= thr {
		return x
	}
	ex := ax - thr
	c := thr + (0.02*ex)/(0.02+ex)
	if x < 0 {
		return -c
	}
	return c
}
