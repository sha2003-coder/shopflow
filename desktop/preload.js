const { contextBridge, ipcRenderer } = require('electron');

// Extract API URL passed via command-line arguments (--api-url=...)
let initialApiUrl = 'http://localhost:5000/api';
for (const arg of process.argv) {
  if (arg.startsWith('--api-url=')) {
    initialApiUrl = arg.slice('--api-url='.length);
    break;
  }
}

// Securely expose desktopAPI to the renderer (React / HTML views)
contextBridge.exposeInMainWorld('desktopAPI', {
  isElectron: true,
  apiUrl: initialApiUrl,

  // Backend & API URL discovery
  getApiUrl: () => ipcRenderer.invoke('desktop:get-api-url'),

  // Firebase Credentials Setup
  selectCredentialsFile: () => ipcRenderer.invoke('desktop:select-credentials-file'),
  saveCredentialsContent: (jsonContent) => ipcRenderer.invoke('desktop:save-credentials-content', jsonContent),
  getCredentialStatus: () => ipcRenderer.invoke('desktop:get-credential-status'),

  // Backend Lifecycle Controls
  retryStartup: () => ipcRenderer.invoke('desktop:retry-startup'),

  // System & Shell Integration
  openExternal: (url) => ipcRenderer.invoke('desktop:open-external', url),
  print: (options) => ipcRenderer.invoke('desktop:print', options),
  getPlatformInfo: () => ipcRenderer.invoke('desktop:get-platform-info'),

  // Event Listeners
  onStatusUpdate: (callback) => {
    const subscription = (event, data) => callback(data);
    ipcRenderer.on('desktop:status-update', subscription);
    return () => ipcRenderer.removeListener('desktop:status-update', subscription);
  },
});

// Also expose __SHOPFLOW_API_URL__ for immediate synchronous configuration in React apiConfig
contextBridge.exposeInMainWorld('__SHOPFLOW_API_URL__', initialApiUrl);
