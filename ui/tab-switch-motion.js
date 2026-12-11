import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {tabBufferReady, tabCardPose} from '../lib/tab-switch-geometry.js';
import {redrawDuringScreencast} from './recording-redraw.js';

const WAIT_MS = 170;
const POLL_MS = 16;
const WAIT_OPACITY = 1; // keep Wayland frame callbacks flowing until the new buffer is confirmed
const MAX_SNAPSHOT_PIXELS = 12_000_000;

const blocked = win => win.is_fullscreen() || win.maximized_horizontally || win.maximized_vertically;
const now = () => GLib.get_monotonic_time() / 1000;

export class TabSwitchMotion {
    constructor({allowed, duration, changed = () => {}, panelInset = () => 0}) {
        this._allowed = allowed;
        this._duration = duration;
        this._changed = changed;
        this._panelInset = panelInset;
        this._entry = null;
        this._signals = [];
        const listen = (object, name, callback, after = false) => {
            const connect = after ? object.connect_after.bind(object) : object.connect.bind(object);
            this._signals.push([object, connect(name, callback)]);
        };
        try {
            listen(global.window_manager, 'minimize', (shell, actor) => this._native(shell, actor, false), true);
            listen(global.window_manager, 'unminimize', (shell, actor) => this._native(shell, actor, true), true);
            listen(global.workspace_manager, 'active-workspace-changed', () => this.cancel());
            listen(global.display, 'grab-op-begin', () => this.cancel());
            listen(Main.overview, 'showing', () => this.cancel());
        } catch (error) {
            this.destroy();
            throw error;
        }
    }

    get active() { return this._entry !== null; }

