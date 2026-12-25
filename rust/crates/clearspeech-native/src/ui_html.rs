//! Embedded Arabic RTL control UI HTML (zero CDN, CSP-compliant).

const CONTROL_PAGE_TEMPLATE: &str = r#"<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>ClearSpeech Local Native (v__VERSION__)</title>
<style>
  :root {
    --bg: #141311;
    --surface: #1b1916;
    --surface-raised: #24211d;
    --border: rgba(242, 237, 228, 0.09);
    --text: #f2ede4;
    --text-secondary: #b5aea2;
    --text-muted: #8a8378;
    --accent: #e2a03f;
    --accent-hover: #eba94a;
    --accent-text: #1a1308;
    --ok: #4cc38a;
    --danger: #e5484d;
    --ease: cubic-bezier(0.22, 1, 0.36, 1);
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: var(--bg);
    color: var(--text);
    font-family: "Noto Sans Arabic", "IBM Plex Sans Arabic", system-ui, sans-serif;
    font-size: 14px;
    line-height: 1.6;
    letter-spacing: 0;
    display: flex;
    justify-content: center;
    padding: 24px 16px;
    -webkit-font-smoothing: antialiased;
  }
  .shell {
    width: 100%;
    max-width: 520px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .icon-16 { width: 16px; height: 16px; flex-shrink: 0; }
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  h1 {
    font-size: 16px;
    font-weight: 600;
    line-height: 1.4;
    letter-spacing: 0;
    color: var(--text);
  }
  .sub {
    font-size: 13px;
    color: var(--text-muted);
    margin-top: 4px;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .status-tag {
    padding-block: 4px;
    padding-inline: 8px;
    border-radius: 6px;
    font-size: 13px;
    font-weight: 500;
    border: 1px solid var(--border);
    background: var(--surface-raised);
    color: var(--text-muted);
    white-space: nowrap;
  }
  .status-tag.active {
    background: rgba(76, 195, 138, 0.12);
    color: var(--ok);
    border-color: rgba(76, 195, 138, 0.35);
  }
  .status-tag.warn {
    background: rgba(226, 160, 63, 0.14);
    color: var(--accent);
    border-color: rgba(226, 160, 63, 0.35);
  }
  .row { display: flex; gap: 8px; align-items: center; }
  button, select {
    font-family: inherit;
    letter-spacing: 0;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface-raised);
    color: var(--text);
    font-size: 14px;
    transition: background-color 150ms var(--ease), border-color 150ms var(--ease), color 150ms var(--ease), transform 120ms var(--ease);
  }
  button { cursor: pointer; }
  button:active:not(:disabled) { transform: scale(0.98); }
  button:focus-visible, select:focus-visible, input:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  select { width: 100%; padding: 8px 12px; min-height: 40px; }
  .btn-primary {
    flex: 1;
    min-height: 44px;
    padding: 8px 16px;
    background: var(--accent);
    color: var(--accent-text);
    border-color: transparent;
    font-weight: 600;
    box-shadow: inset 0 1px 0 rgba(255,255,255,0.16);
  }
  .btn-primary:hover { background: var(--accent-hover); }
  .btn-stop {
    flex: 1;
    min-height: 44px;
    padding: 8px 16px;
    background: rgba(229, 72, 77, 0.16);
    color: var(--text);
    border-color: rgba(229, 72, 77, 0.45);
    font-weight: 600;
  }
  .btn-sec {
    min-height: 44px;
    padding: 8px 12px;
    background: var(--surface-raised);
    color: var(--text-secondary);
    font-size: 13px;
    font-weight: 500;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
  }
  .btn-sec:hover { border-color: rgba(242, 237, 228, 0.2); color: var(--text); }
  .btn-sec.on {
    border-color: rgba(76, 195, 138, 0.35);
    color: var(--ok);
    background: rgba(76, 195, 138, 0.1);
  }
  .btn-sec.bypass-on {
    border-color: rgba(226, 160, 63, 0.45);
    color: var(--accent);
    background: rgba(226, 160, 63, 0.14);
  }
  .strip-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .strip-title {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    font-weight: 600;
    color: var(--text-secondary);
  }
  .meters { display: flex; flex-direction: column; gap: 8px; }
  .meter-row { display: flex; flex-direction: column; gap: 4px; }
  .meter-top { display: flex; justify-content: space-between; font-size: 13px; color: var(--text-secondary); }
  .meter-val { font-size: 12px; color: var(--text-muted); }
  .meter-track {
    height: 6px;
    width: 100%;
    border-radius: 4px;
    background: var(--surface-raised);
    border: 1px solid var(--border);
    overflow: hidden;
  }
  .meter-fill { height: 100%; border-radius: 4px; transition: width 160ms var(--ease); }
  .meter-speech { background: var(--ok); }
  .meter-music { background: var(--accent); }
  .meter-sfx { background: #e8c37e; }
  .strip-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--border);
    font-size: 13px;
    color: var(--text-secondary);
  }
  .meta-tag {
    padding-block: 2px;
    padding-inline: 8px;
    border-radius: 6px;
    background: var(--surface-raised);
    border: 1px solid var(--border);
    font-size: 12px;
  }
  .long-sfx-badge {
    background: rgba(232, 195, 126, 0.16);
    color: #e8c37e;
    border-color: rgba(232, 195, 126, 0.45);
  }
  .seg { display: flex; gap: 6px; flex-wrap: wrap; }
  .seg-btn {
    flex: 1;
    min-width: 72px;
    padding: 7px 10px;
    border-radius: 8px;
    background: var(--surface-raised);
    color: var(--text-secondary);
    border: 1px solid var(--border);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
  }
  .seg-btn.active {
    background: rgba(226, 160, 63, 0.18);
    color: var(--accent);
    border-color: var(--accent);
  }
  .dropzone {
    border: 1px dashed rgba(226, 160, 63, 0.45);
    border-radius: 8px;
    background: var(--surface-raised);
    padding: 16px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    text-align: center;
    cursor: pointer;
    transition: border-color 150ms var(--ease), background-color 150ms var(--ease);
  }
  .dropzone.dragover {
    border-color: var(--accent);
    background: rgba(226, 160, 63, 0.08);
  }
  .dropzone-title { font-size: 14px; font-weight: 500; color: var(--text); }
  .dropzone-sub { font-size: 13px; color: var(--text-muted); }
  .clean-status { font-size: 13px; color: var(--text-secondary); display: none; }
  .clean-report {
    display: none;
    background: var(--surface-raised);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 12px;
    flex-direction: column;
    gap: 8px;
    font-size: 13px;
  }
  .clean-dl {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    min-height: 36px;
    padding: 8px 12px;
    border-radius: 8px;
    background: var(--accent);
    color: var(--accent-text);
    text-decoration: none;
    font-weight: 600;
    font-size: 13px;
  }
  details.adv { padding: 0; }
  details.adv summary {
    list-style: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px 16px;
    cursor: pointer;
    font-size: 13px;
    font-weight: 500;
    color: var(--text-secondary);
    user-select: none;
  }
  details.adv summary::-webkit-details-marker { display: none; }
  .adv-body {
    padding: 16px;
    border-top: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  label.field-label { font-size: 13px; color: var(--text-secondary); display: block; margin-bottom: 8px; }
  input[type=range] {
    -webkit-appearance: none;
    appearance: none;
    width: 100%;
    height: 6px;
    background: var(--surface-raised);
    border: 1px solid var(--border);
    border-radius: 4px;
    cursor: pointer;
  }
  input[type=range]::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: var(--accent);
    border: 2px solid var(--bg);
    cursor: pointer;
  }
  input[type=range]::-moz-range-thumb {
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: var(--accent);
    border: 2px solid var(--bg);
    cursor: pointer;
  }
  .stats {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 8px;
    font-size: 13px;
  }
  .stat-box {
    background: var(--surface-raised);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 8px 12px;
  }
  .stat-k { font-size: 12px; color: var(--text-muted); }
  .stat-v { font-size: 13px; font-weight: 600; color: var(--text); margin-top: 4px; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; }
  .chip {
    font-size: 12px;
    padding: 4px 8px;
    border-radius: 6px;
    background: var(--surface-raised);
    border: 1px solid var(--border);
    color: var(--text-muted);
  }
  .chip.active { border-color: rgba(226, 160, 63, 0.4); color: var(--accent); background: rgba(226, 160, 63, 0.1); }
  .chip.ok { border-color: rgba(76, 195, 138, 0.35); color: var(--ok); background: rgba(76, 195, 138, 0.1); }
  .hist { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--text-muted); border-top: 1px solid var(--border); padding-top: 8px; }
  .note { font-size: 13px; color: var(--text-muted); line-height: 1.6; }
  .err { font-size: 13px; color: var(--danger); }
  .mono { font-variant-numeric: tabular-nums; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  pre {
    white-space: pre-wrap;
    word-break: break-word;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 12px;
    font-size: 12px;
    max-height: 240px;
    overflow: auto;
    display: none;
    direction: ltr;
    text-align: start;
  }
</style>
</head>
<body>
<main class="shell">
  <header class="topbar">
    <div>
      <h1>كلام واضح — <bdi dir="ltr">ClearSpeech Native (v__VERSION__)</bdi></h1>
      <p class="sub">عزل موسيقى الخلفية محلياً مع حماية المؤثرات الصوتية (<bdi dir="ltr">Dual-Engine</bdi>)</p>
    </div>
    <span id="scenePill" class="status-tag">متوقف</span>
  </header>

  <section id="updateBanner" class="card" style="display:none;background:rgba(226,160,63,0.12);border-color:rgba(226,160,63,0.42);flex-direction:row;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px">
    <div style="display:flex;flex-direction:column;gap:2px;font-size:13px">
      <strong id="updateBannerTitle" style="color:var(--accent)"></strong>
      <span id="updateBannerSub" class="mono" style="font-size:12px;color:var(--text-secondary)"></span>
    </div>
    <div style="display:flex;gap:6px;align-items:center">
      <a id="updateDownloadLink" class="clean-dl" target="_blank" rel="noopener noreferrer">تنزيل التحديث ↗</a>
      <button id="updateDismissBtn" type="button" class="btn-sec" style="min-height:36px;padding:4px 10px" aria-label="تجاهل">×</button>
    </div>
  </section>

  <section class="card">
    <div class="row">
      <button id="toggleBtn" class="btn-primary">ابدأ المعالجة</button>
      <button id="bypassBtn" class="btn-sec">تجاوز فوري: مغلق</button>
    </div>
    <p id="err" class="err"></p>
  </section>

  <section class="card">
    <label class="field-label" style="margin-bottom:0">وضع العزل</label>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px">
      <button id="presetAuto" type="button" class="seg-btn active">تلقائي</button>
      <button id="presetStrong" type="button" class="seg-btn">نزع موسيقى 100%</button>
      <button id="presetCinema" type="button" class="seg-btn">حماية المؤثرات</button>
      <button id="presetGentle" type="button" class="seg-btn">لطيف</button>
    </div>
    <p id="presetDesc" class="note" style="font-size:12px">توازن ذكي: يعزل الموسيقى تلقائياً، يحمي المؤثرات اللحظية، ويمرّر الحوار الصافي.</p>
  </section>

  <section class="card">
    <div class="strip-head">
      <div class="strip-title">
        <svg class="icon-16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M2 12h2"/><path d="M6 8v8"/><path d="M10 5v14"/><path d="M14 9v6"/><path d="M18 7v10"/><path d="M22 12h-2"/>
        </svg>
        <span>التحكم الثنائي الحي</span>
      </div>
      <div style="display:flex;gap:6px;align-items:center">
        <span id="longSfxBadge" class="meta-tag long-sfx-badge" style="display:none">مؤثر ممتد</span>
        <span id="contentProfileTag" class="meta-tag">متوازن</span>
      </div>
    </div>
    <div class="meters">
      <div class="meter-row">
        <div class="meter-top"><span>الكلام</span><span id="speechVal" class="meter-val mono">0%</span></div>
        <div class="meter-track"><div id="speechFill" class="meter-fill meter-speech" style="width:0%"></div></div>
      </div>
      <div class="meter-row">
        <div class="meter-top"><span>عزل الموسيقى</span><span id="musicVal" class="meter-val mono">0%</span></div>
        <div class="meter-track"><div id="musicFill" class="meter-fill meter-music" style="width:0%"></div></div>
      </div>
      <div class="meter-row">
        <div class="meter-top"><span>حماية المؤثرات</span><span id="sfxVal" class="meter-val mono">0%</span></div>
        <div class="meter-track"><div id="sfxFill" class="meter-fill meter-sfx" style="width:0%"></div></div>
      </div>
    </div>
    <div class="strip-meta">
      <span id="sfxProtectedCount" class="mono">مؤثرات محمية: 0</span>
      <span id="sceneMeta" class="note">جاهز للتحليل التلقائي للمشهد الصوتي</span>
    </div>
  </section>

  <section class="card">
    <div class="strip-title">
      <svg class="icon-16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>
      </svg>
      <span>تنظيف ملف بمرورين (<bdi dir="ltr">0 ms</bdi>)</span>
    </div>
    <div id="cleanDropzone" class="dropzone" tabindex="0" role="button">
      <div class="dropzone-title">اسحب ملف صوت أو فيديو هنا أو انقر للاختيار</div>
      <div class="dropzone-sub">يدعم <bdi dir="ltr">.wav</bdi> و<bdi dir="ltr">.mp4</bdi> و<bdi dir="ltr">.mkv</bdi> و<bdi dir="ltr">.webm</bdi> و<bdi dir="ltr">.mp3</bdi> عبر <bdi dir="ltr">POST /api/clean-file</bdi></div>
      <input id="cleanFileInput" type="file" accept=".wav,.mp4,.mkv,.webm,.mp3,.m4a" style="display:none"/>
    </div>
    <div id="cleanStatus" class="clean-status"></div>
    <div id="cleanReport" class="clean-report">
      <div id="cleanReportSummary"></div>
      <a id="cleanDownloadLink" class="clean-dl" download="cleaned.wav">تنزيل الملف المنظّف (<bdi dir="ltr">.wav</bdi>)</a>
    </div>
  </section>

  <details id="advancedDetails" class="card adv">
    <summary>
      <span>إعدادات متقدمة</span>
      <svg class="icon-16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m6 9 6 6 6-6"/>
      </svg>
    </summary>
    <div class="adv-body">
      <div>
        <label class="field-label">قوة عزل الموسيقى</label>
        <div class="seg">
          <button id="strGentle" type="button" class="seg-btn">لطيف</button>
          <button id="strBalanced" type="button" class="seg-btn active">متوازن</button>
          <button id="strUltra" type="button" class="seg-btn">أقصى عزل</button>
        </div>
      </div>
      <div>
        <label class="field-label">حماية المؤثرات الطويلة</label>
        <div class="seg">
          <button id="sfxOff" type="button" class="seg-btn">إيقاف</button>
          <button id="sfxStandard" type="button" class="seg-btn">قياسي</button>
          <button id="sfxExtended" type="button" class="seg-btn active">ممتد ∞</button>
        </div>
      </div>
      <div>
        <button id="voiceClarityBtn" type="button" class="btn-sec" style="width:100%">وضوح الصوت (+2 dB @ 2.8 kHz): متوقف</button>
      </div>
      <div>
        <label class="field-label" for="mix">مزج الأصلي / المعالَج: <span id="mixPct" class="mono">100%</span></label>
        <input id="mix" type="range" min="0" max="100" value="100"/>
      </div>
      <div>
        <button id="guardBtn" class="btn-sec on" style="width:100%">الحالات الذكية التلقائية: مفعّلة</button>
      </div>
      <div>
        <label class="field-label" for="model">المحرك العصبي (<bdi dir="ltr">ONNX</bdi> محلي)</label>
        <select id="model">
          <option value="dpdfnet_hr">DPDFNet-2 HR (48 kHz افتراضي • Apache-2.0)</option>
          <option value="dpdfnet8_hr">DPDFNet-8 HR (48 kHz عالي السعة • Apache-2.0)</option>
          <option value="fastenhancer_s">FastEnhancer-S (48 kHz • MIT)</option>
          <option value="fastenhancer_t">FastEnhancer-T (48 kHz فائق الخفة • MIT)</option>
          <option value="fastenhancer_m">FastEnhancer-M (48 kHz • MIT)</option>
          <option value="gtcrn">GTCRN (16 kHz مع إعادة تشكيل • MIT)</option>
        </select>
      </div>
      <div id="capdevWrap" style="display:none">
        <label class="field-label" for="capdev">جهاز الالتقاط (Loopback على Windows)</label>
        <select id="capdev"><option value="">الافتراضي للنظام (Loopback)</option></select>
      </div>
      <div>
        <label class="field-label" for="outdev">جهاز الإخراج (إن وُجد)</label>
        <select id="outdev"><option value="">الافتراضي للنظام</option></select>
      </div>
      <p id="winLoopWarn" class="err" style="display:none">تنبيه: اختيار نفس الجهاز للالتقاط والإخراج قد يسبب ارتداد صوت (Feedback). يُفضَّل استخدام VB-Cable أو جهاز إخراج مختلف.</p>
      <div class="stats">
        <div class="stat-box"><div class="stat-k"><bdi dir="ltr">RTF</bdi></div><div id="rtf" class="stat-v mono">—</div></div>
        <div class="stat-box"><div class="stat-k">القفزة</div><div id="infer" class="stat-v mono">—</div></div>
        <div class="stat-box"><div class="stat-k">التأخير</div><div id="lat" class="stat-v mono">—</div></div>
      </div>
      <div class="chips">
        <span id="chipLimiter" class="chip">حماية التشويش: هادئ</span>
        <span id="chipMono" class="chip">القنوات: —</span>
        <span id="chipSwitch" class="chip">النموذج: مستقر</span>
      </div>
      <div id="sceneHist" class="hist" style="display:none"></div>
      <p id="platformNote" class="note">ملاحظة: على <bdi dir="ltr">Linux</bdi> يظهر جهاز افتراضي باسم <bdi dir="ltr">ClearSpeech_Input</bdi> في إعدادات الصوت؛ وجّه صوت أي تطبيق إليه لسماعه معالجاً عبر السماعات.</p>
      <button id="licensesBtn" class="btn-sec" style="width:100%">عرض التراخيص وإشعارات الطرف الثالث</button>
      <pre id="licensesBox"></pre>
    </div>
  </details>
</main>
<script>
const SESSION_TOKEN = "__SESSION_TOKEN__";
if (window.location.search) {
  history.replaceState(null, '', '/');
}
function apiFetch(url, opts = {}) {
  const headers = Object.assign({}, opts.headers || {}, { "X-ClearSpeech-Token": SESSION_TOKEN });
  return fetch(url, Object.assign({}, opts, { headers }));
}
function sceneTagClass(id, running) {
  if (!running) return 'status-tag';
  if (id === 'manual_bypass' || id === 'underrun_recovery' || id === 'model_warm_switching' || id === 'speech_collapse_repair') return 'status-tag warn';
  return 'status-tag active';
}
function profileLabel(p) {
  if (p === 'speech') return 'حوار صافي';
  if (p === 'sfx_rich') return 'غني بالمؤثرات';
  if (p === 'music_heavy') return 'موسيقى كثيفة';
  return 'متوازن';
}
function pct(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, Math.round(v * 100)));
}
async function refresh() {
  const res = await apiFetch('/api/state');
  if (!res.ok) return;
  const r = await res.json();
  const tBtn = document.getElementById('toggleBtn');
  tBtn.textContent = r.running ? 'إيقاف المعالجة' : 'ابدأ المعالجة';
  tBtn.className = r.running ? 'btn-stop' : 'btn-primary';

  const bBtn = document.getElementById('bypassBtn');
  bBtn.textContent = r.bypass ? 'تجاوز فوري: مفعّل' : 'تجاوز فوري: مغلق';
  bBtn.className = r.bypass ? 'btn-sec bypass-on' : 'btn-sec';

  const smartOn = r.smartScenes !== undefined ? r.smartScenes : r.cleanSpeechGuard;
  const gb = document.getElementById('guardBtn');
  gb.textContent = smartOn ? 'الحالات الذكية التلقائية: مفعّلة' : 'الحالات الذكية التلقائية: مغلقة';
  gb.className = smartOn ? 'btn-sec on' : 'btn-sec';

  document.getElementById('model').value = r.model;
  document.getElementById('mix').value = Math.round(r.wetMix * 100);
  document.getElementById('mixPct').textContent = Math.round(r.wetMix * 100) + '%';
  document.getElementById('rtf').textContent = r.running ? r.lastRtf.toFixed(3) : '—';
  document.getElementById('infer').textContent = r.running ? r.lastInferMs.toFixed(2) + ' ms' : '—';
  document.getElementById('lat').textContent = r.running ? r.latencyMs.toFixed(1) + ' ms' : '—';

  const pill = document.getElementById('scenePill');
  pill.textContent = r.running ? (r.activeStateAr || 'قيد التشغيل') : 'متوقف';
  pill.className = sceneTagClass(r.activeState, r.running);

  const sc = r.sceneTelemetry || {};
  const isWin = r.platform === 'windows';
  document.getElementById('capdevWrap').style.display = isWin ? 'block' : 'none';
  if (isWin) {
    document.getElementById('platformNote').innerHTML =
      'ملاحظة <bdi dir="ltr">Windows</bdi>: لتجنب الصدى أو الارتداد استخدم جهازاً افتراضياً مثل <bdi dir="ltr">VB-Cable</bdi> للالتقاط وإخراجاً مختلفاً (مثل سماعتك).';
    const capV = document.getElementById('capdev').value;
    const outV = document.getElementById('outdev').value;
    document.getElementById('winLoopWarn').style.display = (capV && outV && capV === outV) ? 'block' : 'none';
  }
  const sp = r.running ? pct(sc.speechActivity !== undefined ? sc.speechActivity : 0) : 0;
  const mu = (r.running && !r.bypass) ? pct(sc.musicActivity !== undefined ? sc.musicActivity : sc.wetGain) : 0;
  const sx = (r.running && !r.bypass) ? pct(sc.sfxRestore) : 0;
  document.getElementById('speechFill').style.width = sp + '%';
  document.getElementById('musicFill').style.width = mu + '%';
  document.getElementById('sfxFill').style.width = sx + '%';
  document.getElementById('speechVal').textContent = sp + '%';
  const redDb = (r.running && !r.bypass) ? (r.musicReductionDb || sc.musicReductionDb || 0) : 0;
  document.getElementById('musicVal').textContent = (r.running && !r.bypass && redDb > 0.2) ? (mu + '% (-' + redDb.toFixed(1) + ' dB)') : (mu + '%');
  document.getElementById('sfxVal').textContent = sx + '%';
  document.getElementById('sfxProtectedCount').textContent = 'مؤثرات محمية: ' + (sc.sfxProtectedCount || 0);
  document.getElementById('contentProfileTag').textContent = profileLabel(sc.contentProfile);
  document.getElementById('longSfxBadge').style.display = (r.running && !r.bypass && sc.sustainedSfx) ? 'inline-block' : 'none';

  const ms = r.musicStrength || 'balanced';
  const sm = r.sfxMode || 'extended';
  const vc = Boolean(r.voiceClarity);
  document.getElementById('strGentle').classList.toggle('active', ms === 'gentle');
  document.getElementById('strBalanced').classList.toggle('active', ms === 'balanced');
  document.getElementById('strUltra').classList.toggle('active', ms === 'ultra');
  document.getElementById('sfxOff').classList.toggle('active', sm === 'off');
  document.getElementById('sfxStandard').classList.toggle('active', sm === 'standard');
  document.getElementById('sfxExtended').classList.toggle('active', sm === 'extended');
  const vcBtn = document.getElementById('voiceClarityBtn');
  vcBtn.className = vc ? 'btn-sec on' : 'btn-sec';
  vcBtn.textContent = 'وضوح الصوت (+2 dB @ 2.8 kHz): ' + (vc ? 'مفعّل' : 'متوقف');
  const isAuto = smartOn && ms === 'balanced' && !vc && Math.abs(r.wetMix - 1.0) <= 0.02;
  const isCinema = smartOn && ms === 'balanced' && vc && Math.abs(r.wetMix - 1.0) <= 0.02;
  const isStrong = !smartOn && ms === 'ultra';
  const isGentle = smartOn && ms === 'gentle' && Math.abs(r.wetMix - 0.85) <= 0.03;
  document.getElementById('presetAuto').classList.toggle('active', isAuto);
  document.getElementById('presetCinema').classList.toggle('active', isCinema);
  document.getElementById('presetStrong').classList.toggle('active', isStrong);
  document.getElementById('presetGentle').classList.toggle('active', isGentle);
  const pd = document.getElementById('presetDesc');
  pd.textContent = isAuto
    ? 'توازن ذكي: يعزل الموسيقى تلقائياً، يحمي المؤثرات اللحظية، ويمرّر الحوار الصافي.'
    : isStrong
      ? 'أقصى نزع للموسيقى حتى لو ضحّى ببعض المؤثرات الصوتية، مع تعزيز وضوح الكلام.'
      : isCinema
        ? 'يحمي المؤثرات القصيرة والطويلة (مطر، رياح، انفجارات، تصفيق) مع عزل الموسيقى.'
        : isGentle
          ? 'عزل خفيف يحافظ على أكبر قدر من طبيعية الصوت والمشهد المحيط.'
          : 'وضع مخصّص وفق إعداداتك اليدوية في الإعدادات المتقدمة.';
  const ub = document.getElementById('updateBanner');
  if (r.update && r.update.updateAvailable && !r.update.dismissed) {
    ub.style.display = 'flex';
    document.getElementById('updateBannerTitle').textContent = 'يتوفر تحديث جديد v' + r.update.latestVersion;
    document.getElementById('updateBannerSub').textContent = 'نسختك: v' + r.update.currentVersion;
    document.getElementById('updateDownloadLink').href = r.update.releaseUrl;
  } else {
    ub.style.display = 'none';
  }

  const metaEl = document.getElementById('sceneMeta');
  if (r.running && r.sceneTelemetry) {
    metaEl.textContent = 'العزل: ' + Math.round((sc.wetGain || 0) * 100) + '% — سياق نظيف: ' + Math.round((sc.cleanContext || 0) * 100) + '%';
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
  const hist = Array.isArray(sc.history) ? sc.history : [];
  if (r.running && hist.length > 0) {
    histEl.style.display = 'flex';
    histEl.replaceChildren();
    for (const item of hist.slice(-5).reverse()) {
      const row = document.createElement('div');
      row.textContent = (item.fromAr || item.from) + ' → ' + (item.toAr || item.to) + ' (' + Math.round(item.wetGain * 100) + '%)';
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
  const capSel = document.getElementById('capdev');
  for (const d of devs) {
    const o = document.createElement('option');
    o.value = d.id; o.textContent = d.name; sel.appendChild(o);
    const c = document.createElement('option');
    c.value = d.id; c.textContent = d.name; capSel.appendChild(c);
  }
}
async function cleanSelectedFile(file) {
  if (!file) return;
  const statusEl = document.getElementById('cleanStatus');
  const reportEl = document.getElementById('cleanReport');
  const summaryEl = document.getElementById('cleanReportSummary');
  const dlEl = document.getElementById('cleanDownloadLink');
  reportEl.style.display = 'none';
  statusEl.style.display = 'block';
  statusEl.textContent = 'جارٍ التنظيف بمرورين والتحقق من: ' + file.name + '…';
  try {
    const buf = await file.arrayBuffer();
    const res = await apiFetch('/api/clean-file?filename=' + encodeURIComponent(file.name), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-ClearSpeech-Filename': encodeURIComponent(file.name)
      },
      body: buf
    });
    if (!res.ok) {
      const errTxt = await res.text();
      statusEl.textContent = 'تعذر تنظيف الملف: ' + (errTxt || res.status);
      return;
    }
    const reportHdr = res.headers.get('X-ClearSpeech-Report');
    const dispHdr = res.headers.get('Content-Disposition') || '';
    const outBlob = await res.blob();
    const url = URL.createObjectURL(outBlob);
    dlEl.href = url;
    const m = file.name.match(/\.([A-Za-z0-9]+)$/);
    const dm = dispHdr.match(/filename="[^"]*\.([A-Za-z0-9]+)"/);
    const outExt = (dm ? dm[1] : (m ? m[1] : 'wav')).toLowerCase();
    const base = file.name.replace(/\.[^.]+$/, '') || 'audio';
    dlEl.download = base + '_clearspeech.' + outExt;
    dlEl.innerHTML = 'تنزيل الملف المنظّف (<bdi dir="ltr">.' + outExt + '</bdi>)';
    let summary = 'اكتمل التنظيف بمرورين (التأخير: 0.0 ms).';
    if (reportHdr) {
      try {
        const rep = JSON.parse(reportHdr);
        const sfx = rep.sfxProtectedCount ?? rep.sfx_protected_count ?? 0;
        const db = typeof rep.musicRemovedDb === 'number' ? rep.musicRemovedDb.toFixed(1) + ' dB' : '—';
        summary = 'اكتمل التنظيف — إزالة الموسيقى: ' + db + ' — مؤثرات محمية: ' + sfx + ' — التأخير: 0.0 ms';
      } catch {}
    }
    summaryEl.textContent = summary;
    statusEl.style.display = 'none';
    reportEl.style.display = 'flex';
  } catch (e) {
    statusEl.textContent = 'خطأ أثناء المعالجة المحلية: ' + (e && e.message ? e.message : e);
  }
}
const dropzone = document.getElementById('cleanDropzone');
const fileInput = document.getElementById('cleanFileInput');
dropzone.onclick = () => fileInput.click();
dropzone.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } };
dropzone.ondragover = (e) => { e.preventDefault(); dropzone.classList.add('dragover'); };
dropzone.ondragleave = () => dropzone.classList.remove('dragover');
dropzone.ondrop = (e) => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
    cleanSelectedFile(e.dataTransfer.files[0]);
  }
};
fileInput.onchange = (e) => {
  if (e.target.files && e.target.files[0]) cleanSelectedFile(e.target.files[0]);
};
document.getElementById('toggleBtn').onclick = async () => {
  const r = await (await apiFetch('/api/state')).json();
  await apiFetch(r.running ? '/api/stop' : '/api/start', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({
      captureDev: document.getElementById('capdev').value,
      outputDev: document.getElementById('outdev').value
    })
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
for (const [id, preset] of [['presetAuto','auto'],['presetCinema','cinema_sfx'],['presetStrong','strong'],['presetGentle','gentle']]) {
  document.getElementById(id).onclick = async () => {
    await apiFetch('/api/control', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ preset }) });
    refresh();
  };
}
for (const [id, musicStrength] of [['strGentle','gentle'],['strBalanced','balanced'],['strUltra','ultra']]) {
  document.getElementById(id).onclick = async () => {
    await apiFetch('/api/control', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ musicStrength }) });
    refresh();
  };
}
for (const [id, sfxMode] of [['sfxOff','off'],['sfxStandard','standard'],['sfxExtended','extended']]) {
  document.getElementById(id).onclick = async () => {
    await apiFetch('/api/control', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ sfxMode }) });
    refresh();
  };
}
document.getElementById('voiceClarityBtn').onclick = async () => {
  const r = await (await apiFetch('/api/state')).json();
  await apiFetch('/api/control', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ voiceClarity: !r.voiceClarity }) });
  refresh();
};
document.getElementById('licensesBtn').onclick = async () => {
  const box = document.getElementById('licensesBox');
  if (box.style.display === 'block') { box.style.display = 'none'; return; }
  const res = await apiFetch('/api/licenses');
  box.textContent = res.ok ? await res.text() : 'Unable to load licenses';
  box.style.display = 'block';
};
document.getElementById('updateDismissBtn').onclick = async () => {
  await apiFetch('/api/update-dismiss', { method:'POST', headers:{'Content-Type':'application/json'}, body:'{}' });
  refresh();
};
loadDevs(); apiFetch('/api/update-check', { method:'POST', headers:{'Content-Type':'application/json'}, body:'{}' }).catch(()=>{}).finally(refresh); setInterval(refresh, 500); refresh();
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
