// Aplicação dos layouts às janelas. É o único módulo que chama
// move_resize_frame, e fá-lo sempre com as mesmas salvaguardas:
//   - nunca em janelas fullscreen/maximizadas (verificado imediatamente antes);
//   - nunca em janelas minimizadas;
//   - só se a geometria actual for diferente do alvo (sem pedidos redundantes).
// Este módulo nunca chama maximize/unmaximize/make_fullscreen/unmake_fullscreen.
//
// Geometria original: antes do primeiro movimento de tiling a uma janela, a sua
// geometria é guardada em `rec.original` UMA só vez. As dimensões temporárias do
// tiling nunca a substituem; só é limpa quando a janela é libertada.

import {needsCascade, restoreFrame, spreadFrame} from './geometry.js';
import {DRAG_FLOOR, cellOf, fromFractions, moveBoundary, rectOf, toFractions} from './cells.js';
import {FLOOR_SIZE, computeLayout, insetRect, layoutFits, sameRect} from './layout.js';
import {isHandsOff} from './policy.js';

const EQUAL_EPSILON = 0.01;

const fmt = r => `${r.width}x${r.height}+${r.x}+${r.y}`;

/** Client size hints converted to frame coordinates (zero means no hint). */
export function hintedFrameMinimum(win) {
    try {
        if (isHandsOff(win))
            return null;
        const [known, width, height] = win.get_min_size?.() ?? [];
        if (!known || !Number.isFinite(width) || !Number.isFinite(height))
            return null;
        const frame = win.get_frame_rect();
        const client = win.frame_rect_to_client_rect?.(frame) ?? win.get_client_content_rect?.();
        const bound = (size, axis) => size > 0
            ? Math.max(1, size + (Number.isFinite(client?.[axis]) ? frame[axis] - client[axis] : 0))
            : 0;
        return {width:bound(width, 'width'), height:bound(height, 'height')};
    } catch {
        return null;
    }
}

export function minimumFrameSize(rec) {
    const hint = hintedFrameMinimum(rec.win);
    const learned = rec.minSize;
    if (!hint && !learned)
        return null;
    // An observed clamp can be stricter than the advertised limit, but only
    // while the same hint is live. A new hint must not inherit the old bound.
    const axisMin = axis => {
        const advertised = hint?.[axis] ?? 0;
        const observed = learned?.[axis] ?? 0;
        if (!hint || advertised === (rec.minSizeHints?.[axis] ?? 0))
            return Math.max(advertised, observed);
        return advertised;
    };
    return {width:axisMin('width'), height:axisMin('height')};
}

export class TilingEngine {
    /** @param {(message: string) => void} [log] Diagnóstico (journalctl). */
    constructor(log = () => {}, capture = () => null,
        slotMinimum = minimumFrameSize) {
        this._log = log;
        this._capture = capture;
        this._slotMinimum = slotMinimum;
    }

    /** Gap, margem externa e célula da área toda (área + meio espaçamento) para `count` janelas. */
    _frame(area, config, count) {
        const alone = config.smartGaps && count === 1; // uma janela sozinha: sem espaçamentos
        const gap = alone ? 0 : config.innerGap;
        const inset = insetRect(area, alone ? 0 : config.outerGap);
        const h = gap / 2;
        return {
            gap,
            inset,
            cell: {x0: inset.x - h, y0: inset.y - h, x1: inset.x + inset.width + h, y1: inset.y + inset.height + h},
        };
    }

    /** Layout automático (sem ajustes manuais). */
    _items(records, observed = true) {
        return records.map(rec => ({id: rec.id, min: this._slotMinimum(rec, observed)}));
    }

    _auto(records, area, config, items = this._items(records)) {
        const {gap, inset} = this._frame(area, config, records.length);
        return computeLayout(inset, items, {gap, defaultRatio: config.defaultRatio, openSide: config.openSide});
    }

    canFit(records, area, config, {observed = true} = {}) {
        if (!records.length)
            return true;
        const items = this._items(records, observed);
        const {inset} = this._frame(area, config, records.length);
        return layoutFits(inset, items, this._plan(records, area, config, items));
    }

    _manualValid(records) {
        const signature = this._signature(records);
        return records.length > 0 && records.every(rec => rec.manual && rec.manualSig === signature);
    }

    _signature(records) {
        return records.map(rec => String(rec.id)).sort().join('|');
    }

