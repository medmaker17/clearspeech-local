# ClearSpeech Local — كلام واضح

إضافة متصفح مفتوحة المصدر لسطح المكتب (**Chrome** و**Edge** و**Brave** — **Manifest V3**) وتطبيق سطح مكتب أصلي بـ **Rust**، تعمل **محلياً 100% على جهازك** لإزالة موسيقى الخلفية من صوت الفيديو مع **حماية الكلام والمؤثرات الصوتية** عبر محركين متعاونين تلقائياً.

> **ما الجديد في `v0.3.2`:**
> - **عزل تلقائي واحد (`Auto`) بدون أزرار أوضاع معقّدة:** يعمل التطبيق والإضافة بوضع عزل تلقائي واحد يتكيّف مع الكلام والموسيقى والمؤثرات (وتُتجاهل تفضيلات أوضاع العزل القديمة تلقائياً عند الترقية، مع الإبقاء على زر التجاوز للمقارنة).
> - **تقليل بقايا الموسيقى بين الكلمات وحول الصوت المتمركز (`DPDFNet-2 HR` و`DPDFNet-8 HR`):**
>   - **تحكّم محسّن في التوقفات (`Pause Gate` + تثبيت `AutoLeveler`):** تخميد ستيريو إضافي **`+11.70` إلى `+11.91 dB`** في الفجوات المضبوطة مقارنةً بـ `v0.3.1` بدون زيادة في تقلّب الصوت (`pumping p95` ثابت `0.00 dB` فرق) مع فتح سريع (`2 ms`) لحماية الكلمات الهادئة.
>   - **تضييق تسرّب الستيريو الجانبي للصوت المتمركز (`Wet Side Projection`):** تقليل نسبة الطاقة الجانبية إلى الوسطى (`Side/Mid`) بمقدار **`-2.53 dB`** على المزيج الحقيقي `-5 dB` (`-2.24 dB` مقارنةً بـ Auto قبل التعديل) و**`-3.19` إلى `-5.78 dB`** على موسيقى الستيريو الواسع الاصطناعية `-5 dB` مع تحسّن `SI-SDR` بمتوسط **`+0.46 dB`** (`+0.51` و`+0.41 dB`) والحفاظ على الأصوات الموزّعة يميناً/يساراً (`pan` و`two-voice`) بتطابق Rust/WASM أقل من `3.4e-6`.
>   - *ملاحظة:* تحسينات `DPDFNet` المذكورة أعلاه تنطبق على إضافة المتصفح وتطبيق سطح المكتب الأصلي فقط؛ أما حزمة Android APK فتضم محركَي `FastEnhancer` و`GTCRN` فقط ولا تشمل هذه التحسينات.
>
> **ما كان جديداً في `v0.3.1`:**
> - **إصلاح غبش وكتم الصوت مع الموسيقى العالية:** فلتر ما بعد عزل واعٍ بالكلام (`STFT Post-Filter`) يميّز نغمات الكلام والحروف الساكنة عن الـ `sub-bass` وموسيقى الخلفية، مع خفض آمن للكلام وضبط `AutoLeveler` (`[0.95, 1.50]`) — تحسين **`+0.70` إلى `+1.28 dB`** في `SI-SDR` و**`+1.81` إلى `+8.69 dB`** في وضوح المقاطع الهادئة بتطابق كامل بين Rust وTypeScript.
> - **نظام إشعارات وتحديثات تلقائي وموثّق (`SHA-256`):**
>   - **التطبيق الأصلي (Rust):** فحص تلقائي لـ GitHub Releases كل 12 ساعة + إشعار سطح مكتب + زر **«قبول وتحديث الآن»** ينزّل النسخة الرسمية ويتحقق من `SHA-256` ويعيد تشغيل التطبيق تلقائياً (AppImage / Windows).
>   - **إضافة المتصفح:** شارة `↑` كهرمانية على أيقونة الإضافة + شريط **«قبول وتحديث ↗»** داخل النافذة بدون أي صلاحيات إضافية.
>
> **ما كان جديداً في `v0.3.0`:**
> - **تطبيق سطح مكتب أصلي خفيف بالكامل بـ Rust (`iced` + `tiny-skia` + `Readex Pro`):** نافذة أصلية (~`26 MB` RAM) لـ Linux (`AppImage`) وWindows (`.exe`) تضم جميع ميزات الإضافة بالإضافة إلى **راسم موجة حي ثنائي المحرك**، و**مسجّل `WAV` نظيف حي**، و**توجيه التطبيقات الفردي على Linux**، و**سحب وإفلات `0 ms`**، و**قياس سرعة المحركات**، و**الوضع المصغّر (`Mini Mode`)**.
> - **حماية المؤثرات الصوتية الطويلة (`SfxArbiter` v2.5):** الحفاظ على المؤثرات الممتدة (المطر، الرياح، أمواج البحر، النار، الحشود، الرعد `4.5s`) بأقل من `0.91 dB` فقدان في الاختبارات.
> - **عزل موسيقى أقوى بدون خشخشة:** مرشح طيفي داخل STFT في `DPDFNet` وخفض ناعم لبقايا الموسيقى + مرشح `75 Hz` لهدير الموسيقى (`58.99 dB` في الوضع المتوازن و`68.96 dB` في `Ultra`).

