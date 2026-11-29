// SPDX-License-Identifier: GPL-3.0-or-later
// Magic Lamp vertex projection adapted 2026-11-28 from Compiz alike Magic Lamp.
// Copyright (C) 2020 Mauro Pepe, https://github.com/hermes83/compiz-alike-magic-lamp-effect
// See licenses/GPL-3.0.txt and licenses/COMPIZ-NOTICE.txt.

export const clamp = (x, min, max) => Math.max(min, Math.min(max, x));
const mix = (a, b, p) => a + (b - a) * p;

// Magic Lamp bends along the travel axis; across it the projection is linear.
// Subdivide the curve, not both axes, to keep redraws cheap during capture.
export function genieTiles(edge) {
    return edge === 'top' || edge === 'bottom' ? [8, 36] : [36, 8];
}

// Give near-full-screen windows a visible size bend even when the native
// geometry barely travels. Add it inside the existing transition, not as a
// separate rebound. Smooth saturation keeps highly displaced vertices curved.
export function sizeWobbleVertex(u,v,w,h,x,y,sx,sy,gain,phase,fullscreen) {
    const p = clamp(phase,0,1);
    const envelope = Math.sin(Math.PI*p) * (1-p) ** .42;
    const settle = clamp((1-p)*4,0,1);
    const strength = (fullscreen ? 42 : 34) * gain * envelope;
    const max = 6 + 46*gain;
    const local = (value,scale) => {
        const factor = Math.max(.5,scale);
        return max * Math.tanh(value/max) / factor;
    };
    const dx = (x-u*w)*gain*sx*settle + (1-2*u)*Math.sin(Math.PI*v)*strength;
    const dy = (y-v*h)*gain*sy*settle + (1-2*v)*Math.sin(Math.PI*u)*strength;
    return [u*w+local(dx,sx),v*h+local(dy,sy)];
}

export function dockTarget(monitor, icon) {
    if (!monitor || monitor.width <= 0 || monitor.height <= 0)
        return null;
    const {x, y, width, height} = monitor;
    const x2 = x + width, y2 = y + height;
    if (icon && [icon.x, icon.y, icon.width, icon.height].every(Number.isFinite) &&
        icon.width > 0 && icon.height > 0) {
        const cx = icon.x + icon.width / 2, cy = icon.y + icon.height / 2;
        // An autohidden dock may leave its icons just beyond the monitor.
        // Retain the coordinate along the dock; clamp only to the monitor.
        const margin = Math.min(96, Math.min(width,height) * 0.15);
        if (cx >= x-margin && cx <= x2+margin && cy >= y-margin && cy <= y2+margin) {
            const edges = [['bottom', Math.abs(y2-cy)], ['top', Math.abs(cy-y)],
                ['left', Math.abs(cx-x)], ['right', Math.abs(x2-cx)]].filter(([edge]) =>
                icon.horizontal === undefined || icon.horizontal === (edge === 'top' || edge === 'bottom'));
            const [edge, distance] = edges.reduce((a, b) => a[1] <= b[1] ? a : b);
            if (distance <= Math.min(width, height) * 0.25) {
                const vertical = edge === 'top' || edge === 'bottom';
                return {x:vertical ? clamp(icon.x, x, x2-icon.width) : clamp(cx, x, x2),
                    y:vertical ? clamp(cy, y, y2) : clamp(icon.y, y, y2-icon.height),
                    edge, width:icon.width, height:icon.height};
            }
        }
    }
    return {x: x + width / 2, y: y2, edge: 'bottom', width: 0, height: 0};
}

export function chooseDockTarget(monitors, preferred, dockIcons, nativeIcon) {
    const monitor = monitors[preferred];
    if (!monitor)
        return null;
    const ordered = [monitor, ...monitors.filter(m => m !== monitor)].filter(Boolean);
    for (const icons of [dockIcons, nativeIcon ? [nativeIcon] : []]) {
        for (const m of ordered) {
            for (const icon of icons) {
                if (icon.monitorIndex !== undefined && monitors[icon.monitorIndex] !== m)
                    continue;
                const target = dockTarget(m, icon);
                if (target?.width > 0 && target.height > 0)
                    return target;
            }
        }
    }
    return dockTarget(monitor, null);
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
