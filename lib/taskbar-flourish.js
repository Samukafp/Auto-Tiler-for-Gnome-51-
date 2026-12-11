/*
 * Optional bridge for Orsso's Flourish (https://github.com/Orsso/flourish).
 * The native extension registers only GNOME Dash and Dash to Dock. This
 * bridge reads the active recipe and implements its cosine hover wave on
 * our own icon actors, without registering or modifying any foreign actor.
 */
const FLOURISH = 'flourish@orsso.github.io';
const D2D_COMPANION = 'd2d-companion@orsso.github.io';
const SOURCES = [FLOURISH, D2D_COMPANION];
// These are only used when a supported settings schema exists but the
// optional private recipe is not exposed (or hasn't caught up with a change).
const PRESETS = {
    subtle: [1.04, 0, 160, 1, false, 'dim', .35, 100],
    balanced: [1.12, 3, 180, 2, false, 'squash', .25, 120],
    expressive: [1.50, 10, 280, 3, true, 'dim', 1, 80],
};
// Super Tiler's own independent opt-in, not attributed to Flourish.
const BUILT_IN = {hover: {enabled: true, scale: 1.32, lift: 6, duration: 130,
    reach: 2.3, dynamicSpacing: true}};
const REST = [1, 1, 0, 0, 1];
const FRAME_MS = 1000 / 60;
const ALLOCATION_RETRIES = 3;
const EPSILON = [.002, .002, .035, .035, .004];
const clamped = (n, fallback, min, max) => Number.isFinite(n)
    ? Math.max(min, Math.min(max, n)) : fallback;
const disconnect = (obj, id) => {
    try { if (id) obj.disconnect(id); } catch { /* the actor was removed */ }
};
function connect(obj, name, cb) {
    try { return obj?.connect?.(name, cb) ?? 0; } catch { return 0; }
}
function readSetting(settings, method, key, fallback) {
    try {
        if (settings?.settings_schema?.has_key?.(key) === false) return fallback;
        return settings?.[method]?.(key) ?? fallback;
    } catch { return fallback; }
}
export function readFlourishMotion(settings, runtimeRecipe, legacy = false) {
    const profile = readSetting(settings, 'get_string', 'motion-profile', null);
    if (!profile) return runtimeRecipe ?? null;
    if (profile !== 'custom') {
        if (!Object.hasOwn(PRESETS, profile)) return null;
        if (runtimeRecipe?.id === profile) return runtimeRecipe;
        const [scale, lift, duration, reach, dynamicSpacing, effect, intensity, pressDuration] = PRESETS[profile];
        return {hover: {enabled: true, scale, lift, duration, reach, dynamicSpacing},
            press: {enabled: true, effect, intensity, duration: pressDuration}};
    }
    const setting = (method, key, fallback) => readSetting(settings, method, 'custom-' + key, fallback);
    return {
        hover: {
            enabled: setting('get_boolean', 'hover-enabled', false),
            scale: setting('get_double', 'hover-scale', 1),
            lift: setting('get_int', 'hover-lift', 0),
            duration: setting('get_int', 'hover-duration', 180),
            reach: legacy ? 2 : setting('get_int', 'neighbor-radius', 2),
            dynamicSpacing: legacy ? false : setting('get_boolean', 'hover-dynamic-spacing', false),
        },
        press: {
            enabled: setting('get_boolean', 'press-enabled', false),
            mode: setting('get_string', 'press-mode', 'clicks-only'),
            effect: setting('get_string', 'press-effect', 'squash'),
            intensity: setting('get_double', 'press-intensity', .25),
            duration: setting('get_int', 'press-duration', 120),
        },
    };
}

