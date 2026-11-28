// Keep GNOME's native panel boxes and only change their paint. The panel's
// allocation, menus, input targets and work-area reservation remain unchanged.
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import {IslandBlur} from './island-blur.js';

const TRANSPARENT = 'background-color: transparent; background-image: none; ' +
    'background-gradient-direction: none; box-shadow: none; border-color: transparent;';

function boxes(panel) {
    return [panel?._leftBox, panel?._centerBox, panel?._rightBox];
}

function color(node, getter) {
    const c = node?.[getter]?.();
    return c && [c.get_red_byte(), c.get_green_byte(), c.get_blue_byte(), c.get_alpha_byte()];
}

function islandColor(panel) {
    try {
        const node = panel.get_theme_node?.();
        const bg = color(node, 'get_background_color');
        if (bg?.[3] >= 35)
            return `rgba(${bg[0]},${bg[1]},${bg[2]},${Math.max(0.74,bg[3]/255)})`;
        const fg = color(node, 'get_foreground_color');
        if (fg && (fg[0] * 0.21 + fg[1] * 0.72 + fg[2] * 0.07) < 100)
            return 'rgba(248,248,248,0.90)';
    } catch {
        // A hidden/unallocated panel or a theme with a non-solid background.
    }
    return 'rgba(29,29,32,0.88)';
}

export class PanelIslands {
    static supported(panel) {
        return boxes(panel).every(b => b?.get_style && b?.set_style && b?.get_children);
    }

    constructor(panel, box) {
        this._panel = panel;
        this._box = box;
        this._color = islandColor(panel);
        this._groups = new Map();
        this._signals = [];
        this._childIds = new Map();
        this._blur = new IslandBlur(panel, box, () => this._queue());
        this._idle = 0;
        this._geometryTimer = 0;
        this._geometryAttempts = 0;
        this._destroyed = false;
        for (const group of boxes(panel)) {
            this._groups.set(group, {base:group.get_style() ?? null, applied:group.get_style() ?? null});
            for (const name of ['child-added','child-removed','notify::allocation','notify::visible'])
                this._signals.push([group,group.connect(name, () => this._queue())]);
        }
        if (panel.connect) {
            // Clutter changes these properties on the panel itself. Move the
            // separate BMS surfaces in the same animation frame as its children.
            for (const prop of ['translation-x', 'translation-y', 'scale-x'])
                this._signals.push([panel,panel.connect(`notify::${prop}`, () => this._blur.followPanel())]);
            this._signals.push([panel,panel.connect('notify::allocation', () => this._queue())]);
        }
        if (box?.connect) {
            this._signals.push([box,box.connect('child-added', () => this._queue())]);
            this._signals.push([box,box.connect('child-removed', (_box,actor) => {
                this._blur.removeIfCurrent(actor);
                this._queue();
            })]);
        }
    }

    apply(radius, base) {
        this._radius = radius;
        const background = `${base ?? ''} ${TRANSPARENT}`;
        if (this._panel.get_style() !== background)
            this._panel.set_style(background);
        this._sync();
    }

    setRadius(radius) {
        if (radius === this._radius)
            return;
        this._radius = radius;
        this._queue();
    }

    _queue() {
        if (this._destroyed || this._idle)
            return;
        const run = () => {
            this._idle = 0;
            this._laters = null;
            if (!this._destroyed)
                this._sync();
            return GLib.SOURCE_REMOVE;
        };
        this._laters = Meta.LaterType?.BEFORE_REDRAW !== undefined
            ? global.compositor?.get_laters?.() : null;
        this._idle = this._laters
            ? this._laters.add(Meta.LaterType.BEFORE_REDRAW, run)
            : GLib.idle_add(GLib.PRIORITY_HIGH_IDLE, run);
    }

    settled() {
        this._queue();
    }

    _sync() {
        const currentChildren = new Set();
        const sections = new Map();
        for (const [group, state] of this._groups) {
            const children = group.get_children();
            for (const child of children) {
                currentChildren.add(child);
                if (!this._childIds.has(child) && child.connect) {
                    // GNOME may keep the same box allocation when a media
                    // label or tray indicator inside it changes width.
                    const names = ['visible', 'allocation', 'mapped', 'translation-x', 'translation-y'];
                    this._childIds.set(child, names.map(name =>
                        child.connect(`notify::${name}`, () => this._queue())));
                }
            }
            sections.set(group, group.visible !== false && children.some(child =>
                child.visible && (child.get_preferred_width?.(-1)?.[1] ?? child.width ?? 0) > 0));
        }
        const blurred = this._blur.sync(sections, this._radius);
        this._retryGeometry();
        for (const [group, state] of this._groups) {
            const current = group.get_style() ?? null;
            // If another extension restyles a section, restore its newest style.
            if (current !== state.applied)
                state.base = current;
            const fill = blurred.has(group) ? 'transparent' : this._color;
            const next = sections.get(group)
                ? `${state.base ?? ''} background-image: none; background-gradient-direction: none; background-color: ${fill}; border-radius: ${this._radius}px;`
                : `${state.base ?? ''} ${TRANSPARENT}`;
            state.applied = next;
            if (current !== next)
                group.set_style(next);
        }
        for (const [actor,ids] of this._childIds) {
            if (!currentChildren.has(actor)) {
                for (const id of ids)
                    this._disconnect(actor, id);
                this._childIds.delete(actor);
            }
        }
    }

    _retryGeometry() {
        // BEFORE_REDRAW can run while the panel is awaiting allocation. Give
        // it a bounded second look even if the eventual allocation is identical.
        if (!this._blur.needsGeometry) {
            if (this._geometryTimer)
                GLib.Source.remove(this._geometryTimer);
            this._geometryTimer = 0;
            this._geometryAttempts = 0;
        } else if (!this._geometryTimer && this._geometryAttempts < 3) {
            this._geometryAttempts++;
            this._geometryTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 32, () => {
                this._geometryTimer = 0;
                this._queue();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _disconnect(actor, id) {
        try {
            actor.disconnect(id);
        } catch {
            // Panel component already removed.
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._idle) {
            if (this._laters)
                this._laters.remove(this._idle);
            else
                GLib.Source.remove(this._idle);
        }
        this._idle = 0;
        this._laters = null;
        if (this._geometryTimer)
            GLib.Source.remove(this._geometryTimer);
        this._geometryTimer = 0;
        for (const [actor,id] of this._signals)
            this._disconnect(actor, id);
        for (const [actor,ids] of this._childIds) {
            for (const id of ids)
                this._disconnect(actor, id);
        }
        this._childIds.clear();
        for (const [group,state] of this._groups) {
            if (group.get_style() === state.applied)
                group.set_style(state.base);
        }
        this._blur.destroy();
        this._signals = [];
        this._groups.clear();
    }
}
