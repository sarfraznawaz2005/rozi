// Draws the Rozi logo (same SVG as components/layout/logo.tsx) to PNG files.
// Run: npx electron scripts/make-icons.cjs
// Writes resources/icon.png (256, window + taskbar), resources/tray.png (32), build/icon.png (256, exe + installer).
const { app, BrowserWindow, nativeImage } = require('electron');
const { writeFileSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');

const svg = (size) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 32 32">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="oklch(0.66 0.16 160)"/><stop offset="1" stop-color="oklch(0.52 0.15 175)"/></linearGradient></defs>
<rect width="32" height="32" rx="8" fill="url(#g)"/>
<circle cx="14" cy="17" r="7" fill="none" stroke="#fff" stroke-width="2.2"/>
<path d="M12.2 14.2h3.1a1.6 1.6 0 0 1 0 3.2h-3.1v-3.2zm0 3.2l3.6 3" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
<path d="M21 11.5l3-3.2 2.5 2.4" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" opacity=".9"/>
</svg>`;

async function render(size) {
  const win = new BrowserWindow({ width: size, height: size, show: false, frame: false, transparent: true, useContentSize: true, webPreferences: { offscreen: true, javascript: false } });
  const html = `<html><body style="margin:0;background:transparent">${svg(size)}</body></html>`;
  await win.loadURL(`data:text/html;base64,${Buffer.from(html).toString('base64')}`);
  await new Promise((r) => setTimeout(r, 300));
  const img = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size });
  win.destroy();
  return img.resize({ width: size, height: size, quality: 'best' }).toPNG();
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const root = join(__dirname, '..');
  mkdirSync(join(root, 'resources'), { recursive: true });
  mkdirSync(join(root, 'build'), { recursive: true });
  const big = await render(256);
  writeFileSync(join(root, 'resources', 'icon.png'), big);
  writeFileSync(join(root, 'build', 'icon.png'), big);
  writeFileSync(join(root, 'resources', 'tray.png'), nativeImage.createFromBuffer(big).resize({ width: 32, height: 32, quality: 'best' }).toPNG());
  console.log('icons written');
  app.quit();
});
