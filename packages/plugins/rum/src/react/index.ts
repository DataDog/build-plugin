// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { getDDEnvValue } from '@dd/core/helpers/env';
import type { ChunkInfo, GlobalContext, PluginOptions } from '@dd/core/types';
import { getFunctionIdPath, getRepositoryRoot, stripQuery } from '@dd/live-debugger-plugin/paths';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import type { SourceMapInput } from '@jridgewell/trace-mapping';
import fs from 'fs';
import path from 'path';

import { CatalogueBuilder, getPageIds, withGit } from './catalogue';
import type { ModuleRoutes } from './catalogue';
import { PLUGIN_NAME, RESOLVED_RUNTIME_MODULE_ID, RUNTIME_MODULE_ID } from './constants';
import { buildRanges } from './ranges';
import type { ModuleRoute } from './routes';
import { getReactRuntimeSnippet } from './runtime';
import { getRuntimeModuleCode, transformModule } from './transform';
import type { PositionMapper } from './transform';
import type { Catalogue, ReactOptionsWithDefaults } from './types';
import { getRangesIntakeUrl, uploadCatalogue, uploadRanges } from './upload';

const JS_OUTPUT_TYPES = new Set(['js', 'mjs', 'cjs']);

// `react-catalogue.json` → `react-ranges.json`, `<name>.json` → `<name>.ranges.json`.
export const getRangesFile = (catalogueFile: string) =>
    path.basename(catalogueFile) === 'react-catalogue.json'
        ? path.join(path.dirname(catalogueFile), 'react-ranges.json')
        : catalogueFile.replace(/(\.json)?$/, '.ranges.json');

export { PLUGIN_NAME };

export const getReactPlugin = (options: ReactOptionsWithDefaults, context: GlobalContext) => {
    const log = context.getLogger(PLUGIN_NAME);
    const builder = new CatalogueBuilder();
    let repositoryRoot: string | undefined;
    const getPackageName = createPackageNameResolver();
    // Built lazily once every module is transformed: the chunk banners and the upload share it.
    let catalogue: Catalogue | undefined;

    const getCatalogue = () => {
        catalogue ??= builder.build({
            service: options.service,
            version: options.version,
            namespace: options.namespace,
            plugin: `${context.bundler.name}-plugin@${context.version}`,
        });
        return catalogue;
    };

    const plugin: PluginOptions = {
        name: PLUGIN_NAME,
        // After TypeScript, JSX and the React Compiler, like the Live Debugger transform.
        enforce: 'post',
        resolveId(id) {
            return id === RUNTIME_MODULE_ID ? RESOLVED_RUNTIME_MODULE_ID : null;
        },
        load(id) {
            return id === RESOLVED_RUNTIME_MODULE_ID ? getRuntimeModuleCode() : null;
        },
        transform: {
            filter: { id: { include: options.include, exclude: options.exclude } },
            async handler(code, id) {
                repositoryRoot ??= getRepositoryRoot(context.buildRoot) ?? context.buildRoot;
                try {
                    const appPackage = getPackageName(path.join(context.buildRoot, 'index.js'));
                    const modulePackage = getPackageName(stripQuery(id));
                    const result = transformModule({
                        code,
                        modulePath: getFunctionIdPath(id, repositoryRoot),
                        absolutePath: stripQuery(id),
                        namespace: options.namespace,
                        asyncContext: options.asyncContext,
                        library: modulePackage !== appPackage ? modulePackage : undefined,
                        toOriginalPosition: getPositionMapper(this),
                    });
                    catalogue = undefined;
                    if (!result) {
                        builder.delete(id);
                        return null;
                    }
                    const routes = result.routes.length
                        ? await resolveRouteSources(this, result.routes, id)
                        : undefined;
                    builder.set(id, result.entries, routes);
                    return result.code === code ? null : { code: result.code, map: result.map };
                } catch (error) {
                    log.error(`React component instrumentation failed in ${id}: ${error}`, {
                        forward: true,
                    });
                    return null;
                }
            },
        },
        async writeBundle() {
            // The git plugin collects git data while the build runs.
            await context.gitReady;
            const final = withGit(getCatalogue(), context.git);
            for (const id of builder.findCollisions()) {
                log.error(`React component ID collision on ${id}`);
            }

            await fs.promises.mkdir(path.dirname(options.catalogue.outputFile), {
                recursive: true,
            });
            await fs.promises.writeFile(
                options.catalogue.outputFile,
                `${JSON.stringify(final, null, 2)}\n`,
            );
            log.info(
                `React catalogue ${final.build_id}: ${final.components.length} components, ${final.hooks.length} hooks, ${final.contexts.length} contexts, ${final.routes.length} routes`,
            );

            const intakeUrl = getDDEnvValue('REACT_CATALOGUE_INTAKE_URL');
            if (options.catalogue.upload && intakeUrl) {
                await uploadCatalogue(intakeUrl, final, log);
            }
        },
        // The emitted chunks as written, after minification and injections.
        async buildReport(report) {
            await context.artifactsReady;
            const timer = log.time('react chunk ranges');
            try {
                const outDir = context.bundler.outDir;
                const chunks = await Promise.all(
                    (report.outputs ?? [])
                        .filter((output) => JS_OUTPUT_TYPES.has(output.type))
                        .map(async (output) => ({
                            file: path.relative(outDir, output.filepath).split(path.sep).join('/'),
                            code: await fs.promises.readFile(output.filepath, 'utf8'),
                        })),
                );
                const ranges = buildRanges(getCatalogue(), chunks);
                const rangesFile = getRangesFile(options.catalogue.outputFile);
                await fs.promises.mkdir(path.dirname(rangesFile), { recursive: true });
                await fs.promises.writeFile(rangesFile, `${JSON.stringify(ranges)}\n`);
                const count = ranges.chunks.reduce((sum, chunk) => sum + chunk.ranges.length, 0);
                log.info(
                    `React chunk ranges ${ranges.build_id}: ${count} ranges in ${ranges.chunks.length} chunks`,
                );

                const intakeUrl = getDDEnvValue('REACT_CATALOGUE_INTAKE_URL');
                if (options.catalogue.upload && intakeUrl) {
                    await uploadRanges(getRangesIntakeUrl(intakeUrl), ranges, log);
                }
            } catch (error) {
                log.warn(`React chunk ranges failed: ${error}`);
            } finally {
                timer.end();
            }
        },
    };

    return {
        plugin,
        // Evaluated when chunks are rendered, after every module is transformed. Chunks that load
        // after the page (lazy routes, the SDK's lazy chunks) find the runtime already defined.
        getRuntimeSnippet: (chunk?: ChunkInfo) =>
            chunk?.isInitial === false
                ? ''
                : getReactRuntimeSnippet(getCatalogue().build_id, getPageIds(getCatalogue())),
    };
};

