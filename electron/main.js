'use strict';

// Desktop app entry point. Starts the local backend on 127.0.0.1 and shows the UI in a window.

const { app, BrowserWindow, dialog, session } = require('electron');
const { startEmbedded } = require('../src/embedded');

process.umask(0o077);

let backend = null;
let win = null;
let quitting = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(start).catch((err) => {
    dialog.showErrorBox('automation-project could not start', String((err && err.stack) || err));
    app.quit();
  });
  app.on('activate', () => {
    if (backend && BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

async function start() {
  const dataDir = process.env.DATA_DIR || app.getPath('userData');
  backend = await startEmbedded({ dataDir });
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => callback(false));
  createWindow();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 620,
    backgroundColor: '#0b0d14',
    autoHideMenuBar: true,
    show: false,
    title: 'automation-project',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!backend || !url.startsWith(backend.url)) event.preventDefault();
  });
  win.loadURL(`${backend.url}/`);
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', (event) => {
  if (quitting || !backend) return;
  event.preventDefault();
  quitting = true;
  backend.stop().catch(() => {}).finally(() => app.exit(0));
});
