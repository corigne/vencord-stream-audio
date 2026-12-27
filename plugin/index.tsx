/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 corigne
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { Paragraph } from "@components/Paragraph";
import { Logger } from "@utils/Logger";
import definePlugin, { PluginNative } from "@utils/types";
import type { RenderModalProps } from "@vencord/discord-types";
import {
    ApplicationStreamingStore,
    closeModal,
    MediaEngineStore,
    Modal,
    openModal,
    RunningGameStore,
    SearchableSelect,
    showToast,
    useState
} from "@webpack/common";

import type { AudioSource } from "./routing";
import { createSession } from "./session";

const Native = VencordNative.pluginHelpers.StreamAudioSelector as PluginNative<typeof import("./native")>;
const logger = new Logger("StreamAudioSelector");
const AUTO_DETECT_TIMEOUT_MS = 3000;
type Engine = ReturnType<typeof MediaEngineStore.getMediaEngine>;
type Context = Parameters<Engine["setGoLiveSource"]>[1];

interface Source {
    desktopDescription?: { id: string; soundshareId: number; useLoopback?: boolean; };
    [key: string]: unknown;
}

interface GuardedEngine {
    setGoLiveSource(source: Source | null, context?: Context): void;
    setSoundshareSource: Engine["setSoundshareSource"];
}

let engine: GuardedEngine | undefined;
let original: GuardedEngine["setGoLiveSource"] | undefined;
let guard: GuardedEngine["setGoLiveSource"] | undefined;
let originalAudio: Engine["setSoundshareSource"] | undefined;
let audioGuard: Engine["setSoundshareSource"] | undefined;
let selectedPid = 0;
let interval: number | undefined;
let modalKey: string | undefined;
let pickerToken: number | undefined;
let platform: string | undefined;
let started = false;
let busy = false;
let sourceId: string | undefined;
let automaticDeadline = 0;
let selected: AudioSource | "none" | "all" | undefined;
const session = createSession(setSource);

function setSource(pid: number) {
    if (!engine || !originalAudio) throw new Error("Native capture guard is unavailable.");
    // Runtime forwards this boolean as soundshareLoopback, not an active flag.
    originalAudio.call(engine, pid, false, "stream");
    selectedPid = pid;
}

function report(error: unknown) {
    logger.error(error);
    showToast({ text: "Stream audio disabled. Restart sharing to retry.", variant: "critical" });
}

function dismissPicker() {
    if (modalKey !== undefined) closeModal(modalKey);
    modalKey = undefined;
    pickerToken = undefined;
}

function begin(id: string) {
    dismissPicker();
    sourceId = id;
    automaticDeadline = Date.now() + AUTO_DETECT_TIMEOUT_MS;
    selected = undefined;
    return session.begin();
}

async function getSources(): Promise<AudioSource[]> {
    platform ??= await Native.getPlatform();
    if (platform === "linux") {
        const sources = await Native.listAudioSources();
        try {
            const suggested = await Native.getSuggestedSource();
            return sources.map(source => ({
                ...source,
                label: source.selection.pid === suggested?.selection.pid
                    ? `${source.label} (matches Niri window)` : source.label
            }));
        } catch (error) {
            logger.warn("Window suggestion unavailable.", error);
            return sources;
        }
    }
    const games = [...RunningGameStore.getRunningGames(), ...RunningGameStore.getRunningNonGames()];
    const sources = new Map<number, AudioSource>();
    for (const game of games) {
        if (!game.pid || game.pid <= 1 || /^(discord|vesktop)$/i.test(game.name)) continue;
        sources.set(game.pid, {
            label: `${game.name} (PID ${game.pid})`,
            selection: { pid: game.pid, properties: { "application.process.binary": game.exePath } }
        });
    }
    return [...sources.values()].sort((a, b) => a.label.localeCompare(b.label));
}

