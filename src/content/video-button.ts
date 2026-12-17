(() => {
  const HOST_ATTR = 'data-clearspeech-host';
  let activeForThisTab = false;
  let bypassActive = false;
  let activePreset = 'auto';
  let lang: 'ar' | 'en' = 'ar';

  function createPill(): {
    host: HTMLDivElement;
    wrap: HTMLDivElement;
    btn: HTMLButtonElement;
    bypassBtn: HTMLButtonElement;
    presetBtn: HTMLButtonElement;
    prepBtn: HTMLButtonElement;
    hint: HTMLDivElement;
  } {
    const host = document.createElement('div');
    host.setAttribute(HOST_ATTR, '1');
    host.style.cssText =
      'position:fixed;z-index:2147483646;pointer-events:none;transition:opacity 140ms cubic-bezier(0.22,1,0.36,1);opacity:0;';
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      .wrap{display:inline-flex;align-items:center;gap:6px;pointer-events:auto;font-family:"Noto Sans Arabic",system-ui,sans-serif;direction:rtl}
      button{border:1px solid rgba(242,237,228,0.16);background:rgba(20,19,17,0.92);color:#f2ede4;border-radius:8px;padding:6px 10px;font-size:12px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:6px;box-shadow:0 4px 14px rgba(0,0,0,0.45);white-space:nowrap}
      button:hover{border-color:#e2a03f}
      button.on{background:#e2a03f;color:#1a1308;border-color:#e2a03f}
      button.bypass-on{background:rgba(226,160,63,0.22);color:#e2a03f;border-color:#e2a03f}
      .prep{padding:6px 8px;color:#e2a03f}
      .hint{margin-top:4px;background:rgba(20,19,17,0.95);color:#f2ede4;border:1px solid rgba(226,160,63,0.45);border-radius:6px;padding:4px 8px;font-size:11px;display:none;max-width:260px}
      .hint.show{display:block}
    `;
    const wrap = document.createElement('div');
    wrap.className = 'wrap';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'عزل الموسيقى';

    const bypassBtn = document.createElement('button');
    bypassBtn.type = 'button';
    bypassBtn.textContent = 'تجاوز';
    bypassBtn.style.display = 'none';

    const presetBtn = document.createElement('button');
    presetBtn.type = 'button';
    presetBtn.id = 'preset-pill';
    presetBtn.textContent = 'تلقائي';
    presetBtn.style.display = 'none';

    const prepBtn = document.createElement('button');
    prepBtn.type = 'button';
    prepBtn.className = 'prep';
    prepBtn.textContent = '0 ms';
    prepBtn.title = 'تحضير بدون تأخير (0 ms)';
    prepBtn.style.display = 'none';

    const hint = document.createElement('div');
    hint.className = 'hint';

    wrap.appendChild(btn);
    wrap.appendChild(bypassBtn);
    wrap.appendChild(presetBtn);
    wrap.appendChild(prepBtn);
    shadow.appendChild(style);
    shadow.appendChild(wrap);
    shadow.appendChild(hint);
    return { host, wrap, btn, bypassBtn, presetBtn, prepBtn, hint };
  }

  let currentVideo: HTMLVideoElement | null = null;
  let hideTimer: number | null = null;
  const ui = createPill();

  function mountContainer(): HTMLElement | null {
    const fsEl = document.fullscreenElement;
    if (fsEl instanceof HTMLElement) return fsEl;
    return document.body;
  }

  function ensureMounted(): void {
    const container = mountContainer();
    if (!container) return;
    if (ui.host.parentElement !== container) {
      container.appendChild(ui.host);
    }
  }

  function updateUi(): void {
    const ar = lang === 'ar';
    ui.wrap.style.direction = ar ? 'rtl' : 'ltr';
    ui.hint.style.direction = ar ? 'rtl' : 'ltr';

    ui.btn.classList.toggle('on', activeForThisTab);
    ui.btn.textContent = activeForThisTab
      ? ar
        ? 'إيقاف كلام واضح'
        : 'Stop ClearSpeech'
      : ar
        ? 'عزل الموسيقى'
        : 'Remove Music';

    ui.bypassBtn.style.display = activeForThisTab ? 'inline-flex' : 'none';
    ui.bypassBtn.classList.toggle('bypass-on', bypassActive);
    ui.bypassBtn.textContent = bypassActive
      ? ar
        ? 'أصلي'
        : 'Original'
      : ar
        ? 'تجاوز'
        : 'Bypass';
    ui.bypassBtn.title = ar ? 'تبديل الأصلي / المعزول (A/B)' : 'Toggle Original / Cleaned (A/B)';

    ui.presetBtn.style.display = activeForThisTab ? 'inline-flex' : 'none';
    const presetLabels: Record<string, [string, string]> = {
      auto: ['تلقائي', 'Auto'],
      cinema_sfx: ['سينما', 'Cinema'],
      strong: ['عزل قوي', 'Strong'],
      gentle: ['حماية', 'Gentle'],
    };
    const [pAr, pEn] = presetLabels[activePreset] ?? presetLabels.auto;
    ui.presetBtn.textContent = ar ? pAr : pEn;
    ui.presetBtn.title = ar ? 'تبديل الوضع السريع (Alt+Shift+M)' : 'Cycle Smart Preset (Alt+Shift+M)';

    ui.prepBtn.title = ar ? 'تحضير بدون تأخير (0 ms)' : 'Zero-Lag Pre-Render (0 ms)';

    const src = currentVideo?.currentSrc || '';
    const isDirect =
      src.startsWith('http') && !src.startsWith('blob:') && !/\.(m3u8|mpd)(\?|$)/i.test(src);
    ui.prepBtn.style.display = isDirect ? 'inline-flex' : 'none';
  }

  function positionOver(video: HTMLVideoElement): void {
    const r = video.getBoundingClientRect();
    if (r.width < 180 || r.height < 100 || r.bottom < 0 || r.top > window.innerHeight) {
      ui.host.style.opacity = '0';
      return;
    }
    const pillWidth = ui.host.getBoundingClientRect().width || 180;
    const rawLeft = r.right - pillWidth - 10;
    const clampedLeft = Math.max(8, Math.min(Math.max(8, window.innerWidth - pillWidth - 8), Math.round(rawLeft)));
    const clampedTop = Math.max(8, Math.min(Math.max(8, window.innerHeight - 44), Math.round(r.top + 10)));
    ui.host.style.top = `${clampedTop}px`;
    ui.host.style.left = `${clampedLeft}px`;
    ui.host.style.opacity = '1';
  }

  function showForVideo(video: HTMLVideoElement): void {
    ensureMounted();
    if (!ui.host.isConnected) return;
    currentVideo = video;
    updateUi();
    positionOver(video);
    if (hideTimer !== null) clearTimeout(hideTimer);
    if (!activeForThisTab) {
      hideTimer = window.setTimeout(() => {
        if (!activeForThisTab) ui.host.style.opacity = '0';
      }, 3200);
    }
  }

  ui.btn.addEventListener('click', (e) => {
    e.stopPropagation();
    void chrome.runtime
      .sendMessage({ type: 'PAGE_TOGGLE_CAPTURE' })
      .then((resp: { ok?: boolean; active?: boolean; error?: string } | undefined) => {
        if (resp?.ok) {
          activeForThisTab = Boolean(resp.active);
          if (!activeForThisTab) bypassActive = false;
          updateUi();
          if (currentVideo) positionOver(currentVideo);
        } else {
          ui.hint.textContent =
            lang === 'ar'
              ? 'لتفعيل الالتقاط الأول على هذا التبويب اضغط Alt+Shift+C أو أيقونة الإضافة.'
              : 'Press Alt+Shift+C or click the extension icon to start capture on this tab.';
          ui.hint.classList.add('show');
          window.setTimeout(() => ui.hint.classList.remove('show'), 4000);
        }
      })
      .catch(() => {});
  });

  ui.bypassBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    void chrome.runtime
      .sendMessage({ type: 'PAGE_TOGGLE_BYPASS' })
      .then((resp: { ok?: boolean; bypass?: boolean } | undefined) => {
        if (resp?.ok) {
          bypassActive = Boolean(resp.bypass);
          updateUi();
        }
      })
      .catch(() => {});
  });

  ui.presetBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    void chrome.runtime
      .sendMessage({ type: 'PAGE_CYCLE_PRESET' })
      .then((resp: { ok?: boolean; preset?: string } | undefined) => {
        if (resp?.ok && typeof resp.preset === 'string') {
          activePreset = resp.preset;
          updateUi();
          if (currentVideo) positionOver(currentVideo);
        }
      })
      .catch(() => {});
  });

  ui.prepBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const src = currentVideo?.currentSrc;
    if (!src) return;
    void chrome.runtime.sendMessage({ type: 'OPEN_PREPARE_URL', url: src }).catch(() => {});
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'PAGE_STATE_UPDATE') {
      activeForThisTab = Boolean(msg.activeForTab);
      bypassActive = Boolean(msg.bypass);
      if (typeof msg.activePreset === 'string') {
        activePreset = msg.activePreset;
      }
      if (msg.language === 'ar' || msg.language === 'en') {
        lang = msg.language;
      }
      updateUi();
      if (currentVideo) {
        if (activeForThisTab) {
          ensureMounted();
          positionOver(currentVideo);
        } else if (ui.host.style.opacity === '1') {
          positionOver(currentVideo);
        }
      }
    }
  });

  function repositionIfVisible(): void {
    if (currentVideo && (activeForThisTab || ui.host.style.opacity === '1')) {
      positionOver(currentVideo);
    }
  }

  window.addEventListener('scroll', repositionIfVisible, { capture: true, passive: true });
  window.addEventListener('resize', repositionIfVisible, { passive: true });
  document.addEventListener('fullscreenchange', () => {
    ensureMounted();
    repositionIfVisible();
  });

  function syncInitialState(): void {
    void chrome.runtime
      .sendMessage({ type: 'PAGE_GET_STATE' })
      .then((resp: { ok?: boolean; activeForTab?: boolean; bypass?: boolean; activePreset?: string; language?: 'ar' | 'en' } | undefined) => {
        if (!resp?.ok) return;
        activeForThisTab = Boolean(resp.activeForTab);
        bypassActive = Boolean(resp.bypass);
        if (typeof resp.activePreset === 'string') {
          activePreset = resp.activePreset;
        }
        if (resp.language === 'ar' || resp.language === 'en') {
          lang = resp.language;
        }
        updateUi();
        if (currentVideo && activeForThisTab) {
          ensureMounted();
          positionOver(currentVideo);
        }
      })
      .catch(() => {});
  }

  function bindVideo(v: HTMLVideoElement): void {
    if (v.dataset.csBound) return;
    v.dataset.csBound = '1';
    v.addEventListener('mouseenter', () => showForVideo(v));
    v.addEventListener('play', () => showForVideo(v));
    v.addEventListener('pause', () => showForVideo(v));
  }

  function scan(): void {
    document.querySelectorAll('video').forEach((v) => bindVideo(v));
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scan, { once: true });
  } else {
    scan();
  }
  syncInitialState();
  const obs = new MutationObserver(scan);
  obs.observe(document.documentElement, { childList: true, subtree: true });
})();
