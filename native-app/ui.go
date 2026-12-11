package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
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

// GenerateSessionToken creates a cryptographically random 32-byte (64-hex-char) local session token.
func GenerateSessionToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func isAllowedHost(r *http.Request, expectedHost string) bool {
	if expectedHost == "" {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(r.Host), expectedHost)
}

func isAllowedOrigin(r *http.Request, expectedHost string, required bool) bool {
	if strings.EqualFold(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")), "cross-site") {
		return false
	}
	expectedOrigin := "http://" + expectedHost
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		if required {
			return false
		}
	} else if !strings.EqualFold(origin, expectedOrigin) {
		return false
	}

	referer := strings.TrimSpace(r.Header.Get("Referer"))
	if referer != "" {
		if !strings.EqualFold(referer, expectedOrigin) &&
			!strings.HasPrefix(strings.ToLower(referer), strings.ToLower(expectedOrigin)+"/") &&
			!strings.HasPrefix(strings.ToLower(referer), strings.ToLower(expectedOrigin)+"/?") {
			return false
		}
	}
	return true
}

func hasValidToken(got, expected string) bool {
	if expected == "" || len(got) != len(expected) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(expected)) == 1
}

const controlPageHTML = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>ClearSpeech Local Native (v0.2.4)</title>
<style>
  body{margin:0;background:#0b1220;color:#e6edf7;font-family:system-ui,sans-serif;display:flex;justify-content:center;padding:24px}
  .card{width:100%;max-width:460px;background:#111b2e;border:1px solid #24334d;border-radius:12px;padding:18px;display:flex;flex-direction:column;gap:14px}
  h1{font-size:18px;margin:0} .sub{font-size:12px;color:#93a4bd;margin:2px 0 0}
  label{font-size:12px;color:#93a4bd;display:block;margin-bottom:4px}
  select,button,input[type=range]{width:100%;padding:10px;border-radius:8px;border:1px solid #24334d;background:#162238;color:#e6edf7;font-size:14px}
  .btn-primary{background:#14b8a6;color:#042f2e;font-weight:700;border:none;cursor:pointer}
  .btn-stop{background:#7f1d1d;color:#fecaca;border:none;cursor:pointer;font-weight:700}
  .btn-sec{background:#162238;color:#93a4bd;border:1px solid #24334d;cursor:pointer;font-size:12px;padding:8px}
  .row{display:flex;gap:8px;align-items:center}
  .stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;font-size:12px;background:#162238;padding:10px;border-radius:8px}
  .note{font-size:11.5px;color:#93a4bd;line-height:1.5}
  pre{white-space:pre-wrap;word-break:break-word;background:#0b1220;border:1px solid #24334d;border-radius:8px;padding:10px;font-size:11px;max-height:220px;overflow:auto;display:none;direction:ltr;text-align:left}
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
  <button id="licensesBtn" class="btn-sec">عرض التراخيص وإشعارات الطرف الثالث</button>
  <pre id="licensesBox"></pre>
</div>
<script>
const SESSION_TOKEN = "__SESSION_TOKEN__";
function apiFetch(url, opts = {}) {
  const headers = Object.assign({}, opts.headers || {}, { "X-ClearSpeech-Token": SESSION_TOKEN });
  return fetch(url, Object.assign({}, opts, { headers }));
}
async function refresh() {
  const res = await apiFetch('/api/state');
  if (!res.ok) return;
  const r = await res.json();
  document.getElementById('toggleBtn').textContent = r.running ? 'إيقاف المعالجة' : 'ابدأ المعالجة';
  document.getElementById('toggleBtn').className = r.running ? 'btn-stop' : 'btn-primary';
  document.getElementById('bypassBtn').textContent = r.bypass ? 'تجاوز فوري: مفعّل' : 'تجاوز فوري: مغلق';
  document.getElementById('rtf').textContent = r.running ? r.lastRtf.toFixed(3) : '—';
  document.getElementById('infer').textContent = r.running ? r.lastInferMs.toFixed(2)+' ms' : '—';
  document.getElementById('lat').textContent = r.running ? r.latencyMs.toFixed(1)+' ms' : '—';
  document.getElementById('err').textContent = r.error || '';
}
async function loadDevs() {
  const res = await apiFetch('/api/devices');
  if (!res.ok) return;
  const devs = await res.json();
  const sel = document.getElementById('outdev');
  for (const d of devs) {
    const o = document.createElement('option');
    o.value = d.id; o.textContent = d.name; sel.appendChild(o);
  }
}
document.getElementById('toggleBtn').onclick = async () => {
  const r = await (await apiFetch('/api/state')).json();
  await apiFetch(r.running ? '/api/stop' : '/api/start', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ outputDev: document.getElementById('outdev').value })
  });
  refresh();
};
document.getElementById('bypassBtn').onclick = async () => {
  const r = await (await apiFetch('/api/state')).json();
  await apiFetch('/api/control', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ bypass: !r.bypass }) });
  refresh();
};
document.getElementById('model').onchange = async (e) => {
  await apiFetch('/api/control', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ model: e.target.value }) });
};
document.getElementById('mix').oninput = async (e) => {
  document.getElementById('mixPct').textContent = e.target.value + '%';
  await apiFetch('/api/control', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ wetMix: Number(e.target.value)/100 }) });
};
document.getElementById('licensesBtn').onclick = async () => {
  const box = document.getElementById('licensesBox');
  if (box.style.display === 'block') { box.style.display = 'none'; return; }
  const res = await apiFetch('/api/licenses');
  box.textContent = res.ok ? await res.text() : 'Unable to load licenses';
  box.style.display = 'block';
};
loadDevs(); setInterval(refresh, 500); refresh();
</script>
</body>
</html>`

func StartControlServer(ort OrtBackend, runner *AudioRunner, state *AppState, expectedHost string, sessionToken string) http.Handler {
	mux := http.NewServeMux()
	renderedHTML := strings.Replace(controlPageHTML, "__SESSION_TOKEN__", sessionToken, 1)

	requireRead := func(w http.ResponseWriter, r *http.Request) bool {
		if !isAllowedHost(r, expectedHost) || !isAllowedOrigin(r, expectedHost, false) {
			http.Error(w, "Forbidden", http.StatusForbidden)
			return false
		}
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return false
		}
		if !hasValidToken(r.Header.Get("X-ClearSpeech-Token"), sessionToken) {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return false
		}
		return true
	}

	requireMutation := func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return false
		}
		if !isAllowedHost(r, expectedHost) || !isAllowedOrigin(r, expectedHost, true) {
			http.Error(w, "Forbidden", http.StatusForbidden)
			return false
		}
		if !hasValidToken(r.Header.Get("X-ClearSpeech-Token"), sessionToken) {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return false
		}
		return true
	}

	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		if !isAllowedHost(r, expectedHost) || !isAllowedOrigin(r, expectedHost, false) {
			http.Error(w, "Forbidden", http.StatusForbidden)
			return
		}
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}
		if !hasValidToken(r.URL.Query().Get("token"), sessionToken) {
			http.Error(w, "Unauthorized: missing or invalid session token", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		_, _ = w.Write([]byte(renderedHTML))
	})

	mux.HandleFunc("/api/state", func(w http.ResponseWriter, r *http.Request) {
		if !requireRead(w, r) {
			return
		}
		state.mu.RLock()
		defer state.mu.RUnlock()
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(state)
	})

	mux.HandleFunc("/api/devices", func(w http.ResponseWriter, r *http.Request) {
		if !requireRead(w, r) {
			return
		}
		devs, _ := ListAudioDevices()
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(devs)
	})

	mux.HandleFunc("/api/licenses", func(w http.ResponseWriter, r *http.Request) {
		if !requireRead(w, r) {
			return
		}
		notices := loadLicenseNotices()
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte(notices))
	})

	mux.HandleFunc("/api/start", func(w http.ResponseWriter, r *http.Request) {
		if !requireMutation(w, r) {
			return
		}
		var body struct {
			CaptureDev string `json:"captureDev"`
			OutputDev  string `json:"outputDev"`
		}
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&body)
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
		_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
	})

	mux.HandleFunc("/api/stop", func(w http.ResponseWriter, r *http.Request) {
		if !requireMutation(w, r) {
			return
		}
		runner.Stop()
		state.mu.Lock()
		state.Running = false
		state.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
	})

	mux.HandleFunc("/api/control", func(w http.ResponseWriter, r *http.Request) {
		if !requireMutation(w, r) {
			return
		}
		var body struct {
			Model  *string  `json:"model"`
			Bypass *bool    `json:"bypass"`
			WetMix *float32 `json:"wetMix"`
		}
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&body)
		if body.Model != nil {
			m := EngineModelID(*body.Model)
			if m != ModelFastEnhancerS && m != ModelFastEnhancerT && m != ModelGTCRN {
				http.Error(w, "Invalid model", http.StatusBadRequest)
				return
			}
		}
		state.mu.Lock()
		if body.Model != nil {
			state.Model = EngineModelID(*body.Model)
		}
		if body.Bypass != nil {
			state.Bypass = *body.Bypass
		}
		if body.WetMix != nil {
			wm := *body.WetMix
			if wm < 0 {
				wm = 0
			} else if wm > 1 {
				wm = 1
			}
			state.WetMix = wm
		}
		state.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
	})
	return mux
}
