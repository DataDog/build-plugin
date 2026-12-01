// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { anchorResize, clamp, cornerPosition, nearestCorner } from './position';

const viewport = { w: 1000, h: 800 };

describe('Preview widget position', () => {
    test('Should keep the widget 8 px inside the viewport', () => {
        expect(clamp({ x: -50, y: 900 }, { w: 100, h: 40 }, viewport)).toEqual({ x: 8, y: 752 });
    });

    test('Should snap to the nearest corner with a 12 px margin', () => {
        const box = { w: 100, h: 40 };
        const corner = nearestCorner({ x: 700, y: 600 }, box, viewport);
        expect(corner).toBe(3);
        expect(cornerPosition(corner, box, viewport)).toEqual({ x: 888, y: 748 });
    });

    test('Should grow from the anchored bottom right corner', () => {
        expect(
            anchorResize({ x: 888, y: 748 }, { w: 100, h: 40 }, { w: 310, h: 300 }, viewport),
        ).toEqual({ x: 678, y: 488 });
    });

    test('Should grow from the anchored top left corner', () => {
        expect(
            anchorResize({ x: 12, y: 12 }, { w: 100, h: 40 }, { w: 310, h: 300 }, viewport),
        ).toEqual({ x: 12, y: 12 });
    });
});
