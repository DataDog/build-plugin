// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

export const EDGE = 8;
export const SNAP_MARGIN = 12;
export const KEY_STEP = 16;
export const CLICK_THRESHOLD = 4;

export type Point = { x: number; y: number };
export type Size = { w: number; h: number };
// 0: top left, 1: top right, 2: bottom left, 3: bottom right.
export type Corner = 0 | 1 | 2 | 3;

export const clamp = (point: Point, box: Size, viewport: Size): Point => ({
    x: Math.max(EDGE, Math.min(viewport.w - box.w - EDGE, point.x)),
    y: Math.max(EDGE, Math.min(viewport.h - box.h - EDGE, point.y)),
});

export const cornerPosition = (corner: Corner, box: Size, viewport: Size): Point => ({
    x: corner % 2 === 0 ? SNAP_MARGIN : viewport.w - box.w - SNAP_MARGIN,
    y: corner < 2 ? SNAP_MARGIN : viewport.h - box.h - SNAP_MARGIN,
});

export const nearestCorner = (point: Point, box: Size, viewport: Size): Corner => {
    const cx = point.x + box.w / 2;
    const cy = point.y + box.h / 2;
    let best: Corner = 3;
    let bestDistance = Infinity;
    for (const corner of [0, 1, 2, 3] as Corner[]) {
        const p = cornerPosition(corner, box, viewport);
        const distance = (p.x + box.w / 2 - cx) ** 2 + (p.y + box.h / 2 - cy) ** 2;
        if (distance < bestDistance) {
            bestDistance = distance;
            best = corner;
        }
    }
    return best;
};

// Keeps the corner the widget is anchored to in place when its size changes.
export const anchorResize = (point: Point, from: Size, to: Size, viewport: Size): Point => {
    const corner = nearestCorner(point, from, viewport);
    const right = corner % 2 === 1;
    const bottom = corner >= 2;
    return clamp(
        {
            x: right ? point.x + from.w - to.w : point.x,
            y: bottom ? point.y + from.h - to.h : point.y,
        },
        to,
        viewport,
    );
};
