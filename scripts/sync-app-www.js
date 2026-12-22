'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'app');
const TARGETS = [
  path.join(ROOT, 'desktop-app', 'www'),
  path.join(ROOT, 'mobile-app', 'www'),
];

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

function makePathsRelative(dir) {
  const indexPath = path.join(dir, 'index.html');
  if (fs.existsSync(indexPath)) {
    let html = fs.readFileSync(indexPath, 'utf8');
    // Convert root-relative local asset paths to relative ./ paths for file:// and capacitor://
    html = html
      .replace(/href="\/(styles\.css|manifest\.json|icon-192\.png|icon-512\.png)/g, 'href="./$1')
      .replace(/src="\/(standalone-bridge\.js|app\.js|icon-192\.png|icon-512\.png)/g, 'src="./$1');
    fs.writeFileSync(indexPath, html, 'utf8');
  }

  // Disable service worker registration inside standalone local bundles
  const appPath = path.join(dir, 'app.js');
  if (fs.existsSync(appPath)) {
    let js = fs.readFileSync(appPath, 'utf8');
    js = js
      .replace(/\/audio\//g, './audio/')
      .replace(/navigator\.serviceWorker\.register\([^)]+\)/g, 'Promise.resolve(null)');
    fs.writeFileSync(appPath, js, 'utf8');
  }
}

for (const target of TARGETS) {
  fs.rmSync(target, { recursive: true, force: true });
  copyDir(SRC, target);
  makePathsRelative(target);
  console.log(`[SYNC] Built standalone local bundle (ZERO card images): ${path.relative(ROOT, target)}`);
}
