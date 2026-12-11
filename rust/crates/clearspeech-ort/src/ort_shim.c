#ifndef _WIN32
#define _GNU_SOURCE
#include <dlfcn.h>
#else
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#endif

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "onnxruntime_c_api.h"

typedef struct {
#ifndef _WIN32
  void* lib;
#else
  HMODULE lib;
#endif
  const OrtApi* api;
  OrtEnv* env;
  OrtMemoryInfo* mem_info;
} cs_ort_ctx;

typedef struct {
  cs_ort_ctx* ctx;
  OrtSession* sess;
  char** in_names;
  char** out_names;
  OrtValue** in_vals;
  OrtValue** out_vals;
  size_t* in_elems;
  size_t* out_elems;
  int64_t* flat_in_shapes;
  size_t* in_shape_lens;
  size_t* in_shape_offsets;
  int64_t* flat_out_shapes;
  size_t* out_shape_lens;
  size_t* out_shape_offsets;
  size_t num_in;
  size_t num_out;
} cs_ort_sess;

static void cs_set_err(char* errbuf, size_t errlen, const char* msg) {
  if (!errbuf || errlen == 0) {
    return;
  }
  snprintf(errbuf, errlen, "%s", msg ? msg : "unknown error");
}

static int cs_check_status(const OrtApi* api, OrtStatus* st, char* errbuf, size_t errlen) {
  if (!st) {
    return 0;
  }
  const char* msg = api ? api->GetErrorMessage(st) : NULL;
  cs_set_err(errbuf, errlen, msg ? msg : "ONNX Runtime error");
  if (api) {
    api->ReleaseStatus(st);
  }
  return -1;
}

static char* cs_strdup(const char* s) {
  if (!s) {
    return NULL;
  }
  size_t len = strlen(s) + 1;
  char* copy = (char*)malloc(len);
  if (copy) {
    memcpy(copy, s, len);
  }
  return copy;
}

void* cs_ort_init(const char* lib_path, char* errbuf, size_t errlen) {
  if (!lib_path || lib_path[0] == '\0') {
    cs_set_err(errbuf, errlen, "empty ONNX Runtime library path");
    return NULL;
  }

#ifndef _WIN32
  void* lib = dlopen(lib_path, RTLD_NOW | RTLD_LOCAL);
  if (!lib) {
    const char* dl_err = dlerror();
    if (errbuf && errlen > 0) {
      snprintf(errbuf, errlen, "dlopen(%s) failed: %s", lib_path, dl_err ? dl_err : "unknown");
    }
    return NULL;
  }
  const OrtApiBase* (*get_base)(void) = NULL;
  *(void**)(&get_base) = dlsym(lib, "OrtGetApiBase");
  if (!get_base) {
    cs_set_err(errbuf, errlen, "OrtGetApiBase symbol missing");
    dlclose(lib);
    return NULL;
  }
#else
  int wlen = MultiByteToWideChar(CP_UTF8, 0, lib_path, -1, NULL, 0);
  if (wlen <= 0) {
    cs_set_err(errbuf, errlen, "invalid UTF-8 path for LoadLibraryW");
    return NULL;
  }
  wchar_t* wpath = (wchar_t*)calloc((size_t)wlen, sizeof(wchar_t));
  if (!wpath) {
    cs_set_err(errbuf, errlen, "out of memory");
    return NULL;
  }
  MultiByteToWideChar(CP_UTF8, 0, lib_path, -1, wpath, wlen);
  HMODULE lib = LoadLibraryW(wpath);
  free(wpath);
  if (!lib) {
    if (errbuf && errlen > 0) {
      snprintf(errbuf, errlen, "LoadLibraryW(%s) failed: %lu", lib_path, (unsigned long)GetLastError());
    }
    return NULL;
  }
  const OrtApiBase* (ORT_API_CALL *get_base)(void) = NULL;
  FARPROC proc = GetProcAddress(lib, "OrtGetApiBase");
  memcpy(&get_base, &proc, sizeof(proc));
  if (!get_base) {
    cs_set_err(errbuf, errlen, "OrtGetApiBase symbol missing");
    FreeLibrary(lib);
    return NULL;
  }
#endif

  const OrtApiBase* base = get_base();
  if (!base || !base->GetApi) {
    cs_set_err(errbuf, errlen, "OrtGetApiBase() returned NULL");
#ifndef _WIN32
    dlclose(lib);
#else
    FreeLibrary(lib);
#endif
    return NULL;
  }

  const OrtApi* api = base->GetApi(22);
  if (!api) {
    api = base->GetApi(21);
  }
  if (!api) {
    cs_set_err(errbuf, errlen, "OrtGetApiBase()->GetApi(22/21) returned NULL");
#ifndef _WIN32
    dlclose(lib);
#else
    FreeLibrary(lib);
#endif
    return NULL;
  }

  OrtEnv* env = NULL;
  if (cs_check_status(api, api->CreateEnv(ORT_LOGGING_LEVEL_WARNING, "ClearSpeech", &env), errbuf, errlen) != 0) {
#ifndef _WIN32
    dlclose(lib);
#else
    FreeLibrary(lib);
#endif
    return NULL;
  }

  OrtMemoryInfo* mem_info = NULL;
  if (cs_check_status(api, api->CreateCpuMemoryInfo(OrtArenaAllocator, OrtMemTypeDefault, &mem_info), errbuf, errlen) != 0) {
    api->ReleaseEnv(env);
#ifndef _WIN32
    dlclose(lib);
#else
    FreeLibrary(lib);
#endif
    return NULL;
  }

  cs_ort_ctx* ctx = (cs_ort_ctx*)calloc(1, sizeof(cs_ort_ctx));
  if (!ctx) {
    api->ReleaseMemoryInfo(mem_info);
    api->ReleaseEnv(env);
#ifndef _WIN32
    dlclose(lib);
#else
    FreeLibrary(lib);
#endif
    cs_set_err(errbuf, errlen, "out of memory allocating cs_ort_ctx");
    return NULL;
  }
  ctx->lib = lib;
  ctx->api = api;
  ctx->env = env;
  ctx->mem_info = mem_info;
  return ctx;
}

