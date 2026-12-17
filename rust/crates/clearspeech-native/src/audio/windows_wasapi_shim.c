#ifdef _WIN32
#define COBJMACROS
#define WIN32_LEAN_AND_MEAN

#include <windows.h>
#include <objbase.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <propidl.h>
#include <functiondiscoverykeys_devpkey.h>

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static const CLSID CS_CLSID_MMDeviceEnumerator = {
    0xBCDE0395, 0xE52F, 0x467C, {0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E}
};
static const IID CS_IID_IMMDeviceEnumerator = {
    0xA95664D2, 0x9614, 0x4F35, {0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6}
};
static const IID CS_IID_IAudioClient = {
    0x1CB9AD4C, 0xDBFA, 0x4C32, {0xB1, 0x78, 0xC2, 0xF5, 0x68, 0xA7, 0x03, 0xB2}
};
static const IID CS_IID_IAudioCaptureClient = {
    0xC8ADBD64, 0xE71E, 0x48A0, {0xA4, 0xDE, 0x18, 0x5C, 0x39, 0x5C, 0xD3, 0x17}
};
static const IID CS_IID_IAudioRenderClient = {
    0xF294ACFC, 0x3146, 0x4483, {0xA7, 0xBF, 0xAD, 0xDC, 0xA7, 0xC2, 0x60, 0xE2}
};
static const PROPERTYKEY CS_PKEY_FriendlyName = {
    {0xA45C254E, 0xDF1C, 0x4EFD, {0x80, 0x20, 0x67, 0xD1, 0x46, 0xA8, 0x50, 0xE0}},
    14
};
static const GUID CS_KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = {
    0x00000003, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}
};

#ifndef AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
#define AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM 0x80000000u
#endif
#ifndef AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
#define AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY 0x08000000u
#endif
#ifndef AUDCLNT_STREAMFLAGS_LOOPBACK
#define AUDCLNT_STREAMFLAGS_LOOPBACK 0x00020000u
#endif

typedef void (*cs_wasapi_dev_cb)(const char* id, const char* name, void* userdata);

typedef struct {
    int com_owned;
    IAudioClient* cap_client;
    IAudioClient* out_client;
    IAudioCaptureClient* cap_svc;
    IAudioRenderClient* out_svc;
    UINT32 out_buf_frames;
} cs_wasapi_ctx;

static void cs_set_err(char* errbuf, size_t errlen, const char* msg) {
    if (!errbuf || errlen == 0) return;
    snprintf(errbuf, errlen, "%s", msg ? msg : "unknown WASAPI error");
}

static void cs_set_hr_err(char* errbuf, size_t errlen, const char* op, HRESULT hr) {
    if (!errbuf || errlen == 0) return;
    snprintf(errbuf, errlen, "%s failed (HRESULT 0x%08lx)", op ? op : "WASAPI", (unsigned long)hr);
}

static char* cs_wide_to_utf8(const wchar_t* ws) {
    if (!ws) return NULL;
    int len = WideCharToMultiByte(CP_UTF8, 0, ws, -1, NULL, 0, NULL, NULL);
    if (len <= 0) return NULL;
    char* out = (char*)calloc((size_t)len, 1);
    if (!out) return NULL;
    if (WideCharToMultiByte(CP_UTF8, 0, ws, -1, out, len, NULL, NULL) <= 0) {
        free(out);
        return NULL;
    }
    return out;
}

static wchar_t* cs_utf8_to_wide(const char* s) {
    if (!s) return NULL;
    int len = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    if (len <= 0) return NULL;
    wchar_t* out = (wchar_t*)calloc((size_t)len, sizeof(wchar_t));
    if (!out) return NULL;
    if (MultiByteToWideChar(CP_UTF8, 0, s, -1, out, len) <= 0) {
        free(out);
        return NULL;
    }
    return out;
}

static int cs_com_init(int* out_owned) {
    HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    if (SUCCEEDED(hr)) {
        *out_owned = 1;
        return 0;
    }
    if (hr == RPC_E_CHANGED_MODE) {
        *out_owned = 0;
        return 0;
    }
    *out_owned = 0;
    return -1;
}

static void cs_make_float48k_stereo(WAVEFORMATEXTENSIBLE* wf) {
    memset(wf, 0, sizeof(*wf));
    wf->Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
    wf->Format.nChannels = 2;
    wf->Format.nSamplesPerSec = 48000;
    wf->Format.wBitsPerSample = 32;
    wf->Format.nBlockAlign = 8;
    wf->Format.nAvgBytesPerSec = 48000 * 8;
    wf->Format.cbSize = 22;
    wf->Samples.wValidBitsPerSample = 32;
    wf->dwChannelMask = 3;
    wf->SubFormat = CS_KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
}

