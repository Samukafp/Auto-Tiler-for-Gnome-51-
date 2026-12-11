// Cálculo puro de layouts (sem dependências do GNOME, testável em Node).
//
// Modelo: GRELHA em colunas. N janelas (da mais antiga para a mais recente) são
// distribuídas por ceil(sqrt(N)) colunas:
//   1 → [1]   2 → [1,1]   3 → [1,2]   4 → [2,2]   5 → [1,2,2]   6 → [2,2,2] ...
// Com três ou quatro janelas, a mais recente entra sempre pelo lado configurado.
// (em ecrãs mais altos do que largos, "colunas" passam a "linhas").
// Por omissão todas as células ficam do mesmo tamanho (4 janelas = 4 quadrantes).
// Numa grelha 2×2, o mínimo de uma janela só desloca a divisão da sua coluna.
//
// Este módulo só calcula o layout AUTOMÁTICO (as proporções `ratio`/`groupRatio`
// são parâmetros opcionais). Os ajustes manuais do utilizador são locais a cada
// aresta e vivem em cells.js.
//
// Cada divisão tem um intervalo de proporções possíveis [lo, hi] calculado a
// partir dos tamanhos mínimos das janelas de cada lado, para que nenhuma janela
// seja empurrada abaixo do seu mínimo nem sobreposta pela vizinha.

export const MIN_RATIO = 0.15;
export const MAX_RATIO = 0.85;

/** Tamanho mínimo usado quando uma janela não declara (ou ainda não revelou) o seu. */
export const FLOOR_SIZE = {width: 120, height: 90};

export function clampRatio(ratio, lo = MIN_RATIO, hi = MAX_RATIO) {
    if (!Number.isFinite(ratio))
        ratio = 0.5;
    if (lo > hi)
        return Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio));
    return Math.min(hi, Math.max(lo, ratio));
}

export function insetRect(rect, amount) {
    const a = Math.max(0, Math.round(amount));
    return {
        x: rect.x + a,
        y: rect.y + a,
        width: Math.max(1, rect.width - 2 * a),
        height: Math.max(1, rect.height - 2 * a),
    };
}

export function sameRect(a, b, tolerance = 1) {
    return Math.abs(a.x - b.x) <= tolerance &&
        Math.abs(a.y - b.y) <= tolerance &&
        Math.abs(a.width - b.width) <= tolerance &&
        Math.abs(a.height - b.height) <= tolerance;
}

function minOf(item) {
    // Tile rectangles use integer pixels; a fractional converted frame
    // minimum must round up, never leave the app short of its legal size.
    return {
        width: Math.max(FLOOR_SIZE.width, Math.ceil(item.min?.width ?? 0)),
        height: Math.max(FLOOR_SIZE.height, Math.ceil(item.min?.height ?? 0)),
    };
}

/** Quantas janelas em cada coluna (as últimas colunas ficam com a janela a mais). */
export function columnCounts(n) {
    if (n <= 0)
        return [];
    const groups = n === 1 ? 1 : Math.ceil(Math.sqrt(n));
    const base = Math.floor(n / groups);
    const extra = n % groups;
    return Array.from({length: groups}, (_, i) => (i < groups - extra ? base : base + 1));
}

/**
 * Divide `length` por uma cadeia de elementos (cada um fica com uma fracção do
 * que resta; o último fica com o resto). `gap` separa elementos vizinhos.
 */
