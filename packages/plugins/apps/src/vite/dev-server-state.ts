// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { outputFileSync, readFileSync, rmSync } from '@dd/core/helpers/fs';
import type { Logger } from '@dd/core/types';
import { randomUUID } from 'crypto';
import type { Server } from 'net';
import path from 'path';

/**
 * Where a running dev server records its address, relative to the project root, so
 * `datadog-apps run` can send its call there instead of starting a server of its own.
 */
export const DEV_SERVER_STATE_PATH = 'node_modules/.datadog-apps/dev-server.json';

// Addresses `localhost` reaches: the wildcards and the loopbacks.
const LOCALHOST_ADDRESSES = new Set(['::', '0.0.0.0', '::1', '127.0.0.1']);

/** The part of a `ViteDevServer` the record needs. */
export interface RecordedServer {
    httpServer: Pick<Server, 'address' | 'on' | 'once'> | null;
    config: { server: { https?: unknown } };
}

export interface DevServerState {
    url: string;
    /** Lets readers ignore the record of a server that died without removing it, as on Ctrl-C. */
    pid: number;
    // Tells this server's record from a restarted one's, which can share its port and pid.
    id: string;
}

// As Firebase's emulator hub checks its locator file: EPERM means alive, under another user.
function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error instanceof Error && 'code' in error && error.code === 'EPERM';
    }
}

function recordedPid(statePath: string): number | undefined {
    try {
        const { pid } = JSON.parse(readFileSync(statePath));
        return typeof pid === 'number' ? pid : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Records the dev server's address once it listens, unless another live server has, and
 * removes the record when it closes, unless another server has replaced it since.
 */
export function recordDevServerState(server: RecordedServer, root: string, log: Logger): void {
    const { httpServer } = server;
    // In middleware mode another server listens, at an address Vite doesn't know.
    if (!httpServer) {
        return;
    }
    const statePath = path.join(root, DEV_SERVER_STATE_PATH);
    let written: string | undefined;
    httpServer.on('listening', () => {
        const address = httpServer.address();
        if (!address || typeof address === 'string') {
            return;
        }
        // Leave a live server's record alone, such as yours while `datadog-apps run` starts its own.
        const otherPid = recordedPid(statePath);
        if (otherPid !== undefined && otherPid !== process.pid && isProcessAlive(otherPid)) {
            log.debug(`Not recording this dev server: process ${otherPid} has, in ${statePath}.`);
            return;
        }
        const protocol = server.config.server.https ? 'https' : 'http';
        const host = LOCALHOST_ADDRESSES.has(address.address)
            ? 'localhost'
            : address.family === 'IPv6'
              ? `[${address.address}]`
              : address.address;
        const state: DevServerState = {
            url: `${protocol}://${host}:${address.port}`,
            pid: process.pid,
            id: randomUUID(),
        };
        written = JSON.stringify(state);
        try {
            outputFileSync(statePath, written);
        } catch (error) {
            log.debug(`Could not record the dev server's address in ${statePath}: ${error}`);
        }
    });
    httpServer.once('close', () => {
        try {
            if (written && readFileSync(statePath) === written) {
                rmSync(statePath);
            }
        } catch {
            // Already gone.
        }
    });
}