static HRESULT cs_get_device(IMMDeviceEnumerator* en, const char* dev_id, IMMDevice** out_dev) {
    if (!dev_id || dev_id[0] == '\0') {
        return IMMDeviceEnumerator_GetDefaultAudioEndpoint(en, eRender, eConsole, out_dev);
    }
    wchar_t* wid = cs_utf8_to_wide(dev_id);
    if (!wid) return E_OUTOFMEMORY;
    HRESULT hr = IMMDeviceEnumerator_GetDevice(en, wid, out_dev);
    free(wid);
    return hr;
}

int cs_wasapi_list_devices(cs_wasapi_dev_cb cb, void* userdata, char* errbuf, size_t errlen) {
    if (!cb) {
        cs_set_err(errbuf, errlen, "null callback");
        return -1;
    }
    int com_owned = 0;
    if (cs_com_init(&com_owned) != 0) {
        cs_set_err(errbuf, errlen, "CoInitializeEx failed");
        return -1;
    }

    IMMDeviceEnumerator* en = NULL;
    HRESULT hr = CoCreateInstance(
        &CS_CLSID_MMDeviceEnumerator,
        NULL,
        CLSCTX_ALL,
        &CS_IID_IMMDeviceEnumerator,
        (void**)&en
    );
    if (FAILED(hr) || !en) {
        cs_set_hr_err(errbuf, errlen, "CoCreateInstance(MMDeviceEnumerator)", hr);
        if (com_owned) CoUninitialize();
        return -1;
    }

    IMMDeviceCollection* col = NULL;
    hr = IMMDeviceEnumerator_EnumAudioEndpoints(en, eRender, DEVICE_STATE_ACTIVE, &col);
    if (FAILED(hr) || !col) {
        cs_set_hr_err(errbuf, errlen, "EnumAudioEndpoints", hr);
        IMMDeviceEnumerator_Release(en);
        if (com_owned) CoUninitialize();
        return -1;
    }

    UINT count = 0;
    hr = IMMDeviceCollection_GetCount(col, &count);
    if (FAILED(hr)) {
        cs_set_hr_err(errbuf, errlen, "IMMDeviceCollection::GetCount", hr);
        IMMDeviceCollection_Release(col);
        IMMDeviceEnumerator_Release(en);
        if (com_owned) CoUninitialize();
        return -1;
    }

    for (UINT i = 0; i < count; i++) {
        IMMDevice* dev = NULL;
        if (FAILED(IMMDeviceCollection_Item(col, i, &dev)) || !dev) {
            continue;
        }
        LPWSTR wid = NULL;
        if (SUCCEEDED(IMMDevice_GetId(dev, &wid)) && wid) {
            char* id_utf8 = cs_wide_to_utf8(wid);
            CoTaskMemFree(wid);
            if (id_utf8) {
                char* name_utf8 = NULL;
                IPropertyStore* store = NULL;
                if (SUCCEEDED(IMMDevice_OpenPropertyStore(dev, STGM_READ, &store)) && store) {
                    PROPVARIANT pv;
                    PropVariantInit(&pv);
                    if (SUCCEEDED(IPropertyStore_GetValue(store, &CS_PKEY_FriendlyName, &pv))) {
                        if (pv.vt == VT_LPWSTR && pv.pwszVal) {
                            name_utf8 = cs_wide_to_utf8(pv.pwszVal);
                        }
                        PropVariantClear(&pv);
                    }
                    IPropertyStore_Release(store);
                }
                cb(id_utf8, (name_utf8 && name_utf8[0]) ? name_utf8 : id_utf8, userdata);
                free(name_utf8);
                free(id_utf8);
            }
        }
        IMMDevice_Release(dev);
    }

    IMMDeviceCollection_Release(col);
    IMMDeviceEnumerator_Release(en);
    if (com_owned) CoUninitialize();
    return 0;
}

void cs_wasapi_close(void* handle) {
    if (!handle) return;
    cs_wasapi_ctx* ctx = (cs_wasapi_ctx*)handle;
    if (ctx->cap_client) {
        IAudioClient_Stop(ctx->cap_client);
    }
    if (ctx->out_client) {
        IAudioClient_Stop(ctx->out_client);
    }
    if (ctx->cap_svc) IAudioCaptureClient_Release(ctx->cap_svc);
    if (ctx->out_svc) IAudioRenderClient_Release(ctx->out_svc);
    if (ctx->cap_client) IAudioClient_Release(ctx->cap_client);
    if (ctx->out_client) IAudioClient_Release(ctx->out_client);
    int owned = ctx->com_owned;
    free(ctx);
    if (owned) CoUninitialize();
}

