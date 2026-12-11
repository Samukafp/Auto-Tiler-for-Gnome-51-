// Cover the intermediate, compositor-driven resize without freezing the client.
// Only the snapshot animates. The real window stays alive and receives frames.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

const POLL_MS = 16;
const WAIT_MS = 192;
const MOTION_MS = 130;
const REVEAL_MS = 60;
const MAX_BUFFER_BORDER = 64; // CSD pode ganhar/perder margens invisíveis ao restaurar.
const EPSILON = 3;
const HOLD_OPACITY = 1;

export function sizeRecoil(from, to, strength) {
    if (!Number.isFinite(strength) || strength <= 0)
        return null;
    const dist = Math.max(Math.abs(from.x - to.x), Math.abs(from.y - to.y),
        Math.abs(from.x + from.width - to.x - to.width),
        Math.abs(from.y + from.height - to.y - to.height));
    if (dist < 4)
        return null;
    // The rebound returns briefly toward the start instead of crossing the
    // display edge. Limit the furthest edge's travel, not the scale factor:
    // a large two-tile maximize should not overshoot by tens of pixels.
    const recoil = Math.min(dist * .65, Math.max(4, Math.min(13, strength * .19)));
    const ratio = recoil / dist;
    return Object.fromEntries(['x','y','width','height']
        .map(k => [k, to[k] + (from[k] - to[k]) * ratio]));
}
export class SoloRestore {
    constructor(target, settled = null) {
        this._target = target;
        this._settled = settled;
        this._entries = new Map();
    }

    covers(actor) {
        return this._entries.has(actor);
    }

    visualFrame(actor) {
        const snapshot = this._entries.get(actor)?.snapshot;
        if (!snapshot)
            return null;
        const pos = snapshot.get_transformed_position?.() ?? [snapshot.x, snapshot.y];
        const size = snapshot.get_transformed_size?.() ??
            [snapshot.width * (snapshot.scale_x ?? 1), snapshot.height * (snapshot.scale_y ?? 1)];
        const [x,y,width,height] = [...pos,...size];
        return [x,y,width,height].every(Number.isFinite) && width > 1 && height > 1
            ? {x,y,width,height} : null;
    }

    workAreaBusy(monitor = null) {
        return [...this._entries.values()].some(entry => entry.deferWorkArea &&
            (monitor === null || entry.win.get_monitor?.() === monitor));
    }

