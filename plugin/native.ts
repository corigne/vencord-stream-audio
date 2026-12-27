/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 corigne
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { execFile as execFileCallback } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

import type { IpcMainInvokeEvent } from "electron";

import { getCaptureTargetProvider } from "./providers";
import { type AudioSource, listSources, type PulseStream, resolveSource, type Selection } from "./routing";

const execFile = promisify(execFileCallback);

interface PipeWireObject {
    id: number;
    type: string;
    info?: {
        props?: Record<string, string | number>;
        "input-node-id"?: number;
        "output-node-id"?: number;
        state?: string;
    } | null;
}

type AutomaticSelection =
    | { status: "pending" | "manual"; }
    | { status: "matched"; source: AudioSource; };

async function pactlList<T>(kind: "sink-inputs" | "source-outputs" | "clients") {
    if (process.platform !== "linux") throw new Error("PulseAudio enumeration is Linux-only.");
    const { stdout } = await execFile("pactl", ["--format=json", "list", kind], {
        encoding: "utf8",
        timeout: 3000,
        maxBuffer: 4 * 1024 * 1024
    });
    const result: unknown = JSON.parse(stdout);
    if (!Array.isArray(result)) throw new Error("Invalid pactl response.");
    return result as T[];
}

async function getPlaybackSnapshot() {
    const [streams, clients] = await Promise.all([
        pactlList<PulseStream>("sink-inputs"),
        pactlList<PulseStream>("clients")
    ]);
    const inputs = streams.map(stream => {
        const client = clients.find(client => String(client.index) === String(stream.client));
        if (!client) return stream;
        const properties = { ...stream.properties };
        // Native PipeWire playback may expose process identity only on its owning client.
        for (const key of ["application.process.id", "application.process.binary", "application.name"]) {
            if (properties[key] === undefined && client.properties[key] !== undefined) {
                properties[key] = client.properties[key];
            }
        }
        return { ...stream, properties };
    });
    return { inputs, clients };
}

export function getPlatform(_event: IpcMainInvokeEvent) {
    return process.platform;
}

export async function listAudioSources(_event: IpcMainInvokeEvent): Promise<AudioSource[]> {
    return bindProcesses((await getPlaybackSnapshot()).inputs);
}

export async function resolveSelection(_event: IpcMainInvokeEvent, selection: Selection) {
    const { inputs } = await getPlaybackSnapshot();
    const route = resolveSource(inputs, selection);
    if (!selection.processStartTime || await processStartTime(selection.pid) !== selection.processStartTime) {
        return { pid: 0, revision: "" };
    }
    return route;
}

async function processStartTime(pid: number) {
    try {
        const stat = await readFile(`/proc/${pid}/stat`, "utf8");
        // The process name may contain spaces or parentheses; fields start after its final ')'.
        const start = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/)[19];
        return start && /^\d+$/.test(start) ? start : undefined;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
    }
}

async function bindProcesses(inputs: PulseStream[]) {
    const sources: AudioSource[] = [];
    for (const source of listSources(inputs)) {
        const start = await processStartTime(source.selection.pid);
        if (start) sources.push({
            ...source,
            selection: { ...source.selection, processStartTime: start }
        });
    }
    return sources;
}

export async function getSuggestedSource(_event: IpcMainInvokeEvent) {
    if (process.platform !== "linux") return null;
    const provider = getCaptureTargetProvider();
    const target = await provider?.resolveTarget();
    // Portal requests have no caller identity in Niri IPC. Ambiguous casts need manual selection.
    if (target?.kind !== "window") return null;
    const sources = await listAudioSources(_event);
    const matches = sources.filter(source => source.selection.pid === target.pid);
    return matches.length === 1 ? matches[0] : null;
}

export async function resolveAutomaticSelection(
    _event: IpcMainInvokeEvent,
    sourceId: string
): Promise<AutomaticSelection> {
    if (process.platform !== "linux" || sourceId !== "prepicked:window") return { status: "manual" };
    const provider = getCaptureTargetProvider();
    if (!provider) return { status: "manual" };
    const { stdout } = await execFile("pw-dump", [], {
        encoding: "utf8",
        timeout: 3000,
        maxBuffer: 4 * 1024 * 1024
    });
    const graph: unknown = JSON.parse(stdout);
    if (!Array.isArray(graph)) throw new Error("Invalid PipeWire graph.");
    const objects = graph as PipeWireObject[];
    const ownedInputs = new Set<number>();
    for (const node of objects) {
        if (node.type !== "PipeWire:Interface:Node"
            || node.info?.props?.["media.class"] !== "Stream/Input/Video") continue;
        const client = objects.find(object => object.type === "PipeWire:Interface:Client"
            && object.id === Number(node.info?.props?.["client.id"]));
        const pid = Number(client?.info?.props?.["application.process.id"]
            ?? node.info.props["application.process.id"]);
        if (Number.isSafeInteger(pid) && pid > 1 && await isOurProcess(pid) === true) {
            ownedInputs.add(node.id);
        }
    }
    const capturedNodes = new Set<number>();
    for (const link of objects) {
        if (link.type !== "PipeWire:Interface:Link" || link.info?.state !== "active"
            || link.info["input-node-id"] === undefined || !ownedInputs.has(link.info["input-node-id"])) continue;
        const output = objects.find(object => object.type === "PipeWire:Interface:Node"
            && object.id === link.info?.["output-node-id"]);
        if (output) capturedNodes.add(output.id);
    }
    if (!capturedNodes.size) return { status: "pending" };
    const target = await provider.resolveTarget([...capturedNodes]);
    if (!target) return { status: "pending" };
    if (target.kind !== "window") return { status: "manual" };
    const { inputs } = await getPlaybackSnapshot();
    const matches = (await bindProcesses(inputs)).filter(source => source.selection.pid === target.pid);
    if (matches.length !== 1 || resolveSource(inputs, matches[0].selection).pid !== target.pid) {
        return { status: "manual" };
    }
    return { status: "matched", source: matches[0] };
}

async function isOurProcess(pid: number) {
    for (let depth = 0; depth < 32 && pid > 1; depth++) {
        if (pid === process.pid) return true;
        try {
            const status = await readFile(`/proc/${pid}/status`, "utf8");
            pid = Number(/^PPid:\s+(\d+)$/m.exec(status)?.[1]);
        } catch {
            return null;
        }
    }
    return false;
}

export async function auditCaptureRoute(_event: IpcMainInvokeEvent, selection: Selection) {
    const { inputs, clients } = await getPlaybackSnapshot();
    if (!selection.processStartTime || await processStartTime(selection.pid) !== selection.processStartTime) return false;
    const route = resolveSource(inputs, selection);
    if (route.pid === 0) return !inputs.some(input =>
        Number(input.properties["application.process.id"]) === selection.pid);
    const allowed = new Set(inputs.filter(input =>
        resolveSource([input], selection).pid !== 0
    ).flatMap(input => [
        String(input.index), input.properties["object.id"], input.properties["object.serial"]
    ]).filter(Boolean));

    const outputs = await pactlList<PulseStream>("source-outputs");
    for (const output of outputs) {
        if (output.properties["application.name"] !== "discord_capture") continue;
        const client = clients.find(client => String(client.index) === String(output.client));
        const pid = Number(client?.properties["application.process.id"]
            ?? output.properties["application.process.id"]);
        if (!Number.isSafeInteger(pid) || pid <= 1) return false;
        const ours = await isOurProcess(pid);
        if (ours === null) return false;
        if (!ours) continue;
        if (!allowed.has(output.properties["target.object"])) return false;
    }
    return true;
}
