// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { RepositoryData } from '@dd/core/types';
import fs from 'fs';
import os from 'os';
import path from 'path';
import vm from 'vm';

import { CatalogueBuilder, getPageIds, withGit } from './catalogue';
import { resolveRouteSources } from './index';
import { flattenRoutes, joinRoutePath } from './routes';
import type { ModuleRoute } from './routes';
import { getReactRuntimeSnippet } from './runtime';
import { transformModule } from './transform';

const detect = (code: string): ModuleRoute[] =>
    transformModule({
        code,
        modulePath: 'src/router.jsx',
        absolutePath: '/repo/src/router.jsx',
        namespace: 'test',
    })?.routes ?? [];

// Leaf routes as `path: chain`, each chain link the first candidate as `source#imported` or `#id`.
const describeRoutes = (routes: ModuleRoute[]) =>
    flattenRoutes(routes).map((route) => {
        const chain = route.chain.map((candidates) => {
            const ref = candidates[0];
            return !ref ? '?' : 'id' in ref ? `#${ref.id}` : `${ref.source}#${ref.imported}`;
        });
        return `${route.path}${route.lazy ? ' (lazy)' : ''}: ${chain.join(' > ')}`;
    });

describe('React routes: route objects', () => {
    test('reads create*Router route objects, with nested, index and lazy routes', () => {
        const routes = detect(`
            import { createBrowserRouter } from '@datadog/browser-rum-react/react-router-v7';
            import { RootLayout } from './layout/RootLayout';
            import HomePage from './pages/HomePage';
            import * as Settings from './pages/settings';
            export const router = createBrowserRouter([
                {
                    path: '/',
                    Component: RootLayout,
                    children: [
                        { index: true, Component: HomePage },
                        { path: 'feed', lazy: async () => ({ Component: (await import('./pages/FeedPage')).FeedPage }) },
                        { path: 'settings', Component: Settings.Layout, children: [{ index: true, Component: Settings.Page }] },
                        { path: 'items/:id', element: jsx(ItemPage, {}) },
                    ],
                },
            ]);
            import { ItemPage } from './pages/ItemPage';
        `);
        expect(describeRoutes(routes)).toEqual([
            '/: ./layout/RootLayout#RootLayout > ./pages/HomePage#default',
            '/feed (lazy): ./layout/RootLayout#RootLayout > ./pages/FeedPage#FeedPage',
            '/settings: ./layout/RootLayout#RootLayout > ./pages/settings#Layout > ./pages/settings#Page',
            '/items/:id: ./layout/RootLayout#RootLayout > ./pages/ItemPage#ItemPage',
        ]);
    });

    test.each([
        ['returning the module', `() => import('./Page')`, './Page#Component'],
        [
            'then with a member',
            `() => import('./Page').then((m) => ({ Component: m.Feed }))`,
            './Page#Feed',
        ],
        [
            'then with a destructured parameter',
            `() => import('./Page').then(({ Feed }) => ({ Component: Feed }))`,
            './Page#Feed',
        ],
        [
            'a destructured await',
            `async () => { const { Feed: Page } = await import('./Page'); return { Component: Page }; }`,
            './Page#Feed',
        ],
        [
            'an awaited namespace',
            `async function () { const page = await import('./Page'); return { Component: page.Feed }; }`,
            './Page#Feed',
        ],
        [
            'a React Router 7 lazy object',
            `{ Component: async () => (await import('./Page')).Feed }`,
            './Page#Feed',
        ],
    ])('resolves a lazy route %s', (_description, lazy, expected) => {
        const routes = detect(`
            import { createHashRouter } from 'react-router';
            createHashRouter([{ path: '/feed', lazy: ${lazy} }]);
        `);
        expect(describeRoutes(routes)).toEqual([`/feed (lazy): ${expected}`]);
    });

    test('resolves React.lazy components to the module default export, or the named one', () => {
        const routes = detect(`
            import { lazy } from 'react';
            const Feed = lazy(() => import('./Feed'));
            const Search = React.lazy(() => import('./Search').then((m) => ({ default: m.SearchPage })));
            createMemoryRouter([
                { path: '/feed', element: jsx(Feed, {}) },
                { path: '/search', Component: Search },
            ]);
        `);
        expect(describeRoutes(routes)).toEqual([
            '/feed (lazy): ./Feed#default',
            '/search (lazy): ./Search#SearchPage',
        ]);
    });

    test('follows top-level arrays and spreads, and finds the page inside a wrapper element', () => {
        const routes = detect(`
            import { Suspense } from 'react';
            import { Page } from './Page';
            import { Other } from './Other';
            const children = [{ path: 'a', element: jsx(Suspense, { fallback: null, children: jsx(Page, {}) }) }];
            const routes = [{ path: '/x', children: [...children, { path: 'b', Component: Other }] }];
            useRoutes(routes);
        `);
        expect(flattenRoutes(routes).map((route) => route.path)).toEqual(['/x/a', '/x/b']);
        // The wrapper comes first: the catalogue picks the first candidate it knows.
        expect(flattenRoutes(routes)[0].chain[1]).toEqual([
            { source: 'react', imported: 'Suspense' },
            { source: './Page', imported: 'Page' },
        ]);
    });

    test('leaves out routes with a dynamic path, and layouts whose children are not static', () => {
        const routes = detect(`
            import { adminRoutes } from './admin';
            import { Admin } from './Admin';
            import { Page } from './Page';
            createBrowserRouter([
                { path: getPath(), Component: Page },
                { path: '/admin', Component: Admin, children: adminRoutes },
                { path: '/page', Component: Page },
            ]);
        `);
        expect(describeRoutes(routes)).toEqual(['/page: ./Page#Page']);
    });

    test('refers to components of the same module by ID', () => {
        const result = transformModule({
            code: `
                function Home() { return jsx('main', {}); }
                export const router = createBrowserRouter([{ path: '/', Component: Home }]);
            `,
            modulePath: 'src/router.jsx',
            absolutePath: '/repo/src/router.jsx',
            namespace: 'test',
        })!;
        const id = result.entries.components[0].id;
        expect(describeRoutes(result.routes)).toEqual([`/: #${id}`]);
    });

    test('reads routes whose lazy loaders asyncContext instruments', () => {
        const result = transformModule({
            code: `
                import { createBrowserRouter } from 'react-router';
                createBrowserRouter([{ path: '/feed', lazy: async () => ({ Component: (await import('./Feed')).Feed }) }]);
            `,
            modulePath: 'src/router.js',
            absolutePath: '/repo/src/router.js',
            namespace: 'test',
            asyncContext: true,
        })!;
        expect(result.code).toContain('$dd_m.k()');
        expect(describeRoutes(result.routes)).toEqual(['/feed (lazy): ./Feed#Feed']);
    });

    test('returns the routes of a module with nothing to instrument, unchanged', () => {
        const code = `import { createBrowserRouter } from 'react-router';\nimport { Home } from './Home';\nexport const router = createBrowserRouter([{ path: '/', Component: Home }]);\n`;
        const result = transformModule({
            code,
            modulePath: 'src/router.js',
            absolutePath: '/repo/src/router.js',
            namespace: 'test',
        })!;
        expect(result.code).toBe(code);
        expect(describeRoutes(result.routes)).toEqual(['/: ./Home#Home']);
    });
});