void cs_ort_close(void* handle) {
  if (!handle) {
    return;
  }
  cs_ort_ctx* ctx = (cs_ort_ctx*)handle;
  if (ctx->mem_info) {
    ctx->api->ReleaseMemoryInfo(ctx->mem_info);
  }
  if (ctx->env) {
    ctx->api->ReleaseEnv(ctx->env);
  }
  if (ctx->lib) {
#ifndef _WIN32
    dlclose(ctx->lib);
#else
    FreeLibrary(ctx->lib);
#endif
  }
  free(ctx);
}

void cs_ort_free_session(void* shandle) {
  if (!shandle) {
    return;
  }
  cs_ort_sess* s = (cs_ort_sess*)shandle;
  if (s->sess && s->ctx && s->ctx->api) {
    s->ctx->api->ReleaseSession(s->sess);
  }
  if (s->in_names) {
    for (size_t i = 0; i < s->num_in; i++) {
      free(s->in_names[i]);
    }
    free(s->in_names);
  }
  if (s->out_names) {
    for (size_t i = 0; i < s->num_out; i++) {
      free(s->out_names[i]);
    }
    free(s->out_names);
  }
  free(s->in_vals);
  free(s->out_vals);
  free(s->in_elems);
  free(s->out_elems);
  free(s->flat_in_shapes);
  free(s->in_shape_lens);
  free(s->in_shape_offsets);
  free(s->flat_out_shapes);
  free(s->out_shape_lens);
  free(s->out_shape_offsets);
  free(s);
}

