package io.github.medmaker17.clearspeech;

import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtSession;
import android.content.Context;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.FloatBuffer;
import java.util.HashMap;
import java.util.Map;

public class OnnxSpeechEngine {
    public static final String MODEL_FE_T = "fastenhancer_t";
    public static final String MODEL_FE_S = "fastenhancer_s";
    public static final String MODEL_GTCRN = "gtcrn";

    private final OrtEnvironment env;
    private OrtSession session;
    private String modelId;
    private int hopSize48k = 512;
    private int delaySamples48k = 512;

    // FastEnhancer caches
    private float[][] caches;
    private String[] inNames;
    private String[] outNames;
    private long[][] cacheShapes;

    // GTCRN FFT + 3:1 FIR resampler
    private final float[] fir = buildLowpassFir25(0.14);
    private final float[] decHist = new float[25];
    private final float[] intHist = new float[25];
    private final float[] win512 = createSqrtHann512();
    private final float[] fftInBuf = new float[512];
    private final float[] fftOutBuf = new float[512];
    private final float[] windowed = new float[512];
    private final float[] specRi = new float[257 * 2];
    private final float[] timeFrame = new float[512];
    private final float[] engIn = new float[256];
    private final float[] engOut = new float[256];
    private final float[] fftRe = new float[512];
    private final float[] fftIm = new float[512];
    private final int[] bitRev = new int[512];
    private final float[] twCos = new float[256];
    private final float[] twSin = new float[256];

    // Delay-compensated bypass mixer
    private final float[] dryRing = new float[16384];
    private int dryWr = 0;
    private volatile boolean bypass = false;
    private volatile float wetMix = 1.0f;
    private float curWetGain = 1.0f;

    public OnnxSpeechEngine(Context ctx, String modelId) throws Exception {
        this.env = OrtEnvironment.getEnvironment();
        initFftTables();
        loadModel(ctx, modelId);
    }

    private void initFftTables() {
        for (int i = 0; i < 512; i++) {
            int rev = 0;
            for (int b = 0; b < 9; b++) rev = (rev << 1) | ((i >> b) & 1);
            bitRev[i] = rev;
        }
        for (int k = 0; k < 256; k++) {
            double ang = (-2.0 * Math.PI * k) / 512.0;
            twCos[k] = (float) Math.cos(ang);
            twSin[k] = (float) Math.sin(ang);
        }
    }

