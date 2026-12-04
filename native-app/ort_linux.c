#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "onnxruntime_c_api.h"

typedef struct {
  void* dl;
  const OrtApi* api;
  OrtEnv* env;
  OrtMemoryInfo* mem_info;
} cs_ort_ctx;

typedef struct {
  cs_ort_ctx* ctx;
  OrtSession* sess;
  char** in_names;
  char** out_names;
  size_t num_in;
  size_t num_out;
} cs_ort_sess;

static const char* ort_err(const OrtApi* api, OrtStatus* st, char* errbuf, size_t errlen) {
  const char* msg = api->GetErrorMessage(st);
  snprintf(errbuf, errlen, "%s", msg ? msg : "ORT error");
  api->ReleaseStatus(st);
  return errbuf;
}

void* cs_ort_init(const char* so_path, char* errbuf, size_t errlen) {
  void* dl = dlopen(so_path, RTLD_NOW | RTLD_LOCAL);
  if (!dl) {
    snprintf(errbuf, errlen, "dlopen(%s) failed: %s", so_path, dlerror());
    return NULL;
  }
  const OrtApiBase* (*get_base)(void) = (const OrtApiBase* (*)(void))dlsym(dl, "OrtGetApiBase");
  if (!get_base) {
    snprintf(errbuf, errlen, "OrtGetApiBase symbol missing");
    dlclose(dl);
    return NULL;
  }
  const OrtApi* api = get_base()->GetApi(21);
  if (!api) {
    snprintf(errbuf, errlen, "OrtGetApiBase()->GetApi(21) returned NULL");
    dlclose(dl);
    return NULL;
  }

  OrtEnv* env = NULL;
  OrtStatus* st = api->CreateEnv(ORT_LOGGING_LEVEL_WARNING, "ClearSpeech", &env);
  if (st) {
    ort_err(api, st, errbuf, errlen);
    dlclose(dl);
    return NULL;
  }

  OrtMemoryInfo* mem = NULL;
  st = api->CreateCpuMemoryInfo(OrtArenaAllocator, OrtMemTypeDefault, &mem);
  if (st) {
    ort_err(api, st, errbuf, errlen);
    api->ReleaseEnv(env);
    dlclose(dl);
    return NULL;
  }

  cs_ort_ctx* ctx = (cs_ort_ctx*)calloc(1, sizeof(cs_ort_ctx));
  ctx->dl = dl;
  ctx->api = api;
  ctx->env = env;
  ctx->mem_info = mem;
  return ctx;
}

void cs_ort_close(void* handle) {
  if (!handle) return;
  cs_ort_ctx* ctx = (cs_ort_ctx*)handle;
  if (ctx->mem_info) ctx->api->ReleaseMemoryInfo(ctx->mem_info);
  if (ctx->env) ctx->api->ReleaseEnv(ctx->env);
  if (ctx->dl) dlclose(ctx->dl);
  free(ctx);
}

void* cs_ort_new_session(
    void* handle,
    const void* model_bytes,
    size_t model_len,
    const char** in_names,
    size_t num_in,
    const char** out_names,
    size_t num_out,
    char* errbuf,
    size_t errlen) {
  cs_ort_ctx* ctx = (cs_ort_ctx*)handle;
  const OrtApi* api = ctx->api;

  OrtSessionOptions* opts = NULL;
  OrtStatus* st = api->CreateSessionOptions(&opts);
  if (st) { ort_err(api, st, errbuf, errlen); return NULL; }
  api->SetIntraOpNumThreads(opts, 1);
  api->SetSessionGraphOptimizationLevel(opts, ORT_ENABLE_ALL);

  OrtSession* sess = NULL;
  st = api->CreateSessionFromArray(ctx->env, model_bytes, model_len, opts, &sess);
  api->ReleaseSessionOptions(opts);
  if (st) { ort_err(api, st, errbuf, errlen); return NULL; }

  cs_ort_sess* s = (cs_ort_sess*)calloc(1, sizeof(cs_ort_sess));
  s->ctx = ctx;
  s->sess = sess;
  s->num_in = num_in;
  s->num_out = num_out;
  s->in_names = (char**)calloc(num_in, sizeof(char*));
  s->out_names = (char**)calloc(num_out, sizeof(char*));
  for (size_t i = 0; i < num_in; i++) s->in_names[i] = strdup(in_names[i]);
  for (size_t i = 0; i < num_out; i++) s->out_names[i] = strdup(out_names[i]);
  return s;
}

void cs_ort_free_session(void* shandle) {
  if (!shandle) return;
  cs_ort_sess* s = (cs_ort_sess*)shandle;
  if (s->sess) s->ctx->api->ReleaseSession(s->sess);
  for (size_t i = 0; i < s->num_in; i++) free(s->in_names[i]);
  for (size_t i = 0; i < s->num_out; i++) free(s->out_names[i]);
  free(s->in_names);
  free(s->out_names);
  free(s);
}

int cs_ort_run(
    void* shandle,
    const float** in_ptrs,
    const size_t* in_elems,
    const int64_t* flat_shapes,
    const size_t* shape_lens,
    float** out_ptrs,
    const size_t* out_elems,
    char* errbuf,
    size_t errlen) {
  cs_ort_sess* s = (cs_ort_sess*)shandle;
  const OrtApi* api = s->ctx->api;

  OrtValue** in_vals = (OrtValue**)calloc(s->num_in, sizeof(OrtValue*));
  OrtValue** out_vals = (OrtValue**)calloc(s->num_out, sizeof(OrtValue*));

  size_t shape_off = 0;
  for (size_t i = 0; i < s->num_in; i++) {
    OrtStatus* st = api->CreateTensorWithDataAsOrtValue(
        s->ctx->mem_info,
        (void*)in_ptrs[i],
        in_elems[i] * sizeof(float),
        flat_shapes + shape_off,
        shape_lens[i],
        ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT,
        &in_vals[i]);
    shape_off += shape_lens[i];
    if (st) {
      ort_err(api, st, errbuf, errlen);
      for (size_t j = 0; j < i; j++) api->ReleaseValue(in_vals[j]);
      free(in_vals);
      free(out_vals);
      return -1;
    }
  }

  OrtStatus* st = api->Run(
      s->sess,
      NULL,
      (const char* const*)s->in_names,
      (const OrtValue* const*)in_vals,
      s->num_in,
      (const char* const*)s->out_names,
      s->num_out,
      out_vals);

  for (size_t i = 0; i < s->num_in; i++) api->ReleaseValue(in_vals[i]);
  free(in_vals);

  if (st) {
    ort_err(api, st, errbuf, errlen);
    for (size_t i = 0; i < s->num_out; i++) {
      if (out_vals[i]) api->ReleaseValue(out_vals[i]);
    }
    free(out_vals);
    return -1;
  }

  for (size_t i = 0; i < s->num_out; i++) {
    void* raw = NULL;
    st = api->GetTensorMutableData(out_vals[i], &raw);
    if (st || !raw) {
      if (st) ort_err(api, st, errbuf, errlen);
      else snprintf(errbuf, errlen, "GetTensorMutableData returned NULL");
      for (size_t j = i; j < s->num_out; j++) {
        if (out_vals[j]) api->ReleaseValue(out_vals[j]);
      }
      free(out_vals);
      return -1;
    }
    memcpy(out_ptrs[i], raw, out_elems[i] * sizeof(float));
    api->ReleaseValue(out_vals[i]);
  }
  free(out_vals);
  return 0;
}
