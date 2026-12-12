(() => {
  const HOST_ATTR = 'data-clearspeech-host';
  let activeForThisTab = false;

  function createPill(): {
    host: HTMLDivElement;
    btn: HTMLButtonElement;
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
      button{border:1px solid rgba(242,237,228,0.16);background:rgba(20,19,17,0.92);color:#f2ede4;border-radius:8px;padding:6px 10px;font-size:12px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:6px;box-shadow:0 4px 14px rgba(0,0,0,0.45)}
      button:hover{border-color:#e2a03f}
      button.on{background:#e2a03f;color:#1a1308;border-color:#e2a03f}
      .prep{padding:6px 8px;color:#e2a03f}
      .hint{margin-top:4px;background:rgba(20,19,17,0.95);color:#f2ede4;border:1px solid rgba(226,160,63,0.45);border-radius:6px;padding:4px 8px;font-size:11px;display:none;max-width:260px}
      .hint.show{display:block}
    `;
    const wrap = document.createElement('div');
    wrap.className = 'wrap';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'كلام واضح';

    const prepBtn = document.createElement('button');
    prepBtn.type = 'button';
    prepBtn.className = 'prep';
    prepBtn.textContent = '0 ms';
    prepBtn.title = 'تحضير بدون تأخير (0 ms)';
    prepBtn.style.display = 'none';

    const hint = document.createElement('div');
    hint.className = 'hint';

    wrap.appendChild(btn);
    wrap.appendChild(prepBtn);
    shadow.appendChild(style);
    shadow.appendChild(wrap);
    shadow.appendChild(hint);
    return { host, btn, prepBtn, hint };
  }

  let currentVideo: HTMLVideoElement | null = null;
  let hideTimer: number | null = null;
  const ui = createPill();

  function updateUi(): void {
    ui.btn.classList.toggle('on', activeForThisTab);
    ui.btn.textContent = activeForThisTab ? 'إيقاف كلام واضح' : 'عزل الموسيقى';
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
    ui.host.style.top = `${Math.max(8, Math.round(r.top + 10))}px`;
    ui.host.style.left = `${Math.max(8, Math.round(r.right - 160))}px`;
    ui.host.style.opacity = '1';
  }

  function showForVideo(video: HTMLVideoElement): void {
    if (!document.body) return;
    if (!ui.host.isConnected) {
      document.body.appendChild(ui.host);
    }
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
          updateUi();
        } else {
          ui.hint.textContent =
            'لتفعيل الالتقاط الأول على هذا التبويب اضغط Alt+Shift+C أو أيقونة الإضافة.';
          ui.hint.classList.add('show');
          window.setTimeout(() => ui.hint.classList.remove('show'), 4000);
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
    if (msg?.type === 'STATE_UPDATE' && msg.state) {
      activeForThisTab = Boolean(msg.state.active);
      updateUi();
      if (currentVideo && activeForThisTab) {
        positionOver(currentVideo);
      }
    }
  });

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
  const obs = new MutationObserver(scan);
  obs.observe(document.documentElement, { childList: true, subtree: true });
})();