describe('React routes: route elements', () => {
    test('reads <Route> trees in createRoutesFromElements, compiled or as JSX', () => {
        const compiled = detect(`
            import { Root } from './Root';
            import { Home } from './Home';
            import { Feed } from './Feed';
            createBrowserRouter(createRoutesFromElements(
                jsxs(Route, { path: '/', element: jsx(Root, {}), children: [
                    jsx(Route, { index: true, element: jsx(Home, {}) }),
                    jsx(Route, { path: 'feed', lazy: () => import('./Feed') }),
                ] }),
            ));
        `);
        const raw = detect(`
            import { Root } from './Root';
            import { Home } from './Home';
            const routes = createRoutesFromElements(
                <Route path="/" element={<Root />}>
                    <Route index element={<Home />} />
                    <>
                        <Route path="feed" lazy={() => import('./Feed')} />
                    </>
                </Route>,
            );
            createBrowserRouter(routes);
        `);
        const expected = [
            '/: ./Root#Root > ./Home#Home',
            '/feed (lazy): ./Root#Root > ./Feed#Component',
        ];
        expect(describeRoutes(compiled)).toEqual(expected);
        expect(describeRoutes(raw)).toEqual(expected);
    });

    test('reads <Routes> in a component', () => {
        const routes = detect(`
            import { Home } from './Home';
            import { Search } from './Search';
            export function App() {
                return jsx(Routes, { children: [
                    jsx(Route, { path: '/', Component: Home }),
                    jsx(Route, { path: '/search', element: jsx(Search, {}) }),
                ] });
            }
        `);
        expect(describeRoutes(routes)).toEqual(['/: ./Home#Home', '/search: ./Search#Search']);
    });
});