> **توضيح مهم للحدود والتوقعات:**
> - هذه الإضافة مخصّصة لتقليل موسيقى الخلفية تحت **الحوار والكلام المنطوق** في الفيديوهات، وليست أداة كاريوكي لإزالة غناء المغني.
> - لا توجد نتيجة مثالية على كل المقاطع: قد يبقى أثر للموسيقى الكثيفة أو تتأثر بعض الترددات الكلامية حسب طبيعة المقطع والمحرك المختار، كما أن قياسات التقييم مبنية على مقاطع مرجعية قصيرة (12 ثانية) وتنويعات اصطناعية ولا تغني عن الاستماع على مقاطعك الفعلية.
> - **حدود الاختبار على العتاد:** لم يُختبر التقاط صوت نظام **Windows** (`WASAPI`) على جهاز Windows فعلي، ولم تُختبر إضافات أو تطبيق **Android** على هاتف Android فعلي، ولم تُختبر حزم **Firefox** داخل محرك Gecko فعلي. كما أن تطبيق Android APK يضم `FastEnhancer` و`GTCRN` فقط (بدون `DPDFNet`).

---

## التثبيت السريع للمستخدم (Brave / Chrome / Edge) — بدون Node أو Python

1. افتح صفحة الإصدارات: **[GitHub Releases](https://github.com/medmaker17/clearspeech-local/releases/latest)** وحمّل ملف **`clearspeech-local-v0.3.2.zip`** *(يضم جميع المحركات المتساهلة الـ 6 جاهزة فوراً بدون أي استيراد يدوي: `FastEnhancer-S/T/M`, `DPDFNet-2/8 HR`, `GTCRN`، مع نظام المحركين لحماية الكلام والمؤثرات الصوتية)*.
   - *(اختياري للاستخدام غير التجاري فقط: حمّل **`clearspeech-local-all-models-nc-v0.3.2.zip`** إذا أردت **`StemgenRT`** مضمّناً مباشرةً؛ لاحظ أن أوزانه تخضع لترخيص `CC BY-NC-SA 4.0` غير تجاري).*
2. فكّ الضغط عن الملف (سينتج مجلد باسم `clearspeech-local`).
3. افتح `brave://extensions` في **Brave** (أو `chrome://extensions` في Chrome، أو `edge://extensions` في Edge) ← فعّل **Developer mode** ← اضغط **Load unpacked** واختر مجلد `clearspeech-local`.
4. افتح أي فيديو، اضغط أيقونة الإضافة في شريط الأدوات، ثم اضغط **«ابدأ على هذا التبويب»**.

### Firefox للكمبيوتر (MV3 — حزمة تطوير غير موقّعة أو توقيع Mozilla AMO الرسمي)

1. حزمة **`clearspeech-local-firefox-desktop-v0.3.2-unsigned-dev.zip`** هي **حزمة تطوير غير موقّعة** للتجربة المؤقتة فقط عبر `about:debugging#/runtime/this-firefox` ← **Load Temporary Add-on** (اختيار `manifest.json` بعد فك الضغط)، **وليست** جاهزة للتثبيت الدائم في Firefox العادي.
2. لإنشاء `.xpi` موقّعاً رسمياً من Mozilla عبر `web-ext` والتحقق الصارم من توقيعه (`META-INF/mozilla.rsa`):
   ```bash
   WEB_EXT_API_KEY=... WEB_EXT_API_SECRET=... npm run sign:firefox
   npm run verify:firefox -- release/clearspeech-local-firefox-desktop-v0.3.2-signed.xpi
   ```
3. *(تنبيه أمانة الاختبار: لم تتوفر بيانات اعتماد AMO لتوقيع `.xpi` رسمياً، كما لم يتوفر ثنائي Firefox على جهاز الاختبار لتشغيلها حياً داخل محرك Gecko).*

> **ملاحظة حول النماذج والترخيص:**
> - الحزمة الجاهزة (`clearspeech-local-v0.3.2.zip`) تضم **6 محركات عصبية متساهلة جاهزة فوراً** (`FastEnhancer-S/T/M` و`GTCRN` بترخيص `MIT`، و`DPDFNet-2 HR` و`DPDFNet-8 HR` بترخيص `Apache-2.0`) وتعمل محلياً بالكامل بدون إنترنت أو استيراد يدوي.
> - المحرك السابع **`StemgenRT`** (`CC BY-NC-SA 4.0` غير تجاري) متاح اختيارياً عبر الاستيراد المحلي في `IndexedDB` أو عبر حزمة `clearspeech-local-all-models-nc-v0.3.2.zip`.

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

1. حمّل من **[GitHub Releases](https://github.com/medmaker17/clearspeech-local/releases/latest)** ملف **`clearspeech-local-mobile-chromium-v0.3.2.crx`** (لـ **Edge Canary** / **Lemur**)، أو **`.zip`** (للاستيراد المباشر في **Lemur**)، أو **`clearspeech-local-mobile-firefox-v0.3.2-unsigned-dev.zip`** (حزمة تطوير غير موقّعة لـ Firefox عبر `web-ext`).
2. **على Edge Canary (Android):**
   - افتح `edge://flags` ← فعّل **Android extensions v3** ثم أعد التشغيل.
   - افتح **Settings** ← **About Microsoft Edge** ← اضغط رقم الإصدار **5 مرات** لتفعيل **Developer options**.
   - ارجع إلى **Settings** ← **Developer options** ← **Extension install by crx** واختر ملف `.crx`.
3. **على Lemur Browser (Android):**
   - من قائمة الإضافات اختر **Local Import** وحدد ملف `.crx` أو `.zip`.
4. افتح أي فيديو في المتصفح (مثل YouTube)، اضغط أيقونة الإضافة ← **«ابدأ على هذا التبويب»**. *(يستخدم إصدار الجوال صلاحية `host_permissions` لـ `http://*/*` و`https://*/*` لحقن مسار الصوت عند الطلب فقط بعد ضغط البدء، ولا يعمل على البث المحمي بـ DRM أو فيديوهات النطاقات الخارجية التي تمنع CORS).*

---

## تطبيقات النظام (خارج المتصفح — `.AppImage` / `.exe` / `.apk`)

تطبيقات محلية مبنية بـ **Rust** (`clearspeech-native`) لـ Linux وWindows باستخدام محركات `DPDFNet-2 HR` (`Apache-2.0`) و`FastEnhancer-S/T` و`GTCRN` (`MIT`) عبر `ONNX Runtime 1.22.0` (`MIT`) مع **تضمين كافة التراخيص وإشعارات الطرف الثالث** (`--licenses` / `/api/licenses` / زر التراخيص في APK) وتأمين خادم التحكم المحلي (رمز جلسة عشوائي + تحقق `Host` و`Origin` + اقتصار أوامر التعديل على `POST` فقط) وتثبيت إصدارات أدوات البناء مع SHA-256 (`appimagetool 1.9.1` + `type2-runtime 20251108`).

| المنصة | الملف في GitHub Releases | طريقة التقاط الصوت | حالة الاختبار الفعلية |
|---|---|---|---|
| **Linux (x64)** | `ClearSpeech-Local-0.3.2-x86_64.AppImage` | Rust + `libpulse.so.0` (PipeWire / PulseAudio) + ORT 1.22.0 | **مختبَر:** واجهة سطح المكتب `iced` + `cargo test` + `verify_rust_parity.py` + `eval_auto.py` على الحزمة النهائية |
| **Windows (x64)** | `ClearSpeech-Local-0.3.2-windows-x64.exe` | Rust + WASAPI Loopback COM + حزمة ORT 1.22.0 مدمجة (صفر DLLs إضافية) | **بناء وفحص:** فحص `objdump` (صفر DLLs لـ MinGW) وتضمين ORT والنماذج؛ التقاط WASAPI الحقيقي على عتاد Windows لم يُختبر على هذا الجهاز |
| **Android (ARM64)** | `ClearSpeech-Local-0.3.2-android.apk` | **معطّلة مؤقتاً** (`AudioPlaybackCapture` لا يكتم التطبيق المصدر) | **بناء وتوقيع فقط:** يضم `FastEnhancer` و`GTCRN` فقط (بدون `DPDFNet`)؛ تم التوقيع بـ `apksigner` والتحقق من تضمين التراخيص؛ **لم يُختبر على هاتف Android حقيقي** وميزة التقاط صوت النظام معطّلة لمنع ازدواج الصوت |

### تشغيل سريع (Linux / Windows)
- **Linux:** `chmod +x ClearSpeech-Local-0.3.2-x86_64.AppImage && ./ClearSpeech-Local-0.3.2-x86_64.AppImage` (أو `--web-ui` / `--self-test` / `--licenses` / `--preclean`).
- **Windows:** شغّل `ClearSpeech-Local-0.3.2-windows-x64.exe` (يُفضَّل **VB-Cable / Virtual Audio Cable** لتفادي الارتداد عند التوجيه، أو استخدم ميزة التنظيف `--preclean` / السحب والإفلات / `--licenses`).
- **Android:** تم تعطيل ميزة إزالة موسيقى النظام مؤقتاً في `ClearSpeech-Local-0.3.2-android.apk` لأن واجهة `AudioPlaybackCapture` تنسخ الصوت دون كتم التطبيق الأصلي فيسمع المستخدم الصوتين معاً؛ لفيديوهات المتصفح على Android استخدم إضافة `Edge Canary` / `Lemur`.

---

## مقارنة مع مشروع NoMusic

راجَعنا مشروع [mohamedsadiqaguenaou/NoMusic](https://github.com/mohamedsadiqaguenaou/NoMusic) (`ISC License`) كنقطة مقارنة مرجعية:

| المحور | NoMusic | ClearSpeech Local (هذا المشروع) |
|---|---|---|
| **البدء التلقائي** | يلتقط تلقائياً عند التثبيت والتنقل | يبدأ **فقط** عند ضغط المستخدم على التبويب النشط، مع تثبيت التبويب وإيقاف تلقائي عند الانتقال لموقع مختلف |
| **المحرك الأساسي** | FastEnhancer (WASM مخصص) + RNNoise | **6 محركات متساهلة مضمّنة + فاصل `StemgenRT` غير تجاري اختياري عبر `onnxruntime-web`**: `DPDFNet-2/8 HR` و`FastEnhancer-S/T/M` و`GTCRN` + حماية المؤثرات `SfxArbiter` |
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

### التحقق من العزل التلقائي

بعد تجهيز عينات الاختبار وبناء التطبيق الأصلي محلياً، يشغّل الأمر `npm run test:parity` محرك `DPDFNet-2 HR` على التسجيلات نفسها في Rust وTypeScript عبر WASM. يقارن عينات القناتين بحد أقصى للفرق المطلق قدره `2e-5`، ويفحص الحوار منفرداً ومع الموسيقى عند `+5` و`0` و`-5 dB`. تظل معاملات سطر الأوامر الخاصة بملفات WAV متاحة لقياسات الاختبار فقط ولا تغيّر العزل في واجهة التطبيق.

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
  - **WebGPU (مُفعّل ومُسرَّع بـ GraphCapture في `0.2.1`):** تم اختباره فعلياً على بطاقة `NVIDIA GeForce RTX 4060 Ti` داخل `Brave Origin (157.0.8103.39)` **دون أي أعلام غير آمنة**. في `StemgenRT` خفّض تجميع 4 قفزات مع `enableGraphCapture` و`GPUBuffer` زمنَ التنفيذ **14.2×** ليصبح أسرع من الزمن الحقيقي (`RTF=0.4156`، `maxDiff=8.848e-8` مقابل `WASM`)؛ بينما في النماذج الأصغر ذات القفزة الواحدة (`FastEnhancer` / `DPDFNet`) يبقى `WASM SIMD` أسرع (`RTF=0.086–0.628`)، وفي `GTCRN` يرجع تلقائياً إلى `WASM SIMD` (`RTF=0.0905`) لتفادي خلل `ScatterND` في مترجم WGSL بـ ORT-Web 1.24.3. راجع [SECURITY.md](SECURITY.md) لسياسة الأمان.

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

### 2. الأداء الفعلي في `0.2.1` داخل Brave Origin (`157.0.8103.39` — بدون أعلام غير آمنة)

| المحرك | `WASM SIMD` (`RTF`) | `WebGPU` (`RTF`) | التطابق العددي `maxDiff` | ملاحظة الأداء |
|---|---|---|---|---|
| **StemgenRT** (`CC BY-NC-SA 4.0`) | `0.3027` (`0.879 ms`/قفزة) | **`0.4156`** (`4.825 ms`/4 قفزات) | `8.848e-8` | أسرع **14.2×** عبر `enableGraphCapture` + `GPUBuffer` |
| **FastEnhancer-T** (`MIT`) | **`0.0861`** | `1.2624` | `1.747e-7` | أسرع محرك مضمّن جاهز |
| **GTCRN** (`MIT`) | **`0.0905`** | يرجع لـ `WASM` (`0.1252`) | — | رجوع تلقائي لتفادي خلل `ScatterND` في WGSL |
| **FastEnhancer-S** (`MIT`) | **`0.1769`** | `1.4250` | `1.02e-7` | متوازن وسريع على CPU |
| **DPDFNet-2 HR** (`Apache-2.0`) | **`0.2813`** | `1.5915` | `0` | دقة عالية لتحسين الكلام |
| **FastEnhancer-M** (`MIT`) | **`0.4954`** | `2.7125` | `1.344e-8` | جودة أعلى من `S` |
| **DPDFNet-8 HR** (`Apache-2.0`) | **`0.6283`** | `3.1709` | `0` | أعلى سعة بين النماذج المتساهلة |