    begin(actor, oldRect, {followFrame = false, duration = MOTION_MS,
        earliestMs = 0, presented = null, decorate = null, corners = null, deferWorkArea = false, springStrength = 0} = {}) {
        this.cancel(actor);
        if (this._entries.size >= 2)
            return false;
        const win = actor?.meta_window;
        const parent = actor?.get_parent?.();
        if (!win || !parent || parent !== global.window_group || !actor.mapped ||
            actor.opacity !== 255 || actor.get_transition('opacity') ||
            actor.scale_x !== 1 || actor.scale_y !== 1 || actor.translation_x || actor.translation_y ||
            !oldRect || oldRect.width <= 0 || oldRect.height <= 0)
            return;
        let snapshot;
        try {
            const content = actor.paint_to_content(oldRect);
            if (!content)
                return;
            const {x, y, width, height} = presented ?? oldRect;
            snapshot = new St.Widget({content, reactive: false, x, y, width, height});
            snapshot.set_pivot_point(0, 0);
            const now = GLib.get_monotonic_time();
            const entry = {actor, win, snapshot, width, height,
                oldRect:{x:oldRect.x,y:oldRect.y,width:oldRect.width,height:oldRect.height}, parent,
                source: 0, signals: [], dimmed: false, started: false, followFrame, duration, decorate, deferWorkArea, springStrength,
                earliest: now + earliestMs * 1000, deadline: now + WAIT_MS * 1000};
            this._entries.set(actor, entry);
            parent.insert_child_above(snapshot, actor);
            try {
                entry.corners = corners?.(snapshot);
            } catch (error) {
                console.debug('[auto-tiler] cantos da animação:', error);
            }
            entry.signals.push([actor, actor.connect('destroy', () => this._finish(entry, true))]);
            for (const signal of ['notify::minimized', 'notify::fullscreen', 'workspace-changed', 'unmanaging'])
                entry.signals.push([win, win.connect(signal, () => this._finish(entry))]);
            entry.signals.push([global.workspace_manager, global.workspace_manager.connect('active-workspace-changed',
                () => this._finish(entry))]);
            entry.signals.push([global.display, global.display.connect('grab-op-begin', () => this._finish(entry))]);
            // Neither a zero-opacity actor nor a frozen actor is used here.
            entry.dimmed = true;
            actor.opacity = HOLD_OPACITY;
            entry.source = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => this._tick(entry));
            return true;
        } catch (e) {
            const entry = this._entries.get(actor);
            if (entry)
                this._finish(entry);
            else
                snapshot?.destroy();
            console.error('[auto-tiler] animação ao restaurar:', e);
        }
    }

    _tick(entry) {
        try {
            const {actor, win, snapshot, parent} = entry;
            if (this._entries.get(entry.actor) !== entry)
                return GLib.SOURCE_REMOVE;
            if (!actor.mapped || actor.get_parent() !== parent || actor.opacity !== HOLD_OPACITY ||
                (!entry.started && GLib.get_monotonic_time() >= entry.deadline)) {
                entry.source = 0;
                this._finish(entry);
                return GLib.SOURCE_REMOVE;
            }
            const frame = win.get_frame_rect();
            const buffer = win.get_buffer_rect();
            const close = (a, b) => Math.abs(a - b) <= EPSILON;
            const unchanged = ['x','y','width','height'].every(key => close(frame[key], entry.oldRect[key]));
            if (entry.followFrame && unchanged)
                return GLib.SOURCE_CONTINUE;
            const target = entry.followFrame ? frame : this._target(win);
            // On Wayland the requested frame can update before the client buffer.
            // Wait for both, and don't animate from an obsolete intermediate frame.
            const ready = target && close(frame.x, target.x) && close(frame.y, target.y) &&
                close(frame.width, target.width) && close(frame.height, target.height) &&
                close(actor.x, buffer.x) && close(actor.y, buffer.y) &&
                close(actor.get_width(), buffer.width) && close(actor.get_height(), buffer.height) &&
                buffer.width >= frame.width - EPSILON && buffer.height >= frame.height - EPSILON &&
                buffer.width <= frame.width + MAX_BUFFER_BORDER && buffer.height <= frame.height + MAX_BUFFER_BORDER;
            const key = ready ? [frame.x, frame.y, frame.width, frame.height,
                buffer.x, buffer.y, buffer.width, buffer.height].join(',') : null;
            const stable = key && key === entry.readyKey;
            entry.readyKey = key;
            if (!stable || GLib.get_monotonic_time() < entry.earliest)
                return GLib.SOURCE_CONTINUE;

            entry.source = 0;
            if (unchanged) {
                this._finish(entry);
                return GLib.SOURCE_REMOVE;
            }
            entry.started = true;
            // Independent watchdog in case another extension interrupts the transition.
            entry.source = GLib.timeout_add(GLib.PRIORITY_DEFAULT, entry.duration + REVEAL_MS + 90, () => {
                entry.source = 0;
                this._finish(entry);
                return GLib.SOURCE_REMOVE;
            });
            try {
                entry.corners?.start(entry.duration);
                entry.stopDecoration = entry.decorate?.(snapshot, entry.duration);
            } catch (error) {
                console.error('[auto-tiler] molas da animação de tamanho:', error);
            }
            this._move(entry, frame);
        } catch (e) {
            console.error('[auto-tiler] animação ao restaurar:', e);
            // This callback is already ending; only remove a separate watchdog.
            if (!entry.started)
                entry.source = 0;
            this._finish(entry);
        }
        return GLib.SOURCE_REMOVE;
    }

    _move(entry, frame) {
        const {snapshot, duration} = entry;
        const to = {x:frame.x, y:frame.y, width:frame.width, height:frame.height};
        const recoil = sizeRecoil({x:snapshot.x, y:snapshot.y,
            width:entry.width, height:entry.height}, to, entry.springStrength);
        if (!recoil) {
            snapshot.ease({x:to.x, y:to.y, scale_x:to.width / entry.width,
                scale_y:to.height / entry.height, duration,
                mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
                onStopped: finished => finished ? this._reveal(entry,to) : this._finish(entry)});
            return;
        }
        // Keep all geometry on one frame clock. Chaining actor.ease from its
        // own completion can replace transitions before their final values
        // paint, skipping the rebound under compositor load.
        const from = {x:snapshot.x,y:snapshot.y,width:entry.width,height:entry.height};
        const timeline = new Clutter.Timeline({actor:snapshot,duration});
        entry.spring = timeline;
        const apply = (a,b,t) => {
            const mix = k => a[k] + (b[k] - a[k]) * t;
            snapshot.set_position(mix('x'),mix('y'));
            snapshot.set_scale(mix('width')/entry.width,mix('height')/entry.height);
        };
        timeline.connect('new-frame', (_t,elapsed) => {
            if (this._entries.get(entry.actor) !== entry)
                return;
            try {
                const f = Math.max(0,Math.min(1,elapsed/duration));
                const smooth = t => t*t*(3-2*t);
                if (f < .61) apply(from,to,smooth(f/.61));
                else if (f < .72) apply(to,to,1);
                else if (f < .85) apply(to,recoil,smooth((f-.72)/.13));
                else apply(recoil,to,smooth((f-.85)/.15));
            } catch {
                this._finish(entry);
            }
        });
        timeline.connect('completed', () => {
            if (this._entries.get(entry.actor) !== entry)
                return;
            entry.spring = null;
            apply(to,to,1);
            this._reveal(entry,to);
        });
        timeline.start();
    }

    _reveal(entry, frame) {
        if (this._entries.get(entry.actor) !== entry)
            return;
        const {actor, win, snapshot, parent} = entry;
        try {
            const current = win.get_frame_rect();
            if (!actor.mapped || actor.get_parent() !== parent || actor.opacity !== HOLD_OPACITY) {
                this._finish(entry);
                return;
            }
            const delta = Math.max(...['x', 'y', 'width', 'height']
                .map(key => Math.abs(current[key] - frame[key])));
            if (delta > EPSILON) {
                // A top panel can change the real work area after the window
                // animation has started. Land on the new frame without a cut.
                if (entry.followFrame && !entry.corrected && delta <= 24) {
                    entry.corrected = true;
                    const dest = {x:current.x, y:current.y, width:current.width, height:current.height};
                    snapshot.ease({x:dest.x, y:dest.y, scale_x:dest.width/entry.width,
                        scale_y:dest.height/entry.height, duration:48,
                        mode:Clutter.AnimationMode.EASE_OUT_QUAD,
                        onStopped: finished => finished ? this._reveal(entry,dest) : this._finish(entry)});
                } else {
                    this._finish(entry);
                }
                return;
            }
            // The drawing is now aligned. Reveal the real window under the snapshot
            // so that decorations and rounded corners do not appear on a cut.
            actor.opacity = 255;
            entry.dimmed = false;
            snapshot.ease({opacity:0, duration:REVEAL_MS, mode:Clutter.AnimationMode.EASE_OUT_QUAD,
                onStopped: () => this._finish(entry)});
        } catch {
            this._finish(entry);
        }
    }

    _finish(entry, actorGone = false) {
        if (this._entries.get(entry.actor) !== entry)
            return;
        this._entries.delete(entry.actor);
        try {
            entry.spring?.stop();
            entry.spring = null;
            try {
                entry.stopDecoration?.();
            } finally {
                entry.corners?.destroy();
            }
        } catch {
            // The paint actor can already be disposed.
        }
        if (entry.source)
            GLib.Source.remove(entry.source);
        entry.source = 0;
        for (const [object, id] of entry.signals) {
            try {
                object.disconnect(id);
            } catch {
                // Already disposed.
            }
        }
        try {
            if (!actorGone && entry.dimmed && entry.actor.opacity === HOLD_OPACITY)
                entry.actor.opacity = 255;
        } finally {
            try {
                entry.snapshot.destroy();
            } finally {
                if (entry.deferWorkArea)
                    this._settled?.();
            }
        }
    }

    cancel(actor = null) {
        if (actor) {
            const entry = this._entries.get(actor);
            if (entry)
                this._finish(entry);
        } else {
            for (const entry of [...this._entries.values()])
                this._finish(entry);
        }
    }
}
