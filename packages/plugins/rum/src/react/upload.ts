// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { Logger } from '@dd/core/types';

import type { Catalogue, Ranges } from './types';

// POC upload: a JSON POST to the URL from DD_REACT_CATALOGUE_INTAKE_URL. There is no Datadog
// intake for catalogues yet. A failed upload never fails the build.
export const uploadCatalogue = async (url: string, catalogue: Catalogue, log: Logger) => {
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(catalogue),
        });
        if (!response.ok) {
            log.warn(`React catalogue upload to ${url} failed: HTTP ${response.status}`);
            return;
        }
        log.info(
            `React catalogue ${catalogue.build_id} uploaded (${catalogue.components.length} components)`,
        );
    } catch (error) {
        log.warn(`React catalogue upload to ${url} failed: ${error}`);
    }
};

// Chunk ranges go to `<catalogue intake URL>/ranges`, keyed by build ID and chunk file.
export const getRangesIntakeUrl = (catalogueUrl: string) =>
    `${catalogueUrl.replace(/\/+$/, '')}/ranges`;

export const uploadRanges = async (url: string, ranges: Ranges, log: Logger) => {
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(ranges),
        });
        if (!response.ok) {
            log.warn(`React chunk ranges upload to ${url} failed: HTTP ${response.status}`);
            return;
        }
        log.info(`React chunk ranges ${ranges.build_id} uploaded (${ranges.chunks.length} chunks)`);
    } catch (error) {
        log.warn(`React chunk ranges upload to ${url} failed: ${error}`);
    }
};
