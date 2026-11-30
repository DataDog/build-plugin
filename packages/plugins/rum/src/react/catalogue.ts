// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { createHash } from 'crypto';

import { BUILD_ID_LENGTH, CATALOGUE_SCHEMA_VERSION } from './constants';
import type { Catalogue, ModuleEntries } from './types';

type CatalogueHeader = { service: string; version: string; namespace: string; plugin: string };

// Collects each module's entries as modules are transformed. A module transformed again (watch
// mode) replaces its previous entries.
export class CatalogueBuilder {
    private readonly modules = new Map<string, ModuleEntries>();

    set(moduleId: string, entries: ModuleEntries) {
        this.modules.set(moduleId, entries);
    }

    delete(moduleId: string) {
        this.modules.delete(moduleId);
    }

    get componentCount() {
        let count = 0;
        for (const entries of this.modules.values()) {
            count += entries.components.length;
        }
        return count;
    }

    build(header: CatalogueHeader): Catalogue {
        const all: ModuleEntries = { components: [], hooks: [], contexts: [] };
        for (const entries of this.modules.values()) {
            all.components.push(...entries.components);
            all.hooks.push(...entries.hooks);
            all.contexts.push(...entries.contexts);
        }
        const byId = <T extends { id: string }>(a: T, b: T) => a.id.localeCompare(b.id);
        all.components.sort(byId);
        all.hooks.sort(byId);
        all.contexts.sort(byId);

        // The build ID is the hash of everything that resolution depends on, so identical builds
        // share it and any change to the catalogue gives a new one.
        const body = { ...header, schema: CATALOGUE_SCHEMA_VERSION, ...all };
        const buildId = createHash('sha256')
            .update(JSON.stringify(body))
            .digest('hex')
            .slice(0, BUILD_ID_LENGTH);

        return {
            schema: CATALOGUE_SCHEMA_VERSION,
            build_id: buildId,
            service: header.service,
            version: header.version,
            namespace: header.namespace,
            plugin: header.plugin,
            ...all,
        };
    }

    findCollisions(): string[] {
        const keysById = new Map<string, Set<string>>();
        for (const entries of this.modules.values()) {
            for (const symbol of [...entries.components, ...entries.hooks, ...entries.contexts]) {
                const keys = keysById.get(symbol.id) ?? new Set<string>();
                keys.add(`${symbol.file};${symbol.name}`);
                keysById.set(symbol.id, keys);
            }
        }
        return [...keysById.entries()].filter(([, keys]) => keys.size > 1).map(([id]) => id);
    }
}
