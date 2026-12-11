// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { existsSync, outputFileSync, readFileSync, rmSync } from '@dd/core/helpers/fs';
import { getTempWorkingDir } from '@dd/tests/_jest/helpers/env';
import { getMockLogger } from '@dd/tests/_jest/helpers/mocks';
import { spawnSync } from 'child_process';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';

import type { RecordedServer } from './dev-server-state';
import { DEV_SERVER_STATE_PATH, recordDevServerState } from './dev-server-state';

function fakeServer(httpServer: http.Server | null): RecordedServer {
    return { httpServer, config: { server: {} } };
}

const listen = (httpServer: http.Server) =>
    new Promise<void>((resolve) => httpServer.listen(0, 'localhost', resolve));
const close = (httpServer: http.Server) =>
    new Promise<void>((resolve) => httpServer.close(() => resolve()));

describe('recordDevServerState', () => {
    let root: string;
    let statePath: string;

    beforeEach(() => {
        root = getTempWorkingDir(`dev-server-state-${Date.now()}`);
        statePath = path.join(root, DEV_SERVER_STATE_PATH);
    });

    afterEach(() => {
        rmSync(root);
    });

    test('Should record the address and pid while the server listens, and remove them on close', async () => {
        const httpServer = http.createServer();
        recordDevServerState(fakeServer(httpServer), root, getMockLogger());

        await listen(httpServer);
        const address = httpServer.address();
        if (!address || typeof address === 'string') {
            throw new Error(`Expected a TCP address, got ${address}`);
        }
        expect(JSON.parse(readFileSync(statePath))).toEqual({
            url: `http://localhost:${address.port}`,
            pid: process.pid,
            id: expect.any(String),
        });

        await close(httpServer);
        expect(existsSync(statePath)).toBe(false);
    });

    test.each([
        { address: '0.0.0.0', family: 'IPv4', url: 'http://localhost:5173' },
        { address: '::', family: 'IPv6', url: 'http://localhost:5173' },
        { address: '192.168.1.5', family: 'IPv4', url: 'http://192.168.1.5:5173' },
        { address: 'fe80::1', family: 'IPv6', url: 'http://[fe80::1]:5173' },
    ])('Should record $url for a server bound to $address', ({ address, family, url }) => {
        const httpServer = http.createServer();
        const bound: AddressInfo = { address, family, port: 5173 };
        jest.spyOn(httpServer, 'address').mockReturnValue(bound);
        recordDevServerState(fakeServer(httpServer), root, getMockLogger());

        httpServer.emit('listening');

        expect(JSON.parse(readFileSync(statePath)).url).toBe(url);
    });

    test("Should not replace a live server's record", async () => {
        const live = JSON.stringify({ url: 'http://localhost:1', pid: process.ppid, id: 'x' });
        outputFileSync(statePath, live);
        const httpServer = http.createServer();
        recordDevServerState(fakeServer(httpServer), root, getMockLogger());

        await listen(httpServer);
        await close(httpServer);

        expect(readFileSync(statePath)).toBe(live);
    });

    test("Should replace a dead server's record", async () => {
        const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
        outputFileSync(
            statePath,
            JSON.stringify({ url: 'http://localhost:1', pid: deadPid, id: 'x' }),
        );
        const httpServer = http.createServer();
        recordDevServerState(fakeServer(httpServer), root, getMockLogger());

        await listen(httpServer);

        expect(JSON.parse(readFileSync(statePath)).pid).toBe(process.pid);
        await close(httpServer);
    });

    test("Should leave another server's record in place on close", async () => {
        const httpServer = http.createServer();
        recordDevServerState(fakeServer(httpServer), root, getMockLogger());
        await listen(httpServer);
        outputFileSync(statePath, '{"url":"http://localhost:1","pid":1,"id":"x"}');

        await close(httpServer);

        expect(existsSync(statePath)).toBe(true);
    });

    test('Should record nothing in middleware mode', () => {
        recordDevServerState(fakeServer(null), root, getMockLogger());

        expect(existsSync(statePath)).toBe(false);
    });
});
