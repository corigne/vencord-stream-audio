const { contextBridge, ipcRenderer, webFrame } = require("electron");

if (process.isMainFrame && process.contextIsolated && location.origin === "https://discord.com") {
    window.addEventListener("DOMContentLoaded", async () => {
        try {
            const eligible = await webFrame.executeJavaScript(
                "!!globalThis.Vencord?.Plugins?.plugins && !!globalThis.VencordNative && !Vencord.Plugins.plugins.StreamAudioSelector"
            );
            if (!eligible || location.origin !== "https://discord.com") return;
            const invoke = method => arg => ipcRenderer.invoke("stream-audio:invoke", method, arg);
            contextBridge.exposeInMainWorld("StreamAudioNative", {
                getPlatform: invoke("getPlatform"),
                listAudioSources: invoke("listAudioSources"),
                getSuggestedSource: invoke("getSuggestedSource"),
                resolveAutomaticSelection: invoke("resolveAutomaticSelection"),
                resolveSelection: invoke("resolveSelection"),
                auditCaptureRoute: invoke("auditCaptureRoute")
            });
            await webFrame.executeJavaScript(RENDERER_SOURCE);
        } catch (error) {
            console.error("[StreamAudioSelector] Companion preload failed", error);
        }
    }, { once: true });
}