describe('React routes: catalogue', () => {
    const MODULES = {
        root: '/repo/src/RootLayout.jsx',
        home: '/repo/src/HomePage.jsx',
        feed: '/repo/src/FeedPage.jsx',
        router: '/repo/src/router.jsx',
    };
    const transformFile = (absolutePath: string, code: string) =>
        transformModule({
            code,
            modulePath: absolutePath.replace('/repo/', ''),
            absolutePath,
            namespace: 'test',
        })!;
    const buildCatalogue = (routerCode: string) => {
        const builder = new CatalogueBuilder();
        const ids: Record<string, string> = {};
        for (const [name, file, code] of [
            ['RootLayout', MODULES.root, `export function RootLayout() { return jsx('div', {}); }`],
            [
                'HomePage',
                MODULES.home,
                `export default function HomePage() { return jsx('main', {}); }`,
            ],
            ['FeedPage', MODULES.feed, `export const FeedPage = () => jsx('main', {});`],
        ]) {
            const result = transformFile(file, code);
            builder.set(file, result.entries);
            ids[name] = result.entries.components[0].id;
        }
        const router = transformFile(MODULES.router, routerCode);
        builder.set(MODULES.router, router.entries, {
            routes: router.routes,
            sources: new Map([
                ['./RootLayout', MODULES.root],
                ['./HomePage', MODULES.home],
                ['./FeedPage', MODULES.feed],
            ]),
        });
        const header = { service: 'app', version: '1.0.0', namespace: 'test', plugin: 'test' };
        return { catalogue: builder.build(header), ids };
    };
    const ROUTER = `
        import { RootLayout } from './RootLayout';
        import HomePage from './HomePage';
        import { Missing } from './Missing';
        createBrowserRouter([{ path: '/', Component: RootLayout, children: [
            { index: true, Component: HomePage },
            { path: 'feed', lazy: async () => ({ Component: (await import('./FeedPage')).FeedPage }) },
            { path: 'gone', Component: Missing },
        ] }]);
    `;

    test('resolves route components to catalogue IDs and lists leaf routes by path', () => {
        const { catalogue, ids } = buildCatalogue(ROUTER);
        expect(catalogue.routes).toEqual([
            { path: '/', chain: [ids.RootLayout, ids.HomePage] },
            { path: '/feed', chain: [ids.RootLayout, ids.FeedPage], lazy: true },
            { path: '/gone', chain: [ids.RootLayout], unresolved: true },
        ]);
        expect(getPageIds(catalogue)).toEqual([ids.HomePage, ids.FeedPage]);
    });

    test('git data is added to the catalogue, outside the build ID', () => {
        const { catalogue } = buildCatalogue(ROUTER);
        const git = { remote: 'https://github.com/acme/app', hash: 'a'.repeat(40) };
        const withData = withGit(catalogue, git as RepositoryData);
        expect(withData.git).toEqual({ repository_url: git.remote, hash: git.hash });
        expect(withData.build_id).toBe(catalogue.build_id);
        expect(withGit(catalogue, undefined)).not.toHaveProperty('git');
    });

    test('routes are part of the build ID', () => {
        const before = buildCatalogue(ROUTER).catalogue.build_id;
        const after = buildCatalogue(ROUTER.replace("'feed'", "'news'")).catalogue.build_id;
        expect(after).not.toBe(before);
    });

    test('the runtime flags route leaf components as pages when they are stamped', () => {
        const sandbox: Record<string, unknown> = {};
        sandbox.globalThis = sandbox;
        vm.createContext(sandbox);
        vm.runInContext(`(() => {${getReactRuntimeSnippet('build', ['homepg01'])}})()`, sandbox);
        vm.runInContext(
            `globalThis.home = $dd_rc.s(function () {}, 'homepg01');
             globalThis.button = $dd_rc.s(function () {}, 'button01', 2);`,
            sandbox,
        );
        expect((sandbox.home as { $dd: unknown }).$dd).toEqual({ id: 'homepg01', f: 1 });
        expect((sandbox.button as { $dd: unknown }).$dd).toEqual({ id: 'button01', f: 2 });
        // A second build on the page adds its own pages to the runtime the first one defined.
        vm.runInContext(`(() => {${getReactRuntimeSnippet('other', ['otherpg1'])}})()`, sandbox);
        vm.runInContext(`globalThis.other = $dd_rc.s(function () {}, 'otherpg1', 2);`, sandbox);
        expect((sandbox.other as { $dd: unknown }).$dd).toEqual({ id: 'otherpg1', f: 3 });
    });
});

