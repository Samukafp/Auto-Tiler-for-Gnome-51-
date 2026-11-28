import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {clamp, dockTarget, genieVertex} from '../lib/desktop-motion.js';
import {CompizWobblyMesh, WOBBLY_TILES} from '../lib/compiz/wobbly-mesh.js';

const WOBBLE = 'auto-tiler-drag-wobble';
const GENIE = 'auto-tiler-minimize-genie';
const COMPIZ_WOBBLE = 'compiz-windows-effect@hermes83.github.com';
const hasOtherMesh = actor => actor.get_effects?.().some(effect => effect instanceof Clutter.DeformEffect);
const COMPIZ_LAMP = 'compiz-alike-magic-lamp-effect@hermes83.github.com';

const Mesh = GObject.registerClass(class AutoTilerDesktopMesh extends Clutter.DeformEffect {
    _init(kind, data) {
        super._init();
        this.kind = kind;
        this.data = data;
        const tiles = kind === GENIE ? 10 : WOBBLY_TILES;
        this.set_n_tiles(tiles, tiles);
    }

    vfunc_modify_paint_volume(_volume) {
        // Same as upstream: points can leave the original window allocation.
        return false;
    }

    vfunc_deform_vertex(width, height, vertex) {
        const d = this.data;
        if (width <= 0 || height <= 0)
            return;
        if (this.kind === GENIE) {
            [vertex.x, vertex.y] = genieVertex(vertex.x, vertex.y, width, height, d.target, d.progress);
        } else {
            [vertex.x, vertex.y] = d.vertex(vertex.tx ?? vertex.x / width,
                vertex.ty ?? vertex.y / height, width, height);
        }
    }
});

function externalEnabled(uuid) {
    return Main.extensionManager.lookup(uuid)?.state === 1;
}

export class DesktopEffects {
    constructor(settings, ready, cancelLayoutMotion) {
        this._settings = settings;
        this._ready = ready;
        this._cancelLayoutMotion = cancelLayoutMotion;
        this._shell = global.window_manager;
        this._wm = Main.wm;
        this._signals = [];
        this._lamps = new Map();
        const on = (object, signal, cb, after = false) =>
            this._signals.push([object, after ? object.connect_after(signal, cb) : object.connect(signal, cb)]);
        const safe = cb => (...args) => {
            try {
                cb(...args);
            } catch (error) {
                console.error('[auto-tiler] efeito de janela:', error);
            }
        };
        try {
            on(global.display, 'grab-op-begin', safe((_d, win, op) => this._startWobble(win, op)));
            on(global.display, 'grab-op-end', safe((_d, win) => {
                if (this._drag && (!win || this._drag.win === win))
                    this._releaseWobble(this._drag);
            }), true);
            on(this._shell, 'minimize', safe((shell, actor) => {
                if (this._drag?.actor === actor)
                    this._stopWobble();
                this._startGenie(shell, actor);
            }), true);
            on(this._shell, 'kill-window-effects', safe((_shell, actor) => this._stopActor(actor)), true);
            on(this._shell, 'destroy', safe((_shell, actor) => this._stopActor(actor)), true);
            on(global.workspace_manager, 'active-workspace-changed', safe(() => this._stopAll()));
            on(Main.overview, 'showing', safe(() => this._stopAll()));
            for (const key of ['animations-enabled', 'wobbly-drag', 'genie-minimize'])
                on(settings, `changed::${key}`, safe(() => this._stopAll()));
        } catch (error) {
            this.destroy();
            throw error;
        }
    }

    _allowed(key) {
        const system = St.Settings.get();
        return this._ready() && !Main.overview.visible && this._settings.get_boolean('animations-enabled') &&
            this._settings.get_boolean(key) && system.enable_animations &&
            (!St.ReducedMotion || system.reducedMotion !== St.ReducedMotion.REDUCE);
    }

    _startWobble(win, op) {
        this._stopWobble();
        const moving = op === Meta.GrabOp.MOVING ||
            (Meta.GrabOp.MOVING_UNCONSTRAINED !== undefined && op === Meta.GrabOp.MOVING_UNCONSTRAINED);
        if (!moving || !this._allowed('wobbly-drag') || externalEnabled(COMPIZ_WOBBLE) ||
            win?.get_window_type() !== Meta.WindowType.NORMAL || win.is_fullscreen() || win.minimized ||
            win.maximized_horizontally || win.maximized_vertically)
            return;
        const actor = win.get_compositor_private();
        if (!actor?.visible || actor.width <= 1 || actor.height <= 1 || actor.__animationInfo || hasOtherMesh(actor))
            return;
        const [px, py] = global.get_pointer();
        const data = new CompizWobblyMesh(actor.width, actor.height, px - actor.x, py - actor.y);
        const effect = new Mesh(WOBBLE, data);
        const timeline = new Clutter.Timeline({actor, duration: 600000});
        const entry = {win, actor, effect, timeline, released: false, elapsed: 0,
            x: actor.x, y: actor.y, quiet: 0, settled: 0};
        this._drag = entry;
        try {
            actor.add_effect_with_name(WOBBLE, effect);
            entry.frameId = timeline.connect('new-frame', (_, elapsed) => {
                try {
                    if (this._drag !== entry)
                        return;
                    if (!actor.visible || win.minimized || win.is_fullscreen() || actor.__animationInfo) {
                        this._stopWobble();
                        return;
                    }
                    const ms = Math.max(0, elapsed - entry.elapsed);
                    entry.elapsed = elapsed;
                    if (!entry.released) {
                        const dx = actor.x - entry.x, dy = actor.y - entry.y;
                        entry.x = actor.x;
                        entry.y = actor.y;
                        if (Math.abs(dx) > data.width || Math.abs(dy) > data.height) {
                            this._stopWobble(); // monitor/slot jump, not a drag impulse
                            return;
                        }
                        if (dx || dy)
                            data.move(dx, dy);
                    }
                    if (data.moving || data.dirty || entry.released) {
                        data.step(ms);
                        data.dirty = false;
                        effect.invalidate();
                        entry.quiet = data.moving ? 0 : entry.quiet + ms;
                    }
                    if (entry.released) {
                        entry.settled += ms;
                        if (entry.settled >= 250 && !data.moving && entry.quiet >= 40)
                            this._stopWobble();
                    }
                } catch (error) {
                    this._stopWobble();
                    console.error('[auto-tiler] janela elástica:', error);
                }
            });
            entry.endId = timeline.connect('completed', () => this._stopWobble());
            timeline.start();
        } catch (error) {
            this._stopWobble();
            throw error;
        }
    }

