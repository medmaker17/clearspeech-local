package main

import (
	"flag"
	"fmt"
	"math"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"syscall"
)

func openBrowser(url string) {
	if runtime.GOOS == "windows" {
		exec.Command("cmd", "/c", "start", url).Start()
	} else {
		exec.Command("xdg-open", url).Start()
	}
}

func runSelfTest(ort OrtBackend, modelID EngineModelID, inWav, outWav string) error {
	inL, inR, sr, err := ReadStereoWav48k(inWav)
	if err != nil {
		return err
	}
	if sr != 48000 {
		return fmt.Errorf("expected 48000 Hz WAV, got %d", sr)
	}
	modelBytes, err := loadModelBytes(modelID)
	if err != nil {
		return err
	}
	eng, err := NewNeuralEngine(ort, modelID, modelBytes)
	if err != nil {
		return err
	}
	defer eng.Close()

	hop := eng.WorkletHopSize
	n := (len(inL) / hop) * hop
	outL := make([]float32, n)
	outR := make([]float32, n)
	var totalMs float64
	hops := 0
	for off := 0; off < n; off += hop {
		ms, err := eng.ProcessHop(inL[off:off+hop], inR[off:off+hop], outL[off:off+hop], outR[off:off+hop])
		if err != nil {
			return err
		}
		totalMs += ms
		hops++
	}
	var sumSq float64
	for _, v := range outL {
		if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
			return fmt.Errorf("non-finite sample produced")
		}
		sumSq += float64(v) * float64(v)
	}
	rms := math.Sqrt(sumSq / float64(len(outL)))
	if err := WriteStereoWav(outWav, outL, outR, 48000); err != nil {
		return err
	}
	avgMs := totalMs / float64(hops)
	rtf := avgMs / (float64(hop) / 48.0)
	fmt.Printf("[NATIVE SELF-TEST OK] model=%s hops=%d avgHop=%.3fms RTF=%.4f outRMS=%.4f -> %s\n",
		modelID, hops, avgMs, rtf, rms, outWav)
	return nil
}

func main() {
	selfTest := flag.Bool("self-test", false, "Run offline WAV self-test")
	listDevs := flag.Bool("list-devices", false, "List audio devices")
	showLicenses := flag.Bool("licenses", false, "Print bundled licenses and third-party notices")
	modelFlag := flag.String("model", "fastenhancer_s", "Model ID (fastenhancer_s, fastenhancer_t, gtcrn)")
	flag.Parse()

	if *showLicenses {
		fmt.Print(loadLicenseNotices())
		return
	}

	if *listDevs {
		devs, err := ListAudioDevices()
		if err != nil {
			fmt.Fprintf(os.Stderr, "Error: %v\n", err)
			os.Exit(1)
		}
		for _, d := range devs {
			fmt.Printf("%s\t%s\n", d.ID, d.Name)
		}
		return
	}

	ort, err := NewOrtBackend()
	if err != nil {
		fmt.Fprintf(os.Stderr, "ONNX Runtime init failed: %v\n", err)
		os.Exit(1)
	}
	defer ort.Close()

	if *selfTest {
		args := flag.Args()
		if len(args) < 2 {
			fmt.Fprintf(os.Stderr, "Usage: %s --self-test [--model fastenhancer_s] <in.wav> <out.wav>\n", os.Args[0])
			os.Exit(2)
		}
		if err := runSelfTest(ort, EngineModelID(*modelFlag), args[0], args[1]); err != nil {
			fmt.Fprintf(os.Stderr, "Self-test failed: %v\n", err)
			os.Exit(1)
		}
		return
	}

	state := NewAppState()
	state.Model = EngineModelID(*modelFlag)
	runner := NewAudioRunner()
	defer runner.Stop()

	sessionToken, err := GenerateSessionToken()
	if err != nil {
		fmt.Fprintf(os.Stderr, "Token generation failed: %v\n", err)
		os.Exit(1)
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		fmt.Fprintf(os.Stderr, "Listen failed: %v\n", err)
		os.Exit(1)
	}
	hostAddr := ln.Addr().String()
	url := fmt.Sprintf("http://%s/?token=%s", hostAddr, sessionToken)
	fmt.Printf("ClearSpeech Local Native running at http://%s (authenticated session)\n", hostAddr)
	openBrowser(url)

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-sigCh
		runner.Stop()
		os.Exit(0)
	}()

	srv := &http.Server{Handler: StartControlServer(ort, runner, state, hostAddr, sessionToken)}
	if err := srv.Serve(ln); err != nil {
		fmt.Fprintf(os.Stderr, "Server error: %v\n", err)
	}
}