void* cs_ort_new_session(
    void* handle,
    const void* model_bytes,
    size_t model_len,
    const char* const* in_names,
    const size_t* in_elems,
    const int64_t* flat_in_shapes,
    const size_t* in_shape_lens,
    size_t num_in,
    const char* const* out_names,
    const size_t* out_elems,
    const int64_t* flat_out_shapes,
    const size_t* out_shape_lens,
    size_t num_out,
    char* errbuf,
    size_t errlen) {
  if (!handle || !model_bytes || model_len == 0 || !in_names || !in_elems ||
      !in_shape_lens || num_in == 0 || !out_names || !out_elems || !out_shape_lens || num_out == 0) {
    cs_set_err(errbuf, errlen, "invalid arguments to cs_ort_new_session");
    return NULL;
  }

  cs_ort_ctx* ctx = (cs_ort_ctx*)handle;
  const OrtApi* api = ctx->api;

  OrtSessionOptions* opts = NULL;
  if (cs_check_status(api, api->CreateSessionOptions(&opts), errbuf, errlen) != 0) {
    return NULL;
  }
  if (cs_check_status(api, api->SetIntraOpNumThreads(opts, 1), errbuf, errlen) != 0 ||
      cs_check_status(api, api->SetInterOpNumThreads(opts, 1), errbuf, errlen) != 0 ||
      cs_check_status(api, api->SetSessionGraphOptimizationLevel(opts, ORT_ENABLE_ALL), errbuf, errlen) != 0) {
    api->ReleaseSessionOptions(opts);
    return NULL;
  }

  OrtSession* sess = NULL;
  OrtStatus* st = api->CreateSessionFromArray(ctx->env, model_bytes, model_len, opts, &sess);
  api->ReleaseSessionOptions(opts);
  if (cs_check_status(api, st, errbuf, errlen) != 0) {
    return NULL;
  }

  cs_ort_sess* s = (cs_ort_sess*)calloc(1, sizeof(cs_ort_sess));
  if (!s) {
    api->ReleaseSession(sess);
    cs_set_err(errbuf, errlen, "out of memory allocating cs_ort_sess");
    return NULL;
  }
  s->ctx = ctx;
  s->sess = sess;
  s->num_in = num_in;
  s->num_out = num_out;

  size_t total_in_dims = 0;
  for (size_t i = 0; i < num_in; i++) {
    total_in_dims += in_shape_lens[i];
  }
  size_t total_out_dims = 0;
  for (size_t i = 0; i < num_out; i++) {
    total_out_dims += out_shape_lens[i];
  }

  s->in_names = (char**)calloc(num_in, sizeof(char*));
  s->out_names = (char**)calloc(num_out, sizeof(char*));
  s->in_vals = (OrtValue**)calloc(num_in, sizeof(OrtValue*));
  s->out_vals = (OrtValue**)calloc(num_out, sizeof(OrtValue*));
  s->in_elems = (size_t*)calloc(num_in, sizeof(size_t));
  s->out_elems = (size_t*)calloc(num_out, sizeof(size_t));
  s->in_shape_lens = (size_t*)calloc(num_in, sizeof(size_t));
  s->in_shape_offsets = (size_t*)calloc(num_in, sizeof(size_t));
  s->out_shape_lens = (size_t*)calloc(num_out, sizeof(size_t));
  s->out_shape_offsets = (size_t*)calloc(num_out, sizeof(size_t));
  s->flat_in_shapes = total_in_dims > 0 ? (int64_t*)calloc(total_in_dims, sizeof(int64_t)) : NULL;
  s->flat_out_shapes = total_out_dims > 0 ? (int64_t*)calloc(total_out_dims, sizeof(int64_t)) : NULL;

  if (!s->in_names || !s->out_names || !s->in_vals || !s->out_vals ||
      !s->in_elems || !s->out_elems || !s->in_shape_lens || !s->in_shape_offsets ||
      !s->out_shape_lens || !s->out_shape_offsets ||
      (total_in_dims > 0 && !s->flat_in_shapes) ||
      (total_out_dims > 0 && !s->flat_out_shapes)) {
    cs_ort_free_session(s);
    cs_set_err(errbuf, errlen, "out of memory allocating session buffers");
    return NULL;
  }

  size_t in_off = 0;
  for (size_t i = 0; i < num_in; i++) {
    s->in_names[i] = cs_strdup(in_names[i]);
    if (!s->in_names[i]) {
      cs_ort_free_session(s);
      cs_set_err(errbuf, errlen, "out of memory duplicating input name");
      return NULL;
    }
    s->in_elems[i] = in_elems[i];
    s->in_shape_lens[i] = in_shape_lens[i];
    s->in_shape_offsets[i] = in_off;
    in_off += in_shape_lens[i];
  }
  if (total_in_dims > 0 && flat_in_shapes) {
    memcpy(s->flat_in_shapes, flat_in_shapes, total_in_dims * sizeof(int64_t));
  }

  size_t out_off = 0;
  for (size_t i = 0; i < num_out; i++) {
    s->out_names[i] = cs_strdup(out_names[i]);
    if (!s->out_names[i]) {
      cs_ort_free_session(s);
      cs_set_err(errbuf, errlen, "out of memory duplicating output name");
      return NULL;
    }
    s->out_elems[i] = out_elems[i];
    s->out_shape_lens[i] = out_shape_lens[i];
    s->out_shape_offsets[i] = out_off;
    out_off += out_shape_lens[i];
  }
  if (total_out_dims > 0 && flat_out_shapes) {
    memcpy(s->flat_out_shapes, flat_out_shapes, total_out_dims * sizeof(int64_t));
  }

  return s;
}

