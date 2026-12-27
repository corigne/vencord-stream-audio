async function start() {
    const { Plugins, Webpack } = Vencord;
    if (!Webpack.onceReady?.then || !Plugins.startPlugin || !Plugins.stopPlugin) {
        throw new Error("Unsupported Vencord lifecycle.");
    }
    await Webpack.onceReady;
    if (Plugins.plugins.StreamAudioSelector) return;
    if (await StreamAudioNative.getPlatform() !== "linux") return;
    const { MediaEngineStore, ApplicationStreamingStore, React, openModal, SearchableSelect } = Webpack.Common;
    const engine = MediaEngineStore?.getMediaEngine();
    if (!engine?.supports("SOUNDSHARE") || !engine.setGoLiveSource || !engine.setSoundshareSource
        || !ApplicationStreamingStore?.addChangeListener || !React || !openModal || !SearchableSelect) {
        throw new Error("Stream audio APIs unavailable.");
    }

    // Stock Vencord's settings dialog requires private, build-time PluginMeta.
    // Use the lifecycle API without inserting a partial entry in the registry.
    const plugin = require("../plugin/index.tsx").default;
    if (!Plugins.startPlugin(plugin)) {
        plugin.stop();
        throw new Error("Stream audio startup failed.");
    }
    window.addEventListener("pagehide", () => Plugins.stopPlugin(plugin), { once: true });
    console.info("[StreamAudioSelector] Ready. Ctrl+Alt+Shift+A to repick audio.");
}

start().catch(error => console.error("[StreamAudioSelector] Companion inactive", error));