function rect(actor) {
    if (!actor || actor.visible === false || actor.mapped === false || actor.has_allocation?.() === false)
        return null;
    const [x, y] = actor.get_transformed_position?.() ?? [];
    const [width, height] = actor.get_transformed_size?.() ?? [];
    return [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0
        ? {x, y, width, height} : null;
}

// The wave is measured in fractional icon indices, rather than raw pixels:
// crossing a larger gap, such as a separator, does not collapse the wave.
export function taskbarWave(centers, widths, x, {reach, scale, dynamicSpacing}, room = Infinity) {
    if (!centers.length)
        return [];
    const last = centers.length - 1;
    const pitch = last ? Math.max(1, (centers[last] - centers[0]) / last)
        : Math.max(1, widths[0]);
    let pos;
    if (x <= centers[0] || x >= centers[last]) {
        const edge = x <= centers[0] ? 0 : last;
        pos = edge + (x - centers[edge]) / pitch;
    } else {
        const end = centers.findIndex(center => center > x);
        pos = end - 1 + (x - centers[end - 1]) / (centers[end] - centers[end - 1]);
    }
    const levels = centers.map((_, index) => {
        const d = Math.abs(pos - index) / reach;
        return d >= 1 ? 0 : (1 + Math.cos(Math.PI * d)) / 2;
    });
    if (!dynamicSpacing)
        return levels.map(level => ({level, offset: 0}));
    const growth = levels.map((level, index) => widths[index] * (scale - 1) * level);
    const total = growth.reduce((sum, n) => sum + n, 0);
    const fit = total > 0 ? Math.min(1, Math.max(0, room) * 2 / total) : 1;
    let used = -total / 2;
    return levels.map((level, index) => {
        const offset = (used + growth[index] / 2) * fit;
        used += growth[index];
        return {level: level * fit, offset};
    });
}

export class TaskbarFlourish {
    constructor(row, {status, pointer, stage, system, extensionManager, eventTypes,
        reducedMotion, clip = null, createTimeline = null, fallback = null,
        scheduleFrame = null, cancelFrame = null, now = Date.now} = {}) {
        this._row = row;
        this._clip = clip;
        this._options = {status, pointer, stage, system, extensionManager, eventTypes,
            reducedMotion, createTimeline, fallback, scheduleFrame, cancelFrame, now};
        this._entries = new Map();
        this._allocationRetries = 0;
        const layoutChanged = () => this._invalidateGeometry();
        const resetHidden = () => {
            if (row.mapped === false) this._stopAndReset();
            this._invalidateGeometry();
        };
        const adjustment = clip?.get_hadjustment?.();
        this._signals = [
            [row, connect(row, 'notify::allocation', layoutChanged)],
            [row, connect(row, 'notify::mapped', resetHidden)],
            [row, connect(row, 'motion-event', (_row, event) => {
                this.updatePointer(event?.get_coords?.());
                return false;
            })],
            [row, connect(row, 'leave-event', (_row, event) => {
                const related = event?.get_related?.();
                if (related && !row.contains?.(related))
                    this.updatePointer([NaN, NaN]);
                else
                    this.updatePointer(event?.get_coords?.());
                return false;
            })],
            [row, connect(row, 'destroy', () => this.destroy(false))],
            [clip, connect(clip, 'notify::allocation', layoutChanged)],
            [clip, connect(clip, 'notify::clip-to-allocation', layoutChanged)],
            [adjustment, connect(adjustment, 'notify::value', layoutChanged)],
            [system, connect(system, 'notify::enable-animations', () => this.refresh())],
            [system, connect(system, 'notify::reduced-motion', () => this.refresh())],
            [extensionManager, connect(extensionManager, 'extension-state-changed', (_manager, info) => {
                if (SOURCES.includes(info?.uuid)) this.refresh();
            })],
        ];
        this.refresh();
    }

    setItems(items) {
        if (this._destroyed) return;
        const next = new Map(items.map(item => [item.button, item.icon]));
        let changed = false;
        for (const [button, entry] of this._entries) {
            if (next.get(button) !== entry.icon) {
                this._remove(button);
                changed = true;
            }
        }
        for (const {button, icon} of items) {
            if (this._entries.has(button) || !button || !icon?.set_pivot_point || !icon?.get_pivot_point)
                continue;
            const update = () => this.updatePointer();
            const ids = [
                [button, connect(button, 'notify::hover', update)],
                [button, connect(button, 'notify::pressed', update)],
                [button, connect(button, 'notify::allocation', () => this._invalidateGeometry())],
                [button, connect(button, 'destroy', () => this._remove(button, false))],
                [icon, connect(icon, 'destroy', () => this._remove(button, false))],
            ];
            this._entries.set(button, {button, icon, ids, value: REST});
            changed = true;
        }
        if (changed) this._invalidateGeometry();
    }

    refresh() {
        if (this._destroyed) return;
        const {status, system, extensionManager, reducedMotion} = this._options;
        let active = null;
        try {
            this._allowed = status?.() !== false && system?.enable_animations !== false && !reducedMotion?.();
            if (this._allowed)
                active = SOURCES.map(uuid => extensionManager?.lookup?.(uuid))
                    .find(info => info?.state === 1 && info.stateObj) ?? null;
        } catch { this._allowed = false; }
        if (this._flourish !== active?.stateObj || this._sourceUuid !== active?.uuid) {
            disconnect(this._flourishSettings, this._flourishChanged);
            this._flourish = active?.stateObj;
            this._sourceUuid = active?.uuid;
            this._flourishSettings = null;
            // Public Extension.getSettings() reads the live schema even if the
            // runtime uses an idle to rebuild its private preset object.
            try { this._flourishSettings = this._flourish?.getSettings?.(); } catch { /* optional schema */ }
            this._flourishSettings ??= this._flourish?._settings;
            this._flourishChanged = connect(this._flourishSettings, 'changed', () => this._refreshRecipe());
        }
        this._geometry = null;
        this._allocationRetries = 0;
        this._refreshRecipe();
    }

    _refreshRecipe() {
        let recipe = this._allowed ? readFlourishMotion(this._flourishSettings,
            this._flourish?._recipe, this._sourceUuid === D2D_COMPANION) : null;
        const hoverAvailable = recipe?.hover?.enabled && (recipe.hover.scale > 1 || recipe.hover.lift > 0);
        const pressAvailable = recipe?.press?.enabled && recipe.press.mode !== 'launches-only';
        this._motionSource = hoverAvailable || pressAvailable ? 'flourish' : null;
        if (!hoverAvailable && this._allowed && this._options.fallback?.()) {
            recipe = {...recipe, hover: BUILT_IN.hover};
            this._motionSource = 'built-in';
        }
        this._watchStage(this._motionSource !== null);
        const hover = this._motionSource ? recipe?.hover : null;
        const press = this._motionSource ? recipe?.press : null;
        this._hover = hover?.enabled ? {
            enabled: true,
            scale: clamped(hover.scale, 1, 1, 2.2),
            lift: clamped(hover.lift, 0, 0, 36),
            reach: clamped(hover.reach, 2, 1, 6),
            duration: clamped(hover.duration, 180, 0, 700),
            dynamicSpacing: hover.dynamicSpacing,
        } : null;
        this._press = press?.enabled && press.mode !== 'launches-only' ? {
            squash: press.effect === 'squash' || press.effect === 'dim-and-squash',
            dim: press.effect === 'dim' || press.effect === 'dim-and-squash',
            duration: clamped(press.duration, 120, 0, 700),
            intensity: clamped(press.intensity, 0, 0, 1),
        } : null;
        if (!this._hover && !this._press) this._stopAndReset();
        else this.updatePointer();
    }

    _watchStage(active) {
        const {stage, eventTypes} = this._options;
        if (active && !this._stageId && !this._captureId) {
            // Flourish uses the bubbling motion signal; capture also receives
            // motion from children that stop it. Both paths coalesce by frame.
            if (eventTypes?.MOTION !== undefined) {
                this._captureId = connect(stage, 'captured-event', (_stage, event) => {
                    if (event?.type?.() === eventTypes.MOTION)
                        this.updatePointer(event.get_coords?.());
                    return false;
                });
            }
            this._stageId = connect(stage, 'motion-event', (_stage, event) => {
                this.updatePointer(event?.get_coords?.());
                return false;
            });
        } else if (!active) {
            disconnect(stage, this._stageId);
            disconnect(stage, this._captureId);
            this._stageId = this._captureId = 0;
        }
    }

    suspend(suspended) {
        this._suspended = Boolean(suspended);
        if (this._suspended) this._stopAndReset();
        else this.updatePointer();
    }

    _invalidateGeometry() {
        this._geometry = null;
        this._allocationRetries = 0;
        this.updatePointer();
    }

    updatePointer(coords) {
        if (this._destroyed || this._suspended || !this._motionSource ||
            this._row.mapped === false || (!this._hover && !this._press)) return;
        const pointer = coords ?? this._options.pointer?.() ?? [];
        if (pointer[0] !== this._pointer?.[0] || pointer[1] !== this._pointer?.[1])
            this._allocationRetries = 0;
        this._pointer = pointer;
        // Check a few cached numbers when the mouse is away; no Shell actor
        // geometry queries, transformation, or timeline in this hot path.
        if (!this._timeline && !this._scheduledFrame && !this._visuals && this._geometry && !this._inside(this._pointer))
            return;
        this._dirty = true;
        this._startTimeline();
    }

    _startTimeline() {
        if (this._timeline || this._scheduledFrame) return;
        if (this._options.scheduleFrame && this._options.cancelFrame) {
            try {
                this._scheduledFrame = this._options.scheduleFrame(() => {
                    this._scheduledFrame = 0;
                    this._frame(this._options.now());
                });
                if (this._scheduledFrame) return;
            } catch { /* compositor hasn't created a frame clock */ }
            this._options.scheduleFrame = null;
        }
        let timeline;
        try {
            timeline = this._options.createTimeline?.(this._row);
            if (timeline) {
                this._timeline = timeline;
                this._lastFrame = null;
                this._frameId = timeline.connect('new-frame', (_timeline, elapsed) => this._frame(elapsed));
                timeline.start();
                return;
            }
        } catch {
            this._stopTimeline();
            this._options.createTimeline = null;
        }
        // Degrade to immediate updates if an actor timeline
        // isn't available, never to per-icon transitions competing for paint.
        this._frame(0, true);
    }

    _stopTimeline() {
        if (this._scheduledFrame) {
            const id = this._scheduledFrame;
            this._scheduledFrame = 0;
            try { this._options.cancelFrame(id); } catch { /* compositor teardown */ }
        }
        this._lastFrame = null;
        const timeline = this._timeline;
        if (!timeline) return;
        this._timeline = null;
        disconnect(timeline, this._frameId);
        this._frameId = 0;
        try { timeline.stop(); } catch { /* already stopped */ }
    }

    _stopAndReset() {
        this._stopTimeline();
        this._dirty = false;
        this._pointer = null;
        this._allocationRetries = 0;
        this._moving = this._visuals = false;
        for (const entry of this._entries.values()) {
            try { this._reset(entry); } catch { /* actor tearing down */ }
        }
    }

    _inside(coords) {
        const box = this._geometry?.bounds;
        return Boolean(box && coords?.[0] >= box.x && coords?.[0] <= box.x + box.width &&
            coords?.[1] >= box.y && coords?.[1] <= box.y + box.height);
    }

    _layout() {
        const zone = rect(this._row);
        if (!zone) return null;
        const lane = rect(this._options.lane) ?? zone;
        const clipped = this._clip?.clip_to_allocation;
        const clip = clipped ? rect(this._clip) : null;
        if (clipped && !clip) return null;
        const found = [];
        for (const entry of this._entries.values()) {
            const {button} = entry;
            if (button.visible === false || button.mapped === false) continue;
            const box = rect(button);
            if (!box) return null;
            const itemClip = clip && this._clip?.contains?.(button) ? clip : null;
            if (itemClip && (box.x + box.width <= itemClip.x || box.x >= itemClip.x + itemClip.width))
                continue;
            found.push({entry, box, clip: itemClip});
        }
        const entries = found.sort((a, b) => a.box.x - b.box.x);
        if (!entries.length) return {entries};
        const first = entries[0].box;
        const last = entries.at(-1).box;
        const minY = Math.max(zone.y, Math.min(...entries.map(({box}) => box.y)));
        const maxY = Math.min(zone.y + zone.height, Math.max(...entries.map(({box}) => box.y + box.height)));
        const left = Math.max(zone.x, first.x - first.width * .3);
        const right = Math.min(zone.x + zone.width, last.x + last.width * 1.3);
        return {
            bounds: {x: left, y: minY, width: right - left, height: maxY - minY},
            entries, centers: entries.map(({box}) => box.x + box.width / 2),
            widths: entries.map(({entry, box}) => Math.max(1, entry.icon.width || box.width)),
            room: Math.max(0, Math.min(first.x - lane.x, lane.x + lane.width - (last.x + last.width))),
        };
    }

    _retarget() {
        try {
            this._geometry ??= this._layout();
            if (!this._geometry) {
                // BEFORE_REDRAW can run with a pending Clutter relayout. It
                // may assign the same box, which emits no allocation change:
                // never cache a temporarily incomplete icon row as empty.
                return false;
            }
            this._allocationRetries = 0;
            const inside = this._inside(this._pointer);
            const {entries, centers, widths, room} = this._geometry;
            const {scale = 1, lift = 0} = this._hover ?? {};
            const wave = inside && this._hover
                ? taskbarWave(centers, widths, this._pointer[0], {
                    ...this._hover, dynamicSpacing: this._hover.dynamicSpacing && room > 5,
                }, room)
                : [];
            for (const entry of this._entries.values()) entry.target = REST;
            if (inside) entries.forEach(({entry, box, clip}, i) => {
                let {level = 0, offset = 0} = wave[i] ?? {};
                if (clip && level > 0) {
                    const h = entry.icon.height || entry.icon.width || box.height;
                    const w = widths[i];
                    const topRoom = Math.max(0, box.y + (box.height - h) / 2 - clip.y);
                    const horizontalRoom = Math.max(0, Math.min(
                        box.x + (box.width - w) / 2 - clip.x,
                        clip.x + clip.width - (box.x + (box.width + w) / 2)));
                    const outward = (h * (scale - 1) + lift) * level;
                    const sideways = w * (scale - 1) * level / 2 + Math.abs(offset);
                    const fit = Math.min(1, outward ? topRoom / outward : 1,
                        sideways ? horizontalRoom / sideways : 1);
                    level *= fit;
                    offset *= fit;
                }
                const pressed = entry.button.pressed && this._press;
                const intensity = pressed?.intensity ?? 0;
                const zoom = 1 + (scale - 1) * level;
                entry.target = [
                    zoom * (1 - (pressed?.squash ? intensity * .12 : 0)),
                    zoom * (1 - (pressed?.squash ? intensity * .22 : 0)),
                    offset, -lift * level, 1 - (pressed?.dim ? intensity * .22 : 0),
                ];
                if (entry.target.every((value, j) => Math.abs(value - REST[j]) <= EPSILON[j]))
                    entry.target = REST;
            });
            this._moving = inside;
        } catch {
            this._moving = false;
            this._geometry = null;
            for (const entry of this._entries.values()) entry.target = REST;
            return false;
        }
        return true;
    }

    _frame(elapsed, immediate = false) {
        if (this._destroyed || this._suspended) return;
        const dirty = this._dirty;
        if (dirty) {
            this._dirty = false;
            if (!this._retarget() && this._allocationRetries++ < ALLOCATION_RETRIES)
                this._dirty = true;
        }
        // The frame clock wraps when the idle loop repeats. Diff only within a
        // loop; treat its boundary or a dropped frame as one ordinary frame.
        const ms = this._lastFrame != null && elapsed > this._lastFrame
            ? Math.min(34, elapsed - this._lastFrame) : FRAME_MS;
        this._lastFrame = elapsed;
        let pending = false;
        this._visuals = false;
        for (const entry of this._entries.values()) {
            try {
                pending = this._advance(entry, ms, dirty, immediate) || pending;
                this._visuals ||= Boolean(entry.baseline);
            } catch { /* an icon changed while the row was being rebuilt */ }
        }
        if (!pending && !this._dirty) this._stopTimeline();
        else if (!immediate && this._options.scheduleFrame) this._startTimeline();
    }

    _advance(entry, ms, dirty, immediate) {
        const goal = entry.target ?? REST;
        if (!entry.baseline && goal === REST) return false;
        const {icon} = entry;
        if (!entry.baseline) {
            entry.baseline = {
                pivot: icon.get_pivot_point(), scale_x: icon.scale_x, scale_y: icon.scale_y,
                translation_x: icon.translation_x, translation_y: icon.translation_y, opacity: icon.opacity,
            };
            icon.set_pivot_point(.5, 1);
        }
        const curr = entry.value;
        // The pointer is a live input, not a series of discrete animation
        // requests. Briefly damp new targets; never restart an ease, and use
        // the recipe duration only (bounded) for settling on entry/exit.
        const duration = entry.button.pressed && this._press
            ? this._press.duration : this._hover?.duration ?? 120;
        const time = this._moving && dirty
            ? Math.min(12, duration / 10) : Math.min(goal === REST ? 38 : 28, duration / 7);
        const alpha = immediate || !time ? 1 : 1 - Math.exp(-ms / time);
        let pending = false;
        const next = goal.map((part, i) => {
            const value = curr[i] + (part - curr[i]) * alpha;
            if (Math.abs(part - value) <= EPSILON[i]) return part;
            pending = true;
            return value;
        });
        if (!pending && goal === REST) {
            this._reset(entry);
            return false;
        }
        if (next.some((value, i) => value !== curr[i])) {
            const {scale_x, scale_y, translation_x, translation_y, opacity} = entry.baseline;
            icon.scale_x = scale_x * next[0];
            icon.scale_y = scale_y * next[1];
            icon.translation_x = translation_x + next[2];
            icon.translation_y = translation_y + next[3];
            icon.opacity = Math.round(opacity * next[4]);
            entry.value = next;
        }
        return pending;
    }

    _reset(entry) {
        const baseline = entry.baseline;
        entry.baseline = entry.target = null;
        entry.value = REST;
        if (baseline) {
            const {pivot, ...props} = baseline;
            entry.icon.set_pivot_point(...pivot);
            Object.assign(entry.icon, props);
        }
    }

    _remove(button, alive = true) {
        const entry = this._entries.get(button);
        if (!entry) return;
        this._entries.delete(button);
        this._geometry = null;
        this._allocationRetries = 0;
        for (const [obj, id] of entry.ids) disconnect(obj, id);
        if (alive)
            try { this._reset(entry); } catch { /* old icon has already gone */ }
    }

    destroy(alive = true) {
        if (this._destroyed) return;
        this._destroyed = true;
        this._stopTimeline();
        this._watchStage(false);
        disconnect(this._flourishSettings, this._flourishChanged);
        for (const [obj, id] of this._signals) disconnect(obj, id);
        for (const button of this._entries.keys()) this._remove(button, alive);
        this._signals = [];
        this._flourish = null;
    }
}
