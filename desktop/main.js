const { app, BrowserWindow, ipcMain, dialog, shell, session } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');

// -----------------------------------------------------------------------------
// 1. Single Instance Lock
// -----------------------------------------------------------------------------
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  console.log('[ShopFlow Desktop] Another instance is already running. Exiting...');
  app.quit();
  process.exit(0);
}

// Global state
let mainWindow = null;
let backendProcess = null;
let activeBackendPort = 5000;
let isQuitting = false;

// Determine environment
const isDev = !app.isPackaged || process.env.NODE_ENV === 'development';

// Define paths
const credentialsDir = path.join(app.getPath('userData'), 'credentials');
const userCredentialsPath = path.join(credentialsDir, 'serviceAccountKey.json');
const devCredentialsPath = path.join(__dirname, '..', 'server', 'serviceAccountKey.json');

// -----------------------------------------------------------------------------
// 2. Port Finding Utility
// -----------------------------------------------------------------------------
function isPortAvailable(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        resolve(false);
      } else {
        resolve(false);
      }
    });
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, '127.0.0.1');
  });
}

async function findAvailablePort(startPort = 5000, maxTries = 50) {
  for (let port = startPort; port < startPort + maxTries; port++) {
    const available = await isPortAvailable(port);
    if (available) return port;
  }
  throw new Error(`Could not find an available port in range ${startPort}-${startPort + maxTries}`);
}

// -----------------------------------------------------------------------------
// 3. Firebase Credentials Management
// -----------------------------------------------------------------------------
function getActiveCredentialsPath() {
  // 1. User application data directory (production & persistent configured path)
  if (fs.existsSync(userCredentialsPath)) {
    return userCredentialsPath;
  }
  // 2. Development project directory (for local developer convenience)
  if (isDev && fs.existsSync(devCredentialsPath)) {
    return devCredentialsPath;
  }
  // 3. Explicit environment variable if passed
  if (process.env.FIREBASE_SERVICE_ACCOUNT_PATH && fs.existsSync(process.env.FIREBASE_SERVICE_ACCOUNT_PATH)) {
    return process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
  }
  return null;
}

function validateAndSaveCredentials(rawJson) {
  let parsed;
  try {
    parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  } catch (e) {
    return { success: false, error: 'Invalid JSON format: ' + e.message };
  }

  if (!parsed.project_id || !parsed.private_key || !parsed.client_email) {
    return {
      success: false,
      error: 'Missing required service account fields (project_id, private_key, client_email).',
    };
  }

  try {
    if (!fs.existsSync(credentialsDir)) {
      fs.mkdirSync(credentialsDir, { recursive: true, mode: 0o700 });
    }
    fs.writeFileSync(userCredentialsPath, JSON.stringify(parsed, null, 2), { mode: 0o600 });
    console.log('[ShopFlow Desktop] Credentials successfully saved to:', userCredentialsPath);
    return { success: true, path: userCredentialsPath };
  } catch (err) {
    return { success: false, error: 'Failed to write credentials file: ' + err.message };
  }
}

// -----------------------------------------------------------------------------
// 4. Backend Process Management
// -----------------------------------------------------------------------------
function sendStatus(message) {
  console.log(`[ShopFlow Desktop] Status: ${message}`);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop:status-update', { message });
  }
}

function getBackendExecutableAndArgs() {
  const serverDir = app.isPackaged
    ? path.join(process.resourcesPath, 'server')
    : path.join(__dirname, '..', 'server');

  const serverScript = path.join(serverDir, 'server.js');

  if (app.isPackaged) {
    // In packaged app: run using Electron's built-in Node runtime via ELECTRON_RUN_AS_NODE
    return {
      command: process.execPath,
      args: [serverScript],
      cwd: serverDir,
      envExtra: { ELECTRON_RUN_AS_NODE: '1' },
    };
  } else {
    // In dev: run using standard node command
    return {
      command: process.platform === 'win32' ? 'node.exe' : 'node',
      args: [serverScript],
      cwd: serverDir,
      envExtra: {},
    };
  }
}

