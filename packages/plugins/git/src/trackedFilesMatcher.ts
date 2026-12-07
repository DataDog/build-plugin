// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { readFileSync } from '@dd/core/helpers/fs';

// Clean a source before looking it up in the tracked files.
// Strip any '*pack' bundler prefix, Turbopack/Rspack's '[project]/'
// and everything up to the last './' or '../' segment (eg. 'webpack:///abc/./src/a.js' => 'src/a.js').
// Only whole relative segments are removed, so '[...slug]' and dot folders like '.storybook' are kept.
const BUNDLER_PREFIX_RX =
    /^[a-z][a-z0-9]*pack:\/*(?:\.\.?\/)*(?:\[project\]\/(?:\.\.?\/)*)?(?:.*\/\.\.?\/)?/;

// The prefix the Datadog intake currently strips before linking a source to a tracked file.
// It also cuts paths at '...' and drops the leading dot of dot folders, so its result can differ
// from 'cleanSource'. Matching both keeps every tracked file the intake can link to.
const INTAKE_PREFIX_RX = /^(?:webpack|turbopack):[/.]*(?:\[project\][/.]*)?(.+[/.]{3})?/;

// Remove relative path bits at the beginning ('../', './', '/', ...).
const RELATIVE_PREFIX_RX = /^[./]*\//;

const cleanPath = (str: string) => str.replace(/\\/g, '/').replace(RELATIVE_PREFIX_RX, '');

const cleanSourceWith = (prefixRx: RegExp, source: string, projectPath: string) => {
    const withoutPrefix = source.replace(prefixRx, '');
    const cleaned = cleanPath(withoutPrefix);
    const cleanedProjectPath = cleanPath(projectPath);
    const withoutProjectPath = cleaned.startsWith(cleanedProjectPath)
        ? cleaned.slice(cleanedProjectPath.length)
        : cleaned;
    return cleanPath(withoutProjectPath);
};

export const cleanSource = (source: string, projectPath: string) => {
    return cleanSourceWith(BUNDLER_PREFIX_RX, source, projectPath);
};

// Clean a source the same way the Datadog intake does before linking it.
export const cleanSourceLikeIntake = (source: string, projectPath: string) => {
    return cleanSourceWith(INTAKE_PREFIX_RX, source, projectPath);
};

const removeQueryParam = (source: string) => {
    const pos = source.lastIndexOf('?');
    return pos === -1 ? source : source.slice(0, pos);
};

const addToList = (map: Map<string, string[]>, key: string, value: string) => {
    const list = map.get(key);
    if (list) {
        list.push(value);
    } else {
        map.set(key, [value]);
    }
};

// TrackedFilesMatcher can compute the list of tracked files related to a particular sourcemap.
// It returns the tracked files each source can be linked to: the ones equal to,
// or ending with, the cleaned source path (with and without its query parameter).
// Sourcemaps with a 'sourceRoot' fall back to all the tracked files sharing a source's filename.
// It is used so that we don't send every tracked files to the backend since most won't be of any use
// for a particular sourcemap.
export class TrackedFilesMatcher {
    // A map with tracked filenames as key and the related tracked file paths as value.
    private trackedFilenames: Map<string, string[]>;
    // Every '/' separated suffix of the tracked files, indexed lazily per filename.
    private trackedSubPaths = new Map<string, string[]>();
    private indexedFilenames = new Set<string>();

    constructor(trackedFiles: string[]) {
        this.trackedFilenames = new Map<string, string[]>();
        for (const f of trackedFiles) {
            const filename = this.getFilename(f);
            addToList(this.trackedFilenames, filename, f);
        }
    }

    private displaySource(src: string) {
        if (src.length <= 40) {
            return src;
        }
        return `[...]${src.slice(-35)}`;
    }

    // Looks up the sources declared in the sourcemap and return a list of related tracked files.
    public matchSourcemap(
        srcmapPath: string,
        projectPath: string,
        onSourcesNotFound: (reason: string) => void,
    ): string[] | undefined {
        const buff = readFileSync(srcmapPath);
        const srcmapObj = JSON.parse(buff);
        if (!srcmapObj.sources) {
            onSourcesNotFound(`Missing 'sources' field in sourcemap.`);
            return undefined;
        }
        const sources = srcmapObj.sources as string[];
        if (sources.length === 0) {
            onSourcesNotFound(`Empty 'sources' field in sourcemap.`);
            return undefined;
        }
        // Sources are resolved against a non-empty 'sourceRoot' first,
        // in which case the cleaned paths aren't reliable.
        const filtered = srcmapObj.sourceRoot
            ? this.matchFilenames(sources)
            : this.matchSources(sources, projectPath);
        if (filtered.length === 0) {
            onSourcesNotFound(
                `${sources.map(this.displaySource).join(', ')} not in the tracked files.`,
            );
            return undefined;
        }

        return filtered;
    }

    // Return the tracked files the sources can be linked to.
    public matchSources(sources: string[], projectPath: string): string[] {
        const matched = new Set<string>();
        for (const source of sources) {
            const cleaned = cleanSource(source, projectPath);
            const cleanedLikeIntake = cleanSourceLikeIntake(source, projectPath);
            const subPaths = new Set<string>();
            for (const path of [cleaned, cleanedLikeIntake]) {
                const withoutQuery = removeQueryParam(path);
                subPaths.add(path);
                subPaths.add(withoutQuery);
            }
            for (const subPath of subPaths) {
                const trackedFiles = this.getSubPathMatches(subPath);
                for (const trackedFile of trackedFiles) {
                    matched.add(trackedFile);
                }
            }
        }

        return Array.from(matched);
    }

    // A tracked file only matches if it is the path or ends with '/<path>'.
    private getSubPathMatches(subPath: string): string[] {
        const filename = this.getFilename(subPath);
        if (!this.indexedFilenames.has(filename)) {
            this.indexedFilenames.add(filename);
            const trackedFiles = this.trackedFilenames.get(filename) ?? [];
            for (const trackedFile of trackedFiles) {
                // 'a/b/c.ts' is indexed under 'a/b/c.ts', 'b/c.ts' and 'c.ts'.
                let start = 0;
                do {
                    const suffix = trackedFile.slice(start);
                    addToList(this.trackedSubPaths, suffix, trackedFile);
                    start = trackedFile.indexOf('/', start) + 1;
                } while (start !== 0);
            }
        }

        return this.trackedSubPaths.get(subPath) ?? [];
    }

    // Return all the tracked files sharing a filename with the sources.
    public matchFilenames(sources: string[]): string[] {
        let filtered: string[] = [];
        const filenameAlreadyMatched = new Set<string>();
        for (const source of sources) {
            const filename = this.getFilename(source);
            if (filenameAlreadyMatched.has(filename)) {
                continue;
            }
            filenameAlreadyMatched.add(filename);
            const trackedFiles = this.trackedFilenames.get(filename);
            if (trackedFiles) {
                filtered = filtered.concat(trackedFiles);
            }
        }

        return filtered;
    }

    // Return a list of all tracked files
    public rawTrackedFilesList() {
        let rawList: string[] = [];
        this.trackedFilenames.forEach((value) => {
            rawList = rawList.concat(value);
        });

        return rawList;
    }

    // Extract the filename from a path.
    //
    // We are removing any suffix that is after the character '?'. The only reason this is done
    // is because we noticed that a non-negligible (~5%) amount of source paths from our customers
    // source maps contained query parameters.
    // We are assuming that the files may not actually be named with the interrogation mark but that
    // it is only an artifact of the build process. The query parameters look random. It looks
    // like it may be used as a trick to force a web browser to reload the file content.
    // The only side effect of doing that operation is that more tracked files paths may be sent
    // alongside the sourcemap which is not a problem.
    // Example: webpack:///./src/folder/ui/select.vue?821e
    private getFilename(s: string): string {
        let start = s.lastIndexOf('/');
        if (start === -1) {
            start = 0;
        } else {
            start++;
        }
        let end = s.lastIndexOf('?');
        if (end === -1 || end <= start) {
            end = s.length;
        }

        return s.substring(start, end);
    }
}