function splitChain(mins, ratios, length, gap, defaultRatio) {
    const n = mins.length;
    const needRest = new Array(n + 1).fill(0);
    for (let i = n - 1; i >= 0; i--)
        needRest[i] = mins[i] + (i < n - 1 ? gap + needRest[i + 1] : 0);

    const out = [];
    let remaining = length;
    let offset = 0;
    for (let i = 0; i < n; i++) {
        if (i === n - 1) {
            out.push({offset, size: remaining, span: 0, lo: 0, hi: 1, ratio: 1, auto: 1});
            break;
        }

        const span = Math.max(0, remaining - gap);
        let lo = MIN_RATIO;
        let hi = MAX_RATIO;
        const maxSize = span - needRest[i + 1];
        // Test the pixel interval before converting to ratios. If two
        // minima exactly fill the area, subtraction after division can
        // report an empty interval from floating-point rounding alone.
        if (span > 0 && mins[i] <= maxSize) {
            const needLo = mins[i] / span;
            const needHi = maxSize / span;
            lo = Math.max(MIN_RATIO, needLo);
            hi = Math.min(MAX_RATIO, needHi);
            if (lo > hi) {
                // 15/85 are preferences, not limits for a resizable app.
                lo = needLo;
                hi = needHi;
            }
        }

        // Proporção automática: partes iguais (com 2 elementos, a configurada).
        const left = n - i;
        const auto = left === 2 || span <= 0
            ? defaultRatio
            : ((remaining - (left - 1) * gap) / left) / span;
        const ratio = clampRatio(ratios[i] ?? auto, lo, hi);
        const size = Math.max(1, Math.round(span * ratio));
        out.push({offset, size, span, lo, hi, ratio, auto});
        offset += size + gap;
        remaining = Math.max(1, remaining - size - gap);
    }
    return out;
}

function makeGroups(items, counts) {
    let cursor = 0;
    return counts.map(count => {
        const group = items.slice(cursor, cursor + count);
        cursor += count;
        return group;
    });
}

const axisDim = axis => axis === 'x' ? 'width' : 'height';
const otherAxis = axis => axis === 'x' ? 'y' : 'x';

function groupsFit(groups, area, axis, gap) {
    const major = axisDim(axis), minor = axisDim(otherAxis(axis));
    let needed = 0;
    for (const group of groups) {
        let span = 0, depth = 0;
        for (const item of group) {
            const min = minOf(item);
            span = Math.max(span, min[major]);
            depth += min[minor];
        }
        if (depth + (group.length - 1) * gap > area[minor])
            return false;
        needed += span;
    }
    return needed + (groups.length - 1) * gap <= area[major];
}

// Both halves must fit, including the other dimension and the odd pixel
// which may belong to either half. Only the canonical [1,1]/[1,2] grids use
// this helper: other/further subdivided layouts retain their normal shape.
function halvesFit(a, b, span) {
    return Math.min(a, b) <= Math.floor(span / 2) &&
        Math.max(a, b) <= Math.ceil(span / 2);
}

function smallGridFitsEvenly(groups, area, axis, gap) {
    const major = axisDim(axis), minor = axisDim(otherAxis(axis));
    const mins = groups.map(group => group.map(minOf));
    const majorMins = mins.map(group => Math.max(...group.map(m => m[major])));
    if (!halvesFit(...majorMins, area[major] - gap))
        return false;
    return mins.every(group => group.length === 1 ? group[0][minor] <= area[minor] :
        halvesFit(group[0][minor], group[1][minor], area[minor] - gap));
}

// Keep the configured side whenever feasible; the opposite side is the
// fallback before rejecting the new tile.
function openingSideGrid(items, area, primary, gap, equal, left) {
    // The WindowManager supplies newest-first only for left insertion.
    const [a,b,c,d] = left ? [...items].reverse() : items;
    const orient = groups => left ? [...groups].reverse() : groups;
    const initial = orient([[a],[b]]);
    const alternate = otherAxis(primary);
    const axis = (equal && !smallGridFitsEvenly(initial, area, primary, gap) &&
        smallGridFitsEvenly(initial, area, alternate, gap)) ||
        (!groupsFit(initial, area, primary, gap) && groupsFit(initial, area, alternate, gap))
        ? alternate : primary;
    if (items.length === 3) {
        const choices = [orient([[a],[b,c]]), orient([[a,c],[b]])];
        return {axis, groups:choices.find(candidate => groupsFit(candidate, area, axis, gap)) ?? choices[0]};
    }

    // The first two stay in their respective lanes. The former third slot
    // moves across the bottom row so that the fourth can open on its side.
    // If that cannot fit, keep the old third and open the new tile on the
    // other side. The last fallback is the existing alternative partition.
    const choices = [orient([[a,c],[b,d]]), orient([[a,d],[b,c]]),
        orient([[a,b],[c,d]])];
    for (const candidate of choices)
        if (groupsFit(candidate, area, axis, gap))
            return {axis, groups:candidate};
    return {axis, groups:choices[0]};
}

