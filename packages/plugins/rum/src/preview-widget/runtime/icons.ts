// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

const RUM_PATH =
    'M56,184H4V104H56ZM20,168H40V120H20ZM112,56H24V88H40V72H96v80H72v16h40ZM184,8H40V40H56V24H168v80H128v16h56Z';

const stroke = (inner: string, size: number, className = '') =>
    `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${className ? ` class="${className}"` : ''}>${inner}</svg>`;

export const rumIcon = (size: number) =>
    `<svg viewBox="0 0 192 192" width="${size}" height="${size}" fill="currentColor" aria-hidden="true"><path d="${RUM_PATH}"/></svg>`;

export const gripIcon = (size: number) =>
    `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor" aria-hidden="true"><circle cx="9" cy="6" r="1.7"/><circle cx="15" cy="6" r="1.7"/><circle cx="9" cy="12" r="1.7"/><circle cx="15" cy="12" r="1.7"/><circle cx="9" cy="18" r="1.7"/><circle cx="15" cy="18" r="1.7"/></svg>`;

export const minusIcon = (size: number) => stroke('<path d="M5 12h14"/>', size);

export const externalIcon = (size: number) =>
    stroke(
        '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
        size,
    );

export const spinnerIcon = (size: number) =>
    stroke('<path d="M12 3a9 9 0 1 0 9 9"/>', size, 'spin');

export const alertIcon = (size: number) =>
    stroke('<path d="M12 3 2.5 20h19L12 3z"/><path d="M12 10v5M12 18v.01"/>', size);
