'use strict';

const { app, BrowserWindow, ipcMain, protocol, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');

let mainWindow = null;
let serverBaseUrl = 'http://ccg.freesrv.com';

// Project Ignis-style local card art folder: %APPDATA%/CCG-v2/pics/
function getPicsDir() {
  const dir = path.join(app.getPath('userData'), 'pics');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sanitizeFileKey(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function downloadToFile(urlStr, destPath) {
  return new Promise((resolve, reject) => {
    const client = urlStr.startsWith('https://') ? https : http;
    const req = client.get(urlStr, { timeout: 15000 }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return downloadToFile(res.headers.location, destPath).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const tmpPath = destPath + '.tmp';
      const out = fs.createWriteStream(tmpPath);
      res.pipe(out);
      out.on('finish', () => {
        out.close(() => {
          try {
            fs.renameSync(tmpPath, destPath);
            resolve(destPath);
          } catch (e) {
            reject(e);
          }
        });
      });
      out.on('error', (err) => {
        try { fs.unlinkSync(tmpPath); } catch {}
        reject(err);
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
  });
}

// Register privileged custom protocol for local cached card images
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'ccg-pic',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

function setupPicProtocol() {
  const picsDir = getPicsDir();
  protocol.handle('ccg-pic', async (request) => {
    try {
      const u = new URL(request.url);
      const id = u.searchParams.get('id') || '';
      const atk = u.searchParams.get('atk') || '';
      const hp = u.searchParams.get('hp') || '';
      if (!id) return new Response('Missing id', { status: 400 });

      const key = sanitizeFileKey(`${id}${atk ? `_a${atk}` : ''}${hp ? `_h${hp}` : ''}`);
      const localPath = path.join(picsDir, `${key}.png`);

      if (!fs.existsSync(localPath)) {
        const remoteQuery = `?id=${encodeURIComponent(id)}${atk ? `&atk=${encodeURIComponent(atk)}` : ''}${hp ? `&hp=${encodeURIComponent(hp)}` : ''}`;
        const remoteUrl = `${serverBaseUrl.replace(/\/+$/, '')}/api/card-image${remoteQuery}`;
        await downloadToFile(remoteUrl, localPath);
      }

      const buf = fs.readFileSync(localPath);
      return new Response(buf, {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=31536000, immutable',
        },
      });
    } catch (err) {
      return new Response(String(err.message || err), { status: 404 });
    }
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#09090b',
    title: 'CCG v2',
    icon: path.join(__dirname, 'www', 'icon-512.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false, // Allows local bundled UI to call remote CCG API & audio smoothly
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'www', 'index.html'));

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

ipcMain.on('ccg:set-server-url', (_e, url) => {
  if (typeof url === 'string' && url.trim()) {
    serverBaseUrl = url.trim().replace(/\/+$/, '');
  }
});

ipcMain.handle('ccg:get-pic-stats', () => {
  const picsDir = getPicsDir();
  const files = fs.readdirSync(picsDir).filter((f) => f.endsWith('.png') || f.endsWith('.jpg'));
  let totalBytes = 0;
  for (const f of files) {
    try { totalBytes += fs.statSync(path.join(picsDir, f)).size; } catch {}
  }
  return {
    count: files.length,
    mb: Number((totalBytes / (1024 * 1024)).toFixed(2)),
    location: picsDir,
  };
});

ipcMain.handle('ccg:clear-pic-cache', () => {
  const picsDir = getPicsDir();
  let removed = 0;
  for (const f of fs.readdirSync(picsDir)) {
    try {
      fs.unlinkSync(path.join(picsDir, f));
      removed++;
    } catch {}
  }
  return { ok: true, removed };
});

ipcMain.handle('ccg:open-external', (_e, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) return shell.openExternal(url);
  return false;
});


function getAuthFilePath() {
  return path.join(app.getPath('userData'), 'auth.json');
}

ipcMain.on('ccg:get-auth-token', (e) => {
  try {
    const fp = getAuthFilePath();
    if (fs.existsSync(fp)) {
      const data = JSON.parse(fs.readFileSync(fp, 'utf8'));
      e.returnValue = typeof data.token === 'string' ? data.token : '';
      return;
    }
  } catch {}
  e.returnValue = '';
});

ipcMain.on('ccg:set-auth-token', (_e, token) => {
  try {
    const fp = getAuthFilePath();
    const t = typeof token === 'string' ? token.trim() : '';
    if (t) fs.writeFileSync(fp, JSON.stringify({ token: t }), 'utf8');
    else if (fs.existsSync(fp)) fs.unlinkSync(fp);
  } catch {}
});

ipcMain.handle('ccg:open-pics-folder', () => {
  return shell.openPath(getPicsDir());
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    setupPicProtocol();
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
