import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('spike', {
  info: (): Promise<Record<string, unknown>> => ipcRenderer.invoke('spike:info'),
});
