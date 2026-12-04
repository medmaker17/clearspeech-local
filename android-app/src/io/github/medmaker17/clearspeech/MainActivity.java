package io.github.medmaker17.clearspeech;

import android.Manifest;
import android.app.Activity;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.pm.PackageManager;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.widget.Button;
import android.widget.RadioGroup;
import android.widget.SeekBar;
import android.widget.Switch;
import android.widget.TextView;
import java.util.Locale;

public class MainActivity extends Activity {
    private static final int REQ_RECORD_AUDIO = 10;
    private static final int REQ_MEDIA_PROJECTION = 11;

    private Button btnToggle;
    private TextView tvStats;
    private TextView tvMix;
    private Switch swBypass;
    private SeekBar sbMix;
    private RadioGroup rgModel;

    private CaptureService service;
    private boolean bound = false;
    private String selectedModel = OnnxSpeechEngine.MODEL_FE_T;

    private final ServiceConnection conn = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder binder) {
            service = ((CaptureService.LocalBinder) binder).getService();
            bound = true;
            service.setListener((running, rtf, inferMs, latencyMs, err) -> runOnUiThread(() -> {
                btnToggle.setText(running ? "إيقاف المعالجة" : "ابدأ المعالجة");
                if (err != null && !err.isEmpty()) {
                    tvStats.setText("خطأ: " + err);
                } else if (running) {
                    tvStats.setText(String.format(Locale.US, "قيد التشغيل | RTF: %.3f | القفزة: %.2f ms | التأخير: %.1f ms", rtf, inferMs, latencyMs));
                } else {
                    tvStats.setText("الحالة: متوقف");
                }
            }));
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            bound = false;
            service = null;
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        btnToggle = findViewById(R.id.btn_toggle);
        tvStats = findViewById(R.id.tv_stats);
        tvMix = findViewById(R.id.tv_mix);
        swBypass = findViewById(R.id.sw_bypass);
        sbMix = findViewById(R.id.sb_mix);
        rgModel = findViewById(R.id.rg_model);

        rgModel.setOnCheckedChangeListener((g, id) -> {
            if (id == R.id.rb_fe_s) selectedModel = OnnxSpeechEngine.MODEL_FE_S;
            else if (id == R.id.rb_gtcrn) selectedModel = OnnxSpeechEngine.MODEL_GTCRN;
            else selectedModel = OnnxSpeechEngine.MODEL_FE_T;
            if (bound && service != null) service.setModelId(selectedModel);
        });

        swBypass.setOnCheckedChangeListener((btn, checked) -> {
            if (bound && service != null) service.setBypass(checked);
        });

        sbMix.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar seekBar, int p, boolean fromUser) {
                tvMix.setText("مزج الأصلي / المعالَج: " + p + "%");
                if (bound && service != null) service.setWetMix(p / 100.0f);
            }
            @Override public void onStartTrackingTouch(SeekBar seekBar) {}
            @Override public void onStopTrackingTouch(SeekBar seekBar) {}
        });

        btnToggle.setOnClickListener(v -> {
            if (bound && service != null && service.isRunning()) {
                service.stopCapture();
                btnToggle.setText("ابدأ المعالجة");
                tvStats.setText("الحالة: متوقف");
            } else {
                requestPermissionsAndStart();
            }
        });

        bindService(new Intent(this, CaptureService.class), conn, Context.BIND_AUTO_CREATE);
    }

    private void requestPermissionsAndStart() {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            if (Build.VERSION.SDK_INT >= 33) {
                requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS}, REQ_RECORD_AUDIO);
            } else {
                requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
            }
            return;
        }
        MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
        startActivityForResult(mpm.createScreenCaptureIntent(), REQ_MEDIA_PROJECTION);
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] grants) {
        if (req == REQ_RECORD_AUDIO && grants.length > 0 && grants[0] == PackageManager.PERMISSION_GRANTED) {
            MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
            startActivityForResult(mpm.createScreenCaptureIntent(), REQ_MEDIA_PROJECTION);
        }
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        if (req == REQ_MEDIA_PROJECTION && res == RESULT_OK && data != null) {
            Intent svc = new Intent(this, CaptureService.class);
            svc.putExtra(CaptureService.EXTRA_RESULT_CODE, res);
            svc.putExtra(CaptureService.EXTRA_DATA, data);
            svc.putExtra(CaptureService.EXTRA_MODEL_ID, selectedModel);
            startForegroundService(svc);
            btnToggle.setText("إيقاف المعالجة");
        }
    }

    @Override
    protected void onDestroy() {
        if (bound) {
            unbindService(conn);
            bound = false;
        }
        super.onDestroy();
    }
}
