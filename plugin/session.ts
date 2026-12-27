/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 corigne
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export function createSession(setSource: (pid: number) => void) {
    let generation = 0;
    let active = false;
    let lastPid = 0;
    let lastRevision: string | undefined;
    let blocked = false;

    function apply(pid: number, revision?: string) {
        if (pid === lastPid && revision === lastRevision) return;
        // Native process capture must rediscover nodes added or replaced while the PID stays live.
        if (pid !== 0 && pid === lastPid) setSource(0);
        setSource(pid);
        lastPid = pid;
        lastRevision = revision;
    }

    return {
        begin() {
            generation++;
            active = true;
            blocked = false;
            // Always silence the previous route before a new source can start.
            setSource(0);
            lastPid = 0;
            lastRevision = undefined;
            return generation;
        },
        end() {
            generation++;
            active = false;
            blocked = false;
            apply(0);
        },
        current: () => generation,
        isCurrent: (token: number) => active && generation === token,
        changeSelection(token: number) {
            if (!active || generation !== token) return generation;
            generation++;
            apply(0);
            return generation;
        },
        async resolve(token: number, resolve: () => Promise<number | { pid: number; revision: string; }>) {
            if (!active || generation !== token || blocked) return;
            try {
                const route = await resolve();
                if (!active || generation !== token || blocked) return;
                const { pid, revision } = typeof route === "number" ? { pid: route, revision: undefined } : route;
                if (!Number.isSafeInteger(pid) || pid < 0) throw new Error("Invalid audio process.");
                apply(pid, revision);
            } catch (error) {
                if (!active || generation !== token) return;
                blocked = true;
                apply(0);
                throw error;
            }
        },
        block(token: number) {
            if (!active || generation !== token) return;
            blocked = true;
            apply(0);
        }
    };
}
