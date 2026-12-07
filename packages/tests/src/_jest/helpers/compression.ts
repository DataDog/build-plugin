// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import zlib from 'zlib';

// Decompress a request body produced by createRequestData, based on its Content-Encoding.
export const decompressBody = (compressed: ArrayBuffer | Uint8Array, encoding: string) => {
    if (encoding === 'zstd') {
        return zlib.zstdDecompressSync(compressed);
    }
    if (encoding === 'gzip') {
        return zlib.gunzipSync(compressed);
    }
    return Buffer.from(compressed);
};