const AudioPicker = ErrorBoundary.wrap(({ modalProps, sources, token }: {
    modalProps: RenderModalProps;
    sources: AudioSource[];
    token: number;
}) => {
    const [value, setValue] = useState("none");
    return (
        <Modal {...modalProps} title="Choose stream audio" actions={[{
            text: "Use selected audio",
            variant: "primary",
            onClick() {
                try {
                    if (session.isCurrent(token)) {
                        session.changeSelection(token);
                        selected = value === "all" || value === "none"
                            ? value : sources[Number(value)] ?? "none";
                        void update();
                    }
                } catch (error) {
                    report(error);
                }
                modalProps.onClose();
            }
        }]}>
            <SearchableSelect
                options={[
                    { label: "No audio", value: "none" },
                    { label: "Entire system (includes other applications)", value: "all" },
                    ...sources.map((source, index) => ({ label: source.label, value: String(index) }))
                ]}
                value={value}
                onChange={(next: unknown) => { if (typeof next === "string") setValue(next); }}
                closeOnSelect
            />
            <Paragraph>
                Select one application process. Audio stays off until selection. Entire system includes other applications.
            </Paragraph>
        </Modal>
    );
}, { noop: false });

function onKeyDown(event: KeyboardEvent) {
    if (!sourceId || event.defaultPrevented || event.repeat || event.isComposing || event.metaKey) return;
    if (event.ctrlKey && event.altKey && event.shiftKey && event.code === "KeyA") {
        event.preventDefault();
        void openPicker();
    }
}

async function openPicker() {
    if (!started || !sourceId || modalKey !== undefined || pickerToken !== undefined) return;
    let token = session.current();
    pickerToken = token;
    try {
        token = session.changeSelection(token);
        pickerToken = token;
        selected = "none";
        await session.resolve(token, async () => 0);
        const sources = await getSources();
        if (!session.isCurrent(token)) return;
        modalKey = openModal(props => <AudioPicker modalProps={props} sources={sources} token={token} />, {
            onCloseCallback() { modalKey = undefined; }
        });
    } catch (error) {
        if (session.isCurrent(token)) report(error);
    } finally {
        if (pickerToken === token) pickerToken = undefined;
    }
}

async function resolvePid(token: number): Promise<number | { pid: number; revision: string; }> {
    if (selected === "all") return 1;
    if (selected === "none") return 0;
    platform ??= await Native.getPlatform();
    if (!session.isCurrent(token)) return 0;

    if (!selected) {
        if (platform === "linux") {
            try {
                const automatic = await Native.resolveAutomaticSelection(sourceId ?? "");
                if (!session.isCurrent(token)) return 0;
                if (automatic.status === "matched") {
                    selected = automatic.source;
                } else if (automatic.status === "manual" || Date.now() >= automaticDeadline) {
                    void openPicker();
                    return 0;
                } else {
                    return 0;
                }
            } catch (error) {
                if (!session.isCurrent(token)) return 0;
                logger.warn("Automatic window audio selection unavailable.", error);
                void openPicker();
                return 0;
            }
        } else {
            const desktop = await MediaEngineStore.getMediaEngine().getDesktopSource();
            if (!session.isCurrent(token)) return 0;
            if (desktop.id === sourceId && desktop.sourcePid && desktop.sourcePid > 1) {
                const sources = await getSources();
                if (!session.isCurrent(token)) return 0;
                selected = sources.find(source => source.selection.pid === desktop.sourcePid);
            }
        }
        if (!selected) {
            void openPicker();
            return 0;
        }
    }
    if (typeof selected === "string") return selected === "all" ? 1 : 0;
    if (platform === "linux") return Native.resolveSelection(selected.selection);
    const { selection } = selected;
    const sources = await getSources();
    return sources.some(source =>
        source.selection.pid === selection.pid
        && source.selection.properties["application.process.binary"] === selection.properties["application.process.binary"]
    ) ? selection.pid : 0;
}

function onStreamChange() {
    try {
        if (!started || !sourceId || ApplicationStreamingStore.getCurrentUserActiveStream()) return;
        session.end();
        sourceId = undefined;
        selected = undefined;
        dismissPicker();
    } catch (error) {
        logger.error("Could not clear stream audio.", error);
    }
}

async function update() {
    if (!started || busy) return;
    busy = true;
    const token = session.current();
    try {
        if (!ApplicationStreamingStore.getCurrentUserActiveStream()) {
            onStreamChange();
            return;
        }
        await session.resolve(token, () => resolvePid(token));
        if (session.isCurrent(token) && platform === "linux" && selectedPid !== 0 && selected && typeof selected !== "string") {
            const safe = await Native.auditCaptureRoute(selected.selection);
            if (!safe && session.isCurrent(token)) {
                session.block(token);
                selected = "none";
                report(new Error("Native capture did not match the selected application."));
            }
        }
    } catch (error) {
        if (session.isCurrent(token)) {
            selected = "none";
            try { session.block(token); } catch (cleanupError) { logger.error(cleanupError); }
            report(error);
        }
    } finally {
        busy = false;
    }
}