    // Only reuse a complete saved grid. A window temporarily absent from its
    // own grid (minimized, maximized, moved, etc.) must not leave a phantom tile.
    _manualSeed(records) {
        const saved = new Map();
        for (const rec of records) {
            if (!rec.manual || !rec.manualSig)
                continue;
            const group = saved.get(rec.manualSig) ?? [];
            group.push(rec);
            saved.set(rec.manualSig, group);
        }
        let best = null;
        for (const group of saved.values()) {
            if (group.length > (best?.length ?? 1) && this._manualValid(group))
                best = group;
        }
        return best;
    }

    reconcile() {}

    // Clamp only the boundary shared by an app that needs more room. Leave
    // the saved fractions intact so closing an arrival restores the old grid.
    _fitCells(cells, bounds, minima) {
        for (const [id, c] of cells) {
            for (const [axis, dim] of [['x', 'width'], ['y', 'height']]) {
                const lo = axis + '0', hi = axis + '1';
                const min = minima.get(id)[dim];
                if (Math.round(c[hi] - c[lo]) >= min)
                    continue;
                moveBoundary(cells, id, axis, 'end', c[lo] + min, bounds, minima);
                if (Math.round(c[hi] - c[lo]) < min)
                    moveBoundary(cells, id, axis, 'start', c[hi] - min, bounds, minima);
            }
        }
        return [...cells].every(([id,c]) => Math.round(c.x1-c.x0) >= minima.get(id).width &&
            Math.round(c.y1-c.y0) >= minima.get(id).height);
    }

    _appendCell(cells, id, bounds, minima, gap, preferredAxis, config) {
        const matchesExtent = (cell, axis) => Math.abs(cell[axis+'0'] - bounds[axis+'0']) < 1 &&
            Math.abs(cell[axis+'1'] - bounds[axis+'1']) < 1;
        const fullX = [...cells.values()].some(cell => matchesExtent(cell, 'x'));
        const fullY = [...cells.values()].some(cell => matchesExtent(cell, 'y'));
        const p = fullX !== fullY ? (fullY ? 'x' : 'y') : preferredAxis;
        const q = p === 'x' ? 'y' : 'x';
        const lo = q+'0', hi = q+'1';
        const depth = q === 'y' ? 'height' : 'width';
        const bias = p+(config.openSide === 'left' ? '0' : '1');
        const far = p+(config.openSide === 'left' ? '1' : '0');
        const eligible = [...cells].filter(([,c]) => cells.size >= 4 || matchesExtent(c,q));
        // For two/three tiles, split only a full lane. That keeps the opposite
        // lane untouched and the fourth tile completes the 2×2 grid.
        const side = c => Math.abs(c[bias]-bounds[bias]) < 1 ? 0 :
            Math.abs(c[far]-bounds[far]) < 1 ? 1 : 2;
        const order = eligible.sort(([,a],[,b]) => side(a) - side(b) || b[lo] - a[lo]);
        for (const [oldId, c] of order) {
            const start = c[lo] + minima.get(oldId)[depth];
            const end = c[hi] - minima.get(id)[depth];
            if (start - end > 1e-6)
                continue;
            const configured = config.defaultRatio ?? 0.5;
            const ratio = Math.abs(configured - 0.5) <= 1e-8 ? 0.5 : configured;
            const preferred = c[lo] + gap + Math.round((c[hi] - c[lo] - 2*gap) * ratio);
            const cut = Math.max(start, Math.min(end, preferred));
            const next = new Map([...cells].map(([key,v]) => [key, {...v}]));
            next.get(oldId)[hi] = cut;
            next.set(id, {...c, [lo]:cut});
            if (this._fitCells(next, bounds, minima))
                return next;
        }
        return null;
    }

    plan(records, area, config) {
        return this._plan(records, area, config, this._items(records));
    }

