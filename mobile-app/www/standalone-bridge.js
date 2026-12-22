/**
 * CCG v2 Standalone Bridge (Project Ignis-style Lazy Card Art Cache)
 *
 * - Runs as a no-op when served from the website itself (same-origin http/https).
 * - When running inside the standalone Desktop (.exe / Electron) or Mobile (.apk / Capacitor):
 *   1. Routes /api/* requests to the configured CCG server URL (default: http://ccg.freesrv.com).
 *   2. Keeps all UI & audio assets bundled 100% locally inside the app (NO card images bundled).
 *   3. Lazily downloads card images only when displayed or searched:
 *      - Desktop (.exe): uses ccg-pic:// protocol backed by %APPDATA%/CCG-v2/pics/
 *      - Mobile (.apk): uses persistent Cache API (ccg-card-art-v1) on device storage.
 */
(function () {
  'use strict';

  const DEFAULT_SERVER_URL = 'http://ccg.freesrv.com';
  const CACHE_NAME = 'ccg-card-art-v1';

  const proto = String(location.protocol || '');
  const isElectron = Boolean(window.ccgDesktop && window.ccgDesktop.isElectron);
  const isCapacitor = Boolean(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
  const isFileOrigin = proto === 'file:' || proto === 'capacitor:' || proto === 'ionic:' || proto === 'app:';
  const isStandalone = isElectron || isCapacitor || isFileOrigin;

  if (!isStandalone) {
    // Website mode: expose minimal noop helpers
    window.CCG_STANDALONE = { isStandalone: false, getServerUrl: () => '' };
    return;
  }

  function getServerUrl() {
    const saved = (localStorage.getItem('ccg_server_url') || '').trim();
    const raw = saved || DEFAULT_SERVER_URL;
    return raw.replace(/\/+$/, '');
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

  if (isElectron && window.ccgDesktop.setServerUrl) {
    window.ccgDesktop.setServerUrl(getServerUrl());
  }

  // 1. Intercept fetch() so relative /api/* requests target the remote CCG server
  const origFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    try {
      if (typeof input === 'string') {
        if (input.startsWith('/api/')) {
          return origFetch(getServerUrl() + input, init);
        }
        if (input.startsWith('/audio/')) {
          return origFetch('.' + input, init);
        }
      } else if (input && typeof input.url === 'string' && input.url.startsWith('/api/')) {
        return origFetch(new Request(getServerUrl() + input.url, input), init);
      }
    } catch {}
    return origFetch(input, init);
  };

  // 2. Patch HTMLMediaElement src setter / Audio constructor for bundled local audio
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

  // 3. Project Ignis-style Lazy Card Art Loader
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
      // Custom protocol handled by Electron main.js with local disk pics/ folder
      const qIdx = rawSrc.indexOf('?');
      const query = qIdx >= 0 ? rawSrc.slice(qIdx) : '';
      img.src = 'ccg-pic://card' + query;
      return;
    }

    // Mobile (.apk / Capacitor): lazy-download and cache permanently in Cache Storage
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