int cs_ort_run(
    void* shandle,
    const float* const* in_ptrs,
    float* const* out_ptrs,
    char* errbuf,
    size_t errlen) {
  if (!shandle || !in_ptrs || !out_ptrs) {
    cs_set_err(errbuf, errlen, "invalid arguments to cs_ort_run");
    return -1;
  }

  cs_ort_sess* s = (cs_ort_sess*)shandle;
  const OrtApi* api = s->ctx->api;

  for (size_t i = 0; i < s->num_in; i++) {
    s->in_vals[i] = NULL;
  }
  for (size_t i = 0; i < s->num_out; i++) {
    s->out_vals[i] = NULL;
  }

  for (size_t i = 0; i < s->num_in; i++) {
    OrtStatus* st = api->CreateTensorWithDataAsOrtValue(
        s->ctx->mem_info,
        (void*)in_ptrs[i],
        s->in_elems[i] * sizeof(float),
        s->flat_in_shapes + s->in_shape_offsets[i],
        s->in_shape_lens[i],
        ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT,
        &s->in_vals[i]);
    if (cs_check_status(api, st, errbuf, errlen) != 0) {
      for (size_t j = 0; j < i; j++) {
        api->ReleaseValue(s->in_vals[j]);
        s->in_vals[j] = NULL;
      }
      return -1;
    }
  }

  for (size_t i = 0; i < s->num_out; i++) {
    OrtStatus* st = api->CreateTensorWithDataAsOrtValue(
        s->ctx->mem_info,
        (void*)out_ptrs[i],
        s->out_elems[i] * sizeof(float),
        s->flat_out_shapes + s->out_shape_offsets[i],
        s->out_shape_lens[i],
        ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT,
        &s->out_vals[i]);
    if (cs_check_status(api, st, errbuf, errlen) != 0) {
      for (size_t j = 0; j < s->num_in; j++) {
        api->ReleaseValue(s->in_vals[j]);
        s->in_vals[j] = NULL;
      }
      for (size_t j = 0; j < i; j++) {
        api->ReleaseValue(s->out_vals[j]);
        s->out_vals[j] = NULL;
      }
      return -1;
    }
  }

  OrtStatus* run_st = api->Run(
      s->sess,
      NULL,
      (const char* const*)s->in_names,
      (const OrtValue* const*)s->in_vals,
      s->num_in,
      (const char* const*)s->out_names,
      s->num_out,
      s->out_vals);

  for (size_t i = 0; i < s->num_in; i++) {
    api->ReleaseValue(s->in_vals[i]);
    s->in_vals[i] = NULL;
  }

  if (cs_check_status(api, run_st, errbuf, errlen) != 0) {
    for (size_t i = 0; i < s->num_out; i++) {
      if (s->out_vals[i]) {
        api->ReleaseValue(s->out_vals[i]);
        s->out_vals[i] = NULL;
      }
    }
    return -1;
  }

  int rc = 0;
  for (size_t i = 0; i < s->num_out; i++) {
    OrtTensorTypeAndShapeInfo* info = NULL;
    OrtStatus* info_st = api->GetTensorTypeAndShape(s->out_vals[i], &info);
    if (cs_check_status(api, info_st, errbuf, errlen) != 0) {
      rc = -1;
      break;
    }
    size_t actual_elems = 0;
    OrtStatus* cnt_st = api->GetTensorShapeElementCount(info, &actual_elems);
    api->ReleaseTensorTypeAndShapeInfo(info);
    if (cs_check_status(api, cnt_st, errbuf, errlen) != 0) {
      rc = -1;
      break;
    }
    if (actual_elems != s->out_elems[i]) {
      if (errbuf && errlen > 0) {
        snprintf(errbuf, errlen,
                 "output tensor %zu (%s) element count mismatch: expected %zu, got %zu",
                 i, s->out_names[i], s->out_elems[i], actual_elems);
      }
      rc = -1;
      break;
    }
    void* raw = NULL;
    OrtStatus* data_st = api->GetTensorMutableData(s->out_vals[i], &raw);
    if (cs_check_status(api, data_st, errbuf, errlen) != 0) {
      rc = -1;
      break;
    }
    if (!raw) {
      cs_set_err(errbuf, errlen, "GetTensorMutableData returned NULL");
      rc = -1;
      break;
    }
    if (raw != (void*)out_ptrs[i]) {
      memcpy(out_ptrs[i], raw, actual_elems * sizeof(float));
    }
  }

  for (size_t i = 0; i < s->num_out; i++) {
    if (s->out_vals[i]) {
      api->ReleaseValue(s->out_vals[i]);
      s->out_vals[i] = NULL;
    }
  }

  return rc;
}
