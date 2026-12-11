//! Embedded Arabic RTL control UI HTML (zero CDN, CSP-compliant).

const CONTROL_PAGE_TEMPLATE: &str = r#"<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>ClearSpeech Local Native (v__VERSION__)</title>
<style>
  body{margin:0;background:#0b1220;color:#e6edf7;font-family:system-ui,sans-serif;display:flex;justify-content:center;padding:24px}
  .card{width:100%;max-width:500px;background:#111b2e;border:1px solid #24334d;border-radius:12px;padding:18px;display:flex;flex-direction:column;gap:14px}
  h1{font-size:18px;margin:0} .sub{font-size:12px;color:#93a4bd;margin:2px 0 0}
  label{font-size:12px;color:#93a4bd;display:block;margin-bottom:4px}
  select,button,input[type=range]{width:100%;padding:10px;border-radius:8px;border:1px solid #24334d;background:#162238;color:#e6edf7;font-size:14px}
  .btn-primary{background:#14b8a6;color:#042f2e;font-weight:700;border:none;cursor:pointer}
  .btn-stop{background:#7f1d1d;color:#fecaca;border:none;cursor:pointer;font-weight:700}
  .btn-sec{background:#162238;color:#93a4bd;border:1px solid #24334d;cursor:pointer;font-size:12px;padding:8px}
  .btn-sec.on{border-color:rgba(20,184,166,.55);color:#5eead4;background:rgba(20,184,166,.12)}
  .row{display:flex;gap:8px;align-items:center}
  .stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;font-size:12px;background:#162238;padding:10px;border-radius:8px}
  .scene-card{background:#162238;border:1px solid #24334d;border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:8px}
  .scene-head{display:flex;justify-content:space-between;align-items:center;gap:8px}
  .scene-pill{padding:4px 10px;border-radius:999px;font-size:12px;font-weight:700;border:1px solid rgba(20,184,166,.45);background:rgba(20,184,166,.15);color:#5eead4}
  .scene-pill.pass{border-color:rgba(56,189,248,.5);background:rgba(56,189,248,.16);color:#7dd3fc}
  .scene-pill.warn{border-color:rgba(245,158,11,.5);background:rgba(245,158,11,.16);color:#fcd34d}
  .scene-pill.idle{border-color:#24334d;background:#0b1220;color:#93a4bd}
  .chips{display:flex;flex-wrap:wrap;gap:6px}
  .chip{font-size:11px;padding:2px 7px;border-radius:6px;background:#0b1220;border:1px solid #24334d;color:#93a4bd}
  .chip.active{border-color:rgba(245,158,11,.5);color:#fcd34d;background:rgba(245,158,11,.12)}
  .chip.ok{border-color:rgba(20,184,166,.5);color:#5eead4;background:rgba(20,184,166,.12)}
  .hist{display:flex;flex-direction:column;gap:3px;font-size:11px;color:#93a4bd;border-top:1px solid #24334d;padding-top:6px}
  .note{font-size:11.5px;color:#93a4bd;line-height:1.5}
  pre{white-space:pre-wrap;word-break:break-word;background:#0b1220;border:1px solid #24334d;border-radius:8px;padding:10px;font-size:11px;max-height:240px;overflow:auto;display:none;direction:ltr;text-align:left}
</style>
</head>
<body>
<div class="card">
  <div>
    <h1>كلام واضح — ClearSpeech Native (v__VERSION__)</h1>
    <p class="sub">إزالة موسيقى الخلفية محلياً مع نظام الحالات الذكية (16 حالة)</p>
  </div>
  <div>
    <label>المحرك العصبي (ONNX محلي)</label>
    <select id="model">
      <option value="dpdfnet_hr">DPDFNet-2 HR (48 kHz افتراضي • Apache-2.0)</option>
      <option value="dpdfnet8_hr">DPDFNet-8 HR (48 kHz عالي السعة • Apache-2.0)</option>
      <option value="fastenhancer_s">FastEnhancer-S (48 kHz • MIT)</option>
      <option value="fastenhancer_t">FastEnhancer-T (48 kHz فائق الخفة • MIT)</option>
      <option value="fastenhancer_m">FastEnhancer-M (48 kHz • MIT)</option>
      <option value="gtcrn">GTCRN (16 kHz مع إعادة تشكيل • MIT)</option>
    </select>
  </div>
  <div>
    <label>جهاز الإخراج (إن وُجد)</label>
    <select id="outdev"><option value="">الافتراضي للنظام</option></select>
  </div>
  <div class="row">
    <button id="toggleBtn" class="btn-primary">ابدأ المعالجة</button>
    <button id="bypassBtn">تجاوز فوري: مغلق</button>
  </div>
  <div class="row">
    <button id="guardBtn" class="btn-sec on">الحالات الذكية التلقائية: مفعّلة</button>
  </div>
  <div class="scene-card">
    <div class="scene-head">
      <span style="font-size:12px;color:#93a4bd">الحالة النشطة الآن</span>
      <span id="scenePill" class="scene-pill idle">متوقف</span>
    </div>
    <div id="sceneMeta" style="font-size:11.5px;color:#93a4bd">—</div>
    <div class="chips">
      <span id="chipLimiter" class="chip">حماية التشويش: هادئ</span>
      <span id="chipMono" class="chip">القنوات: —</span>
      <span id="chipSwitch" class="chip">النموذج: مستقر</span>
    </div>
    <div id="sceneHist" class="hist" style="display:none"></div>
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
  <p class="note">ملاحظة: على Linux يظهر جهاز افتراضي باسم <b>ClearSpeech_Input</b> في إعدادات الصوت؛ وجّه صوت أي تطبيق إليه لسماعه معالجاً عبر السماعات.</p>
  <button id="licensesBtn" class="btn-sec">عرض التراخيص وإشعارات الطرف الثالث</button>
  <pre id="licensesBox"></pre>
</div>
<script>
const SESSION_TOKEN = "__SESSION_TOKEN__";
if (window.location.search) {
  history.replaceState(null, '', '/');
}
function apiFetch(url, opts = {}) {
  const headers = Object.assign({}, opts.headers || {}, { "X-ClearSpeech-Token": SESSION_TOKEN });
  return fetch(url, Object.assign({}, opts, { headers }));
}
function scenePillClass(id, running) {
  if (!running) return 'scene-pill idle';
  if (id === 'clean_speech_passthrough' || id === 'singing_or_chant') return 'scene-pill pass';
  if (id === 'manual_bypass' || id === 'underrun_recovery' || id === 'model_warm_switching' || id === 'speech_collapse_repair') return 'scene-pill warn';
  return 'scene-pill';
}
async function refresh() {
  const res = await apiFetch('/api/state');
  if (!res.ok) return;
  const r = await res.json();
  document.getElementById('toggleBtn').textContent = r.running ? 'إيقاف المعالجة' : 'ابدأ المعالجة';
  document.getElementById('toggleBtn').className = r.running ? 'btn-stop' : 'btn-primary';
  document.getElementById('bypassBtn').textContent = r.bypass ? 'تجاوز فوري: مفعّل' : 'تجاوز فوري: مغلق';
  const smartOn = r.smartScenes !== undefined ? r.smartScenes : r.cleanSpeechGuard;
  const gb = document.getElementById('guardBtn');
  gb.textContent = smartOn ? 'الحالات الذكية التلقائية: مفعّلة' : 'الحالات الذكية التلقائية: مغلقة';
  gb.className = smartOn ? 'btn-sec on' : 'btn-sec';
  document.getElementById('model').value = r.model;
  document.getElementById('mix').value = Math.round(r.wetMix * 100);
  document.getElementById('mixPct').textContent = Math.round(r.wetMix * 100) + '%';
  document.getElementById('rtf').textContent = r.running ? r.lastRtf.toFixed(3) : '—';
  document.getElementById('infer').textContent = r.running ? r.lastInferMs.toFixed(2)+' ms' : '—';
  document.getElementById('lat').textContent = r.running ? r.latencyMs.toFixed(1)+' ms' : '—';

  const pill = document.getElementById('scenePill');
  pill.textContent = r.running ? (r.activeStateAr || 'قيد التشغيل') : 'متوقف';
  pill.className = scenePillClass(r.activeState, r.running);

  const metaEl = document.getElementById('sceneMeta');
  if (r.running && r.sceneTelemetry) {
    const sc = r.sceneTelemetry;
    metaEl.textContent = 'نسبة العزل الحالية: ' + Math.round(sc.wetGain * 100) + '% • سياق نظيف: ' + Math.round(sc.cleanContext * 100) + '% • ترميم: ' + Math.round(sc.repair * 100) + '%';
  } else {
    metaEl.textContent = smartOn ? 'جاهز للتحليل التلقائي للمشهد الصوتي' : 'الوضع الذكي مغلق (عزل ثابت)';
  }

  const lim = document.getElementById('chipLimiter');
  lim.textContent = r.peakLimiterActive ? 'حماية التشويش: نشط' : 'حماية التشويش: هادئ';
  lim.className = r.peakLimiterActive ? 'chip active' : 'chip';

  const mono = document.getElementById('chipMono');
  mono.textContent = r.running ? (r.dualMonoActive ? 'القنوات: مونو موفّر' : 'القنوات: ستيريو كامل') : 'القنوات: —';
  mono.className = r.running ? 'chip ok' : 'chip';

  const sw = document.getElementById('chipSwitch');
  sw.textContent = r.modelSwitching ? 'النموذج: جارٍ التبديل…' : 'النموذج: مستقر';
  sw.className = r.modelSwitching ? 'chip active' : 'chip';

  const histEl = document.getElementById('sceneHist');
  const hist = (r.sceneTelemetry && Array.isArray(r.sceneTelemetry.history)) ? r.sceneTelemetry.history : [];
  if (r.running && hist.length > 0) {
    histEl.style.display = 'flex';
    histEl.replaceChildren();
    for (const item of hist.slice(-5).reverse()) {
      const row = document.createElement('div');
      row.textContent = (item.fromAr || item.from) + ' ← ' + (item.toAr || item.to) + ' (' + Math.round(item.wetGain * 100) + '%)';
      histEl.appendChild(row);
    }
  } else {
    histEl.style.display = 'none';
  }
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
document.getElementById('guardBtn').onclick = async () => {
  const r = await (await apiFetch('/api/state')).json();
  const cur = r.smartScenes !== undefined ? r.smartScenes : r.cleanSpeechGuard;
  await apiFetch('/api/control', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ smartScenes: !cur, cleanSpeechGuard: !cur }) });
  refresh();
};
document.getElementById('model').onchange = async (e) => {
  await apiFetch('/api/control', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ model: e.target.value }) });
  refresh();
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
</html>
"#;

/// Renders the control page HTML with the current crate version and session token.
pub fn render_control_page(session_token: &str) -> String {
    CONTROL_PAGE_TEMPLATE
        .replace("__VERSION__", env!("CARGO_PKG_VERSION"))
        .replace("__SESSION_TOKEN__", session_token)
}