void* cs_wasapi_open(const char* capture_dev_id, const char* output_dev_id, char* errbuf, size_t errlen) {
    int com_owned = 0;
    if (cs_com_init(&com_owned) != 0) {
        cs_set_err(errbuf, errlen, "CoInitializeEx failed");
        return NULL;
    }

    cs_wasapi_ctx* ctx = (cs_wasapi_ctx*)calloc(1, sizeof(cs_wasapi_ctx));
    if (!ctx) {
        if (com_owned) CoUninitialize();
        cs_set_err(errbuf, errlen, "out of memory");
        return NULL;
    }
    ctx->com_owned = com_owned;

    IMMDeviceEnumerator* en = NULL;
    HRESULT hr = CoCreateInstance(
        &CS_CLSID_MMDeviceEnumerator,
        NULL,
        CLSCTX_ALL,
        &CS_IID_IMMDeviceEnumerator,
        (void**)&en
    );
    if (FAILED(hr) || !en) {
        cs_set_hr_err(errbuf, errlen, "CoCreateInstance(MMDeviceEnumerator)", hr);
        cs_wasapi_close(ctx);
        return NULL;
    }

    IMMDevice* cap_dev = NULL;
    IMMDevice* out_dev = NULL;
    hr = cs_get_device(en, capture_dev_id, &cap_dev);
    if (FAILED(hr) || !cap_dev) {
        cs_set_hr_err(errbuf, errlen, "Get capture device", hr);
        IMMDeviceEnumerator_Release(en);
        cs_wasapi_close(ctx);
        return NULL;
    }
    hr = cs_get_device(en, output_dev_id, &out_dev);
    IMMDeviceEnumerator_Release(en);
    if (FAILED(hr) || !out_dev) {
        cs_set_hr_err(errbuf, errlen, "Get output device", hr);
        IMMDevice_Release(cap_dev);
        cs_wasapi_close(ctx);
        return NULL;
    }

    hr = IMMDevice_Activate(cap_dev, &CS_IID_IAudioClient, CLSCTX_ALL, NULL, (void**)&ctx->cap_client);
    IMMDevice_Release(cap_dev);
    if (FAILED(hr) || !ctx->cap_client) {
        cs_set_hr_err(errbuf, errlen, "Activate capture IAudioClient", hr);
        IMMDevice_Release(out_dev);
        cs_wasapi_close(ctx);
        return NULL;
    }

    hr = IMMDevice_Activate(out_dev, &CS_IID_IAudioClient, CLSCTX_ALL, NULL, (void**)&ctx->out_client);
    IMMDevice_Release(out_dev);
    if (FAILED(hr) || !ctx->out_client) {
        cs_set_hr_err(errbuf, errlen, "Activate render IAudioClient", hr);
        cs_wasapi_close(ctx);
        return NULL;
    }

    WAVEFORMATEXTENSIBLE wf;
    cs_make_float48k_stereo(&wf);
    const DWORD cap_flags =
        AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
    const DWORD out_flags =
        AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
    const REFERENCE_TIME buf_dur = 800000; /* 80 ms */

    hr = IAudioClient_Initialize(ctx->cap_client, AUDCLNT_SHAREMODE_SHARED, cap_flags, buf_dur, 0, &wf.Format, NULL);
    if (FAILED(hr)) {
        cs_set_hr_err(errbuf, errlen, "Capture IAudioClient::Initialize", hr);
        cs_wasapi_close(ctx);
        return NULL;
    }
    hr = IAudioClient_Initialize(ctx->out_client, AUDCLNT_SHAREMODE_SHARED, out_flags, buf_dur, 0, &wf.Format, NULL);
    if (FAILED(hr)) {
        cs_set_hr_err(errbuf, errlen, "Render IAudioClient::Initialize", hr);
        cs_wasapi_close(ctx);
        return NULL;
    }

    hr = IAudioClient_GetService(ctx->cap_client, &CS_IID_IAudioCaptureClient, (void**)&ctx->cap_svc);
    if (FAILED(hr) || !ctx->cap_svc) {
        cs_set_hr_err(errbuf, errlen, "GetService(IAudioCaptureClient)", hr);
        cs_wasapi_close(ctx);
        return NULL;
    }
    hr = IAudioClient_GetService(ctx->out_client, &CS_IID_IAudioRenderClient, (void**)&ctx->out_svc);
    if (FAILED(hr) || !ctx->out_svc) {
        cs_set_hr_err(errbuf, errlen, "GetService(IAudioRenderClient)", hr);
        cs_wasapi_close(ctx);
        return NULL;
    }

    hr = IAudioClient_GetBufferSize(ctx->out_client, &ctx->out_buf_frames);
    if (FAILED(hr) || ctx->out_buf_frames == 0) {
        cs_set_hr_err(errbuf, errlen, "GetBufferSize", hr);
        cs_wasapi_close(ctx);
        return NULL;
    }

    hr = IAudioClient_Start(ctx->cap_client);
    if (FAILED(hr)) {
        cs_set_hr_err(errbuf, errlen, "Capture IAudioClient::Start", hr);
        cs_wasapi_close(ctx);
        return NULL;
    }
    hr = IAudioClient_Start(ctx->out_client);
    if (FAILED(hr)) {
        cs_set_hr_err(errbuf, errlen, "Render IAudioClient::Start", hr);
        cs_wasapi_close(ctx);
        return NULL;
    }

    return ctx;
}