export default definePlugin({
    name: "StreamAudioSelector",
    description: "Selects application audio for native desktop streams. Unresolved sources stay muted.",
    authors: [{ name: "corigne", id: 0n }],

    flux: {
        STREAM_START() {
            // Wayland reuses prepicked:window across different portal selections.
            if (started && sourceId) begin(sourceId);
        }
    },

    settingsAboutComponent: ErrorBoundary.wrap(() => (
        <>
            <Paragraph>
                Press Ctrl+Alt+Shift+A in Discord to change audio while sharing. Restart sharing after a routing failure.
                Application selection uses native process capture, not per-tab capture.
            </Paragraph>
            <Paragraph>
                Experimental: isolation depends on Discord native capture. The Linux audit detects mismatches
                after capture starts and cannot guarantee zero audio leakage.
            </Paragraph>
            <Button onClick={() => { void openPicker(); }}>Choose stream audio</Button>
        </>
    ), { noop: false }),

    start() {
        if (started || IS_VESKTOP) return;
        const mediaEngine = MediaEngineStore.getMediaEngine();
        if (!mediaEngine.supports("SOUNDSHARE")) {
            logger.warn("Native soundshare is unavailable; leaving Discord unchanged.");
            return;
        }
        engine = mediaEngine as unknown as GuardedEngine;
        original = engine.setGoLiveSource;
        const savedEngine = engine;
        const savedOriginal = original;
        originalAudio = engine.setSoundshareSource;
        const savedAudio = originalAudio;
        audioGuard = function (pid, useLoopback, context) {
            if (sourceId && context === "stream") {
                pid = pid === 0 ? 0 : selectedPid;
                useLoopback = false;
            }
            return savedAudio.call(savedEngine, pid, useLoopback, context);
        };
        engine.setSoundshareSource = audioGuard;
        guard = function (source, context) {
            if (source?.desktopDescription && (context === undefined || context === "stream")) {
                const description = source.desktopDescription;
                try {
                    if (sourceId !== description.id) begin(description.id);
                    source = {
                        ...source,
                        desktopDescription: { ...description, soundshareId: selectedPid, useLoopback: false }
                    };
                } catch (error) {
                    logger.error("Could not prepare stream audio.", error);
                    selected = "none";
                    try { session.block(session.current()); } catch (cleanupError) { logger.error(cleanupError); }
                    // Never start an unguarded audio route after preparation fails.
                    source = {
                        ...source,
                        desktopDescription: { ...description, soundshareId: 0, useLoopback: false }
                    };
                }
            } else if (source === null && (context === undefined || context === "stream")) {
                try {
                    if (!ApplicationStreamingStore.getCurrentUserActiveStream()) {
                        session.end();
                        sourceId = undefined;
                        selected = undefined;
                        dismissPicker();
                    }
                } catch (error) {
                    logger.error("Could not clear stream audio.", error);
                }
            }
            return savedOriginal.call(savedEngine, source, context);
        };
        engine.setGoLiveSource = guard;
        started = true;
        window.addEventListener("keydown", onKeyDown);
        ApplicationStreamingStore.addChangeListener(onStreamChange);
        interval = window.setInterval(() => { void update(); }, 500);
        // Do not take ownership of a stream that was already running when enabled.
    },

    stop() {
        started = false;
        window.removeEventListener("keydown", onKeyDown);
        ApplicationStreamingStore.removeChangeListener(onStreamChange);
        if (interval !== undefined) window.clearInterval(interval);
        interval = undefined;
        try { dismissPicker(); } catch (error) { logger.error(error); }
        try { session.end(); } catch (error) { logger.error(error); }
        sourceId = undefined;
        selected = undefined;
        if (engine && engine.setGoLiveSource === guard && original) engine.setGoLiveSource = original;
        if (engine && engine.setSoundshareSource === audioGuard && originalAudio) engine.setSoundshareSource = originalAudio;
        engine = undefined;
        original = undefined;
        guard = undefined;
        originalAudio = undefined;
        audioGuard = undefined;
        selectedPid = 0;
    }
});
