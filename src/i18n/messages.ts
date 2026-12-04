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
  pillBundled: string;
  pillLoaded: string;
  pillImport: string;
  backendHeading: string;
  backendWasm: string;
  backendWebgpu: string;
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
    bundledGroupLabel: 'محركات مضمّنة وجاهزة للتشغيل فوراً (بدون استيراد)',
    optionalGroupLabel: 'محرك إضافي غير تجاري (CC BY-NC-SA 4.0)',
    pillBundled: 'مضمّن',
    pillLoaded: 'محمّل محلياً',
    pillImport: 'استيراد .onnx',
    backendHeading: 'بيئة التنفيذ المحلية',
    backendWasm: 'WASM SIMD (معالج)',
    backendWebgpu: 'WebGPU (GPU)',
    backendWebgpuNoteWasm:
      'يعمل WASM SIMD حالياً (الأسرع لمحركات تحسين الكلام: RTF 0.16–0.35). يمكنك التبديل إلى WebGPU (GPU) لتسريع StemgenRT عبر GraphCapture.',
    backendWebgpuNoteExperimental:
      'وضع WebGPU (GPU) مفعّل: يحقق StemgenRT تسريعاً فورياً عبر GraphCapture (RTF ~0.42 على RTX 4060 Ti)، بينما تبقى نماذج RNN (DPDFNet/FastEnhancer) أسرع على WASM SIMD بسبب تقسيم طبقات RNN.',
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
    engines: {
      stemgen_rt: {
        name: 'StemgenRT — فصل الصوت عن الموسيقى',
        badge: 'فصل موسيقي • CC BY-NC-SA 4.0 (غير تجاري)',
        desc: 'يفصل الصوت البشري عن المسارات الموسيقية (44.1 kHz ستيريو). قد تتفاوت جودة الحوار السينمائي مقارنةً بالغناء.',
      },
      dpdfnet_hr: {
        name: 'DPDFNet-2 HR — تحسين الكلام (مضمّن)',
        badge: 'تحسين كلام • Apache-2.0',
        desc: 'نموذج تحسين كلام 48 kHz (10 MB) وليس فاصلاً موسيقياً مخصصاً؛ يخفف الموسيقى الخلفية بكفاءة جيدة.',
      },
      fastenhancer: {
        name: 'FastEnhancer-S — تحسين كلام خفيف (مضمّن)',
        badge: 'تحسين كلام خفيف • MIT',
        desc: 'نموذج تحسين كلام خفيف وسريع 48 kHz (876 KB، مشابه لخط الأساس في NoMusic) ومناسب جداً للجوال.',
      },
      fastenhancer_t: {
        name: 'FastEnhancer-T — فائق الخفة للجوال',
        badge: 'فائق الخفة (148 KB) • MIT • اختياري',
        desc: 'أصغر نسخة من FastEnhancer (48 kHz، 148 KB فقط) لتقليل استهلاك المعالج والبطارية على الهواتف الضعيفة.',
      },
      gtcrn: {
        name: 'GTCRN — تحسين كلام منخفض الاستهلاك',
        badge: 'خفيف جداً (523 KB، 16 kHz) • MIT • اختياري',
        desc: 'نموذج Xiaobin-Rong/GTCRN السببي (STFT 512 / قفزة 256) مع إعادة تشكيل تردد 48↔16 kHz تلقائياً.',
      },
      fastenhancer_m: {
        name: 'FastEnhancer-M — دقة متوسطة',
        badge: 'دقة متوسطة (2.0 MB) • MIT • اختياري',
        desc: 'نسخة أكبر سعةً من FastEnhancer (48 kHz، قفزة 320 عينة) لتحسين عزل الكلام على الأجهزة الأسرع.',
      },
      dpdfnet8_hr: {
        name: 'DPDFNet-8 HR — سعة عالية 48 kHz',
        badge: 'سعة عالية (14.2 MB) • Apache-2.0 • اختياري',
        desc: 'النسخة الأكبر من Ceva-IP/DPDFNet بدقة 48 kHz لعزل أقوى على الحواسيب والهواتف القوية.',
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
    bundledGroupLabel: 'Bundled Ready Engines (Zero Import)',
    optionalGroupLabel: 'Non-Commercial Separator (CC BY-NC-SA 4.0)',
    pillBundled: 'Bundled',
    pillLoaded: 'Loaded Locally',
    pillImport: 'Import .onnx',
    backendHeading: 'Local Execution Backend',
    backendWasm: 'WASM SIMD (CPU)',
    backendWebgpu: 'WebGPU (GPU)',
    backendWebgpuNoteWasm:
      'WASM SIMD is active (fastest for RNN speech enhancers: RTF 0.16–0.35). Switch to WebGPU (GPU) for pipelined GraphCapture acceleration on StemgenRT.',
    backendWebgpuNoteExperimental:
      'WebGPU (GPU) mode active: StemgenRT achieves real-time GPU acceleration via GraphCapture (RTF ~0.42 on RTX 4060 Ti); RNN models (DPDFNet/FastEnhancer) remain faster on WASM SIMD due to CPU-partitioned RNN ops.',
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
    engines: {
      stemgen_rt: {
        name: 'StemgenRT — Music / Vocal Separator',
        badge: 'Music Separator • CC BY-NC-SA 4.0 (Non-Commercial)',
        desc: 'Separates vocals from music stems (44.1 kHz stereo). Spoken dialogue preservation is benchmarked separately from singing.',
      },
      dpdfnet_hr: {
        name: 'DPDFNet-2 HR — Speech Enhancement (Bundled)',
        badge: 'Speech Enhancement • Apache-2.0',
        desc: '48 kHz speech enhancement model (10.0 MB, NOT a dedicated music separator); attenuates background music as non-speech.',
      },
      fastenhancer: {
        name: 'FastEnhancer-S — Lite Speech Enhancement (Bundled)',
        badge: 'Lite Speech Enhancement • MIT',
        desc: 'Ultra-light 48 kHz speech enhancement model (876 KB, comparable to NoMusic baseline) — great default for mobile.',
      },
      fastenhancer_t: {
        name: 'FastEnhancer-T — Tiny Mobile Preset',
        badge: 'Ultra-Lite (148 KB) • MIT • Optional',
        desc: 'Smallest FastEnhancer variant (48 kHz, 148 KB) for minimum CPU & battery usage on entry-level phones.',
      },
      gtcrn: {
        name: 'GTCRN — Grouped Temporal CRN',
        badge: 'Ultra-Lite (523 KB, 16 kHz) • MIT • Optional',
        desc: 'Xiaobin-Rong/GTCRN causal streaming STFT model (512/256) with automatic 48↔16 kHz resampling.',
      },
      fastenhancer_m: {
        name: 'FastEnhancer-M — Medium Capacity',
        badge: 'Medium (2.0 MB) • MIT • Optional',
        desc: 'Higher-capacity 48 kHz FastEnhancer variant (320-sample hop) for stronger attenuation on faster CPUs.',
      },
      dpdfnet8_hr: {
        name: 'DPDFNet-8 HR — High-Capacity 48 kHz',
        badge: 'High-Capacity (14.2 MB) • Apache-2.0 • Optional',
        desc: 'Larger Ceva-IP/DPDFNet 48 kHz variant for maximum speech enhancement capacity on capable devices.',
      },
    },
  },
};
