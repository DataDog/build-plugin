// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { Assign } from '@dd/core/types';

import type { RumInitConfiguration } from './browserSdkTypes';
import type { PrivacyOptions, PrivacyOptionsWithDefaults } from './privacy/types';

type DebugIdSourceCodeContextOptions = {
    debugId: true;
    service?: string;
    version?: string;
};

type ServiceVersionSourceCodeContextOptions = {
    debugId?: false;
    // Optional: when omitted, the validator falls back to the shared
    // top-level `metadata.service`. At least one of the two must be set.
    service?: string;
    version?: string;
};

export type SourceCodeContextOptions =
    | DebugIdSourceCodeContextOptions
    | ServiceVersionSourceCodeContextOptions;

export type PreviewBaselineQuery = {
    // Full URL of the baseline route; called with `auth.apiKey` and `auth.appKey`.
    url: string;
    applicationId: string;
    env?: string;
    window?: '1d' | '7d' | '30d';
    limit?: number;
    views?: string[];
    // Extra request headers, for instance to reach a test deployment.
    headers?: Record<string, string>;
    // Keys for this request only. Defaults to `auth.apiKey` and `auth.appKey`.
    auth?: { apiKey?: string; appKey?: string };
};

export type PreviewWidgetOptions = {
    enable?: boolean;
    // Path to a baseline JSON, relative to the build root. Merged under `baselineQuery` results.
    baseline?: string;
    // Fetches the baseline at build time with the build's API and application keys.
    baselineQuery?: PreviewBaselineQuery;
    // Commit sha the preview is tagged with. Defaults to the current git HEAD.
    version?: string;
    // Datadog site for explorer links. Defaults to `auth.site`.
    site?: string;
    // Views with fewer production sessions in the baseline show "no baseline".
    minSessions?: number;
};

export type PreviewWidgetOptionsWithDefaults = Assign<
    PreviewWidgetOptions,
    { enable: true; version: string; site: string; minSessions: number }
>;

export type RumOptions = {
    enable?: boolean;
    sdk?: SDKOptions;
    privacy?: PrivacyOptions;
    sourceCodeContext?: SourceCodeContextOptions;
    previewWidget?: PreviewWidgetOptions;
};

export type SDKOptions = Assign<
    RumInitConfiguration,
    {
        // We make clientToken optional because we'll try to fetch it via API if absent.
        clientToken?: string;
    }
>;

// Define the SDK options with known defaults.
export type SDKOptionsWithDefaults = Assign<
    SDKOptions,
    Pick<
        Required<SDKOptions>,
        | 'applicationId'
        | 'allowUntrustedEvents'
        | 'compressIntakeRequests'
        | 'defaultPrivacyLevel'
        | 'enablePrivacyForActionName'
        | 'sessionReplaySampleRate'
        | 'sessionSampleRate'
        | 'silentMultipleInit'
        | 'site'
        | 'startSessionReplayRecordingManually'
        | 'storeContextsAcrossPages'
        | 'telemetrySampleRate'
        | 'traceSampleRate'
        | 'trackingConsent'
        | 'trackLongTasks'
        | 'trackResources'
        | 'trackUserInteractions'
        | 'trackViewsManually'
    >
>;

export type RumOptionsWithDefaults = {
    sdk?: SDKOptionsWithDefaults;
    privacy?: PrivacyOptionsWithDefaults;
    sourceCodeContext?: SourceCodeContextOptions;
    previewWidget?: PreviewWidgetOptionsWithDefaults;
};

export type RumOptionsWithSdk = Assign<RumOptionsWithDefaults, { sdk: SDKOptionsWithDefaults }>;
