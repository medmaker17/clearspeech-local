package io.github.medmaker17.clearspeech;

import android.app.Service;
import android.content.Intent;
import android.os.Binder;
import android.os.IBinder;

/**
 * System-wide audio playback capture is temporarily disabled on Android.
 *
 * Android's AudioPlaybackCapture API only copies other apps' playback without
 * muting or intercepting the source app's audio, and non-root Android provides
 * no supported API to mute another app while capturing its unmuted audio.
 * Playing processed audio simultaneously would output BOTH original + processed
 * audio at the same time.
 */
public class CaptureService extends Service {
    public static final String EXTRA_RESULT_CODE = "result_code";
    public static final String EXTRA_DATA = "data";
    public static final String EXTRA_MODEL_ID = "model_id";
    public static final String DISABLED_REASON =
            "SYSTEM_CAPTURE_DISABLED_ANDROID_LIMITATION";

    public interface TelemetryListener {
        void onTelemetry(boolean running, float rtf, float inferMs, float latencyMs, String error);
    }

    public class LocalBinder extends Binder {
        public CaptureService getService() { return CaptureService.this; }
    }

    private final IBinder binder = new LocalBinder();
    private volatile TelemetryListener listener;

    @Override
    public IBinder onBind(Intent intent) {
        return binder;
    }

    public void setListener(TelemetryListener l) { this.listener = l; }
    public boolean isRunning() { return false; }
    public void setModelId(String id) {}
    public void setBypass(boolean b) {}
    public void setWetMix(float w) {}

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (listener != null) {
            listener.onTelemetry(false, 0f, 0f, 0f, DISABLED_REASON);
        }
        stopSelf();
        return START_NOT_STICKY;
    }

    public void stopCapture() {
        stopSelf();
    }
}