describe('React routes: paths', () => {
    test.each([
        ['/', undefined, '/'],
        ['/', '/', '/'],
        ['/', 'feed', '/feed'],
        ['/settings', 'profile/', '/settings/profile'],
        ['/settings', '/admin', '/admin'],
        ['/files', '*', '/files/*'],
    ])('joins %s and %s into %s', (parent, segment, expected) => {
        expect(joinRoutePath(parent, segment)).toBe(expected);
    });
});

describe('React routes: import sources', () => {
    const ROUTES: ModuleRoute[] = [
        {
            path: '/',
            components: [{ source: './Root', imported: 'Root' }],
            children: [
                {
                    index: true,
                    components: [{ source: './pages', imported: 'Home' }],
                    children: [],
                },
                { path: 'x', components: [{ source: '@app/x', imported: 'X' }], children: [] },
            ],
        },
    ];

    test('resolves relative sources on disk without a bundler resolver', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-react-routes-'));
        fs.writeFileSync(path.join(dir, 'Root.tsx'), '');
        fs.mkdirSync(path.join(dir, 'pages'));
        fs.writeFileSync(path.join(dir, 'pages', 'index.ts'), '');
        try {
            const { sources } = await resolveRouteSources({}, ROUTES, path.join(dir, 'router.tsx'));
            expect(Object.fromEntries(sources)).toEqual({
                './Root': path.join(dir, 'Root.tsx'),
                './pages': path.join(dir, 'pages', 'index.ts'),
            });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('uses the bundler resolver when the hook context has one', async () => {
        const ctx = { resolve: jest.fn(async (source: string) => ({ id: `/resolved/${source}` })) };
        const { sources } = await resolveRouteSources(ctx, ROUTES, '/repo/src/router.tsx');
        expect(sources.get('@app/x')).toBe('/resolved/@app/x');
        expect(ctx.resolve).toHaveBeenCalledWith('./Root', '/repo/src/router.tsx');
    });
});