/**
 * Find a fitting ordered partition into columns (or rows). For each prefix
 * and number of columns retain the narrowest possible arrangement. The
 * ordinary grid does not enter this search unless its minimums don't fit.
 */
function compactGroups(items, area, axis, gap, preferred) {
    const major = axisDim(axis), minor = axisDim(otherAxis(axis));
    const mins = items.map(minOf);
    if (mins.some(m => m[major] > area[major] || m[minor] > area[minor]))
        return null;
    const largestGroupCount = Math.min(items.length, Math.floor((area[major] + gap) / (FLOOR_SIZE[major]+gap)));
    const states = Array.from({length:items.length + 1}, () => new Map());
    states[0].set(0, {width:0, balance:0, counts:[]});
    const balanced = items.length / Math.max(1, preferred);
    for (let i = 0; i < items.length; i++) {
        if (!states[i].size)
            continue;
        let width = 0, height = 0;
        for (let j = i; j < items.length; j++) {
            width = Math.max(width, mins[j][major]);
            height += mins[j][minor] + (j > i ? gap : 0);
            if (height > area[minor])
                break;
            const size = j-i+1;
            for (const [k, prev] of states[i]) {
                const need = prev.width + width + (k ? gap : 0);
                if (k >= largestGroupCount || need > area[major])
                    continue;
                const balance = prev.balance + (size-balanced) ** 2;
                const old = states[j+1].get(k+1);
                if (!old || need < old.width || (need === old.width && balance < old.balance))
                    states[j+1].set(k+1, {width:need, balance, counts:[...prev.counts,size]});
            }
        }
    }
    const best = [...states.at(-1)].sort(([a,x],[b,y]) =>
        Math.abs(a-preferred)-Math.abs(b-preferred) || x.balance-y.balance || x.width-y.width)[0];
    return best ? makeGroups(items,best[1].counts) : null;
}

export function layoutFits(area, items, entries) {
    const slots = new Map(entries.map(({id,rect})=>[id,rect]));
    return items.every(item => {
        const min = minOf(item);
        const slot = slots.get(item.id);
        return slot && slot.width >= min.width && slot.height >= min.height &&
            slot.x >= area.x && slot.y >= area.y &&
            slot.x + slot.width <= area.x + area.width && slot.y + slot.height <= area.y + area.height;
    });
}

/**
 * @param {{x:number,y:number,width:number,height:number}} area Área já sem margem externa.
 * @param {{id:*, ratio?:number|null, groupRatio?:number|null,
 *          min?:{width:number,height:number}}[]} items Janelas por ordem de antiguidade.
 * @param {{gap?:number, defaultRatio?:number, openSide?:string}} [options]
 * @returns {object[]} Uma entrada por janela:
 *   `rect`; `axis`/`span`/`lo`/`hi`/`ratio`/`autoRatio`: divisão com a janela seguinte da
 *   mesma coluna (axis null se for a última); `groupAxis`/`groupSpan`/`groupLo`/`groupHi`/
 *   `groupRatio`/`autoGroupRatio`: divisão entre a sua coluna e a seguinte (axis null na
 *   última coluna); `pAxis`, `groupIndex`, `groupCount`, `indexInGroup`, `groupSize`.
 */
