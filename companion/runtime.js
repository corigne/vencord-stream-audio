/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 corigne
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export default plugin => plugin;
export const { Button, Paragraph } = Vencord.Components;
export const { Logger } = Vencord.Util;
export const {
    ApplicationStreamingStore, closeModal, MediaEngineStore, Modal, openModal,
    RunningGameStore, SearchableSelect, showToast, useState
} = Vencord.Webpack.Common;
