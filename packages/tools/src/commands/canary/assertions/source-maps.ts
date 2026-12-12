// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { existsSync, readFile } from '@dd/core/helpers/fs';
import path from 'path';

import { readJsonObject } from '../files';
import { CanaryCommandError } from '../runner';

const getStrings = (value: unknown): (string | undefined)[] => {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.map((entry: unknown) => (typeof entry === 'string' ? entry : undefined));
};

// Checks that the source maps next to `filePaths` lead back to the target's own
// files, with their content. `sourcePattern` matches the names of the target's
// sources and captures each one's path relative to `root`, leaving out any
// `?<hash>` suffix the bundler adds to modules that share a file.
//
// Live Debugger composes the source map of its change with the one it was
// given, so an instrumented build's maps lead back to the same files as
// control's. When it ignores the map it was given, they lead to the code it
// received instead, or to no content at all.
export const assertSourceMapsShowSources = async (
    filePaths: string[],
    root: string,
    sourcePattern: RegExp,
): Promise<void> => {
    const fileContents = new Map<string, string>();
    const readSourceFile = async (sourcePath: string): Promise<string> => {
        const cached = fileContents.get(sourcePath);
        if (cached !== undefined) {
            return cached;
        }
        const content = await readFile(sourcePath);
        fileContents.set(sourcePath, content);
        return content;
    };

    let checkedSources = 0;
    for (const filePath of filePaths) {
        const mapPath = `${filePath}.map`;
        if (!existsSync(mapPath)) {
            continue;
        }

        const map = await readJsonObject(mapPath);
        const sources = getStrings(map.sources);
        const contents = getStrings(map.sourcesContent);
        for (const [index, source] of sources.entries()) {
            const match = source === undefined ? null : sourcePattern.exec(source);
            const relativePath = match?.[1];
            if (relativePath === undefined) {
                continue;
            }

            const content = contents[index];
            if (content === undefined) {
                throw new CanaryCommandError(`${mapPath} has no content for ${source}.`);
            }
            const sourcePath = path.resolve(root, relativePath);
            const fileContent = await readSourceFile(sourcePath);
            if (content !== fileContent) {
                throw new CanaryCommandError(
                    `${mapPath} shows other content for ${source} than ${sourcePath} has.`,
                );
            }
            checkedSources++;
        }
    }

    if (checkedSources === 0) {
        throw new CanaryCommandError(`No source map lists a source matching ${sourcePattern}.`);
    }
};