    _releaseWobble(entry) {
        if (entry.released)
            return;
        entry.released = true;
        entry.quiet = 0;
        entry.watchdog = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 720, () => {
            entry.watchdog = 0;
            if (this._drag === entry)
                this._stopWobble();
            return GLib.SOURCE_REMOVE;
        });
    }

    _remove(entry, name) {
        for (const id of [entry.frameId, entry.endId]) {
            if (id)
                entry.timeline.disconnect(id);
        }
        entry.timeline.stop();
        try {
            if (entry.actor.get_effect(name) === entry.effect)
                entry.actor.remove_effect(entry.effect);
        } catch {
            // O actor pode estar a ser destruído pelo compositor.
        }
    }

    _stopWobble() {
        if (!this._drag)
            return;
        const entry = this._drag;
        this._drag = null;
        if (entry.watchdog)
            GLib.Source.remove(entry.watchdog);
        this._remove(entry, WOBBLE);
    }

    _startGenie(shell, actor) {
        const wm = this._wm;
        const win = actor?.meta_window;
        // The GNOME 51 handler is already bound, so own only a native minimize that
        // actually started. If nobody started one, leave Mutter's completion alone.
        if (!this._allowed('genie-minimize') || externalEnabled(COMPIZ_LAMP) ||
            !wm?._minimizing?.has(actor) || typeof wm._minimizeWindowDone !== 'function' ||
            win?.get_window_type() !== Meta.WindowType.NORMAL || !actor.visible ||
            !actor.get_transition('opacity') || actor.__animationInfo || win.is_fullscreen() ||
            actor.width <= 1 || actor.height <= 1 || hasOtherMesh(actor) || this._lamps.has(actor))
            return;
        const monitor = Main.layoutManager.monitors[win.get_monitor()];
        const [hasIcon, icon] = win.get_icon_geometry();
        const destination = dockTarget(monitor, hasIcon ? icon : null);
        if (!destination)
            return;
        const rect = win.get_buffer_rect();
        const target = {...destination, x: destination.x - rect.x, y: destination.y - rect.y};
        const data = {target, progress: 0};
        const effect = new Mesh(GENIE, data);
        const duration = 400 + clamp(Math.round(monitor.width * monitor.height /
            (actor.width * actor.height)), 1, 35);
        const timeline = new Clutter.Timeline({actor, duration});
        const entry = {actor, effect, timeline, shell, started: false};
        this._lamps.set(actor, entry);
        try {
            // Removing the Shell transitions invokes its onStopped. Its completion
            // is guarded by _minimizing, so suspend membership only for that synchronous call.
            wm._minimizing.delete(actor);
            entry.started = true;
            try {
                actor.remove_all_transitions();
                this._cancelLayoutMotion(win);
                actor.set_position(rect.x, rect.y);
                actor.set_scale(1, 1);
                actor.set_pivot_point(0, 0);
                actor.translation_x = 0;
                actor.translation_y = 0;
                actor.opacity = 255;
            } finally {
                wm._minimizing.add(actor);
            }
            actor.add_effect_with_name(GENIE, effect);
            entry.frameId = timeline.connect('new-frame', (_, elapsed) => {
                try {
                    data.progress = clamp(elapsed / duration, 0, 1);
                    // The mesh extends outside the source actor. Redraw its
                    // parent so the swept area does not leave stale pixels.
                    actor.get_parent?.()?.queue_redraw();
                    effect.invalidate();
                } catch (error) {
                    this._stopGenie(actor);
                    console.error('[auto-tiler] minimizar para a dock:', error);
                }
            });
            entry.endId = timeline.connect('completed', () => this._stopGenie(actor));
            // The frame clock can pause when the window ceases to be painted.
            entry.watchdog = GLib.timeout_add(GLib.PRIORITY_DEFAULT, duration + 100, () => {
                entry.watchdog = 0;
                this._stopGenie(actor);
                return GLib.SOURCE_REMOVE;
            });
            timeline.start();
        } catch (error) {
            this._stopGenie(actor);
            throw error;
        }
    }

    _stopGenie(actor) {
        const entry = this._lamps.get(actor);
        if (!entry)
            return;
        this._lamps.delete(actor);
        try {
            if (entry.watchdog)
                GLib.Source.remove(entry.watchdog);
            this._remove(entry, GENIE);
        } finally {
            if (entry.started)
                this._wm._minimizeWindowDone(entry.shell, actor);
        }
    }

    _stopActor(actor) {
        if (this._drag?.actor === actor)
            this._stopWobble();
        this._stopGenie(actor);
    }

    _stopAll() {
        this._stopWobble();
        for (const actor of [...this._lamps.keys()])
            this._stopGenie(actor);
    }

    destroy() {
        for (const [object, id] of this._signals.splice(0))
            object.disconnect(id);
        this._stopAll();
    }
}
