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
                // Track the gap the user sees, not the old gap position.
                // Keep it near the planned divider and never intercept a client.
                const plannedStart = a.rect[axis] + a.rect[length];
                const plannedEnd = b.rect[axis];
                const actualStart = a.frame[axis] + a.frame[length];
                const actualEnd = b.frame[axis];
                const drift = 12;
                if (Math.abs(actualStart-plannedStart) > drift ||
                    Math.abs(actualEnd-plannedEnd) > drift)
                    continue;
                const start = Math.ceil(actualStart);
                const end = Math.floor(actualEnd);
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
                out.push({key:`${a.id}:${b.id}:${axis}`, id:a.id, other:b.id, axis, rect, gapStart:start, gapEnd:end});
            }
        }
    }
    return out;
}

// A small floating window/dialog may cover part (not all) of a divider.
export function exposedDividers(edge, blockers) {
    const {rect, axis} = edge;
    const across = axis === 'x' ? 'y' : 'x';
    const width = axis === 'x' ? 'width' : 'height';
    const span = axis === 'x' ? 'height' : 'width';
    const origin = rect[across];
    let segments = [[origin, origin + rect[span]]];
    for (const b of blockers) {
        if (b[axis] >= rect[axis] + rect[width] || b[axis] + b[width] <= rect[axis])
            continue;
        const lo = Math.floor(b[across]);
        const hi = Math.ceil(b[across] + b[span]);
        segments = segments.flatMap(([start,end]) => {
            if (lo >= end || hi <= start)
                return [[start,end]];
            return [[start,Math.min(end,lo)], [Math.max(start,hi),end]]
                .filter(([a,b]) => b-a >= 16);
        });
    }
    return segments.map(([start,end],i) => ({
        ...edge, key: i === 0 ? edge.key : edge.key + ':' + i,
        rect:{...rect, [across]:start, [span]:end-start},
    }));
}

// Size and position the mark independently of the reactive hit strip.
// Focus halos extend into the gap; if no clear pixels remain, keep the
// invisible drag target rather than drawing on top of either window.
export function dividerGrip(edge, leadingOutline = 0, trailingOutline = 0) {
    const {axis,rect} = edge;
    const vertical = axis === 'x';
    const size = vertical ? 'width' : 'height';
    const span = vertical ? 'height' : 'width';
    const origin = rect[axis];
    const start = Math.max(origin, Math.ceil((edge.gapStart ?? origin)+leadingOutline+1));
    const end = Math.min(origin+rect[size], Math.floor((edge.gapEnd ?? origin+rect[size])-trailingOutline-1));
    if (end-start < 2)
        return null;
    const thickness = Math.min(3,end-start), length = Math.min(38,rect[span]);
    const across = Math.floor((rect[span]-length)/2);
    const offset = start-origin+Math.floor((end-start-thickness)/2);
    return vertical
        ? {x:offset,y:across,width:thickness,height:length}
        : {x:across,y:offset,width:length,height:thickness};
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

export function elasticRect(from, to, axis, strength = 1) {
    const result = {...to};
    const axes = Array.isArray(axis) ? axis : [axis];
    for (const dim of axes) {
        if (dim !== 'x' && dim !== 'y')
            continue;
        const size = dim === 'x' ? 'width' : 'height';
        const delta = to[size] - from[size];
        const pull = Math.sign(delta) * Math.min(13, Math.abs(delta) * 0.13) * strength;
        result[size] += pull;
        if (Math.abs(to[dim] - from[dim]) > 0.5)
            result[dim] -= pull; // keep the opposite edge fixed
    }
    return result;
}