    public synchronized void loadModel(Context ctx, String id) throws Exception {
        if (session != null) {
            session.close();
            session = null;
        }
        this.modelId = id;
        String assetName;
        if (MODEL_FE_S.equals(id)) {
            assetName = "models/fastenhancer_s.onnx";
            hopSize48k = 512;
            delaySamples48k = 512;
            inNames = new String[]{"cache_in_0", "cache_in_1", "cache_in_2", "cache_in_3", "cache_in_4"};
            outNames = new String[]{"cache_out_0", "cache_out_1", "cache_out_2", "cache_out_3", "cache_out_4"};
            cacheShapes = new long[][]{{1, 512}, {1, 512}, {1, 48, 48}, {1, 48, 48}, {1, 48, 48}};
        } else if (MODEL_GTCRN.equals(id)) {
            assetName = "models/gtcrn_simple.onnx";
            hopSize48k = 768;
            delaySamples48k = 256 * 3 + 24;
            inNames = new String[]{"conv_cache", "tra_cache", "inter_cache"};
            outNames = new String[]{"conv_cache_out", "tra_cache_out", "inter_cache_out"};
            cacheShapes = new long[][]{{2, 1, 16, 16, 33}, {2, 3, 1, 1, 16}, {2, 1, 33, 16}};
        } else {
            this.modelId = MODEL_FE_T;
            assetName = "models/fastenhancer_t.onnx";
            hopSize48k = 512;
            delaySamples48k = 512;
            inNames = new String[]{"cache_in_0", "cache_in_1", "cache_in_2", "cache_in_3"};
            outNames = new String[]{"cache_out_0", "cache_out_1", "cache_out_2", "cache_out_3"};
            cacheShapes = new long[][]{{1, 512}, {1, 512}, {1, 24, 20}, {1, 24, 20}};
        }

        byte[] modelBytes = readAsset(ctx, assetName);
        OrtSession.SessionOptions opts = new OrtSession.SessionOptions();
        opts.setIntraOpNumThreads(2);
        opts.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT);
        session = env.createSession(modelBytes, opts);
        opts.close();
        resetStates();
    }

    public synchronized void resetStates() {
        caches = new float[inNames.length][];
        for (int i = 0; i < inNames.length; i++) {
            int sz = 1;
            for (long d : cacheShapes[i]) sz *= (int) d;
            caches[i] = new float[sz];
        }
        java.util.Arrays.fill(decHist, 0f);
        java.util.Arrays.fill(intHist, 0f);
        java.util.Arrays.fill(fftInBuf, 0f);
        java.util.Arrays.fill(fftOutBuf, 0f);
        java.util.Arrays.fill(dryRing, 0f);
        dryWr = 0;
    }

    public int getHopSize48k() { return hopSize48k; }
    public float getLatencyMs() { return delaySamples48k / 48.0f; }
    public void setBypass(boolean b) { this.bypass = b; }
    public void setWetMix(float w) { this.wetMix = Math.max(0f, Math.min(1f, w)); }

    public synchronized float processMonoHop(float[] in, float[] out) throws Exception {
        long t0 = System.nanoTime();
        float[] wet = new float[in.length];

        if (MODEL_GTCRN.equals(modelId)) {
            downsample768To256(in, engIn);
            System.arraycopy(fftInBuf, 256, fftInBuf, 0, 256);
            System.arraycopy(engIn, 0, fftInBuf, 256, 256);
            for (int i = 0; i < 512; i++) windowed[i] = fftInBuf[i] * win512[i];
            rfft512(windowed, specRi);

            Map<String, OnnxTensor> feeds = new HashMap<>();
            feeds.put("mix", OnnxTensor.createTensor(env, FloatBuffer.wrap(specRi), new long[]{1, 257, 1, 2}));
            for (int i = 0; i < inNames.length; i++) {
                feeds.put(inNames[i], OnnxTensor.createTensor(env, FloatBuffer.wrap(caches[i]), cacheShapes[i]));
            }
            try (OrtSession.Result res = session.run(feeds)) {
                float[] enh = ((OnnxTensor) res.get("enh").get()).getFloatBuffer().array();
                for (int i = 0; i < outNames.length; i++) {
                    float[] nextC = ((OnnxTensor) res.get(outNames[i]).get()).getFloatBuffer().array();
                    System.arraycopy(nextC, 0, caches[i], 0, caches[i].length);
                }
                irfft512(enh, timeFrame);
                for (int i = 0; i < 512; i++) fftOutBuf[i] += timeFrame[i] * win512[i];
                System.arraycopy(fftOutBuf, 0, engOut, 0, 256);
                System.arraycopy(fftOutBuf, 256, fftOutBuf, 0, 256);
                java.util.Arrays.fill(fftOutBuf, 256, 512, 0f);
            } finally {
                for (OnnxTensor t : feeds.values()) t.close();
            }
            upsample256To768(engOut, wet);
        } else {
            Map<String, OnnxTensor> feeds = new HashMap<>();
            feeds.put("wav_in", OnnxTensor.createTensor(env, FloatBuffer.wrap(in), new long[]{1, 512}));
            for (int i = 0; i < inNames.length; i++) {
                feeds.put(inNames[i], OnnxTensor.createTensor(env, FloatBuffer.wrap(caches[i]), cacheShapes[i]));
            }
            try (OrtSession.Result res = session.run(feeds)) {
                float[] wavOut = ((OnnxTensor) res.get("wav_out").get()).getFloatBuffer().array();
                System.arraycopy(wavOut, 0, wet, 0, 512);
                for (int i = 0; i < outNames.length; i++) {
                    float[] nextC = ((OnnxTensor) res.get(outNames[i]).get()).getFloatBuffer().array();
                    System.arraycopy(nextC, 0, caches[i], 0, caches[i].length);
                }
            } finally {
                for (OnnxTensor t : feeds.values()) t.close();
            }
        }

        float target = bypass ? 0f : wetMix;
        float step = 1f / 64f;
        for (int i = 0; i < in.length; i++) {
            dryRing[dryWr] = in[i];
            int rd = (dryWr - delaySamples48k + dryRing.length) % dryRing.length;
            dryWr = (dryWr + 1) % dryRing.length;
            float dry = dryRing[rd];
            if (curWetGain < target) curWetGain = Math.min(target, curWetGain + step);
            else if (curWetGain > target) curWetGain = Math.max(target, curWetGain - step);
            out[i] = curWetGain == 0f ? dry : Math.max(-0.99f, Math.min(0.99f, dry * (1f - curWetGain) + wet[i] * curWetGain));
        }

        return (System.nanoTime() - t0) / 1_000_000.0f;
    }

    public synchronized void close() {
        if (session != null) {
            try { session.close(); } catch (Exception ignored) {}
            session = null;
        }
    }

    private void downsample768To256(float[] in, float[] out) {
        for (int i = 0; i < 256; i++) {
            for (int p = 0; p < 3; p++) {
                System.arraycopy(decHist, 1, decHist, 0, 24);
                decHist[24] = in[i * 3 + p];
                if (p == 0) {
                    float acc = 0f;
                    for (int k = 0; k < 25; k++) acc += decHist[k] * fir[k];
                    out[i] = acc;
                }
            }
        }
    }

    private void upsample256To768(float[] in, float[] out) {
        for (int i = 0; i < 256; i++) {
            for (int p = 0; p < 3; p++) {
                System.arraycopy(intHist, 1, intHist, 0, 24);
                intHist[24] = (p == 0) ? in[i] * 3f : 0f;
                float acc = 0f;
                for (int k = 0; k < 25; k++) acc += intHist[k] * fir[k];
                out[i * 3 + p] = acc;
            }
        }
    }

    private void rfft512(float[] in, float[] outRi) {
        for (int i = 0; i < 512; i++) { fftRe[i] = in[i]; fftIm[i] = 0f; }
        fftComplex(false);
        for (int k = 0; k < 257; k++) { outRi[k * 2] = fftRe[k]; outRi[k * 2 + 1] = fftIm[k]; }
    }

    private void irfft512(float[] inRi, float[] outReal) {
        fftRe[0] = inRi[0]; fftIm[0] = 0f;
        fftRe[256] = inRi[256 * 2]; fftIm[256] = 0f;
        for (int k = 1; k < 256; k++) {
            float r = inRi[k * 2], im = inRi[k * 2 + 1];
            fftRe[k] = r; fftIm[k] = im;
            fftRe[512 - k] = r; fftIm[512 - k] = -im;
        }
        fftComplex(true);
        for (int i = 0; i < 512; i++) outReal[i] = fftRe[i] / 512f;
    }

    private void fftComplex(boolean inv) {
        for (int i = 0; i < 512; i++) {
            int j = bitRev[i];
            if (i < j) {
                float tr = fftRe[i]; fftRe[i] = fftRe[j]; fftRe[j] = tr;
                float ti = fftIm[i]; fftIm[i] = fftIm[j]; fftIm[j] = ti;
            }
        }
        float sign = inv ? -1f : 1f;
        for (int size = 2; size <= 512; size <<= 1) {
            int half = size >> 1, step = 512 / size;
            for (int start = 0; start < 512; start += size) {
                for (int k = 0; k < half; k++) {
                    int tw = k * step;
                    float wr = twCos[tw], wi = sign * twSin[tw];
                    int e = start + k, o = e + half;
                    float or = fftRe[o], oi = fftIm[o];
                    float tr = wr * or - wi * oi, ti = wr * oi + wi * or;
                    fftRe[o] = fftRe[e] - tr; fftIm[o] = fftIm[e] - ti;
                    fftRe[e] += tr; fftIm[e] += ti;
                }
            }
        }
    }

    private static float[] createSqrtHann512() {
        float[] w = new float[512];
        for (int i = 0; i < 512; i++) w[i] = (float) Math.sqrt(Math.max(0.0, 0.5 - 0.5 * Math.cos(2.0 * Math.PI * i / 512.0)));
        return w;
    }

    private static float[] buildLowpassFir25(double fc) {
        float[] h = new float[25];
        double sum = 0.0;
        for (int i = 0; i < 25; i++) {
            double n = i - 12.0;
            double sinc = n == 0 ? 2.0 * fc : Math.sin(2.0 * Math.PI * fc * n) / (Math.PI * n);
            double hann = 0.5 * (1.0 + Math.cos(Math.PI * n / 12.0));
            h[i] = (float) (sinc * hann);
            sum += h[i];
        }
        for (int i = 0; i < 25; i++) h[i] = (float) (h[i] / sum);
        return h;
    }

    private static byte[] readAsset(Context ctx, String path) throws Exception {
        try (InputStream is = ctx.getAssets().open(path); ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[16384];
            int n;
            while ((n = is.read(buf)) != -1) bos.write(buf, 0, n);
            return bos.toByteArray();
        }
    }
}
