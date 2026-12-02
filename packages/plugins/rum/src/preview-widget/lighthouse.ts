// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { doRequest } from '@dd/core/helpers/request';

type LighthouseAudit = { score?: number | null; scoreDisplayMode?: string };
export type LighthouseReport = {
    audits?: Record<string, LighthouseAudit | undefined>;
    categories?: Record<string, { auditRefs?: Array<{ id: string }> } | undefined>;
};
type Auth = { apiKey: string; appKey: string };
type BaselineViews = Record<string, { lighthouse?: Record<string, unknown> } | undefined>;

// Same rule as the RUM Optimization page: only scored audits below 0.9 fail.
const SCORED_MODES = new Set(['binary', 'numeric', 'metricSavings']);
const PASS_THRESHOLD = 0.9;
const CONCURRENCY = 4;
const TIMEOUT_MS = 15000;

export const getFailingAccessibilityAudits = (report: LighthouseReport): string[] =>
    (report.categories?.accessibility?.auditRefs ?? [])
        .map((ref) => ref.id)
        .filter((id) => {
            const audit = report.audits?.[id];
            return (
                !!audit &&
                SCORED_MODES.has(audit.scoreDisplayMode ?? '') &&
                (audit.score ?? 1) < PASS_THRESHOLD
            );
        });

// The artifacts route returns a signed URL to a blob whose first step carries the report.
export const fetchLighthouseReport = async (
    apiOrigin: string,
    testId: string,
    resultId: string,
    auth: Auth,
    fetchImpl: typeof fetch = fetch,
): Promise<LighthouseReport> => {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const artifactsUrl = await doRequest<unknown>({
        url: `${apiOrigin}/api/v1/synthetics/browser/tests/${encodeURIComponent(testId)}/results/${encodeURIComponent(resultId)}/artifacts`,
        method: 'POST',
        type: 'json',
        auth,
        retries: 1,
        signal,
        fetchImpl,
    });
    const blobUrl =
        typeof artifactsUrl === 'string' ? artifactsUrl : (artifactsUrl as { url?: string })?.url;
    if (!blobUrl) {
        throw new Error('The artifacts route returned no URL.');
    }
    // A signed URL: sending Datadog keys to it would leak them to the storage host.
    const response = await fetchImpl(blobUrl, { signal });
    if (!response.ok) {
        throw new Error(`Artifacts request failed with ${response.status}.`);
    }
    const artifacts = (await response.json()) as {
        stepArtifacts?: Array<{ lighthouseReport?: LighthouseReport }>;
    };
    const report = artifacts.stepArtifacts?.[0]?.lighthouseReport;
    if (!report) {
        throw new Error('The test result has no Lighthouse report.');
    }
    return report;
};

// Adds `failingAudits` to each view's Lighthouse block; a view whose report can't be read keeps the score only.
export const addFailingAudits = async (
    baseline: unknown,
    apiOrigin: string,
    auth: Auth,
    fetchImpl?: typeof fetch,
): Promise<string[]> => {
    const views = (baseline as { views?: BaselineViews })?.views ?? {};
    const pending = Object.entries(views).filter(
        ([, view]) =>
            typeof view?.lighthouse?.testId === 'string' &&
            typeof view?.lighthouse?.resultId === 'string' &&
            !Array.isArray(view?.lighthouse?.failingAudits),
    );
    const warnings: string[] = [];
    const worker = async () => {
        for (let next = pending.shift(); next; next = pending.shift()) {
            const [name, view] = next;
            const lighthouse = view!.lighthouse!;
            try {
                const report = await fetchLighthouseReport(
                    apiOrigin,
                    lighthouse.testId as string,
                    lighthouse.resultId as string,
                    auth,
                    fetchImpl,
                );
                lighthouse.failingAudits = getFailingAccessibilityAudits(report);
            } catch (error: any) {
                warnings.push(`No Lighthouse audit list for ${name}: ${error.message}`);
            }
        }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    return warnings;
};
