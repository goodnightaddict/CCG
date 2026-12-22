/**
 * CCG v2 Standalone Bridge (Project Ignis-style Lazy Card Art Cache + Standalone Discord OAuth2)
 *
 * - Runs as a no-op when served from the website itself (same-origin http/https).
 * - When running inside the standalone Desktop (.exe / Electron) or Mobile (.apk / Capacitor):
 *   1. Routes /api/* requests to the configured CCG server URL (default: http://ccg.freesrv.com).
 *   2. Attaches Authorization: Bearer <token> from localStorage on every API request.
 *   3. Handles Discord login via system browser + polling (/api/auth/app/start -> /api/auth/app/poll)
 *      so cookies are not needed across origins and login works on both .exe and .apk.
 *   4. Keeps all UI & audio assets bundled 100% locally inside the app (NO card images bundled).
 *   5. Lazily downloads card images only when displayed or searched and keeps them saved permanently:
 *      - Desktop (.exe): ccg-pic:// protocol backed by %APPDATA%/CCG-v2/pics/
 *      - Mobile (.apk): persistent Cache API (ccg-card-art-v1) on device storage.
 */
(function () {
  'use strict';

  const DEFAULT_SERVER_URL = 'http://ccg.freesrv.com';
  const CACHE_NAME = 'ccg-card-art-v1';
  const TOKEN_KEY = 'ccg_auth_token';

  const proto = String(location.protocol || '');
  const isElectron = Boolean(window.ccgDesktop && window.ccgDesktop.isElectron);
  const isCapacitor = Boolean(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
  const isFileOrigin = proto === 'file:' || proto === 'capacitor:' || proto === 'ionic:' || proto === 'app:';
  const isStandalone = isElectron || isCapacitor || isFileOrigin;

  if (!isStandalone) {
    window.CCG_STANDALONE = { isStandalone: false, getServerUrl: () => '' };
    return;
  }

  function getServerUrl() {
    const saved = (localStorage.getItem('ccg_server_url') || '').trim();
    return (saved || DEFAULT_SERVER_URL).replace(/\/+$/, '');
  }

  function setServerUrl(url) {
    const clean = String(url || '').trim().replace(/\/+$/, '');
    if (clean) localStorage.setItem('ccg_server_url', clean);
    else localStorage.removeItem('ccg_server_url');
    if (isElectron && window.ccgDesktop.setServerUrl) {
      window.ccgDesktop.setServerUrl(getServerUrl());
    }
    return getServerUrl();
  }

  function getAuthToken() {
    return (localStorage.getItem(TOKEN_KEY) || '').trim();
  }

  function setAuthToken(token) {
    const t = String(token || '').trim();
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  }

  if (isElectron && window.ccgDesktop.setServerUrl) {
    window.ccgDesktop.setServerUrl(getServerUrl());
  }

  // 1. Intercept fetch() so relative /api/* requests target the remote CCG server with Bearer token
  const origFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    try {
      const urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : '');
      if (urlStr.startsWith('/api/')) {
        if (urlStr === '/api/auth/logout') {
          setAuthToken('');
        }
        const nextInit = { ...(init || {}) };
        const headers = new Headers(nextInit.headers || {});
        const token = getAuthToken();
        if (token && !headers.has('Authorization')) {
          headers.set('Authorization', 'Bearer ' + token);
        }
        nextInit.headers = headers;
        return origFetch(getServerUrl() + urlStr, nextInit);
      }
      if (typeof input === 'string' && input.startsWith('/audio/')) {
        return origFetch('.' + input, init);
      }
    } catch {}
    return origFetch(input, init);
  };

  // 2. Patch Audio constructor for bundled local audio
  const OrigAudio = window.Audio;
  if (typeof OrigAudio === 'function') {
    window.Audio = function (src) {
      if (typeof src === 'string' && src.startsWith('/audio/')) {
        src = '.' + src;
      }
      return new OrigAudio(src);
    };
    window.Audio.prototype = OrigAudio.prototype;
  }

  // 3. Standalone Discord OAuth2 (System Browser + Polling)
  let _loginPollTimer = null;

  function showLoginOverlay(message, allowCancel = true) {
    let el = document.getElementById('ccgStandaloneLoginOverlay');
    if (!el) {
      el = document.createElement('div');
      el.id = 'ccgStandaloneLoginOverlay';
      el.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(9,9,11,0.88);display:flex;align-items:center;justify-content:center;padding:20px;direction:rtl;font-family:system-ui,sans-serif;';
      el.innerHTML = `
        <div style="max-width:420px;width:100%;background:#18181b;border:1px solid #f97316;border-radius:12px;padding:24px;text-align:center;color:#f4f4f5">
          <h3 style="margin:0 0 10px;color:#fb923c;font-size:18px">تسجيل الدخول عبر ديسكورد</h3>
          <p id="ccgLoginOverlayMsg" style="margin:0 0 16px;color:#d4d4d8;font-size:14px;line-height:1.6"></p>
          <button id="ccgLoginOverlayCancel" type="button" style="background:#27272a;color:#f4f4f5;border:1px solid #3f3f46;border-radius:8px;padding:8px 18px;cursor:pointer;font-size:13px">إلغاء</button>
        </div>
      `;
      document.body.appendChild(el);
      el.querySelector('#ccgLoginOverlayCancel').addEventListener('click', () => {
        if (_loginPollTimer) {
          clearInterval(_loginPollTimer);
          _loginPollTimer = null;
        }
        el.remove();
      });
    }
    const msgEl = el.querySelector('#ccgLoginOverlayMsg');
    if (msgEl) msgEl.textContent = message;
    const btn = el.querySelector('#ccgLoginOverlayCancel');
    if (btn) btn.style.display = allowCancel ? 'inline-block' : 'none';
  }

  function hideLoginOverlay() {
    if (_loginPollTimer) {
      clearInterval(_loginPollTimer);
      _loginPollTimer = null;
    }
    const el = document.getElementById('ccgStandaloneLoginOverlay');
    if (el) el.remove();
  }

  function openExternalUrl(url) {
    if (isElectron && window.ccgDesktop.openExternal) {
      return window.ccgDesktop.openExternal(url);
    }
    try {
      const w = window.open(url, '_system');
      if (!w) window.open(url, '_blank');
    } catch {
      location.href = url;
    }
  }

  async function startStandaloneDiscordLogin() {
    if (_loginPollTimer) {
      clearInterval(_loginPollTimer);
      _loginPollTimer = null;
    }
    showLoginOverlay('جاري تجهيز رابط تسجيل الدخول...', true);
    try {
      const res = await origFetch(getServerUrl() + '/api/auth/app/start');
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok || !data.loginCode || !data.loginUrl) {
        showLoginOverlay(data.error || 'تعذر بدء تسجيل الدخول. تأكد من تشغيل الخادم واتصالك بالإنترنت.', true);
        return;
      }

      openExternalUrl(data.loginUrl);
      showLoginOverlay('تم فتح المتصفح لإكمال تسجيل الدخول بديسكورد. بمجرد التأكيد سيعمل التطبيق تلقائياً...', true);

      const startedAt = Date.now();
      _loginPollTimer = setInterval(async () => {
        if (Date.now() - startedAt > 5 * 60 * 1000) {
          showLoginOverlay('انتهت مهلة تسجيل الدخول. حاول مرة أخرى.', true);
          clearInterval(_loginPollTimer);
          _loginPollTimer = null;
          return;
        }
        try {
          const pr = await origFetch(getServerUrl() + '/api/auth/app/poll?code=' + encodeURIComponent(data.loginCode));
          const pd = await pr.json().catch(() => ({}));
          if (pd.status === 'ready' && pd.token) {
            setAuthToken(pd.token);
            hideLoginOverlay();
            location.reload();
          } else if (pd.status === 'expired') {
            showLoginOverlay('انتهت صلاحية جلسة تسجيل الدخول. حاول مرة أخرى.', true);
            clearInterval(_loginPollTimer);
            _loginPollTimer = null;
          }
        } catch {}
      }, 2000);
    } catch {
      showLoginOverlay('تعذر الاتصال بالخادم (' + getServerUrl() + '). تأكد أن السيرفر يعمل.', true);
    }
  }

  // Capture-phase click interceptor for all Discord login links
  document.addEventListener('click', (ev) => {
    const a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (href.includes('/api/auth/discord')) {
      ev.preventDefault();
      ev.stopPropagation();
      startStandaloneDiscordLogin();
    }
  }, true);

  // 4. Project Ignis-style Lazy Card Art Loader (Downloads once, stays permanently)
  const blobUrlMemo = new Map();

  async function resolveMobileCachedCard(apiPath) {
    if (blobUrlMemo.has(apiPath)) return blobUrlMemo.get(apiPath);
    const fullUrl = getServerUrl() + apiPath;
    if (!('caches' in window)) return fullUrl;
    try {
      const cache = await caches.open(CACHE_NAME);
      let resp = await cache.match(apiPath);
      if (!resp) {
        const net = await origFetch(fullUrl, { mode: 'cors' });
        if (net && net.ok) {
          await cache.put(apiPath, net.clone());
          resp = net;
        } else {
          return fullUrl;
        }
      }
      const blob = await resp.blob();
      const objUrl = URL.createObjectURL(blob);
      blobUrlMemo.set(apiPath, objUrl);
      return objUrl;
    } catch {
      return fullUrl;
    }
  }

  function rewriteImgElement(img) {
    if (!img || img.dataset.ccgRewritten === '1') return;
    const rawSrc = img.getAttribute('src') || '';
    if (!rawSrc.startsWith('/api/card-image')) return;

    img.dataset.ccgRewritten = '1';

    if (isElectron) {
      const qIdx = rawSrc.indexOf('?');
      const query = qIdx >= 0 ? rawSrc.slice(qIdx) : '';
      img.src = 'ccg-pic://card' + query;
      return;
    }

    img.removeAttribute('src');
    resolveMobileCachedCard(rawSrc).then((url) => {
      if (url) img.src = url;
    });
  }

  function scanImages(root) {
    if (!root || !root.querySelectorAll) return;
    const imgs = root.querySelectorAll('img[src^="/api/card-image"]');
    for (let i = 0; i < imgs.length; i++) rewriteImgElement(imgs[i]);
  }

  function startObserver() {
    scanImages(document);
    const mo = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'attributes' && m.attributeName === 'src' && m.target?.tagName === 'IMG') {
          if ((m.target.getAttribute('src') || '').startsWith('/api/card-image')) {
            m.target.dataset.ccgRewritten = '';
            rewriteImgElement(m.target);
          }
        } else if (m.addedNodes) {
          for (const node of m.addedNodes) {
            if (node.nodeType !== 1) continue;
            if (node.tagName === 'IMG') rewriteImgElement(node);
            else scanImages(node);
          }
        }
      }
    });
    mo.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src'],
    });
  }

  async function getCacheStats() {
    if (isElectron && window.ccgDesktop.getPicStats) {
      return await window.ccgDesktop.getPicStats();
    }
    if ('caches' in window) {
      const cache = await caches.open(CACHE_NAME);
      const keys = await cache.keys();
      return { count: keys.length, location: 'ذاكرة التطبيق المحلية' };
    }
    return { count: 0, location: 'غير مدعوم' };
  }

  async function clearCardCache() {
    blobUrlMemo.forEach((u) => { try { URL.revokeObjectURL(u); } catch {} });
    blobUrlMemo.clear();
    if (isElectron && window.ccgDesktop.clearPicCache) {
      return await window.ccgDesktop.clearPicCache();
    }
    if ('caches' in window) {
      await caches.delete(CACHE_NAME);
      return { ok: true };
    }
    return { ok: false };
  }

  window.CCG_STANDALONE = {
    isStandalone: true,
    isElectron,
    isCapacitor,
    getServerUrl,
    setServerUrl,
    getAuthToken,
    setAuthToken,
    startStandaloneDiscordLogin,
    getCacheStats,
    clearCardCache,
    openPicsFolder: () => (isElectron && window.ccgDesktop.openPicsFolder ? window.ccgDesktop.openPicsFolder() : null),
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObserver);
  } else {
    startObserver();
  }
})();