function startBackend(port, credentialsPath) {
  return new Promise((resolve, reject) => {
    stopBackend(); // Ensure no previous instance is running

    const { command, args, cwd, envExtra } = getBackendExecutableAndArgs();

    // Verify server script exists
    if (!fs.existsSync(args[0])) {
      return reject(new Error(`Server script not found at: ${args[0]}`));
    }

    const env = {
      ...process.env,
      ...envExtra,
      PORT: String(port),
      NODE_ENV: app.isPackaged ? 'production' : 'development',
      CORS_ORIGIN: `http://localhost:5173,http://localhost:${port},http://127.0.0.1:${port},null,file://`,
      FIREBASE_SERVICE_ACCOUNT_PATH: credentialsPath || '',
    };

    console.log(`[ShopFlow Desktop] Launching local Express backend on port ${port}...`);
    console.log(`[ShopFlow Desktop] Working directory: ${cwd}`);

    try {
      backendProcess = spawn(command, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let startupLogs = '';

      backendProcess.stdout.on('data', (data) => {
        const text = data.toString();
        startupLogs += text;
        console.log(`[Backend stdout] ${text.trim()}`);
      });

      backendProcess.stderr.on('data', (data) => {
        const text = data.toString();
        startupLogs += text;
        console.error(`[Backend stderr] ${text.trim()}`);
      });

      backendProcess.on('error', (err) => {
        console.error('[ShopFlow Desktop] Failed to start backend process:', err);
        reject(new Error(`Failed to spawn backend process: ${err.message}`));
      });

      backendProcess.on('exit', (code, signal) => {
        console.log(`[ShopFlow Desktop] Backend process exited with code ${code}, signal ${signal}`);
        if (!isQuitting) {
          // If backend exited unexpectedly during startup
          const errorMsg = startupLogs.trim() || `Process exited with code ${code}`;
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.loadFile(path.join(__dirname, 'views', 'startup-error.html'), {
              query: { error: encodeURIComponent(errorMsg) },
            });
          }
        }
      });

      resolve(backendProcess);
    } catch (err) {
      reject(err);
    }
  });
}

function stopBackend() {
  if (backendProcess) {
    console.log('[ShopFlow Desktop] Stopping local backend process...');
    try {
      if (process.platform === 'win32' && backendProcess.pid) {
        // Force kill process tree on Windows to ensure child processes are terminated
        spawn('taskkill', ['/pid', String(backendProcess.pid), '/T', '/F'], { windowsHide: true });
      } else {
        backendProcess.kill('SIGTERM');
      }
    } catch (e) {
      console.warn('[ShopFlow Desktop] Error killing backend process:', e.message);
    }
    backendProcess = null;
  }
}

function checkBackendHealth(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: 1500 }, (res) => {
      if (res.statusCode === 200) {
        resolve(true);
      } else {
        resolve(false);
      }
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForBackendHealth(port, maxAttempts = 60, intervalMs = 500) {
  for (let i = 1; i <= maxAttempts; i++) {
    sendStatus(`Initializing local services (attempt ${i}/${maxAttempts})...`);
    const healthy = await checkBackendHealth(port);
    if (healthy) {
      return true;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

// -----------------------------------------------------------------------------
// 5. Main Application Window & Bootstrapping
// -----------------------------------------------------------------------------
async function createWindow() {
  mainWindow = new BrowserWindow({
    title: 'ShopFlow',
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#0f172a',
    show: false, // Show once ready
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [`--api-url=http://localhost:${activeBackendPort}/api`],
      sandbox: false,
    },
  });

  // Handle media permissions (e.g. camera for POS barcode scanning)
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    if (permission === 'media') {
      return callback(true);
    }
    callback(false);
  });

  // Intercept new window requests (e.g. WhatsApp Click to Chat wa.me links, external URLs)
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://wa.me') || url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'deny' };
  });

  // Prevent navigation outside local application
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const isAppDev = url.startsWith('http://localhost:5173') || url.startsWith('http://127.0.0.1:5173');
    const isLocalFile = url.startsWith('file://');
    const isLocalBackend = url.startsWith(`http://localhost:${activeBackendPort}`) || url.startsWith(`http://127.0.0.1:${activeBackendPort}`);

    if (!isAppDev && !isLocalFile && !isLocalBackend) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Begin application launch workflow
  await launchAppWorkflow();
}