    _plan(records, area, config, items) {
        const auto = this._auto(records, area, config, items);
        const seed = this._manualSeed(records);
        if (!seed)
            return auto;
        const {gap, inset, cell} = this._frame(area, config, records.length);
        const minimums = new Map(items.map(({id,min}) => [id, {
            width:Math.max(FLOOR_SIZE.width, Math.ceil(min?.width ?? 0)) + gap,
            height:Math.max(FLOOR_SIZE.height, Math.ceil(min?.height ?? 0)) + gap,
        }]));
        let cells = new Map(seed.map(rec => [rec.id, fromFractions(rec.manual, cell)]));
        const expanded = seed.length !== records.length;
        // A newly discovered minimum in a lane can often be resolved by
        // shifting its local boundary. No automatic reset on insertion.
        if (!this._fitCells(cells, cell, minimums))
            return expanded ? [] : auto;
        if (expanded) {
            const axis = auto[0]?.pAxis ?? (inset.width >= inset.height ? 'x' : 'y');
            // buildGroups provides newest-first only for left insertion.
            const arrivals = records.filter(rec => !cells.has(rec.id));
            if (config.openSide === 'left')
                arrivals.reverse();
            for (const rec of arrivals) {
                cells = this._appendCell(cells, rec.id, cell, minimums, gap, axis, config);
                if (!cells)
                    return [];
            }
        }
        const entries = auto.map(entry => ({...entry, rect:rectOf(cells.get(entry.id), gap)}));
        return layoutFits(inset, items, entries) ? entries : (expanded ? [] : auto);
    }

    /** Preserve slot geometry if a user swaps a window into a grid inherited
     * from a smaller saved group. null means the ordinary swap path applies. */
    inheritedSwap(records, area, config, first, second) {
        const seed = this._manualSeed(records);
        if (!seed || seed.length === records.length)
            return null;
        const {gap, inset, cell} = this._frame(area, config, records.length);
        const items = this._items(records);
        const plan = this._plan(records, area, config, items);
        const slots = new Map(plan.map(({id,rect})=>[id,rect]));
        if (!slots.has(first) || !slots.has(second))
            return false;
        [plan.find(e=>e.id===first).rect, plan.find(e=>e.id===second).rect] =
            [slots.get(second), slots.get(first)];
        if (!layoutFits(inset, items, plan))
            return false;
        return new Map(plan.map(({id,rect}) => [id, toFractions(cellOf(rect,gap),cell)]));
    }

    /**
     * @param {{skipId?:*}} [options] `skipId`: janela que o utilizador está a arrastar;
     *   entra no cálculo mas não é movida.
     * @returns {{rec:object, from:object, to:object}[]} Janelas efectivamente movidas.
     */
    layoutGroup(records, area, config, {skipId = null} = {}) {
        const entries = this.plan(records, area, config);
        const byId = new Map(records.map(rec => [rec.id, rec]));
        const moves = [];
        for (const entry of entries) {
            const rec = byId.get(entry.id);
            if (!rec)
                continue;
            if (entry.id === skipId) {
                rec.lastTarget = entry.rect;
                rec.monitorRetile = false;
                rec.resizeAttempt = null; // movimento nativo, não é um pedido nosso
                continue;
            }
            const move = this._apply(rec, entry.rect);
            if (move)
                moves.push(move);
        }
        return moves;
    }

    /**
     * Ajustes iguais ao layout automático deixam de contar como "alteração manual"
     * (o utilizador repôs o tamanho original à mão).
     */
    normalize(records, area, config) {
        if (!this._manualValid(records))
            return;
        const auto = this._auto(records, area, config);
        const manual = this.plan(records, area, config);
        const same = auto.every((entry, i) => sameRect(entry.rect, manual[i].rect, 2));
        if (same) {
            for (const rec of records) {
                rec.manual = null;
                rec.manualSig = null;
            }
        }
    }

