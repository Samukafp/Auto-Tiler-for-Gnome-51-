// Shared-edge hit shapes and a pure, local resize plan.
import {cellOf, rectOf, toFractions, moveBoundary, DRAG_FLOOR} from './cells.js';

export function findDividers(entries, gap) {
    if (gap <= 0)
        return []; // a native window edge remains usable; never steal app pixels
    const tiles = entries.map(e => ({id:e.id, rect:e.rect, frame:e.frame ?? e.rect,
        ...cellOf(e.rect, gap)}));
    const out = [];
    for (const a of tiles) {
        for (const b of tiles) {
            for (const axis of ['x', 'y']) {
                if (a === b || Math.abs(a[axis + '1'] - b[axis + '0']) > 2)
                    continue;
                const across = axis === 'x' ? 'y' : 'x';
                const length = axis === 'x' ? 'width' : 'height';
                const span = axis === 'x' ? 'height' : 'width';
                // Use the intersection of the planned seam and the real empty
                // gap: a slow or minimum-size client may still cover the seam.
                const start = Math.ceil(Math.max(a.rect[axis] + a.rect[length],
                    a.frame[axis] + a.frame[length]));
                const end = Math.floor(Math.min(b.rect[axis], b.frame[axis]));
                const size = Math.min(12, end - start);
                if (size < 1)
                    continue;
                const from = Math.ceil(Math.max(a.rect[across], b.rect[across],
                    a.frame[across], b.frame[across])) + 4;
                const to = Math.floor(Math.min(a.rect[across] + a.rect[span],
                    b.rect[across] + b.rect[span], a.frame[across] + a.frame[span],
                    b.frame[across] + b.frame[span])) - 4;
                if (to - from < 16)
                    continue;
                const at = start + Math.floor((end - start - size) / 2);
                const rect = axis === 'x'
                    ? {x:at, y:from, width:size, height:to-from}
                    : {x:from, y:at, width:to-from, height:size};
                out.push({key:`${a.id}:${b.id}:${axis}`, id:a.id, other:b.id, axis, rect});
            }
        }
    }
    return out;
}

export function planDivider(entries, group, {cell, gap}, id, axis, delta) {
    const original = new Map(entries.map(e => [e.id, cellOf(e.rect, gap)]));
    const start = original.get(id);
    if (!start || !['x','y'].includes(axis) || !Number.isFinite(delta))
        return null;
    const mins = new Map(group.map(r => [r.id, {
        width: Math.max(DRAG_FLOOR.width, r.minSize?.width ?? 0) + gap,
        height: Math.max(DRAG_FLOOR.height, r.minSize?.height ?? 0) + gap,
    }]));
    if (!moveBoundary(original, id, axis, 'end', start[axis + '1'] + delta, cell, mins))
        return null;
    return entries.map(e => ({
        id: e.id,
        from: e.rect,
        to: rectOf(original.get(e.id), gap),
        fractions: toFractions(original.get(e.id), cell),
    }));
}

export function elasticRect(from, to, axis) {
    const size = axis === 'x' ? 'width' : 'height';
    const delta = to[size] - from[size];
    const result = {...to};
    if (!delta)
        return result;
    const pull = Math.sign(delta) * Math.min(6, Math.abs(delta) * 0.10);
    result[size] += pull;
    if (Math.abs(to[axis] - from[axis]) > 0.5)
        result[axis] -= pull; // keep the opposite edge fixed
    return result;
}
