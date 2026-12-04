// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { RepositoryData } from '@dd/core/types';
import { createHash } from 'crypto';

import { BUILD_ID_LENGTH, CATALOGUE_SCHEMA_VERSION } from './constants';
import { flattenRoutes } from './routes';
import type { ModuleRoute, RouteComponentRef } from './routes';
import type { Catalogue, CatalogueRoute, ModuleEntries } from './types';

type CatalogueHeader = { service: string; version: string; namespace: string; plugin: string };

// A module's routes, with the module ID each import source resolved to.
export type ModuleRoutes = { routes: ModuleRoute[]; sources: Map<string, string> };

// Collects each module's entries as modules are transformed. A module transformed again (watch
// mode) replaces its previous entries.
export class CatalogueBuilder {
    private readonly modules = new Map<string, ModuleEntries>();
    private readonly routes = new Map<string, ModuleRoutes>();

    set(moduleId: string, entries: ModuleEntries, routes?: ModuleRoutes) {
        this.modules.set(moduleId, entries);
        if (routes) {
            this.routes.set(moduleId, routes);
        } else {
            this.routes.delete(moduleId);
        }
    }

    delete(moduleId: string) {
        this.modules.delete(moduleId);
        this.routes.delete(moduleId);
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
        const routes = this.buildRoutes(new Set(all.components.map((component) => component.id)));

        // The build ID is the hash of everything that resolution depends on, so identical builds
        // share it and any change to the catalogue gives a new one.
        const body = { ...header, schema: CATALOGUE_SCHEMA_VERSION, ...all, routes };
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
            routes,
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

    // Leaf routes, sorted by path, each candidate list resolved to its first catalogued component.
    private buildRoutes(componentIds: Set<string>): CatalogueRoute[] {
        const byKey = new Map<string, CatalogueRoute>();
        for (const { routes, sources } of this.routes.values()) {
            const resolve = (ref: RouteComponentRef) => {
                if ('id' in ref) {
                    return componentIds.has(ref.id) ? ref.id : undefined;
                }
                const moduleId = sources.get(ref.source);
                return moduleId ? this.findExport(moduleId, ref.imported) : undefined;
            };
            for (const flat of flattenRoutes(routes)) {
                const ids = flat.chain.map((candidates) =>
                    candidates.map(resolve).find((id) => id !== undefined),
                );
                const route: CatalogueRoute = {
                    path: flat.path,
                    chain: ids.filter((id): id is string => id !== undefined),
                    ...(flat.lazy && { lazy: true }),
                    ...(ids[ids.length - 1] === undefined && { unresolved: true }),
                };
                byKey.set(JSON.stringify(route), route);
            }
        }
        return [...byKey.values()].sort(
            (a, b) =>
                a.path.localeCompare(b.path) || a.chain.join(',').localeCompare(b.chain.join(',')),
        );
    }

    // The component a module exports under `name`, else its component of that name.
    private findExport(moduleId: string, name: string): string | undefined {
        const components = this.modules.get(moduleId)?.components ?? [];
        const exported = components.find((component) => component.export === name);
        if (exported || name === 'default') {
            return exported?.id;
        }
        return components.find((component) => component.name === name)?.id;
    }
}

// Route leaf components, flagged as pages on their stamps.
export const getPageIds = (catalogue: Catalogue): string[] => [
    ...new Set(
        catalogue.routes
            .filter((route) => !route.unresolved && route.chain.length)
            .map((route) => route.chain[route.chain.length - 1]),
    ),
];

// Git data is provenance, not resolution input: it stays out of the build ID, so identical
// catalogues built from different commits share it.
export const withGit = (catalogue: Catalogue, git: RepositoryData | undefined): Catalogue =>
    git?.remote && git.hash
        ? { ...catalogue, git: { repository_url: git.remote, hash: git.hash } }
        : catalogue;
