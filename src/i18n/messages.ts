import type { ModelId } from '../worker/model-catalog';

export type Lang = 'ar' | 'en';

export interface EngineText {
  name: string;
  badge: string;
  desc: string;
}

export interface LocaleMessages {
  appName: string;
  subtitle: string;
  subtitleMobile: string;
  langSwitch: string;
  statusIdle: string;
  statusStarting: string;
  statusActive: string;
  statusBypassed: string;
  statusError: string;
  startOnTab: string;
  stopCapture: string;
  moveCapture: string;
  capturingThisTab: string;
  capturingOtherTab: string;
  bypassLabel: string;
  bypassHint: string;
  mixLabel: string;
  originalPct: string;
  processedPct: string;
  engineHeading: string;
  bundledGroupLabel: string;
  optionalGroupLabel: string;
  experimentalGroupLabel: string;
  experimentalWarning: string;
  pillBundled: string;
  pillLoaded: string;
  pillImport: string;
  backendHeading: string;
  backendWasm: string;
  backendWebgpu: string;
  backendFallbackPrefix: string;
  backendWebgpuNoteWasm: string;
  backendWebgpuNoteExperimental: string;
  telemetryHeading: string;
  metricLatency: string;
  metricRtf: string;
  metricInfer: string;
  metricUnderruns: string;
  metricHeap: string;
  metricMono: string;
  activeYes: string;
  activeNo: string;
  ncGateTitle: string;
  ncGateBody: string;
  ncAcceptBtn: string;
  optGateTitlePrefix: string;
  optGateBody: string;
  optDownloadLink: string;
  optShaHintPrefix: string;
  ncImportLabel: string;
  ncWeightsReady: string;
  ncWeightsMissing: string;
  optWeightsMissing: string;
  ncWeightsInvalid: string;
  optRemoveBtn: string;
  privacyNote: string;
  privacyNoteMobile: string;
  errRestricted: string;
  errNcRequired: string;
  errNoWeights: string;
  errNoOptionalWeights: string;
  errNoMediaElement: string;
  errDrmProtected: string;
  warnCrossOriginSilence: string;
  errCspBlocked: string;
  stopCrossOrigin: string;
  sceneHeading: string;
  smartScenesLabel: string;
  smartScenesHint: string;
  sceneHistoryHeading: string;
  sceneIdleNote: string;
  sceneDisabledNote: string;
  chipLimiterQuiet: string;
  chipLimiterActive: string;
  chipChannelMono: string;
  chipChannelStereo: string;
  chipSwitchOk: string;
  chipSwitchBusy: string;
  chipWasmFallback: string;
  prepareBtn: string;
  rememberedSiteHint: string;
  forgetSiteLabel: string;
  forgetSiteBtn: string;
  advancedSettings: string;
  dualEngineHeading: string;
  meterSpeech: string;
  meterMusic: string;
  meterSfx: string;
  sfxProtectedPrefix: string;
  profileSpeech: string;
  profileSfxRich: string;
  profileMusicHeavy: string;
  profileBalanced: string;
  presetsHeading: string;
  presetAuto: string;
  presetCinema: string;
  presetStrong: string;
  presetGentle: string;
  presetDescAuto: string;
  presetDescStrong: string;
  presetDescCinema: string;
  presetDescGentle: string;
  presetDescCustom: string;
  updateAvailablePrefix: string;
  updateCurrentPrefix: string;
  updateDownloadBtn: string;
  updateDismissAria: string;
  updateCheckBtn: string;
  updateChecking: string;
  updateUpToDate: string;
  updateOffline: string;
  musicStrengthHeading: string;
  strengthGentle: string;
  strengthBalanced: string;
  strengthUltra: string;
  sfxModeHeading: string;
  sfxOff: string;
  sfxStandard: string;
  sfxExtended: string;
  voiceClarityLabel: string;
  voiceClarityHint: string;
  longSfxBadge: string;
  engines: Record<ModelId, EngineText>;
}

