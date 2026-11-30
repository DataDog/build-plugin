// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { Assign } from '@dd/core/types';

import type { RumInitConfiguration } from './browserSdkTypes';
import type { PrivacyOptions, PrivacyOptionsWithDefaults } from './privacy/types';
import type { ReactOptions, ReactOptionsWithDefaults } from './react/types';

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

export type RumOptions = {
    enable?: boolean;
    sdk?: SDKOptions;
    privacy?: PrivacyOptions;
    sourceCodeContext?: SourceCodeContextOptions;
    react?: ReactOptions;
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
    react?: ReactOptionsWithDefaults;
};

export type RumOptionsWithSdk = Assign<RumOptionsWithDefaults, { sdk: SDKOptionsWithDefaults }>;
