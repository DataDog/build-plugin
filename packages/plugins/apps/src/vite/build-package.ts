// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { getDDEnvValue } from '@dd/core/helpers/env';
import { rm } from '@dd/core/helpers/fs';
import type { GlobalContext } from '@dd/core/types';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';

import { createArchive } from '../archive';
import type { Asset } from '../assets';
import { collectAssets } from '../assets';
import { toConnectionLabelFields } from '../backend/connection-labels';
import { encodeQueryName } from '../backend/encodeQueryName';
import type { BuiltBackendFunction } from '../backend/types';
import { ARCHIVE_FILENAME, PLUGIN_NAME } from '../constants';
import type { AppsManifest, AppsOptionsWithDefaults, AppsParameterSchema } from '../types';

export const MANIFEST_DIR_PREFIX = 'dd-apps-manifest-';

export interface BuildAppPackageOptions {
    backendOutputs: Map<string, string>;
    backendFunctions: BuiltBackendFunction[];
    context: GlobalContext;
    options: AppsOptionsWithDefaults;
    /** The app's complete tag list, written to the manifest as is. */
    tags: string[];
    /** The app's parameter declaration; empty clears any earlier one. */
    parameters?: AppsParameterSchema[];
}

function buildManifest(
    backendFunctions: BuiltBackendFunction[],
    tags: string[],
    parameters: AppsParameterSchema[] | undefined,
): AppsManifest {
    const functions: AppsManifest['backend']['functions'] = {};
    for (const func of backendFunctions) {
        const labelFields = toConnectionLabelFields(func.connectionLabels);
        functions[encodeQueryName(func)] = {
            allowedConnectionIds: [...func.allowedConnectionIds],
            ...labelFields,
            ...func.triggerConfig,
        };
    }

    return {
        tags,
        // Omitted only when the caller has no declaration to report, which
        // tells the uploader to keep the stored one.
        ...(parameters === undefined ? {} : { inputSchema: { parameters } }),
        backend: { functions },
    };
}

async function writeManifestFile(
    manifest: AppsManifest,
): Promise<{ manifestAsset: Asset; cleanup: () => Promise<void> }> {
    const tmpRoot = os.tmpdir();
    const manifestDirPrefix = path.join(tmpRoot, MANIFEST_DIR_PREFIX);
    const manifestDir = await fsp.mkdtemp(manifestDirPrefix);
    const manifestPath = path.join(manifestDir, 'manifest.json');
    try {
        const manifestJson = JSON.stringify(manifest, null, 2);
        await fsp.writeFile(manifestPath, manifestJson);
    } catch (error) {
        await rm(manifestDir);
        throw error;
    }
    return {
        manifestAsset: { absolutePath: manifestPath, relativePath: 'manifest.json' },
        cleanup: () => rm(manifestDir),
    };
}

export async function buildAppPackage({
    backendOutputs,
    backendFunctions,
    context,
    options,
    tags,
    parameters,
}: BuildAppPackageOptions): Promise<string | undefined> {
    const log = context.getLogger(PLUGIN_NAME);
    const {
        buildRoot,
        bundler: { outDir },
    } = context;
    const defaultArchivePath = path.join(outDir, ARCHIVE_FILENAME);
    const packageDirectory = path.resolve(getDDEnvValue('APPS_PACKAGE_DIR') || outDir);
    const archivePath = path.join(packageDirectory, ARCHIVE_FILENAME);

    // Remove stale package outputs before collecting assets so that previous
    // archive files don't alter the common-prefix computation used to strip
    // the output directory from asset paths.
    await Promise.all([
        fsp.rm(archivePath, { force: true }),
        fsp.rm(defaultArchivePath, { force: true }),
    ]);

    const relativeOutdir = path.relative(buildRoot, outDir);
    const assets = await collectAssets([...options.include, `${relativeOutdir}/**/*`], buildRoot);
    if (assets.length === 0 && backendOutputs.size === 0) {
        log.debug('No assets to package.');
        return undefined;
    }

    await fsp.mkdir(packageDirectory, { recursive: true });

    let cleanupManifest: (() => Promise<void>) | undefined;
    try {
        const generatedPaths = new Set([archivePath, defaultArchivePath]);
        const backendPaths = new Set(backendOutputs.values());
        const excludedMaps: string[] = [];
        const frontendAssets = assets
            .filter((asset) => !generatedPaths.has(path.resolve(asset.absolutePath)))
            .filter((asset) => !backendPaths.has(asset.absolutePath))
            .filter((asset) => {
                if (!options.excludeSourcemaps || !asset.relativePath.endsWith('.map')) {
                    return true;
                }
                excludedMaps.push(asset.relativePath);
                return false;
            })
            .map((asset) => ({
                ...asset,
                relativePath: `frontend/${asset.relativePath}`,
            }));
        if (excludedMaps.length > 0) {
            log.debug(
                `Left ${excludedMaps.length} sourcemap(s) out of the package (excludeSourcemaps): ${excludedMaps.join(', ')}.`,
            );
        }
        const packageAssets: Asset[] = [...frontendAssets];
        for (const [bundleName, absolutePath] of backendOutputs) {
            packageAssets.push({
                absolutePath,
                relativePath: `backend/${bundleName}.js`,
            });
        }
        const tagList = tags.length > 0 ? tags.join(', ') : '(none)';
        log.debug(`App tags: ${tagList}.`);
        const manifestContents = buildManifest(backendFunctions, tags, parameters);
        const manifest = await writeManifestFile(manifestContents);
        cleanupManifest = manifest.cleanup;
        packageAssets.push(manifest.manifestAsset);
        const archive = await createArchive(packageAssets, archivePath);
        const compressedMb = (archive.size / 1_000_000).toFixed(2);
        const decompressedMb = (archive.decompressedSize / 1_000_000).toFixed(2);
        log.info(
            `App package size: ${archive.assets.length} files, ${compressedMb} MB compressed, ${decompressedMb} MB decompressed.`,
        );
        log.info(`App package written to ${archive.archivePath}.`);
        return archive.archivePath;
    } finally {
        await cleanupManifest?.();
    }
}
