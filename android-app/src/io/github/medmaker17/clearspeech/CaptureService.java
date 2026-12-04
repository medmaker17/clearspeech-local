package io.github.medmaker17.clearspeech;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Binder;
import android.os.Build;
import android.os.IBinder;

public class CaptureService extends Service {
    public static final String EXTRA_RESULT_CODE = "result_code";
    public static final String EXTRA_DATA = "data";
    public static final String EXTRA_MODEL_ID = "model_id";
    private static final String CHANNEL_ID = "clearspeech_capture";

    public interface TelemetryListener {
        void onTelemetry(boolean running, float rtf, float inferMs, float latencyMs, String error);
    }

    public class LocalBinder extends Binder {
        public CaptureService getService() { return CaptureService.this; }
    }

    private final IBinder binder = new LocalBinder();
    private volatile boolean running = false;
    private volatile String desiredModelId = OnnxSpeechEngine.MODEL_FE_T;
    private volatile boolean bypass = false;
    private volatile float wetMix = 1.0f;
    private volatile TelemetryListener listener;

    private MediaProjection projection;
    private Thread workerThread;

    @Override
    public IBinder onBind(Intent intent) {
        return binder;
    }

    public void setListener(TelemetryListener l) { this.listener = l; }
    public boolean isRunning() { return running; }
    public void setModelId(String id) { this.desiredModelId = id; }
    public void setBypass(boolean b) { this.bypass = b; }
    public void setWetMix(float w) { this.wetMix = w; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) return START_NOT_STICKY;
        createChannel();
        Notification notif = new Notification.Builder(this, CHANNEL_ID)
                .setContentTitle("ClearSpeech Local")
                .setContentText("معالجة صوت التطبيقات محلياً قيد التشغيل")
                .setSmallIcon(R.drawable.ic_launcher)
                .build();
        startForeground(101, notif);

        int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, -1);
        Intent data = intent.getParcelableExtra(EXTRA_DATA);
        String modelId = intent.getStringExtra(EXTRA_MODEL_ID);
        if (modelId != null) desiredModelId = modelId;

        if (data != null) {
            stopCaptureInternal();
            MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
            projection = mpm.getMediaProjection(resultCode, data);
            if (projection != null) {
                startAudioLoop();
            }
        }
        return START_NOT_STICKY;
    }

    private void startAudioLoop() {
        running = true;
        workerThread = new Thread(() -> {
            AudioRecord recorder = null;
            AudioTrack track = null;
            OnnxSpeechEngine engine = null;
            try {
                String activeModel = desiredModelId;
                engine = new OnnxSpeechEngine(this, activeModel);

                AudioPlaybackCaptureConfiguration cfg = new AudioPlaybackCaptureConfiguration.Builder(projection)
                        .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                        .addMatchingUsage(AudioAttributes.USAGE_GAME)
                        .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                        .build();

                AudioFormat fmt = new AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_FLOAT)
                        .setSampleRate(48000)
                        .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                        .build();

                int recBuf = Math.max(4096 * 4, AudioRecord.getMinBufferSize(48000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_FLOAT));
                recorder = new AudioRecord.Builder()
                        .setAudioFormat(fmt)
                        .setBufferSizeInBytes(recBuf)
                        .setAudioPlaybackCaptureConfig(cfg)
                        .build();

                AudioFormat outFmt = new AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_FLOAT)
                        .setSampleRate(48000)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build();
                int playBuf = Math.max(4096 * 4, AudioTrack.getMinBufferSize(48000, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_FLOAT));
                track = new AudioTrack.Builder()
                        .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                        .setAudioFormat(outFmt)
                        .setBufferSizeInBytes(playBuf)
                        .setTransferMode(AudioTrack.MODE_STREAM)
                        .build();

                recorder.startRecording();
                track.play();

                long lastReport = 0;
                while (running) {
                    if (!activeModel.equals(desiredModelId)) {
                        activeModel = desiredModelId;
                        engine.loadModel(this, activeModel);
                    }
                    int hop = engine.getHopSize48k();
                    float[] inBuf = new float[hop];
                    float[] outBuf = new float[hop];

                    int read = 0;
                    while (read < hop && running) {
                        int r = recorder.read(inBuf, read, hop - read, AudioRecord.READ_BLOCKING);
                        if (r <= 0) break;
                        read += r;
                    }
                    if (!running || read < hop) break;

                    engine.setBypass(bypass);
                    engine.setWetMix(wetMix);
                    float ms = engine.processMonoHop(inBuf, outBuf);
                    track.write(outBuf, 0, hop, AudioTrack.WRITE_BLOCKING);

                    long now = System.currentTimeMillis();
                    if (now - lastReport >= 350 && listener != null) {
                        lastReport = now;
                        float hopMs = hop / 48.0f;
                        listener.onTelemetry(true, ms / hopMs, ms, engine.getLatencyMs(), null);
                    }
                }
            } catch (Exception e) {
                if (listener != null) listener.onTelemetry(false, 0f, 0f, 0f, e.getMessage());
            } finally {
                if (recorder != null) { try { recorder.stop(); recorder.release(); } catch (Exception ignored) {} }
                if (track != null) { try { track.stop(); track.release(); } catch (Exception ignored) {} }
                if (engine != null) engine.close();
                running = false;
                if (listener != null) listener.onTelemetry(false, 0f, 0f, 0f, null);
            }
        }, "ClearSpeechAudio");
        workerThread.start();
    }

    public void stopCapture() {
        stopCaptureInternal();
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    private void stopCaptureInternal() {
        running = false;
        if (workerThread != null) {
            try { workerThread.join(1000); } catch (InterruptedException ignored) {}
            workerThread = null;
        }
        if (projection != null) {
            try { projection.stop(); } catch (Exception ignored) {}
            projection = null;
        }
    }

    @Override
    public void onDestroy() {
        stopCaptureInternal();
        super.onDestroy();
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "ClearSpeech Capture", NotificationManager.IMPORTANCE_LOW);
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }
}
