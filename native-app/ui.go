package main

import (
	"encoding/json"
	"net/http"
	"sync"
)

type AppState struct {
	mu          sync.RWMutex
	Running     bool          `json:"running"`
	Model       EngineModelID `json:"model"`
	Bypass      bool          `json:"bypass"`
	WetMix      float32       `json:"wetMix"`
	LastInferMs float64       `json:"lastInferMs"`
	LastRtf     float64       `json:"lastRtf"`
	LatencyMs   float64       `json:"latencyMs"`
	Error       string        `json:"error"`
}

func NewAppState() *AppState {
	return &AppState{
		Model:  ModelFastEnhancerS,
		WetMix: 1.0,
	}
}

func (s *AppState) GetModel() EngineModelID {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.Model
}

func (s *AppState) GetBypass() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.Bypass
}

func (s *AppState) GetWetMix() float32 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.WetMix
}

func (s *AppState) SetError(msg string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.Error = msg
	s.Running = false
}

func (s *AppState) UpdateTelemetry(inferMs, rtf, latMs float64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.LastInferMs = inferMs
	s.LastRtf = rtf
	s.LatencyMs = latMs
}

const controlPageHTML = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>ClearSpeech Local Native (v0.2.1)</title>
<style>
  body{margin:0;background:#0b1220;color:#e6edf7;font-family:system-ui,sans-serif;display:flex;justify-content:center;padding:24px}
  .card{width:100%;max-width:460px;background:#111b2e;border:1px solid #24334d;border-radius:12px;padding:18px;display:flex;flex-direction:column;gap:14px}
  h1{font-size:18px;margin:0} .sub{font-size:12px;color:#93a4bd;margin:2px 0 0}
  label{font-size:12px;color:#93a4bd;display:block;margin-bottom:4px}
  select,button,input[type=range]{width:100%;padding:10px;border-radius:8px;border:1px solid #24334d;background:#162238;color:#e6edf7;font-size:14px}
  .btn-primary{background:#14b8a6;color:#042f2e;font-weight:700;border:none;cursor:pointer}
  .btn-stop{background:#7f1d1d;color:#fecaca;border:none;cursor:pointer;font-weight:700}
  .row{display:flex;gap:8px;align-items:center}
  .stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;font-size:12px;background:#162238;padding:10px;border-radius:8px}
  .note{font-size:11.5px;color:#93a4bd;line-height:1.5}
</style>
</head>
<body>
<div class="card">
  <div>
    <h1>كلام واضح — ClearSpeech Native (تجريبي)</h1>
    <p class="sub">إزالة موسيقى الخلفية محلياً من صوت النظام والتطبيقات</p>
  </div>
  <div>
    <label>المحرك العصبي (ONNX محلي)</label>
    <select id="model">
      <option value="fastenhancer_s">FastEnhancer-S (48 kHz • MIT)</option>
      <option value="fastenhancer_t">FastEnhancer-T (48 kHz فائق الخفة • MIT)</option>
      <option value="gtcrn">GTCRN (16 kHz مع إعادة تشكيل • MIT)</option>
    </select>
  </div>
  <div>
    <label>جهاز الإخراج / Capture (إن وُجد)</label>
    <select id="outdev"><option value="">الافتراضي للنظام</option></select>
  </div>
  <div class="row">
    <button id="toggleBtn" class="btn-primary">ابدأ المعالجة</button>
    <button id="bypassBtn">تجاوز فوري: مغلق</button>
  </div>
  <div>
    <label>مزج الأصلي / المعالَج: <span id="mixPct">100%</span></label>
    <input id="mix" type="range" min="0" max="100" value="100"/>
  </div>
  <div class="stats">
    <div>RTF: <b id="rtf">—</b></div>
    <div>القفزة: <b id="infer">—</b></div>
    <div>التأخير: <b id="lat">—</b></div>
  </div>
  <p id="err" class="note" style="color:#fca5a5"></p>
  <p class="note">ملاحظة: على Linux يظهر جهاز افتراضي باسم <b>ClearSpeech_Input</b> في إعدادات الصوت؛ وجّه صوت أي تطبيق إليه لسماعه معالجاً عبر السماعات. على Windows يُلتقط جهاز التشغيل المحدد (يُفضّل التوجيه لسماعات مختلفة أو كابل افتراضي لمنع الصدى).</p>
</div>
<script>
async function refresh() {
  const r = await (await fetch('/api/state')).json();
  document.getElementById('toggleBtn').textContent = r.running ? 'إيقاف المعالجة' : 'ابدأ المعالجة';
  document.getElementById('toggleBtn').className = r.running ? 'btn-stop' : 'btn-primary';
  document.getElementById('bypassBtn').textContent = r.bypass ? 'تجاوز فوري: مفعّل' : 'تجاوز فوري: مغلق';
  document.getElementById('rtf').textContent = r.running ? r.lastRtf.toFixed(3) : '—';
  document.getElementById('infer').textContent = r.running ? r.lastInferMs.toFixed(2)+' ms' : '—';
  document.getElementById('lat').textContent = r.running ? r.latencyMs.toFixed(1)+' ms' : '—';
  document.getElementById('err').textContent = r.error || '';
}
async function loadDevs() {
  const devs = await (await fetch('/api/devices')).json();
  const sel = document.getElementById('outdev');
  for (const d of devs) {
    const o = document.createElement('option');
    o.value = d.id; o.textContent = d.name; sel.appendChild(o);
  }
}
document.getElementById('toggleBtn').onclick = async () => {
  const r = await (await fetch('/api/state')).json();
  await fetch(r.running ? '/api/stop' : '/api/start', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ outputDev: document.getElementById('outdev').value })
  });
  refresh();
};
document.getElementById('bypassBtn').onclick = async () => {
  const r = await (await fetch('/api/state')).json();
  await fetch('/api/control', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ bypass: !r.bypass }) });
  refresh();
};
document.getElementById('model').onchange = async (e) => {
  await fetch('/api/control', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ model: e.target.value }) });
};
document.getElementById('mix').oninput = async (e) => {
  document.getElementById('mixPct').textContent = e.target.value + '%';
  await fetch('/api/control', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ wetMix: Number(e.target.value)/100 }) });
};
loadDevs(); setInterval(refresh, 500); refresh();
</script>
</body>
</html>`

func StartControlServer(ort OrtBackend, runner *AudioRunner, state *AppState) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Write([]byte(controlPageHTML))
	})
	mux.HandleFunc("/api/state", func(w http.ResponseWriter, r *http.Request) {
		state.mu.RLock()
		defer state.mu.RUnlock()
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(state)
	})
	mux.HandleFunc("/api/devices", func(w http.ResponseWriter, r *http.Request) {
		devs, _ := ListAudioDevices()
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(devs)
	})
	mux.HandleFunc("/api/start", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			CaptureDev string `json:"captureDev"`
			OutputDev  string `json:"outputDev"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		state.mu.Lock()
		state.Error = ""
		state.mu.Unlock()
		if err := runner.Start(ort, body.CaptureDev, body.OutputDev, state); err != nil {
			state.SetError(err.Error())
		} else {
			state.mu.Lock()
			state.Running = true
			state.mu.Unlock()
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]bool{"ok": true})
	})
	mux.HandleFunc("/api/stop", func(w http.ResponseWriter, r *http.Request) {
		runner.Stop()
		state.mu.Lock()
		state.Running = false
		state.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]bool{"ok": true})
	})
	mux.HandleFunc("/api/control", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Model  *string  `json:"model"`
			Bypass *bool    `json:"bypass"`
			WetMix *float32 `json:"wetMix"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		state.mu.Lock()
		if body.Model != nil {
			state.Model = EngineModelID(*body.Model)
		}
		if body.Bypass != nil {
			state.Bypass = *body.Bypass
		}
		if body.WetMix != nil {
			state.WetMix = *body.WetMix
		}
		state.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]bool{"ok": true})
	})
	return mux
}