export const MESSAGES: Record<Lang, LocaleMessages> = {
  ar: {
    appName: 'كلام واضح — ClearSpeech Local',
    subtitle: 'معالجة محلية لصوت الفيديو بدون خادم أو سحابة',
    subtitleMobile: 'إصدار الجوال (Android) — معالجة محلية لصوت الفيديو',
    langSwitch: 'EN',
    statusIdle: 'متوقف',
    statusStarting: 'جارٍ البدء…',
    statusActive: 'قيد التشغيل',
    statusBypassed: 'تجاوز فوري (أصلي)',
    statusError: 'تعذر التشغيل',
    startOnTab: 'ابدأ على هذا التبويب',
    stopCapture: 'إيقاف الالتقاط',
    moveCapture: 'نقل الالتقاط لهذا التبويب',
    capturingThisTab: 'يعمل على هذا التبويب:',
    capturingOtherTab: 'يعمل حالياً على تبويب آخر:',
    bypassLabel: 'تجاوز فوري للصوت الأصلي',
    bypassHint: 'يحافظ التجاوز على نفس تأخير التعويض لمنع أي قفزة أو طقطقة أثناء المقارنة.',
    mixLabel: 'مزج الأصلي / المعالَج',
    originalPct: 'أصلي',
    processedPct: 'معالَج',
    engineHeading: 'اختيار المحرك العصبي',
    bundledGroupLabel: 'المحرك الأساسي الموصى به',
    optionalGroupLabel: 'فاصل موسيقي غير تجاري (CC BY-NC-SA 4.0)',
    experimentalGroupLabel: 'محركات تجريبية (جودة أقل أو عيوب ملحوظة)',
    experimentalWarning:
      'هذه المحركات تعاني من تقطّع أكبر في الكلام أو فقدان الترددات العالية أو ضعف إزالة الموسيقى مقارنةً بـ DPDFNet-2 HR.',
    pillBundled: 'مضمّن',
    pillLoaded: 'محمّل محلياً',
    pillImport: 'استيراد .onnx',
    backendHeading: 'بيئة التنفيذ المحلية',
    backendWasm: 'WASM SIMD (معالج)',
    backendWebgpu: 'WebGPU (تجريبي)',
    backendFallbackPrefix: 'تم التحويل تلقائياً إلى WASM SIMD: ',
    backendWebgpuNoteWasm:
      'يعمل WASM SIMD حالياً (الأسرع والأكثر ثباتاً على هذا الجهاز). اختيار WebGPU (تجريبي) يقيس سرعة GPU وWASM تلقائياً ويشغّل الأسرع فعلياً.',
    backendWebgpuNoteExperimental:
      'وضع الاختيار التلقائي لـ WebGPU مفعّل: يقيس WebGPU وWASM SIMD ويبقي الأسرع فعلياً والآمن للزمن الحقيقي.',
    telemetryHeading: 'القياسات الحية الفعلية',
    metricLatency: 'التأخير المضاف المقاس',
    metricRtf: 'معامل الوقت الحقيقي (RTF)',
    metricInfer: 'زمن القفزة (متوسط / p95)',
    metricUnderruns: 'انقطاعات المخزن (Underruns)',
    metricHeap: 'ذاكرة JS',
    metricMono: 'تحسين المونو المزدوج',
    activeYes: 'مفعّل',
    activeNo: 'ستيريو',
    ncGateTitle: 'إشعار ترخيص أوزان StemgenRT (غير تجاري)',
    ncGateBody:
      'كود الإضافة بترخيص MIT، لكن أوزان نموذج StemgenRT مرخّصة بـ CC BY-NC-SA 4.0 (للاستخدام غير التجاري فقط، مع الإسناد لـ Axel Delafosse / StemgenRT وبيانات MUSDB18-HQ وMoisesDB، والمشاركة بالمثل، وتوضيح أننا استخرجنا فرع الصوت البشري فقط).',
    ncAcceptBtn: 'أوافق على شروط CC BY-NC-SA 4.0 غير التجارية',
    optGateTitlePrefix: 'استيراد محلي — ',
    optGateBody:
      'ملف الأوزان غير مضمّن في الحزمة الافتراضية للحفاظ على خفة التنزيل واستقلال التراخيص. حمّل ملف .onnx من المصدر الرسمي ثم اختره من جهازك ليُفحص ببصمة SHA-256 ويُحفظ محلياً في IndexedDB.',
    optDownloadLink: 'تنزيل ملف .onnx من المصدر الرسمي ↗',
    optShaHintPrefix: 'SHA-256 الموثّق: ',
    ncImportLabel: 'اختر ملف .onnx من جهازك (يُحفظ محلياً في IndexedDB):',
    ncWeightsReady: 'الأوزان محمّلة محلياً وموثّقة بالبصمة وجاهزة',
    ncWeightsMissing: 'الأوزان غير مضمّنة في الحزمة المتساهلة — استوردها محلياً أو استخدم نسخة build:local-nc',
    optWeightsMissing: 'الأوزان غير مضمّنة — حمّل الملف الرسمي أعلاه ثم استورده محلياً.',
    ncWeightsInvalid: 'ملف الأوزان غير صالح أو لا يطابق بصمة SHA-256 الموثّقة لهذا النموذج.',
    optRemoveBtn: 'حذف الأوزان المحفوظة محلياً',
    privacyNote:
      'يعمل الصوت بالكامل على جهازك بدون خوادم أو CDN أو جمع بيانات. الصفحات المحمية بـ DRM أو صفحات المتصفح الداخلية (chrome:// / edge://) قد لا يسمح المتصفح بالتقاط صوتها.',
    privacyNoteMobile:
      'إصدار الجوال يلتقط عناصر <video>/<audio> مباشرةً داخل الصفحة ويعالجها محلياً 100%. لا يعمل على البث المحمي بـ DRM أو مقاطع CORS بدون أذونات أو صفحات المتصفح الداخلية.',
    errRestricted: 'لا يسمح المتصفح بالتقاط الصوت من هذه الصفحة المحمية أو الداخلية.',
    errNcRequired: 'يجب قبول شروط CC BY-NC-SA 4.0 غير التجارية قبل تشغيل StemgenRT.',
    errNoWeights: 'ملف أوزان StemgenRT غير موجود. استورد ملف stemgen_rt_vocals.onnx محلياً أولاً.',
    errNoOptionalWeights: 'ملف الأوزان لهذا المحرك غير محمّل. افتح بطاقة المحرك واستورد ملف .onnx محلياً أولاً.',
    errNoMediaElement: 'لم يُعثر على عنصر فيديو أو صوت (<video>/<audio>) نشط داخل هذه الصفحة.',
    errDrmProtected: 'هذا الفيديو محمي بـ DRM (EME) ولا يسمح المتصفح بمعالجة صوته محلياً.',
    warnCrossOriginSilence:
      'تم رصد صمت مستمر في الإدخال رغم تشغيل الفيديو: غالباً مصدر الفيديو من نطاق خارجي بدون ترويسة CORS.',
    errCspBlocked: 'منعت سياسة أمان الصفحة (CSP) تشغيل مسار الصوت المعزول على هذا الموقع.',
    stopCrossOrigin: 'توقف الالتقاط تلقائياً بعد الانتقال إلى موقع مختلف.',
    sceneHeading: 'الحالة الذكية الحية (18 حالة)',
    smartScenesLabel: 'الحالات الذكية التلقائية',
    smartScenesHint: 'يعبر الكلام والغناء النظيف تلقائياً وتعود الحماية فوراً عند رجوع الموسيقى.',
    sceneHistoryHeading: 'آخر التحولات:',
    sceneIdleNote: 'جاهز للتحليل التلقائي للمشهد الصوتي عند بدء التشغيل',
    sceneDisabledNote: 'الوضع الذكي متوقف — العزل الثابت يعمل باستمرار',
    chipLimiterQuiet: 'حماية التشويش: هادئ',
    chipLimiterActive: 'حماية التشويش: نشط',
    chipChannelMono: 'القنوات: مونو موفّر',
    chipChannelStereo: 'القنوات: ستيريو كامل',
    chipSwitchOk: 'النموذج: مستقر',
    chipSwitchBusy: 'النموذج: جارٍ التبديل…',
    chipWasmFallback: 'تحويل تلقائي إلى WASM',
    prepareBtn: 'تحضير فيديو (0 ms)',
    rememberedSiteHint: 'موقع محفوظ — جاهز للتشغيل على',
    forgetSiteLabel: 'الموقع المحفوظ حالياً',
    forgetSiteBtn: 'نسيان هذا الموقع',
    advancedSettings: 'إعدادات متقدمة',
    dualEngineHeading: 'التحكم الثنائي الحي',
    meterSpeech: 'الكلام',
    meterMusic: 'عزل الموسيقى',
    meterSfx: 'حماية المؤثرات',
    sfxProtectedPrefix: 'مؤثرات محمية:',
    profileSpeech: 'حوار صافي',
    profileSfxRich: 'غني بالمؤثرات',
    profileMusicHeavy: 'موسيقى كثيفة',
    profileBalanced: 'متوازن',
    presetsHeading: 'وضع العزل',
    presetAuto: 'تلقائي',
    presetCinema: 'حماية المؤثرات',
    presetStrong: 'نزع موسيقى 100%',
    presetGentle: 'لطيف',
    presetDescAuto: 'توازن ذكي: يعزل الموسيقى تلقائياً، يحمي المؤثرات اللحظية، ويمرّر الحوار الصافي.',
    presetDescStrong: 'أقصى نزع للموسيقى حتى لو ضحّى ببعض المؤثرات الصوتية، مع تعزيز وضوح الكلام.',
    presetDescCinema: 'يحمي المؤثرات القصيرة والطويلة (مطر، رياح، انفجارات، تصفيق) مع عزل الموسيقى.',
    presetDescGentle: 'عزل خفيف يحافظ على أكبر قدر من طبيعية الصوت والمشهد المحيط.',
    presetDescCustom: 'وضع مخصّص وفق إعداداتك اليدوية في الإعدادات المتقدمة.',
    updateAvailablePrefix: 'يتوفر تحديث جديد',
    updateCurrentPrefix: 'نسختك',
    updateDownloadBtn: 'قبول وتحديث ↗',
    updateDismissAria: 'تجاهل إشعار هذا التحديث',
    updateCheckBtn: 'تحقق من التحديثات',
    updateChecking: 'جارٍ التحقق…',
    updateUpToDate: 'أنت على أحدث إصدار',
    updateOffline: 'تعذّر الاتصال بـ GitHub',
    musicStrengthHeading: 'قوة عزل الموسيقى',
    strengthGentle: 'لطيف',
    strengthBalanced: 'متوازن',
    strengthUltra: 'أقصى عزل',
    sfxModeHeading: 'حماية المؤثرات الطويلة',
    sfxOff: 'إيقاف',
    sfxStandard: 'قياسي',
    sfxExtended: 'ممتد ∞',
    voiceClarityLabel: 'وضوح الصوت (+2 dB @ 2.8 kHz)',
    voiceClarityHint: 'يبرز وضوح الحوار ويحذف الهمهمة تحت 75 Hz بدون تشويش.',
    longSfxBadge: 'مؤثر ممتد محمي',
    engines: {
      stemgen_rt: {
        name: 'StemgenRT — فصل الصوت عن الموسيقى',
        badge: 'فصل موسيقي • CC BY-NC-SA 4.0 (غير تجاري)',
        desc: 'يحافظ على الكلام النقي تماماً (0% تقطّع)، لكنه يسرّب موسيقى أكثر في الحوار المنطوق مقارنةً بـ DPDFNet-2 HR.',
      },
      dpdfnet_hr: {
        name: 'DPDFNet-2 HR — المحرك الأساسي الموصى به',
        badge: 'تحسين كلام موثوق 48 kHz • Apache-2.0',
        desc: 'أفضل توازن مُثبت بين إزالة الموسيقى (+10.3 dB) ووضوح الكلام وثبات التشغيل على الكمبيوتر.',
      },
      fastenhancer: {
        name: 'FastEnhancer-S — تجريبي (خفيف)',
        badge: 'تجريبي • MIT • 48 kHz',
        desc: 'تحذير: يعاني من تذبذب/ضخ صوتي وتقطّع في الكلام (~24% في المزيج) مع الموسيقى الكثيفة.',
      },
      fastenhancer_t: {
        name: 'FastEnhancer-T — تجريبي (فائق الخفة)',
        badge: 'تجريبي • MIT • 148 KB',
        desc: 'تحذير: إزالة الموسيقى فيه ضعيفة جداً (خاصةً على الأصوات التركيبية: +1.4 dB فقط).',
      },
      gtcrn: {
        name: 'GTCRN — تجريبي (نطاق ضيق 16 kHz)',
        badge: 'تجريبي • MIT • 16 kHz',
        desc: 'تحذير: يقص الترددات العالية (>7 kHz)، يخفض صوت الكلام (~7.4 dB)، ولا يدعم WebGPU.',
      },
      fastenhancer_m: {
        name: 'FastEnhancer-M — تجريبي (متوسط)',
        badge: 'تجريبي • MIT • 48 kHz',
        desc: 'تحذير: أبطأ من FastEnhancer-S ومع ذلك يسبّب تقطّعاً ملحوظاً في المزيج (~20% هبوط).',
      },
      dpdfnet8_hr: {
        name: 'DPDFNet-8 HR — تجريبي (ثقيل)',
        badge: 'تجريبي • Apache-2.0 • 14.2 MB',
        desc: 'تحذير: أبطأ 3× من DPDFNet-2 HR ويسبّب تقطّعاً أعلى في الكلام النقي (~17–20%) دون أفضلية فعلية.',
      },
    },
  },
  en: {
    appName: 'ClearSpeech Local — كلام واضح',
    subtitle: 'On-device video audio processing — no server, no cloud',
    subtitleMobile: 'Mobile Edition (Android) — 100% on-device video audio',
    langSwitch: 'عربي',
    statusIdle: 'Idle',
    statusStarting: 'Starting…',
    statusActive: 'Active',
    statusBypassed: 'Bypassed (Original)',
    statusError: 'Error',
    startOnTab: 'Start on this tab',
    stopCapture: 'Stop capture',
    moveCapture: 'Move capture to this tab',
    capturingThisTab: 'Processing this tab:',
    capturingOtherTab: 'Currently active on another tab:',
    bypassLabel: 'Instant Bypass (Original Audio)',
    bypassHint: 'Bypass preserves the exact delay-compensation line for glitch-free A/B comparison.',
    mixLabel: 'Original / Processed Mix',
    originalPct: 'Original',
    processedPct: 'Processed',
    engineHeading: 'Neural Engine',
    bundledGroupLabel: 'Primary Recommended Engine',
    optionalGroupLabel: 'Non-Commercial Separator (CC BY-NC-SA 4.0)',
    experimentalGroupLabel: 'Experimental Engines (Lower Quality / Known Artifacts)',
    experimentalWarning:
      'Measured tests show higher speech dropouts, high-frequency loss, or weaker music removal compared to DPDFNet-2 HR.',
    pillBundled: 'Bundled',
    pillLoaded: 'Loaded Locally',
    pillImport: 'Import .onnx',
    backendHeading: 'Local Execution Backend',
    backendWasm: 'WASM SIMD (CPU)',
    backendWebgpu: 'WebGPU (Experimental)',
    backendFallbackPrefix: 'Automatically switched to WASM SIMD: ',
    backendWebgpuNoteWasm:
      'WASM SIMD is active (fastest & most consistent on CPU). Selecting WebGPU (Experimental) benchmarks both GPU and WASM and runs whichever is actually faster.',
    backendWebgpuNoteExperimental:
      'WebGPU auto-benchmark active: compares WebGPU vs WASM SIMD on this device and automatically keeps whichever is faster and real-time safe.',
    telemetryHeading: 'Live Measured Telemetry',
    metricLatency: 'Measured Added Latency',
    metricRtf: 'Real-Time Factor (RTF)',
    metricInfer: 'Hop Inference (avg / p95)',
    metricUnderruns: 'Buffer Underruns',
    metricHeap: 'JS Heap',
    metricMono: 'Dual-Mono Dedup',
    activeYes: 'Active',
    activeNo: 'Stereo',
    ncGateTitle: 'StemgenRT Weights License Notice (Non-Commercial)',
    ncGateBody:
      'Extension code is MIT, but StemgenRT weights are licensed under CC BY-NC-SA 4.0 (Non-Commercial only, Attribution to Axel Delafosse / StemgenRT & MUSDB18-HQ / MoisesDB, ShareAlike, and Vocals-only subgraph extraction disclosed).',
    ncAcceptBtn: 'I Accept CC BY-NC-SA 4.0 Non-Commercial Terms',
    optGateTitlePrefix: 'Local Model Import — ',
    optGateBody:
      'Weights are NOT bundled in the default package to keep installs lightweight and licenses clean. Download the official .onnx file and select it from storage for SHA-256 verification and local IndexedDB storage.',
    optDownloadLink: 'Download official .onnx weights ↗',
    optShaHintPrefix: 'Verified SHA-256: ',
    ncImportLabel: 'Select .onnx file from device (stored locally in IndexedDB):',
    ncWeightsReady: 'Local weights verified & ready',
    ncWeightsMissing: 'NC weights are excluded from permissive dist/ — import locally or use build:local-nc',
    optWeightsMissing: 'Weights not loaded — download from the official link above and import locally.',
    ncWeightsInvalid: 'Invalid weights file: size or SHA-256 does not match the verified upstream model.',
    optRemoveBtn: 'Remove locally stored weights',
    privacyNote:
      'All audio stays strictly on your device (zero CDN, zero telemetry). Protected/DRM pages or browser internal pages (chrome://, edge://) cannot be captured.',
    privacyNoteMobile:
      'Mobile Edition captures HTML5 <video>/<audio> elements directly on the page and processes 100% on-device. Cannot capture DRM/EME streams, CORS-restricted cross-origin media, or browser internal pages.',
    errRestricted: 'Browser policy prevents capturing audio from this protected or internal page.',
    errNcRequired: 'Accept CC BY-NC-SA 4.0 non-commercial terms before enabling StemgenRT.',
    errNoWeights: 'StemgenRT weights missing. Import stemgen_rt_vocals.onnx from disk first.',
    errNoOptionalWeights: 'Model weights missing. Open this engine card and import its .onnx file locally first.',
    errNoMediaElement: 'No active HTML5 <video> or <audio> element was found on this page.',
    errDrmProtected: 'This media is DRM/EME protected and cannot be processed locally by the extension.',
    warnCrossOriginSilence:
      'Continuous silence detected while video is playing: media source is likely cross-origin without CORS headers.',
    errCspBlocked: 'Page Content Security Policy (CSP) blocked isolated audio processing on this site.',
    stopCrossOrigin: 'Capture stopped automatically after navigating to a different site.',
    sceneHeading: 'Live Smart Scene (18 States)',
    smartScenesLabel: 'Auto Smart Scene Modes',
    smartScenesHint: 'Clean speech & acapella singing pass untouched and music suppression snaps back instantly.',
    sceneHistoryHeading: 'Recent transitions:',
    sceneIdleNote: 'Ready for automatic audio scene detection when capture starts',
    sceneDisabledNote: 'Smart scenes paused — constant neural separation active',
    chipLimiterQuiet: 'Peak Limiter: Quiet',
    chipLimiterActive: 'Peak Limiter: Active',
    chipChannelMono: 'Channels: Dual-Mono Saver',
    chipChannelStereo: 'Channels: Full Stereo',
    chipSwitchOk: 'Model: Ready',
    chipSwitchBusy: 'Model: Switching…',
    chipWasmFallback: 'Auto-Fallback to WASM',
    prepareBtn: 'Pre-Clean Video (0 ms)',
    rememberedSiteHint: 'Remembered site — ready on',
    forgetSiteLabel: 'Current remembered site',
    forgetSiteBtn: 'Forget this site',
    advancedSettings: 'Advanced settings',
    dualEngineHeading: 'Live Dual-Engine',
    meterSpeech: 'Speech',
    meterMusic: 'Music Isolation',
    meterSfx: 'SFX Protection',
    sfxProtectedPrefix: 'SFX protected:',
    profileSpeech: 'Speech',
    profileSfxRich: 'SFX-Rich',
    profileMusicHeavy: 'Music-Heavy',
    profileBalanced: 'Balanced',
    presetsHeading: 'Isolation Mode',
    presetAuto: 'Auto',
    presetCinema: 'SFX Protection',
    presetStrong: '100% Music Off',
    presetGentle: 'Gentle',
    presetDescAuto: 'Smart balance: isolates music automatically, keeps sharp SFX, passes clean speech.',
    presetDescStrong: 'Maximum music removal (may sacrifice some SFX) with +2 dB dialogue clarity boost.',
    presetDescCinema: 'Protects short & long ambient SFX (rain, wind, explosions, claps) while cutting music.',
    presetDescGentle: 'Light reduction keeping maximum vocal and ambient naturalness.',
    presetDescCustom: 'Custom configuration from your manual advanced controls.',
    updateAvailablePrefix: 'Update available:',
    updateCurrentPrefix: 'current',
    updateDownloadBtn: 'Accept & Update ↗',
    updateDismissAria: 'Dismiss update notice',
    updateCheckBtn: 'Check for updates',
    updateChecking: 'Checking…',
    updateUpToDate: 'Up to date',
    updateOffline: 'Offline — could not check',
    musicStrengthHeading: 'Music Removal Strength',
    strengthGentle: 'Gentle',
    strengthBalanced: 'Balanced',
    strengthUltra: 'Ultra',
    sfxModeHeading: 'Long-SFX Protection',
    sfxOff: 'Off',
    sfxStandard: 'Standard',
    sfxExtended: 'Extended ∞',
    voiceClarityLabel: 'Voice Clarity (+2 dB @ 2.8 kHz)',
    voiceClarityHint: 'Boosts dialogue presence and removes sub-75 Hz music rumble.',
    longSfxBadge: 'Long SFX Protected',
    engines: {
      stemgen_rt: {
        name: 'StemgenRT — Music / Vocal Separator',
        badge: 'Music Separator • CC BY-NC-SA 4.0 (Non-Commercial)',
        desc: 'Zero clean-speech dropouts (0%), but leaks more instrumental music on spoken dialogue than DPDFNet-2 HR.',
      },
      dpdfnet_hr: {
        name: 'DPDFNet-2 HR — Primary Recommended',
        badge: 'Reliable 48 kHz Speech Enhancer • Apache-2.0',
        desc: 'Best verified balance of music attenuation (+10.3 dB ΔSI-SDR), speech continuity, and smooth desktop performance.',
      },
      fastenhancer: {
        name: 'FastEnhancer-S — Experimental (Lite)',
        badge: 'Experimental • MIT • 48 kHz',
        desc: 'Warning: exhibits pumping/gating artifacts and ~24% speech dropouts in dense music mixtures.',
      },
      fastenhancer_t: {
        name: 'FastEnhancer-T — Experimental (Tiny)',
        badge: 'Experimental • MIT • 148 KB',
        desc: 'Warning: weak music removal (especially on synthetic/electronic music: +1.4 dB).',
      },
      gtcrn: {
        name: 'GTCRN — Experimental (16 kHz Narrowband)',
        badge: 'Experimental • MIT • 16 kHz',
        desc: 'Warning: cuts frequencies above 7 kHz, drops mixed speech level (~7.4 dB), and lacks WebGPU support.',
      },
      fastenhancer_m: {
        name: 'FastEnhancer-M — Experimental (Medium)',
        badge: 'Experimental • MIT • 48 kHz',
        desc: 'Warning: slower than FastEnhancer-S while still showing ~20% speech dropouts in mixtures.',
      },
      dpdfnet8_hr: {
        name: 'DPDFNet-8 HR — Experimental (Heavy)',
        badge: 'Experimental • Apache-2.0 • 14.2 MB',
        desc: 'Warning: 3× slower than DPDFNet-2 HR with higher clean-speech dropouts (~17–20%) and no real quality gain.',
      },
    },
  },
};
