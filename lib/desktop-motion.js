// SPDX-License-Identifier: GPL-3.0-or-later
// Magic Lamp vertex projection adapted 2026-11-28 from Compiz alike Magic Lamp.
// Copyright (C) 2020 Mauro Pepe, https://github.com/hermes83/compiz-alike-magic-lamp-effect
// See licenses/GPL-3.0.txt and licenses/COMPIZ-NOTICE.txt.

export const clamp = (x, min, max) => Math.max(min, Math.min(max, x));
const mix = (a, b, p) => a + (b - a) * p;

export function dockTarget(monitor, icon) {
    if (!monitor || monitor.width <= 0 || monitor.height <= 0)
        return null;
    const {x, y, width, height} = monitor;
    const x2 = x + width, y2 = y + height;
    if (icon && [icon.x, icon.y, icon.width, icon.height].every(Number.isFinite) &&
        icon.width > 0 && icon.height > 0) {
        const cx = icon.x + icon.width / 2, cy = icon.y + icon.height / 2;
        if (cx >= x && cx <= x2 && cy >= y && cy <= y2) {
            const edges = [['bottom', y2 - cy], ['top', cy - y], ['left', cx - x], ['right', x2 - cx]];
            const [edge, distance] = edges.reduce((a, b) => a[1] <= b[1] ? a : b);
            if (distance <= Math.min(width, height) * 0.25) {
                return {x:edge === 'left' ? x : edge === 'right' ? x2 : icon.x,
                    y:edge === 'top' ? y : edge === 'bottom' ? y2 : icon.y,
                    edge, width:icon.width, height:icon.height};
            }
        }
    }
    return {x: x + width / 2, y: y2, edge: 'bottom', width: 0, height: 0};
}

export function genieVertex(x, y, w, h, target, progress) {
    if (w <= 0 || h <= 0 || progress <= 0)
        return [x,y];
    const p = clamp(progress, 0, 1);
    const pull = Math.min(1, p / 0.3);
    const suck = Math.max(0, (p - 0.3) / 0.7);
    const vertical = target.edge === 'top' || target.edge === 'bottom';
    const reversed = target.edge === 'top' || target.edge === 'left';
    const length = vertical ? h : w;
    const breadth = vertical ? w : h;
    const along = clamp((vertical ? y : x) / length, 0, 1);
    const cross = clamp((vertical ? x : y) / breadth, 0, 1);
    const s = reversed ? 1 - along : along;
    const main = vertical ? target.y : target.x;
    const distance = reversed ? length - main : main;
    const iconStart = vertical ? target.x : target.y;
    const iconSize = vertical ? target.width : target.height;
    const stretched = mix(length, Math.max(1, distance), pull);
    const remaining = 1 - suck;
    const axis = stretched - stretched * remaining * (1 - s);
    const base = cross * (iconSize + (breadth - iconSize) * (remaining * (1 - s) + (1 - pull) * s));
    const shift = iconStart * (s * remaining * pull + suck);
    const wave = Math.sin((1 - s) * remaining * Math.PI * 2 + Math.PI) *
        ((breadth - iconSize) * cross - iconStart) / 7 * pull;
    const side = base + shift + wave;
    const mainResult = reversed ? length - axis : axis;
    return vertical ? [side, mainResult] : [mainResult, side];
}