async function launchAppWorkflow() {
  try {
    // 1. Show loading screen immediately
    mainWindow.loadFile(path.join(__dirname, 'views', 'loading.html'));
    sendStatus('Checking application configuration...');

    // 2. Check if a ShopFlow backend is already running on port 5000
    const alreadyHealthy = await checkBackendHealth(5000);
    if (alreadyHealthy) {
      activeBackendPort = 5000;
      console.log('[ShopFlow Desktop] Found active ShopFlow backend already running on port 5000.');
    } else {
      activeBackendPort = await findAvailablePort(5000);
      console.log(`[ShopFlow Desktop] Selected local port: ${activeBackendPort}`);

      // 3. Check for Firebase Credentials
      const credPath = getActiveCredentialsPath();
      if (!credPath) {
        console.log('[ShopFlow Desktop] No Firebase credentials configured. Opening setup screen...');
        mainWindow.loadFile(path.join(__dirname, 'views', 'setup-credentials.html'));
        return;
      }

      // 4. Start local Express backend
      sendStatus(`Starting local backend service on port ${activeBackendPort}...`);
      await startBackend(activeBackendPort, credPath);

      // 5. Wait for backend health check
      sendStatus('Waiting for database connection and health check...');
      const healthy = await waitForBackendHealth(activeBackendPort, 60, 500);

      if (!healthy) {
        throw new Error(`Backend on port ${activeBackendPort} failed health check after 30 seconds.`);
      }
    }

    sendStatus('Backend ready! Loading ShopFlow application...');

    // 6. Load React Application
    if (isDev) {
      // In development: wait for Vite dev server or load it
      console.log('[ShopFlow Desktop] Loading Vite development server (http://localhost:5173)...');
      mainWindow.loadURL('http://localhost:5173').catch((err) => {
        console.warn('[ShopFlow Desktop] Could not connect to Vite dev server, falling back to dist:', err.message);
        loadProductionDist();
      });
    } else {
      loadProductionDist();
    }
  } catch (err) {
    console.error('[ShopFlow Desktop] Launch workflow error:', err);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadFile(path.join(__dirname, 'views', 'startup-error.html'), {
        query: { error: encodeURIComponent(err.message || String(err)) },
      });
    }
  }
}

function loadProductionDist() {
  const distIndex = app.isPackaged
    ? path.join(process.resourcesPath, 'client', 'dist', 'index.html')
    : path.join(__dirname, '..', 'client', 'dist', 'index.html');

  if (fs.existsSync(distIndex)) {
    console.log(`[ShopFlow Desktop] Loading production bundle: ${distIndex}`);
    mainWindow.loadFile(distIndex);
  } else {
    const fallbackMsg = `Production build not found at ${distIndex}. Run "npm run build" first.`;
    console.error(fallbackMsg);
    mainWindow.loadFile(path.join(__dirname, 'views', 'startup-error.html'), {
      query: { error: encodeURIComponent(fallbackMsg) },
    });
  }
}

// -----------------------------------------------------------------------------
// 6. IPC Communication Handlers
// -----------------------------------------------------------------------------
ipcMain.handle('desktop:get-api-url', () => {
  return `http://localhost:${activeBackendPort}/api`;
});

ipcMain.handle('desktop:get-credential-status', () => {
  const credPath = getActiveCredentialsPath();
  return { hasCredentials: Boolean(credPath), path: credPath };
});

ipcMain.handle('desktop:select-credentials-file', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select Firebase serviceAccountKey.json',
    filters: [{ name: 'JSON Files', extensions: ['json'] }],
    properties: ['openFile'],
  });

  if (result.canceled || result.filePaths.length === 0) {
    return { success: false, canceled: true };
  }

  const selectedPath = result.filePaths[0];
  try {
    const content = fs.readFileSync(selectedPath, 'utf8');
    const saveResult = validateAndSaveCredentials(content);
    if (saveResult.success) {
      // Restart launch workflow with new credentials
      launchAppWorkflow();
      return { success: true };
    } else {
      return { success: false, error: saveResult.error };
    }
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('desktop:save-credentials-content', (event, jsonContent) => {
  const saveResult = validateAndSaveCredentials(jsonContent);
  if (saveResult.success) {
    launchAppWorkflow();
    return { success: true };
  }
  return saveResult;
});

ipcMain.handle('desktop:retry-startup', () => {
  launchAppWorkflow();
  return { success: true };
});

ipcMain.handle('desktop:open-external', (event, url) => {
  if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
    shell.openExternal(url);
    return true;
  }
  return false;
});

ipcMain.handle('desktop:print', (event, options) => {
  if (mainWindow) {
    mainWindow.webContents.print(options || {});
    return true;
  }
  return false;
});

ipcMain.handle('desktop:get-platform-info', () => {
  return {
    platform: process.platform,
    version: app.getVersion(),
    electronVersion: process.versions.electron,
    nodeVersion: process.versions.node,
    isPackaged: app.isPackaged,
  };
});

// -----------------------------------------------------------------------------
// 7. Application Lifecycle & Cleanup
// -----------------------------------------------------------------------------
app.on('second-instance', () => {
  // Focus main window when another instance is launched
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  stopBackend();
});

app.on('will-quit', () => {
  stopBackend();
});

process.on('exit', () => {
  stopBackend();
});

process.on('SIGINT', () => {
  isQuitting = true;
  stopBackend();
  app.quit();
});

process.on('SIGTERM', () => {
  isQuitting = true;
  stopBackend();
  app.quit();
});

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  isQuitting = true;
  stopBackend();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});
