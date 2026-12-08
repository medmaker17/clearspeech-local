package io.github.medmaker17.clearspeech;

import android.app.Activity;
import android.os.Bundle;
import android.view.View;
import android.widget.Button;
import android.widget.RadioGroup;
import android.widget.SeekBar;
import android.widget.Switch;
import android.widget.TextView;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;

public class MainActivity extends Activity {
    private Button btnToggle;
    private Button btnLicenses;
    private TextView tvStats;
    private TextView tvLicenses;
    private Switch swBypass;
    private SeekBar sbMix;
    private RadioGroup rgModel;
    private boolean licensesVisible = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        btnToggle = findViewById(R.id.btn_toggle);
        btnLicenses = findViewById(R.id.btn_licenses);
        tvStats = findViewById(R.id.tv_stats);
        tvLicenses = findViewById(R.id.tv_licenses);
        swBypass = findViewById(R.id.sw_bypass);
        sbMix = findViewById(R.id.sb_mix);
        rgModel = findViewById(R.id.rg_model);

        // Temporarily disable system-wide capture to prevent dual playback (original + processed).
        btnToggle.setEnabled(false);
        btnToggle.setAlpha(0.55f);
        btnToggle.setText("إزالة موسيقى النظام معطّلة مؤقتاً (قيد Android)");

        for (int i = 0; i < rgModel.getChildCount(); i++) {
            rgModel.getChildAt(i).setEnabled(false);
        }
        swBypass.setEnabled(false);
        sbMix.setEnabled(false);

        tvStats.setText(
                "تم تعطيل التقاط صوت النظام مؤقتاً لمنع تشغيل الصوت الأصلي والمعالَج معاً.\n"
                + "السبب: واجهة AudioPlaybackCapture في Android تنسخ الصوت دون كتم التطبيق الأصلي، ولا توجد واجهة نظام مدعومة (بدون Root) لكتم التطبيق المصدر مع التقاطه.\n"
                + "البديل الموصى به للمتصفح: استخدم إضافة ClearSpeech على Edge Canary أو Lemur.\n"
                + "ملاحظة: لم يُختبر هذا التطبيق على هاتف Android فعلي."
        );

        btnLicenses.setOnClickListener(v -> {
            licensesVisible = !licensesVisible;
            if (licensesVisible) {
                if (tvLicenses.getText().length() == 0) {
                    tvLicenses.setText(readBundledNotices());
                }
                tvLicenses.setVisibility(View.VISIBLE);
                btnLicenses.setText("إخفاء التراخيص وإشعارات الطرف الثالث");
            } else {
                tvLicenses.setVisibility(View.GONE);
                btnLicenses.setText("عرض التراخيص وإشعارات الطرف الثالث / Licenses");
            }
        });
    }

    private String readBundledNotices() {
        StringBuilder sb = new StringBuilder();
        appendAsset(sb, "=== THIRD_PARTY_NOTICES.md ===", "THIRD_PARTY_NOTICES.md");
        appendAsset(sb, "=== LICENSE ===", "LICENSE");
        return sb.toString();
    }

    private void appendAsset(StringBuilder sb, String header, String assetPath) {
        sb.append(header).append('\n');
        try (InputStream is = getAssets().open(assetPath);
             BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) {
                sb.append(line).append('\n');
            }
        } catch (Exception e) {
            sb.append("Failed to load ").append(assetPath).append(": ").append(e.getMessage()).append('\n');
        }
        sb.append('\n');
    }
}