    /**
     * Depois de um redimensionamento manual, converte a nova geometria da janela
     * num ajuste LOCAL: só se move a divisão que a janela partilha com as vizinhas
     * do outro lado da aresta arrastada (ver cells.js).
     * @returns {boolean} Se alguma divisão mudou.
     */
    learnFromResize(records, area, config, rec, {ignoreActual = false} = {}) {
        const entries = this.plan(records, area, config);
        const target = entries.find(e => e.id === rec.id);
        if (!target)
            return false;

        const {gap, cell: areaCell} = this._frame(area, config, records.length);
        const cells = new Map(entries.map(e => [e.id, cellOf(e.rect, gap)]));
        // Mínimos: o que a janela já revelou, o que ela recusa encolher agora (está maior do
        // que o previsto) e um chão para não esmagar uma vizinha durante o arrasto.
        const mins = new Map(records.map(r => {
            const planned = entries.find(e => e.id === r.id)?.rect;
            const actual = r === rec || ignoreActual ? null : r.win.get_frame_rect();
            const stuckW = actual && planned && actual.width > planned.width + 4 ? actual.width : 0;
            const stuckH = actual && planned && actual.height > planned.height + 4 ? actual.height : 0;
            const min = this._slotMinimum(r);
            return [r.id, {
                width: Math.max(min?.width ?? 0, stuckW, DRAG_FLOOR.width) + gap,
                height: Math.max(min?.height ?? 0, stuckH, DRAG_FLOOR.height) + gap,
            }];
        }));
        const frame = rec.win.get_frame_rect();
        const old = target.rect;
        let changed = false;

        for (const axis of ['x', 'y']) {
            const d = axis === 'x' ? 'width' : 'height';
            const oldStart = old[axis];
            const oldEnd = oldStart + old[d];
            const newStart = frame[axis];
            const newEnd = newStart + frame[d];
            const startDelta = Math.abs(newStart - oldStart);
            const endDelta = Math.abs(newEnd - oldEnd);
            if (startDelta <= 2 && endDelta <= 2)
                continue;
            const edge = endDelta >= startDelta ? 'end' : 'start';
            const position = edge === 'end' ? newEnd + gap / 2 : newStart - gap / 2;
            if (moveBoundary(cells, rec.id, axis, edge, position, areaCell, mins))
                changed = true;
        }

        if (!changed)
            return false;
        const sig = this._signature(records);
        for (const r of records) {
            r.manual = toFractions(cells.get(r.id), areaCell);
            r.manualSig = sig;
        }
        this._log(`layout: ajuste local por janela ${rec.id}`);
        return true;
    }

    /**
     * Devolve a janela à geometria que tinha antes do tiling; se não houver (ou
     * for quase o ecrã inteiro), a janela flutuante 16:9 centrada de recurso.
     * Janelas maximizadas/fullscreen não são tocadas e mantêm a geometria guardada
     * para serem libertadas quando deixarem esse estado.
     * @returns {{rec:object, from:object, to:object}|null}
     */
    release(rec, area, cascade = {n: 0}) {
        const win = rec.win;
        if (isHandsOff(win) || win.minimized)
            return null;

        const spread = needsCascade(rec.original, area);
        const taken = (cascade.taken ??= []);
        const slot = {index: cascade.n, count: Math.max(cascade.total ?? 1, 1)};
        const target = restoreFrame(rec.original, area, slot, cascade.sizePercent);
        // Duas originais credíveis podem coincidir: afasta-as; as do espalhamento já são distintas.
        const placed = spread ? target : spreadFrame(target, taken, area);
        taken.push(placed);
        if (spread)
            cascade.n++;
        const current = win.get_frame_rect();
        this._log(`libertar janela ${rec.id} (${win.get_wm_class()}): actual ${fmt(current)}, ` +
            `original ${rec.original ? fmt(rec.original) : 'desconhecida'} -> ${fmt(placed)}`);
        rec.original = null;
        rec.lastTarget = null;
        rec.monitorRetile = false;
        rec.resizeAttempt = null;
        rec.releaseTarget = placed;
        if (sameRect(current, placed, 1))
            return null;

        const visual = this._capture(rec, current);
        win.move_resize_frame(false, placed.x, placed.y, placed.width, placed.height);
        return {rec, from: current, to: placed, visual};
    }

    _apply(rec, rect) {
        const win = rec.win;
        if (isHandsOff(win) || win.minimized)
            return null;

        const current = win.get_frame_rect();
        if (!rec.lastTarget || !sameRect(rec.lastTarget, rect, 0))
            rec.resizeAttempt = null;
        rec.lastTarget = rect;
        rec.monitorRetile = false;
        if (sameRect(current, rect, 1)) {
            rec.resizeAttempt = null;
            return null;
        }
        // A retry must retain the geometry before the first configure.
        rec.resizeAttempt ??= {from: {...current}, target: {...rect}};

        if (!rec.original)
            rec.original = {...current};
        this._log(`mover janela ${rec.id} (${win.get_wm_class()}): ${fmt(current)} -> ${fmt(rect)}`);

        const visual = this._capture(rec, current);
        win.move_resize_frame(false, rect.x, rect.y, rect.width, rect.height);
        return {rec, from: current, to: rect, visual};
    }
}
