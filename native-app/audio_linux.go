//go:build linux

package main

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"io"
	"math"
	"os/exec"
	"strings"
	"sync"
	"time"
)

type AudioDevice struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func ListAudioDevices() ([]AudioDevice, error) {
	out, err := exec.Command("pactl", "list", "short", "sinks").Output()
	if err != nil {
		return nil, err
	}
	var devs []AudioDevice
	sc := bufio.NewScanner(strings.NewReader(string(out)))
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) >= 2 && fields[1] != "clearspeech_in" {
			devs = append(devs, AudioDevice{ID: fields[1], Name: fields[1]})
		}
	}
	return devs, nil
}

type AudioRunner struct {
	mu          sync.Mutex
	running     bool
	stopCh      chan struct{}
	moduleID    string
	parecCmd    *exec.Cmd
	pacatCmd    *exec.Cmd
}

func NewAudioRunner() *AudioRunner {
	return &AudioRunner{}
}

func (a *AudioRunner) Start(
	ort OrtBackend,
	captureDev, outputDev string,
	state *AppState,
) error {
	a.Stop()

	out, err := exec.Command(
		"pactl", "load-module", "module-null-sink",
		"sink_name=clearspeech_in",
		"sink_description=ClearSpeech_Input",
	).Output()
	if err != nil {
		return fmt.Errorf("failed to create PipeWire/Pulse virtual sink: %w", err)
	}
	modID := strings.TrimSpace(string(out))

	parec := exec.Command(
		"parec",
		"--format=float32le",
		"--rate=48000",
		"--channels=2",
		"--latency-msec=15",
		"-d", "clearspeech_in.monitor",
	)
	capPipe, err := parec.StdoutPipe()
	if err != nil {
		exec.Command("pactl", "unload-module", modID).Run()
		return err
	}

	pacatArgs := []string{"--format=float32le", "--rate=48000", "--channels=2", "--latency-msec=15"}
	if outputDev != "" {
		pacatArgs = append(pacatArgs, "-d", outputDev)
	}
	pacat := exec.Command("pacat", pacatArgs...)
	playPipe, err := pacat.StdinPipe()
	if err != nil {
		exec.Command("pactl", "unload-module", modID).Run()
		return err
	}

	if err := pacat.Start(); err != nil {
		exec.Command("pactl", "unload-module", modID).Run()
		return err
	}
	if err := parec.Start(); err != nil {
		pacat.Process.Kill()
		exec.Command("pactl", "unload-module", modID).Run()
		return err
	}

	a.mu.Lock()
	a.running = true
	a.stopCh = make(chan struct{})
	a.moduleID = modID
	a.parecCmd = parec
	a.pacatCmd = pacat
	stopCh := a.stopCh
	a.mu.Unlock()

	go func() {
		defer func() {
			playPipe.Close()
			capPipe.Close()
			a.Stop()
		}()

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
			state.SetError(err.Error())
			return
		}
		defer func() {
			if eng != nil {
				eng.Close()
			}
		}()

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

			hop := eng.WorkletHopSize
			rawIn := make([]byte, hop*8)
			if _, err := io.ReadFull(capPipe, rawIn); err != nil {
				return
			}

			inL := make([]float32, hop)
			inR := make([]float32, hop)
			wetL := make([]float32, hop)
			wetR := make([]float32, hop)
			outL := make([]float32, hop)
			outR := make([]float32, hop)

			for i := 0; i < hop; i++ {
				inL[i] = math.Float32frombits(binary.LittleEndian.Uint32(rawIn[i*8 : i*8+4]))
				inR[i] = math.Float32frombits(binary.LittleEndian.Uint32(rawIn[i*8+4 : i*8+8]))
			}

			ms, err := eng.ProcessHop(inL, inR, wetL, wetR)
			if err != nil {
				state.SetError(err.Error())
				return
			}

			mixer.SetBypass(state.GetBypass())
			mixer.SetWetMix(state.GetWetMix())
			mixer.Process(inL, inR, wetL, wetR, outL, outR)

			rawOut := make([]byte, hop*8)
			for i := 0; i < hop; i++ {
				binary.LittleEndian.PutUint32(rawOut[i*8:i*8+4], math.Float32bits(outL[i]))
				binary.LittleEndian.PutUint32(rawOut[i*8+4:i*8+8], math.Float32bits(outR[i]))
			}
			if _, err := playPipe.Write(rawOut); err != nil {
				return
			}

			hopMs := float64(hop) / 48.0
			state.UpdateTelemetry(ms, ms/hopMs, float64(eng.DelaySamples48k)/48.0)
			_ = time.Millisecond
		}
	}()

	return nil
}

func (a *AudioRunner) Stop() {
	a.mu.Lock()
	if !a.running {
		a.mu.Unlock()
		return
	}
	a.running = false
	close(a.stopCh)
	parec := a.parecCmd
	pacat := a.pacatCmd
	modID := a.moduleID
	a.parecCmd = nil
	a.pacatCmd = nil
	a.moduleID = ""
	a.mu.Unlock()

	if parec != nil && parec.Process != nil {
		parec.Process.Kill()
		parec.Wait()
	}
	if pacat != nil && pacat.Process != nil {
		pacat.Process.Kill()
		pacat.Wait()
	}
	if modID != "" {
		exec.Command("pactl", "unload-module", modID).Run()
	}
}
