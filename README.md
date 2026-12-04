# ClearSpeech Local — كلام واضح

إضافة متصفح مفتوحة المصدر لسطح المكتب (**Chrome** و**Edge** — **Manifest V3**) تعمل **محلياً 100% على جهاز المستخدم** لإزالة أو تخفيض موسيقى الخلفية من صوت الفيديو في المتصفح مع إبقاء الكلام البشري المنطوق واضحاً قدر الإمكان، وبزمن تأخير منخفض.

> **توضيح مهم للحدود والتوقعات:**
> - هذه الإضافة مخصّصة لتقليل موسيقى الخلفية تحت **الحوار والكلام المنطوق** في الفيديوهات، وليست أداة كاريوكي لإزالة غناء المغني.
> - لا توجد نتيجة مثالية على كل المقاطع: قد يبقى أثر للموسيقى الكثيفة أو تتأثر بعض الترددات الكلامية حسب طبيعة المقطع والمحرك المختار.

---

## التثبيت السريع للمستخدم (Brave / Chrome / Edge) — بدون Node أو Python

1. افتح صفحة الإصدارات: **[GitHub Releases](https://github.com/medmaker17/clearspeech-local/releases/latest)** وحمّل ملف **`clearspeech-local-v0.2.0.zip`**.
2. فكّ الضغط عن الملف (سينتج مجلد باسم `clearspeech-local`).
3. افتح `brave://extensions` في **Brave** (أو `chrome://extensions` في Chrome، أو `edge://extensions` في Edge) ← فعّل **Developer mode** ← اضغط **Load unpacked** واختر مجلد `clearspeech-local`.
4. افتح أي فيديو، اضغط أيقونة الإضافة في شريط الأدوات، ثم اضغط **«ابدأ على هذا التبويب»**.

> **ملاحظة حول النماذج والترخيص:**
> - الحزمة الجاهزة تضم محركي **`DPDFNet-2 HR`** (`Apache-2.0`) و**`FastEnhancer-S`** (`MIT`) وتعمل محلياً بالكامل بدون إنترنت أو إعداد إضافي.
> - تتوفر **5 خيارات عصبية إضافية مفتوحة المصدر** بدون تضمين أوزانها في الحزمة الافتراضية (`StemgenRT` بترخيص `CC BY-NC-SA 4.0` غير تجاري، و`FastEnhancer-T`، `FastEnhancer-M`، `GTCRN` بترخيص `MIT`، و`DPDFNet-8 HR` بترخيص `Apache-2.0`). يمكنك استيراد أي ملف `.onnx` رسمي من داخل نافذة الإضافة محلياً إلى `IndexedDB` مع التحقق التلقائي من بصمة `SHA-256`.

---

## إصدار الجوال (Android فقط)

على أجهزة **Android** لا تدعم متصفحات الجوال واجهتي `chrome.tabCapture` و`chrome.offscreen`، لذلك يعتمد إصدار الجوال (`dist-mobile-chromium/` و`dist-mobile-firefox/`) على التقاط عناصر `<video>` / `<audio>` مباشرةً عبر `AudioContext.createMediaElementSource` + `AudioWorklet`، ثم تمرير الصوت إلى عامل استدلال معزول في سياق الإضافة (`Worker` داخل `iframe` معزول في Chromium أو داخل Event Page الخلفية في Firefox) لتجنب حظر سياسة أمان المواقع (`CSP`).

### توافق متصفحات Android (بصراحة تامة)

| المتصفح على Android | الحالة | السبب التقني |
|---|---|---|
| **Google Chrome (Android)** | **غير مدعوم** | لا يدعم تثبيت إضافات المستخدمين نهائياً |
| **Brave (Android)** | **غير مدعوم** | لا يدعم تثبيت إضافات المستخدمين نهائياً |
| **Edge Canary (Android)** | **مدعوم (عبر `.crx`)** | يدعم إضافات MV3 + `AudioWorklet` + تثبيت `.crx` محلياً عبر وضع المطور |
| **Lemur / Mises (Android)** | **مدعوم (عبر `.crx` أو `.zip`)** | متصفحات Chromium تدعم تثبيت إضافات MV3 محلياً |
| **Firefox for Android** | **بنية مخصّصة (`.xpi`)** | نسخة `dist-mobile-firefox/` مبنية بمفاتيح `gecko_android` و`background.scripts`؛ تتطلب توقيع Mozilla (AMO) للتثبيت من ملف، أو أداة `web-ext` عبر USB للتثبيت غير الموقّع |

> **إخلاء مسؤولية الاختبار:** تم التحقق حياً من مسار `dist-mobile-chromium/` (`<video>` ← `AudioWorklet` ← `iframe Worker` ← `IndexedDB` ← سياسة `CSP` الصارمة) عبر **Brave Origin** على سطح المكتب مع محاكاة شاشة الجوال (`390×844`)؛ **لم يُختبر الإصدار على هاتف Android فعلي أو على Firefox Gecko** لعدم توفر جهاز Android أو محاكي أو ثنائي Firefox على بيئة الاختبار الحالية.

### خطوات تثبيت إصدار الجوال (بدون Node أو Python)

1. حمّل من **[GitHub Releases](https://github.com/medmaker17/clearspeech-local/releases/latest)** ملف **`clearspeech-local-mobile-chromium-v0.2.0.crx`** (لـ **Edge Canary** / **Lemur**)، أو **`.zip`** (للاستيراد المباشر في **Lemur**).
2. **على Edge Canary (Android):**
   - افتح `edge://flags` ← فعّل **Android extensions v3** ثم أعد التشغيل.
   - افتح **Settings** ← **About Microsoft Edge** ← اضغط رقم الإصدار **5 مرات** لتفعيل **Developer options**.
   - ارجع إلى **Settings** ← **Developer options** ← **Extension install by crx** واختر ملف `.crx`.
3. **على Lemur Browser (Android):**
   - من قائمة الإضافات اختر **Local Import** وحدد ملف `.crx` أو `.zip`.
4. افتح أي فيديو في المتصفح (مثل YouTube)، اضغط أيقونة الإضافة ← **«ابدأ على هذا التبويب»**. *(يستخدم إصدار الجوال صلاحية `host_permissions` لـ `http://*/*` و`https://*/*` لحقن مسار الصوت عند الطلب فقط بعد ضغط البدء، ولا يعمل على البث المحمي بـ DRM أو فيديوهات النطاقات الخارجية التي تمنع CORS).*

---

## مقارنة مع مشروع NoMusic

راجَعنا مشروع [mohamedsadiqaguenaou/NoMusic](https://github.com/mohamedsadiqaguenaou/NoMusic) (`ISC License`) كنقطة مقارنة مرجعية:

| المحور | NoMusic | ClearSpeech Local (هذا المشروع) |
|---|---|---|
| **البدء التلقائي** | يلتقط تلقائياً عند التثبيت والتنقل | يبدأ **فقط** عند ضغط المستخدم على التبويب النشط، مع تثبيت التبويب وإيقاف تلقائي عند الانتقال لموقع مختلف |
| **المحرك الأساسي** | FastEnhancer (WASM مخصص) + RNNoise | **2 محرك مضمّن + 5 خيارات عصبية إضافية عبر `onnxruntime-web`**: فاصل موسيقى حقيقي (`StemgenRT`) + محركات تحسين كلام خفيفة وعالية السعة |
| **سلسلة الصوت** | FastEnhancer + RNNoise | مسار عصبي نقي (بلا EQ أو RNNoise مضاف) + تعويض تأخير (`DryDelayLine`) + **تجاوز فوري يحافظ على التأخير** |
| **الصلاحيات** | `tabCapture`, `activeTab`, `tabs`, `storage`, `offscreen`, `scripting` | `tabCapture`, `activeTab`, `tabs`, `offscreen`, `storage` (بدون `scripting` أو `host_permissions`؛ أضيفت `tabs` بعد ثبوت عدم كفاية `activeTab` وحدها في Brave 157) |
| **التراخيص** | كود ISC + أوزان FastEnhancer (MIT) + RNNoise | كود **MIT** منفصل تماماً عن أوزان `StemgenRT` (`CC BY-NC-SA 4.0` غير تجارية) عبر حزمتي بناء وبوابة موافقة |

---

## مصادر النماذج وتراخيصها وبصمات التحقق (`SHA-256`)

جميع الأوزان تُحمَّل وتُفحص بالبصمة عبر `npm run fetch-models` من مصادرها الرسمية مباشرة، ولا يُضمَّن أي CDN وقت التشغيل:

| المحرك | الدور والنوع | المصدر الرسمي | ترخيص الكود | ترخيص الأوزان | الحجم | `SHA-256` الموثّق |
|---|---|---|---|---|---|---|
| **StemgenRT** (`stemgen_rt_vocals.onnx`) | **فاصل موسيقى/صوت حقيقي** (44.1 kHz ستيريو، فرع `Vocals` مستخرج بتطابق بتّي `max\|diff\|=0.0`) | [sweetspotsoundsystem/stemgen-rt `v0.7.0`](https://github.com/sweetspotsoundsystem/stemgen-rt/releases/tag/v0.7.0) | `MIT` | **`CC BY-NC-SA 4.0` (غير تجاري)** | `11,068,704` بايت (~10.6 MB) | `924e59ac14833483cefc870fbad11f2a048ad4903bac32139ae0285c039e835f` (الأصل الكامل: `0a49388dd2a47986ab9a161c8764c22853b4d601c188ac052eb530f076d513c7`) |
| **DPDFNet-2 HR** (`dpdfnet2_48khz_hr.onnx`) | **تحسين كلام — مضمّن** (48 kHz، STFT سببي 960 نقطة بنافذة Vorbis) | [Ceva-IP/DPDFNet](https://huggingface.co/Ceva-IP/DPDFNet) | `Apache-2.0` | `Apache-2.0` | `10,493,337` بايت (~10.0 MB) | `7f0575a5cec0ba4ffd8f8bd657e06d007e4ccdd955d76faab922b9d3291dc14b` |
| **FastEnhancer-S** (`fastenhancer_s.onnx`) | **تحسين كلام خفيف — مضمّن (افتراضي الجوال)** (48 kHz) | [aask1357/fastenhancer `onnx-48khz-v1`](https://github.com/aask1357/fastenhancer/releases/tag/onnx-48khz-v1) | `MIT` | `MIT` | `875,885` بايت (~855 KB) | `f04ece2beed330da367264c54cedded62f65a117fbde5c005d3a88fc796d0ba3` |
| **FastEnhancer-T** (`fastenhancer_t.onnx`) | **تحسين كلام فائق الخفة — اختياري (بدون تضمين)** (48 kHz) | [fastenhancer_t.onnx](https://github.com/aask1357/fastenhancer/releases/download/onnx-48khz-v1/fastenhancer_t.onnx) | `MIT` | `MIT` | `151,147` بايت (~148 KB) | `1993a3f58ae95d959123b3d28779c2800e0f016d6f4e1177f1213144f301b89c` |
| **GTCRN** (`gtcrn_simple.onnx`) | **تحسين كلام منخفض الاستهلاك — اختياري (بدون تضمين)** (16 kHz مع إعادة تشكيل 48↔16 kHz) | [gtcrn_simple.onnx](https://raw.githubusercontent.com/Xiaobin-Rong/gtcrn/main/stream/onnx_models/gtcrn_simple.onnx) | `MIT` | `MIT` | `535,190` بايت (~523 KB) | `b4718df6228e7bdf1a8a435cf98f838636eb2fd331acabf86ba87c5192ebcb87` |
| **FastEnhancer-M** (`fastenhancer_m.onnx`) | **تحسين كلام متوسط السعة — اختياري (بدون تضمين)** (48 kHz، قفزة 320) | [fastenhancer_m.onnx](https://github.com/aask1357/fastenhancer/releases/download/onnx-48khz-v1/fastenhancer_m.onnx) | `MIT` | `MIT` | `2,101,876` بايت (~2.0 MB) | `c7da800810b583f4734d757c6e14d235f3eec81476121b595743e5866b66efa2` |
| **DPDFNet-8 HR** (`dpdfnet8_48khz_hr.onnx`) | **تحسين كلام عالي السعة — اختياري (بدون تضمين)** (48 kHz) | [dpdfnet8_48khz_hr.onnx](https://huggingface.co/Ceva-IP/DPDFNet/resolve/main/onnx/dpdfnet8_48khz_hr.onnx) | `Apache-2.0` | `Apache-2.0` | `14,857,107` بايت (~14.2 MB) | `7b3afbb260a08fe9af3d16e3bda992971be1e7e951d1dee7c2d235f5c43f5631` |

> **فصل التراخيص (`dist/` مقابل `dist-local-nc/`):**
> - أمر `npm run build` يُنتج مجلد `dist/` (**حزمة متساهلة `MIT` + `Apache-2.0` فقط**، خالية تماماً من أوزان `StemgenRT` غير التجارية). يمكن للمستخدم فيها استيراد `stemgen_rt_vocals.onnx` محلياً من القرص إلى `IndexedDB` بعد قبول بطاقة ترخيص `CC BY-NC-SA 4.0` داخل الواجهة.
> - أمر `npm run build:local-nc` يُنتج مجلد `dist-local-nc/` للتجربة المحلية غير التجارية الفورية عبر `Load unpacked` مع بقاء بوابة الموافقة على `CC BY-NC-SA 4.0` إجبارية قبل أول تشغيل.

---

## البناء والتثبيت المحلي (Chrome وEdge)

### المتطلبات
- **Node.js** 20+ و**npm**
- **uv** (أو Python 3.10+ مع `onnx`, `onnxruntime`, `numpy`, `scipy` لجلب النماذج وتشغيل التقييم)
- **ffmpeg** و**espeak-ng** (لتحضير عينات الاختبار والفيديو المحلي)

### خطوات الإعداد والبناء
```bash
npm install

# الإعداد السريع للنسخة المتساهلة (يجلب DPDFNet-HR وFastEnhancer-S، يتحقق من SHA-256، ويبني dist/):
npm run setup

# (اختياري ومنفصل) لجلب أوزان StemgenRT غير التجارية (CC BY-NC-SA 4.0) وبناء dist-local-nc/:
npm run setup:local-nc
# يعرض شروط CC BY-NC-SA 4.0 ويطلب موافقتك الصريحة قبل التنزيل والتشغيل، ولا تُدرج الأوزان في dist/ أبداً.
```

لتحديد مسار متصفح مخصص في اختبارات الأداء وE2E:
```bash
BRAVE_PATH=/opt/brave-origin-bin/brave npm run test:e2e
```

### التحميل في المتصفح (Load unpacked)
- **Google Chrome:** افتح `chrome://extensions` ← فعّل **Developer mode** ← اضغط **Load unpacked** ← اختر مجلد `dist/` (أو `dist-local-nc/`).
- **Microsoft Edge:** افتح `edge://extensions` ← فعّل **Developer mode** ← اضغط **Load unpacked** ← اختر مجلد `dist/` (أو `dist-local-nc/`).

---

## الخصوصية والصلاحيات والقيود

- **معالجة محلية بالكامل:** لا خادم، لا اشتراك، لا API، لا تحليلات، ولا اتصالات شبكية وقت التشغيل (`onnxruntime-web` وملفات `.wasm` مدمجة محلياً في `ort/`).
- **الصلاحيات المطلوبة:**
  - `tabCapture` و`offscreen`: لالتقاط صوت التبويب النشط ومعالجته وإعادته إلى مخرج الصوت (لا يصمت التبويب).
  - `activeTab` و`tabs`: لقراءة أصل وعنوان التبويب الملتقَط في الذاكرة فقط أثناء التشغيل لضمان الاستمرار داخل نفس الموقع والإيقاف التلقائي عند الانتقال لموقع مختلف (لا يُسجَّل سجل التصفح ولا يُرسل لأي جهة).
  - `storage`: لحفظ تفضيلات اللغة والمحرك والمزج وموافقة الترخيص محلياً.
- **القيود المعروفة:**
  - صفحات المتصفح الداخلية (`chrome://`, `edge://`, `brave://`, متجر الإضافات) أو الصفحات المحمية بـ DRM لا يسمح المتصفح بالتقاط صوتها.
  - **WebGPU (مفتوح كخيار تجريبي):** تم اختباره فعلياً على بطاقة `NVIDIA GeForce RTX 4060 Ti` داخل `Brave Origin (157.0.8103.39)` **دون أي أعلام غير آمنة**: تتهيأ النماذج وتعمل عبر `WebGPU` دون أخطاء وبتطابق عددي كامل (`maxDiff <= 3.5e-6`)، لكن تكلفة المزامنة لكل قفزة تجعله أبطأ من الزمن الحقيقي (`StemgenRT: RTF=5.895`, `DPDFNet-HR: RTF=1.554`, `FastEnhancer-S: RTF=1.710`) مقارنةً بـ `WASM SIMD` (`RTF=0.16–0.51`). بطاقة **WebGPU (تجريبي)** مفتوحة الآن في الواجهة لمن يرغب بتجربتها مع رجوع تلقائي لـ `WASM` عند التعذر، بينما يبقى **WASM SIMD** الخيار الافتراضي. راجع [SECURITY.md](SECURITY.md) لسياسة الأمان.

---

## نتائج القياس الفعلية

### بيئة الاختبار
- **الجهاز:** `Intel(R) Core(TM) i7-14700K` (28 thread)، ذاكرة `31.1 GiB`، نظام `Linux 7.3.6-arch1-1 (x64)`
- **المتصفح المختبر فعلياً:** `Brave 157 (157.0.8103.39)` (نواة Chromium MV3). *(ملاحظة: متصفحا Google Chrome وMicrosoft Edge لم يكونا مثبّتَين على هذا الجهاز وقت الاختبار، لذا استُخدم Brave المبني على Chromium).*

### 1. جودة الفصل والحفاظ على الحوار (عينات حقيقية مرخصة + اصطناعية)
- **الحوار البشري الحقيقي + موسيقى آلات حقيقية (`test-audio/real/`, 12 ثانية، انظر `licenses/TEST-AUDIO-LICENSES.md`):**

| المحرك | الحوار وحده `SI-SDR` | الموسيقى وحدها (تخميد) | مزيج `0 dB` تحسّن `ΔSI-SDR` | مزيج `0 dB` تخفيض الموسيقى | مزيج `-5 dB` تحسّن `ΔSI-SDR` | التأخير الخوارزمي المقاس |
|---|---|---|---|---|---|---|
| **StemgenRT** (`44.1 kHz`) | **+51.00 dB** (`corr=1.000`) | `12.60 dB` | `+4.74 dB` | `7.01 dB` | `+3.81 dB` | `128` عينة (`2.90 ms`) |
| **DPDFNet-HR** (`48 kHz`) | `+14.10 dB` (`corr=0.981`) | `22.29 dB` | **`+10.31 dB`** | **`11.24 dB`** | **`+12.25 dB`** | `2400` عينة (`50.00 ms`) |
| **FastEnhancer-S** (`48 kHz`) | `+31.24 dB` (`corr=0.9996`) | **`24.17 dB`** | `+8.07 dB` | `9.46 dB` | `+9.42 dB` | `512` عينة (`10.67 ms`) |

- **العينات الاصطناعية (`test-audio/synthetic/`, `espeak-ng` + موسيقى تركيبية):**
  - `StemgenRT`: حوار وحده `40.42 dB`، موسيقى وحدها تخميد `42.06 dB`، **مزيج `0 dB` تحسّن `ΔSI-SDR = +0.06 dB`** (يُظهر أن `StemgenRT` المدرَّب على غناء بشري حقيقي لا يزيل الموسيقى التركيبية المتداخلة مع صوت `espeak-ng` كما يفعل على الصوت الحقيقي).
  - `DPDFNet-HR`: حوار وحده `19.78 dB`، مزيج `0 dB` تحسّن `ΔSI-SDR = +10.95 dB` (`12.04 dB` تخفيض موسيقى).
  - `FastEnhancer-S`: حوار وحده `42.49 dB`، مزيج `0 dB` تحسّن `ΔSI-SDR = +5.64 dB` (`7.36 dB` تخفيض موسيقى).

### 2. الأداء والذاكرة والتأخير الفعلي داخل Brave Origin (`157.0.8103.39` — بدون أعلام غير آمنة)

| المحرك | `WASM SIMD` زمن القفزة (متوسط / `p95`) | `WASM` (`RTF`) | `WebGPU` (`RTF`) | `E2E` فيديو حي (`RTF`) | التأخير المضاف المقاس في E2E | ذاكرة `JS Heap` |
|---|---|---|---|---|---|---|
| **StemgenRT** | `1.481 ms` / `2.8 ms` | `0.5103` | `5.8954` | `0.4758` | **`8.7 ms`** | `2.6–3.2 MB` |
| **DPDFNet-HR** | `2.593 ms` / `3.7 ms` | `0.2593` | `1.5536` | `0.6106` | **`102.7 ms`** | `2.7–4.6 MB` |
| **FastEnhancer-S** | `1.709 ms` / `2.9 ms` | `0.1602` | `1.7099` | `0.3580` | **`21.3 ms`** | `2.9–6.3 MB` |

*(اختبارات الوحدة `npm test`: 6/6 ملفات، 11/11 اختباراً ناجحاً. اختبار Brave Origin الحي `npm run test:e2e`: جميع المسارات ناجحة باستخدام نافذة الإضافة وأزرارها الفعلية، مع التحقق من الصوت الخارج `outputRms > 0` وتأثير المعالجة `diffRms > 0` والتجاوز الفوري `diffRms = 0` والرجوع الآمن للمحرك السابق عند فشل التبديل).*
