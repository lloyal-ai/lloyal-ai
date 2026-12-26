/**
 * The preload — `window.harness` for the renderer, the same bridge shape the
 * web target backs with `createBridge`, over Electron's contextBridge.
 */
import { contextBridge, ipcRenderer } from "electron";
import { preloadBridge } from "@lloyal-labs/desktop/preload";

preloadBridge();

contextBridge.exposeInMainWorld("harnessScreen", {
  screenSharing: (on: boolean): void => { ipcRenderer.send("harness:screen-sharing", on === true); },
  stopSharing: (): void => { ipcRenderer.send("harness:screen-stop"); },
  onScreenStop: (listener: () => void): (() => void) => {
    const handler = (): void => listener();
    ipcRenderer.on("harness:screen-stop", handler);
    return () => { ipcRenderer.removeListener("harness:screen-stop", handler); };
  },
});