    prepare(outgoing, incoming, slot) {
        this.cancel();
        if (!this._allowed() || !slot || !incoming?.minimized || outgoing.minimized ||
            blocked(outgoing) || blocked(incoming))
            return null;
        const parent = global.window_group;
        const before = outgoing.get_compositor_private(), after = incoming.get_compositor_private();
        if (!before?.mapped || !before.visible || before.get_parent?.() !== parent ||
            !after || before === after || after.get_parent?.() !== parent ||
            before.opacity !== 255 || before.get_transition?.('opacity') ||
            before.scale_x !== 1 || before.scale_y !== 1 || before.translation_x || before.translation_y ||
            before.__animationInfo || after.__animationInfo || !before.paint_to_content ||
            !Main.wm?._minimizing || !Main.wm?._unminimizing ||
            typeof Main.wm._minimizeWindowDone !== 'function' || typeof Main.wm._unminimizeWindowDone !== 'function')
            return null;

        let entry;
        try {
            const buffer = outgoing.get_buffer_rect(), frame = outgoing.get_frame_rect();
            if (!tabBufferReady(frame, buffer, before, slot))
                return null;
            const scale = before.get_resource_scale?.() ?? 1;
            if (buffer.width * buffer.height * scale ** 2 > MAX_SNAPSHOT_PIXELS)
                return null;
            const content = before.paint_to_content(buffer);
            if (!content)
                return null;
            const monitor = outgoing.get_monitor();
            const area = outgoing.get_work_area_for_monitor(monitor);
            if (!area || area.width < 1 || area.height < 1)
                return null;
            const extra = Math.max(0, Math.min(area.height - 1, this._panelInset(monitor, area) || 0));
            const offset = Math.min(extra, Math.max(0, frame.y - area.y));
            const bounds = {x:area.x, y:area.y + offset, width:area.width, height:area.height - offset};
            const layer = new Clutter.Actor({reactive:false, clip_to_allocation:true,
                layout_manager:new Clutter.FixedLayout(), x:bounds.x, y:bounds.y,
                width:bounds.width, height:bounds.height});
            entry = {outgoing, incoming, before, after, parent, layer, bounds, slot:{...slot},
                expiry:now() + WAIT_MS, priorOpacity:after.opacity, wantedOpacity:WAIT_OPACITY, held:false,
                source:0, signals:[], motionIds:[], committed:false};
            this._entry = entry;
            entry.back = new St.Widget({content, reactive:false, x:buffer.x-bounds.x, y:buffer.y-bounds.y,
                width:buffer.width, height:buffer.height});
            entry.back.set_pivot_point(0.5, 0.5);
            layer.add_child(entry.back);
            parent.insert_child_above(layer, before);
            const watch = (object, name, fn) => entry.signals.push([object, object.connect(name, fn)]);
            watch(after, 'destroy', () => this._finish(entry, true));
            watch(before, 'destroy', () => this._finish(entry));
            for (const win of [outgoing, incoming]) {
                for (const sig of ['notify::fullscreen','notify::maximized-horizontally',
                    'notify::maximized-vertically','workspace-changed','unmanaging'])
                    watch(win, sig, () => this._finish(entry));
            }
            // Ignore the initial hide/show signals, but yield immediately to a
            // real restore/minimize while this animation is still running.
            watch(incoming, 'notify::minimized', () => {
                if (entry.committed && incoming.minimized)
                    this._finish(entry);
            });
            watch(outgoing, 'notify::minimized', () => {
                if (entry.committed && !outgoing.minimized)
                    this._finish(entry);
            });
            // Install before unminimize can notify::opacity; no flash at the app's old position.
            watch(after, 'notify::opacity', () => {
                if (entry.held && after.opacity !== entry.wantedOpacity)
                    after.opacity = entry.wantedOpacity;
            });
            entry.held = true;
            after.opacity = WAIT_OPACITY;
            this._notify();
            return {
                commit: () => {
                    if (this._entry !== entry || entry.committed)
                        return;
                    entry.committed = true;
                    entry.source = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => this._wait(entry));
                },
                cancel: () => this._finish(entry),
            };
        } catch (error) {
            if (entry)
                this._finish(entry);
            console.debug('[auto-tiler] preparar transição de separadores:', error);
            return null;
        }
    }

    _native(shell, actor, restoring) {
        const entry = this._entry;
        if (!entry || actor !== (restoring ? entry.after : entry.before))
            return;
        try {
            const wm = Main.wm;
            if (restoring && wm._unminimizing.has(actor)) {
                wm._unminimizeWindowDone(shell, actor);
                // The native animation may have positioned the actor over
                // the dock. Restore its compositor position, not client geometry.
                const {x,y} = entry.incoming.get_buffer_rect();
                actor.set_position(x, y);
            } else if (!restoring && wm._minimizing.has(actor)) {
                wm._minimizeWindowDone(shell, actor);
            }
        } catch (error) {
            this._finish(entry);
            console.debug('[auto-tiler] transição nativa de separadores:', error);
        }
    }

    _wait(entry) {
        try {
            if (this._entry !== entry)
                return GLib.SOURCE_REMOVE;
            if (!this._valid(entry) || now() >= entry.expiry) {
                entry.source = 0;
                this._finish(entry);
                return GLib.SOURCE_REMOVE;
            }
            const win = entry.incoming;
            const frame = win.get_frame_rect(), buffer = win.get_buffer_rect();
            if (!entry.after.__animationInfo && tabBufferReady(frame, buffer, entry.after, entry.slot)) {
                entry.source = 0;
                this._start(entry, buffer, frame);
                return GLib.SOURCE_REMOVE;
            }
        } catch (error) {
            entry.source = 0;
            this._finish(entry);
            console.debug('[auto-tiler] aguardar separador:', error);
            return GLib.SOURCE_REMOVE;
        }
        return GLib.SOURCE_CONTINUE;
    }

    _valid(entry) {
        return this._allowed() && entry.layer.get_parent() === entry.parent &&
            !entry.incoming.minimized && entry.outgoing.minimized &&
            !blocked(entry.incoming) && !blocked(entry.outgoing) &&
            entry.incoming.get_compositor_private() === entry.after;
    }

    _start(entry, buffer, frame) {
        const front = new Clutter.Clone({source:entry.after, reactive:false,
            x:buffer.x-entry.bounds.x, y:buffer.y-entry.bounds.y,
            width:buffer.width, height:buffer.height});
        front.set_pivot_point(0.5, 0.5);
        const duration = Math.max(250, Math.min(370, Math.round((this._duration() || 270) * 1.14)));
        const space = {bounds: entry.bounds, frame, buffer};
        const show = p => {
            const pose = tabCardPose(p, entry.slot.height, entry.slot.width, space);
            entry.back.set(pose.back);
            front.set(pose.front);
            entry.backDamage = redrawDuringScreencast(entry.back, 8, 8, entry.backDamage);
            entry.frontDamage = redrawDuringScreencast(front, 16, 16, entry.frontDamage);
        };
        // The new surface is really below the outgoing snapshot. It doesn't
        // need to pop to the front mid-motion: the outgoing surface fades away.
        entry.layer.insert_child_below(front, entry.back);
        show(0);
        entry.wantedOpacity = 0;
        entry.after.opacity = 0;
        entry.timeline = new Clutter.Timeline({actor:front, duration});
        entry.motionIds.push(entry.timeline.connect('new-frame', (_t, ms) => {
            try {
                if (!this._valid(entry) || !entry.after.mapped || !entry.after.visible ||
                    !tabBufferReady(entry.incoming.get_frame_rect(), entry.incoming.get_buffer_rect(), entry.after, entry.slot))
                    this._finish(entry);
                else
                    show(ms / duration);
            } catch {
                this._finish(entry);
            }
        }));
        entry.motionIds.push(entry.timeline.connect('completed', () => this._finish(entry)));
        entry.source = GLib.timeout_add(GLib.PRIORITY_DEFAULT, duration + 70, () => {
            entry.source = 0;
            this._finish(entry);
            return GLib.SOURCE_REMOVE;
        });
        entry.timeline.start();
    }

    _notify() { try { this._changed(); } catch { /* optional UI synchronisation */ } }

    _finish(entry, actorGone = false) {
        if (this._entry !== entry)
            return;
        this._entry = null;
        if (entry.source) {
            try { GLib.Source.remove(entry.source); } catch { /* already removed */ }
            entry.source = 0;
        }
        for (const [object,id] of entry.signals)
            try { object.disconnect(id); } catch { /* disposed */ }
        for (const id of entry.motionIds)
            try { entry.timeline.disconnect(id); } catch { /* disposed */ }
        entry.timeline?.stop();
        try {
            if (!actorGone && entry.held && entry.after.opacity === entry.wantedOpacity)
                entry.after.opacity = entry.priorOpacity > WAIT_OPACITY ? entry.priorOpacity : 255;
        } finally {
            entry.layer.destroy();
            this._notify();
        }
    }

    cancel() {
        if (this._entry)
            this._finish(this._entry);
    }

    destroy() {
        this.cancel();
        for (const [object,id] of this._signals.splice(0))
            try { object.disconnect(id); } catch { /* disposed */ }
    }
}