export function computeLayout(area, items, options = {}) {
    const gap = Math.max(0, Math.round(options.gap ?? 0));
    // Gtk.SpinRow/GSettings can persist 50% as the next representable
    // double below 0.5. Treat that as exactly half, not a custom ratio.
    const configuredRatio = options.defaultRatio ?? 0.5;
    const defaultRatio = Math.abs(configuredRatio - 0.5) <= 1e-8 ? 0.5 : configuredRatio;
    const n = items.length;
    if (n === 0)
        return [];

    // Eixo das colunas: fixo, a partir da forma da área. `q` é o eixo dentro de cada coluna.
    let p = area.width >= area.height ? 'x' : 'y';
    const dim = axisDim;
    const counts = columnCounts(n);
    let groups = makeGroups(items, counts);
    const implicit = items.every(item => item.ratio == null && item.groupRatio == null);
    const automaticHalf = defaultRatio === 0.5 && implicit;
    if (n === 2 && automaticHalf && !smallGridFitsEvenly(groups, area, p, gap) &&
        smallGridFitsEvenly(groups, area, otherAxis(p), gap))
        p = otherAxis(p);
    const fixedOpeningSide = implicit && (n === 3 || n === 4);
    if (fixedOpeningSide)
        ({axis:p, groups} = openingSideGrid(items, area, p, gap, automaticHalf, options.openSide === 'left'));
    if (n > 1 && !fixedOpeningSide && !groupsFit(groups, area, p, gap)) {
        const alternate = otherAxis(p);
        const rotated = makeGroups(items, counts);
        // Keep the user's order if at all possible. A different partition
        // or orientation never changes a feasible default layout.
        const packed = compactGroups(items, area, p, gap, counts.length);
        const rotatedPacked = packed ? null : groupsFit(rotated, area, alternate, gap) ? rotated :
            compactGroups(items, area, alternate, gap, counts.length);
        if (packed) {
            groups = packed;
        } else if (rotatedPacked) {
            p = alternate;
            groups = rotatedPacked;
        } else {
            // If two large windows were separated by others in the original
            // order, grouping compatible lengths may recover a valid grid.
            for (const axis of [p,alternate]) {
                const sorted = [...items].sort((a,b) => minOf(b)[dim(axis)] - minOf(a)[dim(axis)]);
                const reordered = compactGroups(sorted, area, axis, gap, counts.length);
                if (!reordered)
                    continue;
                p = axis;
                groups = reordered;
                break;
            }
        }
    }
    const q = otherAxis(p);

    const groupMins = groups.map(members =>
        Math.max(...members.map(item => minOf(item)[dim(p)])));
    const columns = splitChain(groupMins, groups.map(m => m[0].groupRatio ?? null),
        area[dim(p)], gap, defaultRatio);

    const entries = [];
    groups.forEach((members, g) => {
        const col = columns[g];
        const lastGroup = g === groups.length - 1;
        const region = {
            [p]: area[p] + col.offset,
            [q]: area[q],
            [dim(p)]: col.size,
            [dim(q)]: area[dim(q)],
        };
        // Keep the intended split in each stack unless a member of that
        // stack needs more room; never propagate its minimum to a neighbor.
        const rows = splitChain(members.map(item => minOf(item)[dim(q)]),
            members.map(item => item.ratio ?? null), region[dim(q)], gap, defaultRatio);

        members.forEach((item, k) => {
            const row = rows[k];
            const lastMember = k === members.length - 1;
            const rect = {
                [p]: region[p],
                [q]: area[q] + row.offset,
                [dim(p)]: col.size,
                [dim(q)]: row.size,
            };
            entries.push({
                id: item.id,
                rect: {x: rect.x, y: rect.y, width: rect.width, height: rect.height},
                axis: lastMember ? null : q,
                span: row.span, lo: row.lo, hi: row.hi, ratio: row.ratio, autoRatio: row.auto,
                groupAxis: lastGroup ? null : p,
                groupSpan: col.span, groupLo: col.lo, groupHi: col.hi,
                groupRatio: col.ratio, autoGroupRatio: col.auto,
                gap, pAxis: p, groupIndex: g, groupCount: groups.length,
                indexInGroup: k, groupSize: members.length,
            });
        });
    });
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    return items.map(item => byId.get(item.id));
}
