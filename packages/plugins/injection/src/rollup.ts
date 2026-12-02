// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { INJECTED_FILE } from '@dd/core/constants';
import { isInjectionFile } from '@dd/core/helpers/plugins';
import type { Logger, PluginOptions } from '@dd/core/types';
import { InjectPosition } from '@dd/core/types';
import MagicString from 'magic-string';
import path from 'path';
import type { NormalizedOutputOptions, RenderChunkHook, RenderedChunk } from 'rollup';

import { getContentToInject, isFileSupported, warnUnsupportedFile } from './helpers';
import type { ContentsToInject } from './types';

// Use "INJECTED_FILE" so it get flagged by isInjectionFile().
const TO_INJECT_ID = INJECTED_FILE;
const TO_INJECT_SUFFIX = '?inject-proxy';

// The capability exposed by Rolldown's renderChunk meta when nativeMagicString is enabled.
// Keep this structural so Rollup and Vite do not need a dependency on Rolldown.
interface NativeMagicString {
    prepend(content: string): unknown;
    append(content: string): unknown;
}

type RenderChunkMeta = Parameters<RenderChunkHook>[3];

export const getRollupPlugin = (log: Logger, contentsToInject: ContentsToInject) => {
    // Rollup's public hook type only describes the string result. Rolldown can
    // also accept a native MagicString when it supplies one in the hook metadata.
    function renderChunk(...args: Parameters<RenderChunkHook>): ReturnType<RenderChunkHook>;
    // eslint-disable-next-line no-redeclare -- TypeScript overload for Rollup compatibility.
    function renderChunk(
        code: string,
        chunk: RenderedChunk,
        _options: NormalizedOutputOptions,
        meta?: RenderChunkMeta & { magicString?: NativeMagicString },
    ): ReturnType<RenderChunkHook> | { code: NativeMagicString } {
        const { base, ext } = path.parse(chunk.fileName);
        if (!isFileSupported(ext)) {
            warnUnsupportedFile(log, ext, base);
            return null;
        }

        const banner = getContentToInject(contentsToInject, InjectPosition.BEFORE, {
            sourceOrHash: code,
            fileName: chunk.fileName,
            isEntry: chunk.isEntry,
        });
        const footer = getContentToInject(contentsToInject, InjectPosition.AFTER, {
            sourceOrHash: code,
            fileName: chunk.fileName,
            isEntry: chunk.isEntry,
        });

        if (!banner && !footer) {
            return null;
        }

        // The getter copies the chunk, so read it only for nonempty injections.
        const s = meta?.magicString ?? new MagicString(code);
        if (banner) {
            s.prepend(`${banner}\n`);
        }
        if (footer) {
            s.append(`\n${footer}`);
        }

        if (!(s instanceof MagicString)) {
            // Rolldown generates the source map from the native object.
            return { code: s };
        }
        return {
            code: s.toString(),
            map: s.generateMap({ file: chunk.fileName, hires: 'boundary' }),
        };
    }

    return {
        renderChunk: {
            // Injections surround the complete chunk, and callbacks need its transformed code.
            order: 'post',
            handler: renderChunk,
        },
        async resolveId(source, importer, options) {
            if (isInjectionFile(source)) {
                // It is important that side effects are always respected for injections, otherwise using
                // "treeshake.moduleSideEffects: false" may prevent the injection from being included.
                return { id: source, moduleSideEffects: true };
            }
            if (options.isEntry && getContentToInject(contentsToInject, InjectPosition.MIDDLE)) {
                // Skip HTML entries - Vite handles these specially via transformIndexHtml
                // The proxy mechanism breaks Vite's HTML->module tracking
                if (source.endsWith('.html')) {
                    return null;
                }
                // Determine what the actual entry would have been.
                const resolution = await this.resolve(source, importer, options);
                // If it cannot be resolved or is external, just return it so that Rollup can display an error
                if (!resolution || resolution.external) {
                    return resolution;
                }
                // In the load hook of the proxy, we need to know if the
                // entry has a default export. There, however, we no longer
                // have the full "resolution" object that may contain
                // meta-data from other plugins that is only added on first
                // load. Therefore we trigger loading here.
                const moduleInfo = await this.load(resolution);
                // We need to make sure side effects in the original entry
                // point are respected even for
                // treeshake.moduleSideEffects: false. "moduleSideEffects"
                // is a writable property on ModuleInfo.
                moduleInfo.moduleSideEffects = true;
                // It is important that the new entry does not start with
                // \0 and has the same directory as the original one to not
                // mess up relative external import generation. Also
                // keeping the name and just adding a "?query" to the end
                // ensures that preserveModules will generate the original
                // entry name for this entry.
                return `${resolution.id}${TO_INJECT_SUFFIX}`;
            }
            return null;
        },
        load(id) {
            if (isInjectionFile(id)) {
                // Replace with injection content.
                return getContentToInject(contentsToInject, InjectPosition.MIDDLE);
            }
            if (id.endsWith(TO_INJECT_SUFFIX)) {
                const entryId = id.slice(0, -TO_INJECT_SUFFIX.length);
                // We know ModuleInfo.hasDefaultExport is reliable because we awaited this.load in resolveId
                const info = this.getModuleInfo(entryId);
                let code = `import ${JSON.stringify(TO_INJECT_ID)};\nexport * from ${JSON.stringify(entryId)};`;
                // Namespace reexports do not reexport default, so we need special handling here
                if (info?.hasDefaultExport) {
                    code += `export { default } from ${JSON.stringify(entryId)};`;
                }
                return code;
            }
            return null;
        },
    } satisfies NonNullable<PluginOptions['rollup']>;
};
