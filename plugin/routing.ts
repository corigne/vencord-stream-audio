/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 corigne
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export interface PulseStream {
    index: number;
    client?: number | string;
    properties: Record<string, string>;
}

export interface Selection {
    pid: number;
    properties: Record<string, string>;
    processStartTime?: string;
}

export interface AudioSource {
    label: string;
    selection: Selection;
}

const identityKeys = ["application.name", "application.process.binary", "node.name"];

function processId(input: PulseStream) {
    const pid = Number(input.properties["application.process.id"]);
    return Number.isSafeInteger(pid) && pid > 1 ? pid : 0;
}

function isDiscord(input: PulseStream) {
    return /^(discord|vesktop)(\.exe)?$/i.test(input.properties["application.process.binary"] ?? "")
        || input.properties["application.name"] === "WEBRTC VoiceEngine"
        || input.properties["application.name"] === "discord_capture";
}

export function listSources(inputs: PulseStream[]): AudioSource[] {
    const sources = new Map<number, AudioSource>();
    for (const input of inputs) {
        const pid = processId(input);
        if (!pid || isDiscord(input)) continue;
        const properties = Object.fromEntries(identityKeys
            .filter(key => input.properties[key])
            .map(key => [key, input.properties[key]]));
        if (!Object.keys(properties).length) continue;
        const selection = { pid, properties };
        sources.set(pid, {
            selection,
            label: `${input.properties["application.name"]
                ?? input.properties["node.name"]
                ?? input.properties["application.process.binary"]} (PID ${pid})`
        });
    }
    return [...sources.values()].sort((a, b) => a.label.localeCompare(b.label));
}

export function resolveSource(inputs: PulseStream[], selection: Selection): { pid: number; revision: string; } {
    if (!selection || !Number.isSafeInteger(selection.pid) || selection.pid <= 1
        || !selection.properties || !Object.keys(selection.properties).length
        || Object.keys(selection.properties).some(key => !identityKeys.includes(key))) {
        throw new Error("Invalid application selection.");
    }
    const matches = inputs.filter(input => processId(input) === selection.pid);
    const pid = matches.length && !matches.some(isDiscord) ? selection.pid : 0;
    return {
        pid,
        revision: pid ? JSON.stringify(matches.map(input => [
            input.index, input.properties["object.id"], input.properties["object.serial"]
        ]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))) : ""
    };
}
