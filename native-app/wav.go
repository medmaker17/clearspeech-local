package main

import (
	"encoding/binary"
	"fmt"
	"io"
	"math"
	"os"
)

func ReadStereoWav48k(path string) ([]float32, []float32, int, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, 0, err
	}
	defer f.Close()

	data, err := io.ReadAll(f)
	if err != nil {
		return nil, nil, 0, err
	}
	if len(data) < 44 || string(data[0:4]) != "RIFF" || string(data[8:12]) != "WAVE" {
		return nil, nil, 0, fmt.Errorf("invalid WAV header")
	}

	pos := 12
	var audioFmt, channels, bitsPerSample uint16
	var sampleRate uint32
	var pcmData []byte

	for pos+8 <= len(data) {
		id := string(data[pos : pos+4])
		sz := int(binary.LittleEndian.Uint32(data[pos+4 : pos+8]))
		pos += 8
		if pos+sz > len(data) {
			sz = len(data) - pos
		}
		chunk := data[pos : pos+sz]
		if id == "fmt " && len(chunk) >= 16 {
			audioFmt = binary.LittleEndian.Uint16(chunk[0:2])
			channels = binary.LittleEndian.Uint16(chunk[2:4])
			sampleRate = binary.LittleEndian.Uint32(chunk[4:8])
			bitsPerSample = binary.LittleEndian.Uint16(chunk[14:16])
		} else if id == "data" {
			pcmData = chunk
		}
		pos += sz
		if sz%2 == 1 {
			pos++
		}
	}

	if pcmData == nil || channels == 0 {
		return nil, nil, 0, fmt.Errorf("missing data/fmt chunk")
	}

	bytesPerSample := int(bitsPerSample) / 8
	frameSize := bytesPerSample * int(channels)
	numFrames := len(pcmData) / frameSize
	left := make([]float32, numFrames)
	right := make([]float32, numFrames)

	for i := 0; i < numFrames; i++ {
		off := i * frameSize
		readCh := func(ch int) float32 {
			cOff := off + ch*bytesPerSample
			if audioFmt == 3 && bitsPerSample == 32 {
				return math.Float32frombits(binary.LittleEndian.Uint32(pcmData[cOff : cOff+4]))
			}
			v := int16(binary.LittleEndian.Uint16(pcmData[cOff : cOff+2]))
			return float32(v) / 32768.0
		}
		l := readCh(0)
		r := l
		if channels > 1 {
			r = readCh(1)
		}
		left[i] = l
		right[i] = r
	}
	return left, right, int(sampleRate), nil
}

func WriteStereoWav(path string, left, right []float32, sampleRate int) error {
	numFrames := len(left)
	dataBytes := numFrames * 4
	buf := make([]byte, 44+dataBytes)
	copy(buf[0:4], "RIFF")
	binary.LittleEndian.PutUint32(buf[4:8], uint32(36+dataBytes))
	copy(buf[8:12], "WAVE")
	copy(buf[12:16], "fmt ")
	binary.LittleEndian.PutUint32(buf[16:20], 16)
	binary.LittleEndian.PutUint16(buf[20:22], 1)
	binary.LittleEndian.PutUint16(buf[22:24], 2)
	binary.LittleEndian.PutUint32(buf[24:28], uint32(sampleRate))
	binary.LittleEndian.PutUint32(buf[28:32], uint32(sampleRate*4))
	binary.LittleEndian.PutUint16(buf[32:34], 4)
	binary.LittleEndian.PutUint16(buf[34:36], 16)
	copy(buf[36:40], "data")
	binary.LittleEndian.PutUint32(buf[40:44], uint32(dataBytes))

	clamp16 := func(v float32) int16 {
		if v > 1 {
			v = 1
		}
		if v < -1 {
			v = -1
		}
		return int16(v * 32767.0)
	}
	for i := 0; i < numFrames; i++ {
		off := 44 + i*4
		binary.LittleEndian.PutUint16(buf[off:off+2], uint16(clamp16(left[i])))
		binary.LittleEndian.PutUint16(buf[off+2:off+4], uint16(clamp16(right[i])))
	}
	return os.WriteFile(path, buf, 0644)
}
