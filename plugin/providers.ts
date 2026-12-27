/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 corigne
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";

export type CaptureTarget =
    | {
        kind: "output";
        name: string;
    }
    | {
        appId: string;
        kind: "window";
        pid: number;
        title: string;
    };

interface CaptureTargetProvider {
    isAvailable(): boolean;
    resolveTarget(capturedNodeIds?: number[]): Promise<CaptureTarget | null>;
}

interface NiriCast {
    is_active: boolean;
    stream_id: number;
    pw_node_id?: number | null;
    target: {
        Output?: { name: string; };
        Window?: { id: number; };
    };
}

interface NiriWindow {
    app_id: string;
    id: number;
    pid: number;
    title: string;
}

const execFile = promisify(execFileCallback);

async function niri<T>(command: string): Promise<T> {
    const { stdout } = await execFile("niri", ["msg", "--json", command], {
        encoding: "utf8",
        timeout: 3000,
        maxBuffer: 4 * 1024 * 1024
    });
    return JSON.parse(stdout) as T;
}

const niriProvider: CaptureTargetProvider = {
    isAvailable() {
        return Boolean(
            process.env.NIRI_SOCKET
            || process.env.XDG_CURRENT_DESKTOP?.toLocaleLowerCase().includes("niri")
        );
    },

    async resolveTarget(capturedNodeIds) {
        const casts = await niri<NiriCast[]>("casts");
        const active = casts.filter(candidate => candidate.is_active
            && (capturedNodeIds === undefined
                || candidate.pw_node_id != null && capturedNodeIds.includes(candidate.pw_node_id)));
        if (active.length !== 1) return null;
        const [cast] = active;
        if (cast.target.Output) {
            return {
                kind: "output",
                name: cast.target.Output.name
            };
        }
        if (!cast.target.Window) return null;

        const windows = await niri<NiriWindow[]>("windows");
        const window = windows.find(candidate => candidate.id === cast.target.Window?.id);
        if (!window) return null;

        return {
            appId: window.app_id,
            kind: "window",
            pid: window.pid,
            title: window.title
        };
    }
};

const providers = [niriProvider];

export function getCaptureTargetProvider() {
    return providers.find(provider => provider.isAvailable());
}