int cs_wasapi_read(void* handle, float* interleaved_out, size_t max_frames, size_t* out_frames, char* errbuf, size_t errlen) {
    if (!handle || !interleaved_out || !out_frames) {
        cs_set_err(errbuf, errlen, "invalid args to cs_wasapi_read");
        return -1;
    }
    *out_frames = 0;
    cs_wasapi_ctx* ctx = (cs_wasapi_ctx*)handle;

    UINT32 packet_len = 0;
    HRESULT hr = IAudioCaptureClient_GetNextPacketSize(ctx->cap_svc, &packet_len);
    if (FAILED(hr)) {
        cs_set_hr_err(errbuf, errlen, "GetNextPacketSize", hr);
        return -1;
    }

    while (packet_len > 0 && (*out_frames + (size_t)packet_len) <= max_frames) {
        BYTE* data = NULL;
        UINT32 frames_read = 0;
        DWORD flags = 0;
        hr = IAudioCaptureClient_GetBuffer(ctx->cap_svc, &data, &frames_read, &flags, NULL, NULL);
        if (FAILED(hr)) {
            cs_set_hr_err(errbuf, errlen, "IAudioCaptureClient::GetBuffer", hr);
            return -1;
        }
        if (frames_read > 0 && (*out_frames + (size_t)frames_read) <= max_frames) {
            float* dst = interleaved_out + (*out_frames * 2);
            if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || !data) {
                memset(dst, 0, (size_t)frames_read * 2 * sizeof(float));
            } else {
                memcpy(dst, data, (size_t)frames_read * 2 * sizeof(float));
            }
            *out_frames += (size_t)frames_read;
        }
        hr = IAudioCaptureClient_ReleaseBuffer(ctx->cap_svc, frames_read);
        if (FAILED(hr)) {
            cs_set_hr_err(errbuf, errlen, "IAudioCaptureClient::ReleaseBuffer", hr);
            return -1;
        }
        hr = IAudioCaptureClient_GetNextPacketSize(ctx->cap_svc, &packet_len);
        if (FAILED(hr)) {
            cs_set_hr_err(errbuf, errlen, "GetNextPacketSize", hr);
            return -1;
        }
    }

    return 0;
}

int cs_wasapi_write(void* handle, const float* interleaved_in, size_t frames, char* errbuf, size_t errlen) {
    if (!handle || !interleaved_in) {
        cs_set_err(errbuf, errlen, "invalid args to cs_wasapi_write");
        return -1;
    }
    if (frames == 0) return 0;

    cs_wasapi_ctx* ctx = (cs_wasapi_ctx*)handle;
    UINT32 padding = 0;
    UINT32 avail = 0;
    for (int attempt = 0; attempt < 16; attempt++) {
        HRESULT hr = IAudioClient_GetCurrentPadding(ctx->out_client, &padding);
        if (FAILED(hr)) {
            cs_set_hr_err(errbuf, errlen, "GetCurrentPadding", hr);
            return -1;
        }
        avail = (padding < ctx->out_buf_frames) ? (ctx->out_buf_frames - padding) : 0;
        if ((size_t)avail >= frames) {
            break;
        }
        Sleep(1);
    }
    if ((size_t)avail < frames) {
        return 0;
    }

    BYTE* dst = NULL;
    HRESULT hr = IAudioRenderClient_GetBuffer(ctx->out_svc, (UINT32)frames, &dst);
    if (FAILED(hr) || !dst) {
        cs_set_hr_err(errbuf, errlen, "IAudioRenderClient::GetBuffer", hr);
        return -1;
    }
    memcpy(dst, interleaved_in, frames * 2 * sizeof(float));
    hr = IAudioRenderClient_ReleaseBuffer(ctx->out_svc, (UINT32)frames, 0);
    if (FAILED(hr)) {
        cs_set_hr_err(errbuf, errlen, "IAudioRenderClient::ReleaseBuffer", hr);
        return -1;
    }
    return 0;
}
#endif
