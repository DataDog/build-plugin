// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { realpathSync } from '@dd/core/helpers/fs';
import { getClosest } from '@dd/core/helpers/paths';
import path from 'path';

// Return the canonical root of the git repository that contains the build root.
export const getRepositoryRoot = (buildRoot: string): string | undefined => {
    const gitPath = getClosest(buildRoot, '.git');
    if (!gitPath) {
        return undefined;
    }

    const repositoryRoot = path.dirname(gitPath);
    return realpathSync(repositoryRoot);
};