type ResolveContext = {
    resolve?: (source: string, importer: string) => Promise<{ id: string } | null | undefined>;
};

const RESOLVE_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs'];

// Resolves the import sources route components reference to module IDs, with the bundler's
// resolver when the hook context has one (Rollup, Vite), else relative paths on disk.
export async function resolveRouteSources(
    ctx: unknown,
    routes: ModuleRoute[],
    importer: string,
): Promise<ModuleRoutes> {
    const sourceSet = new Set<string>();
    const collect = (route: ModuleRoute) => {
        for (const ref of route.components) {
            if ('source' in ref) {
                sourceSet.add(ref.source);
            }
        }
        route.children.forEach(collect);
    };
    routes.forEach(collect);

    const { resolve } = ctx as ResolveContext;
    const sources = new Map<string, string>();
    await Promise.all(
        [...sourceSet].map(async (source) => {
            let resolved: string | undefined;
            try {
                resolved = (await resolve?.call(ctx, source, importer))?.id;
            } catch {
                resolved = undefined;
            }
            resolved ??= resolveOnDisk(source, stripQuery(importer));
            if (resolved) {
                sources.set(source, resolved);
            }
        }),
    );
    return { routes, sources };
}

function resolveOnDisk(source: string, importer: string): string | undefined {
    if (!source.startsWith('.')) {
        return undefined;
    }
    const base = path.resolve(path.dirname(importer), source);
    const candidates = [
        base,
        ...RESOLVE_EXTENSIONS.map((extension) => `${base}${extension}`),
        ...RESOLVE_EXTENSIONS.map((extension) => path.join(base, `index${extension}`)),
    ];
    return candidates.find((candidate) => {
        try {
            return fs.statSync(candidate).isFile();
        } catch {
            return false;
        }
    });
}

// Maps positions in the code the transform receives back to the original source, through the
// source map of the earlier transforms when the bundler exposes it.
function getPositionMapper(ctx: {
    getNativeBuildContext?: () => unknown;
    getCombinedSourcemap?: () => SourceMapInput;
}): PositionMapper | undefined {
    try {
        // webpack and rspack: the previous loader's map. Rollup and Vite: unplugin passes the hook to
        // the bundler as is, so `this` is the bundler's transform context.
        const native = ctx.getNativeBuildContext?.() as
            | { inputSourceMap?: SourceMapInput }
            | undefined;
        const map = native?.inputSourceMap ?? ctx.getCombinedSourcemap?.();
        if (!map) {
            return undefined;
        }
        const traceMap = new TraceMap(map);
        return (line, column) => {
            const position = originalPositionFor(traceMap, { line, column });
            return position.line === null ? undefined : [position.line, position.column ?? 0];
        };
    } catch {
        return undefined;
    }
}

// The `name` of the nearest package.json above a file, cached per directory.
function createPackageNameResolver() {
    const byDirectory = new Map<string, string | undefined>();
    const resolve = (directory: string): string | undefined => {
        if (byDirectory.has(directory)) {
            return byDirectory.get(directory);
        }
        let name: string | undefined;
        try {
            const manifest = JSON.parse(
                fs.readFileSync(path.join(directory, 'package.json'), 'utf8'),
            ) as { name?: string };
            name = manifest.name;
        } catch {
            const parent = path.dirname(directory);
            name = parent === directory ? undefined : resolve(parent);
        }
        byDirectory.set(directory, name);
        return name;
    };
    return (filePath: string) => resolve(path.dirname(filePath));
}
