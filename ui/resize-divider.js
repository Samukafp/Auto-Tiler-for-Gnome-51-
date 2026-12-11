// Grab the seam in Shell chrome, not the native window border.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {dividerGrip, elasticRect} from '../lib/divider.js';

const WAIT_MS = 230;
const COVER_MIN_MS = 88;
const COVER_FADE_MS = 100;
const CAPTURE_MAX_PIXELS = 2400000; // aggregate GPU budget, including resource scale
const NATIVE_RELEASE_MS = 32; // let Mutter and the tiler commit the final window geometry
const IDENTITY = {translation_x:0, translation_y:0, scale_x:1, scale_y:1};
const TRANSITIONS = ['scale-x', 'scale-y', 'translation-x', 'translation-y'];
const copyRect = ({x,y,width,height}) => ({x,y,width,height});

export class DividerVisual {
    constructor(animationsAllowed, reflowAllowed = () => false) {
        this._allowed = animationsAllowed;
        this._reflowAllowed = reflowAllowed;
        this._entries = new Map();
        this._tickId = 0;
    }

    _entry(win) {
        const existing = this._entries.get(win);
        if (existing)
            return existing;
        const actor = win.get_compositor_private();
        if (!actor?.mapped || actor.__animationInfo || actor.opacity !== 255)
            return null;
        const f = win.get_frame_rect();
        const entry = {actor, pivot: actor.get_pivot_point(), insets:{
            x:f.x-actor.x, y:f.y-actor.y, width:actor.width-f.width, height:actor.height-f.height,
        }};
        if (actor.connect)
            entry.destroyId = actor.connect('destroy', () => this._clear(win, true));
        this._entries.set(win, entry);
        return entry;
    }

    _transform(win, entry, rect, hold = false) {
        const a = entry.actor;
        let f = win.get_frame_rect();
        if (hold) {
            // A Wayland client can already report the target frame but still
            // paint an older buffer. Scale the actual actor until it catches up.
            const i = entry.insets;
            f = {x:a.x+i.x, y:a.y+i.y, width:a.width-i.width, height:a.height-i.height};
        }
        if (f.width <= 0 || f.height <= 0 || a.width <= 0 || a.height <= 0)
            return null;
        a.set_pivot_point((f.x - a.x) / a.width, (f.y - a.y) / a.height);
        return {translation_x:rect.x-f.x, translation_y:rect.y-f.y,
            scale_x:rect.width/f.width, scale_y:rect.height/f.height};
    }

    preview(moves) {
        const selected = new Set(moves.map(e => e.win));
        for (const win of this._entries.keys()) {
            if (!selected.has(win))
                this._clear(win);
        }
        for (const {win,to} of moves) {
            const entry = this._entry(win);
            const transform = entry && this._transform(win, entry, to);
            if (transform)
                entry.actor.set(transform);
        }
    }

    release(moves, axis, {cover = true} = {}) {
        if (!moves.length) {
            this.reset();
            return;
        }
        this.preview(moves);
        if (!this._entries.size)
            return;
        for (const move of moves) {
            const entry = this._entries.get(move.win);
            if (entry)
                Object.assign(entry, move, {axis});
        }
        if (cover && this._reflowAllowed())
            this._coverReflows(moves);
        const deadline = GLib.get_monotonic_time() + WAIT_MS * 1000;
        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            const now = GLib.get_monotonic_time();
            let waiting = false;
            for (const [win, entry] of this._entries) {
                try {
                    const a = entry.actor;
                    if (!a.mapped || a.__animationInfo || win.minimized || win.is_fullscreen() ||
                        win.maximized_horizontally || win.maximized_vertically) {
                        this._clear(win);
                        continue;
                    }
                    const f = win.get_frame_rect(), b = win.get_buffer_rect(), t = entry.to;
                    const near = (x,y) => Math.abs(x-y) <= 3;
                    const ready = near(f.x,t.x) && near(f.y,t.y) && near(f.width,t.width) &&
                        near(f.height,t.height) && near(a.x,b.x) && near(a.y,b.y) &&
                        near(a.width,b.width) && near(a.height,b.height) &&
                        b.width >= f.width - 3 && b.height >= f.height - 3 &&
                        b.width <= f.width + 64 && b.height <= f.height + 64;
                    const transform = this._transform(win, entry, t, !ready);
                    if (!transform) {
                        this._clear(win);
                        continue;
                    }
                    a.set(transform);
                    entry.ready = ready;
                    if (!ready) {
                        entry.readySince = 0;
                        waiting = true;
                    } else if (entry.cover) {
                        // Matching geometry doesn't mean Firefox/GTK has finished
                        // laying out the page. Keep its old pixels briefly.
                        entry.readySince ||= now + 1;
                        waiting ||= now + 1 - entry.readySince < COVER_MIN_MS * 1000;
                    }
                } catch (e) {
                    this._clear(win);
                    console.error('[auto-tiler] efeito de redimensionar:', e);
                }
            }
            if (waiting && now < deadline)
                return GLib.SOURCE_CONTINUE;

            // Both sides of the divider start their handoff in the same frame.
            // If one app is late, don't replay a bounce against a stale buffer.
            this._tickId = 0;
            const allReady = [...this._entries.values()].every(e => e.ready);
            const jelly = allReady && !waiting && this._allowed();
            for (const [win, entry] of this._entries) {
                try {
                    if (jelly)
                        this._bounce(win, entry);
                    else
                        this._fadeCover(win, entry);
                } catch {
                    this._clear(win);
                }
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _coverReflows(moves) {
        let budget = CAPTURE_MAX_PIXELS;
        let count = 0;
        const strength = ({from,to}) => Math.max(Math.abs(to.width - from.width),
            Math.abs(to.height - from.height));
        for (const move of [...moves].sort((a,b) => strength(b)-strength(a))) {
            const entry = this._entries.get(move.win);
            if (!entry || strength(move) < 36 || count >= 2)
                continue;
            let cover;
            try {
                const actor = entry.actor;
                const parent = actor.get_parent?.();
                if (!parent || parent !== global.window_group || !actor.paint_to_content)
                    continue;
                // Mutter 51 intersects this boxed rectangle with the window
                // actor's untransformed position and bounds.
                const clip = move.win.get_frame_rect();
                if (clip.x < actor.x || clip.y < actor.y || clip.x + clip.width > actor.x + actor.width ||
                    clip.y + clip.height > actor.y + actor.height)
                    continue;
                const pixelScale = actor.get_resource_scale?.() ?? 1;
                const pixels = clip.width * clip.height * pixelScale ** 2;
                if (!Number.isFinite(pixels) || pixels <= 0 || pixels > budget)
                    continue;
                const old = Object.fromEntries(Object.keys(IDENTITY).map(key => [key, actor[key]]));
                let content;
                try {
                    actor.set(IDENTITY);
                    content = actor.paint_to_content(clip);
                } finally {
                    actor.set(old); // synchronous: never paint an unstretched frame on the display
                }
                if (!content)
                    continue;
                cover = new St.Widget({content, reactive:false, can_focus:false, ...move.to});
                cover.set_pivot_point(0, 0);
                parent.insert_child_above(cover, actor);
                entry.cover = cover;
                budget -= pixels;
                count++;
            } catch {
                cover?.destroy(); // screenshot unsupported, keep the old handoff
            }
        }
    }

    _fadeCover(win, entry) {
        if (!entry.cover || !this._reflowAllowed()) {
            this._clear(win);
            return;
        }
        if (!entry.ready) {
            // No more stretching against an outdated buffer once the budget
            // expires. A late client commit can now draw at its actual size.
            entry.actor.set(IDENTITY);
            entry.actor.set_pivot_point(...entry.pivot);
        }
        entry.cover.ease({opacity:0, duration:COVER_FADE_MS, mode:Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => {
                if (this._entries.get(win) === entry)
                    this._clear(win);
            }});
    }

    _bounce(win, entry) {
        const stretchedRect = elasticRect(entry.from, entry.to, entry.axis);
        const stretch = this._transform(win, entry, stretchedRect);
        const recoilRect = elasticRect(entry.from, entry.to, entry.axis, -0.29);
        const recoil = this._transform(win, entry, recoilRect);
        if (!stretch || !recoil) {
            this._fadeCover(win, entry);
            return;
        }
        const displacement = Math.max(Math.abs(stretch.translation_x), Math.abs(stretch.translation_y),
            Math.abs(stretch.scale_x - 1) * entry.actor.width,
            Math.abs(stretch.scale_y - 1) * entry.actor.height);
        if (displacement < 0.7) {
            this._fadeCover(win, entry);
            return;
        }
        entry.bouncing = true;
        const st = St.Settings.get();
        if (!st.enable_animations || (St.ReducedMotion && st.reducedMotion === St.ReducedMotion.REDUCE)) {
            this._fadeCover(win, entry);
            return;
        }
        // If there's a cover, it follows the same edge while revealing the
        // updated app underneath. The real window always stays opaque.
        const phases = [[stretch,stretchedRect,50,220], [recoil,recoilRect,82,115],
            [IDENTITY,entry.to,105,0]];
        const next = index => {
            if (this._entries.get(win) !== entry)
                return;
            if (index === phases.length) {
                this._clear(win);
                return;
            }
            const [transform,rect,duration,opacity] = phases[index];
            const mode = Clutter.AnimationMode.EASE_IN_OUT_QUAD;
            entry.cover?.ease({opacity, translation_x:rect.x-entry.to.x,
                translation_y:rect.y-entry.to.y, scale_x:rect.width/entry.to.width,
                scale_y:rect.height/entry.to.height, duration, mode});
            entry.actor.ease({...transform,duration,mode,onStopped: finished => {
                if (finished)
                    next(index+1);
                else if (this._entries.get(win) === entry)
                    this._clear(win);
            }});
        };
        next(0);
    }

    _clear(win, actorGone = false) {
        const entry = this._entries.get(win);
        if (!entry)
            return;
        this._entries.delete(win);
        try {
            entry.cover?.destroy();
            if (actorGone)
                return;
            if (entry.destroyId)
                entry.actor.disconnect(entry.destroyId);
            for (const prop of TRANSITIONS)
                entry.actor.remove_transition(prop);
            entry.actor.set({translation_x:0, translation_y:0, scale_x:1, scale_y:1});
            entry.actor.set_pivot_point(...entry.pivot);
        } catch {
            // The window disappeared during the handoff.
        }
    }

    stopJelly() {
        for (const [win, entry] of this._entries) {
            if (entry.bouncing)
                this._clear(win);
        }
    }

    has(win) {
        return this._entries.has(win);
    }

    reset() {
        if (this._tickId)
            GLib.Source.remove(this._tickId);
        this._tickId = 0;
        for (const win of this._entries.keys())
            this._clear(win);
    }
}

export class ResizeDivider {
    constructor(manager, animationsAllowed, debug = () => false,
        {showGrip = () => true, settings = null, reflowAllowed = () => false,
            resizeSides = () => '', gripInsets = () => [0,0]} = {}) {
        this._manager = manager;
        this._debug = debug;
        this._showGrip = showGrip;
        this._jellyAllowed = animationsAllowed;
        this._resizeSides = resizeSides;
        this._gripInsets = gripInsets;
        this.visual = new DividerVisual(animationsAllowed, reflowAllowed);
        this._handles = new Map();
        this._idle = 0;
        this._grab = null;
        this._signals = [
            [Main.overview, Main.overview.connect('showing', () => {this.interrupt(); this.refresh();})],
            [Main.overview, Main.overview.connect('hidden', () => this.refresh())],
            [global.display, global.display.connect('in-fullscreen-changed', () => {this.interrupt(); this.refresh();})],
            [Main.layoutManager, Main.layoutManager.connect('monitors-changed', () => {this.interrupt(); this.refresh();})],
            [global.display, global.display.connect('grab-op-begin', (_display,win,op,sprite) => {
                this.interrupt();
                if (this._resizeSides(op))
                    this._quietResizeCursor(sprite);
                this._beginNativeResize(win,op);
                for (const entry of this._handles.values()) {
                    entry.hovered = false;
                    entry.mark.hide();
                }
                this.refresh();
            })],
            [global.display, global.display.connect('grab-op-end', (_display,win) => {
                this._restoreResizeCursor();
                this._endNativeResize(win);
                this.refresh();
            })],
            [global.display, global.display.connect('restacked', () => this.refresh())],
            [global.display, global.display.connect('notify::focus-window', () => this._syncGrips())],
        ];
        if (settings) {
            for (const key of ['resize-grip','focus-border-enabled','focus-border-width'])
                this._signals.push([settings, settings.connect(`changed::${key}`, () => this._syncGrips())]);
            this._signals.push([settings, settings.connect('changed::resize-jelly', () => {
                if (!animationsAllowed())
                    this.visual.stopJelly();
            })]);
        }
        this.refresh();
    }

    _quietResizeCursor(sprite) {
        // GNOME 51 sets the resize shape on the grab actor. Don't change
        // the cursor theme or the cursor of the whole desktop.
        try {
            const actor = global.stage.get_grab_actor?.();
            const normal = Clutter.CursorType?.DEFAULT;
            const old = actor?.get_cursor_type?.();
            if (normal === undefined || old === undefined || old === normal || !actor.set_cursor_type)
                return;
            this._resizeCursor = {actor,old,normal,sprite};
            actor.set_cursor_type(normal);
            sprite?.invalidate_cursor?.();
        } catch {
            // Optional on builds without the new Clutter cursor API.
        }
    }

    _restoreResizeCursor() {
        const state = this._resizeCursor;
        this._resizeCursor = null;
        if (!state)
            return;
        try {
            const {actor,old,normal,sprite} = state;
            if (actor.get_cursor_type() === normal) {
                // After dismissal, don't put a temporary resize shape back
                // on a persistent actor such as the stage.
                const active = global.stage.get_grab_actor?.() === actor;
                actor.set_cursor_type(active ? old : Clutter.CursorType.INHERIT ?? normal);
                sprite?.invalidate_cursor?.();
            }
        } catch {
            // The grab actor can already have been disposed.
        }
    }

    _beginNativeResize(win, op) {
        const sides = this._resizeSides(op);
        if (!win || !sides || !this._jellyAllowed() || Main.overview.visible)
            return;
        try {
            const from = win.get_frame_rect();
            const axes = [];
            if (/[ew]/.test(sides))
                axes.push('x');
            if (/[ns]/.test(sides))
                axes.push('y');
            if (axes.length && from.width > 1 && from.height > 1)
                this._nativeResize = {win,from:copyRect(from),axes};
        } catch {
            // Window can disappear as the grab is being announced.
        }
    }

    _endNativeResize(win) {
        const resize = this._nativeResize;
        this._nativeResize = null;
        if (!resize || (win && resize.win !== win) || !this._jellyAllowed())
            return;
        this._nativeReleaseId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,NATIVE_RELEASE_MS,() => {
            this._nativeReleaseId = 0;
            try {
                const {win:widget,from,axes} = resize;
                if (!this._jellyAllowed() || widget.minimized || widget.is_fullscreen() ||
                    widget.maximized_horizontally || widget.maximized_vertically)
                    return GLib.SOURCE_REMOVE;
                const to = widget.get_frame_rect();
                const changed = axes.some(axis => Math.abs(to[axis === 'x' ? 'width' : 'height'] -
                    from[axis === 'x' ? 'width' : 'height']) >= 5);
                if (changed && to.width > 1 && to.height > 1)
                    this.visual.release([{win:widget,from,to:copyRect(to)}],axes,{cover:false});
            } catch {
                // A closed window has nothing to settle.
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncGrip(entry) {
        if (!this._showGrip() || (!entry.hovered && this._grab?.entry !== entry)) {
            entry.mark.hide();
            return;
        }
        const box = dividerGrip(entry.edge, ...this._gripInsets(entry.edge));
        if (!box) {
            entry.mark.hide();
            return;
        }
        entry.mark.set_position(box.x,box.y);
        entry.mark.set_size(box.width,box.height);
        entry.mark.show();
    }

    _syncGrips() {
        for (const entry of this._handles.values())
            this._syncGrip(entry);
    }

    refresh() {
        if (this._grab || this._idle || this._destroying)
            return;
        this._idle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._idle = 0;
            try {
                if (!this._grab)
                    this._refresh();
            } catch (e) {
                console.error('[auto-tiler] divisórias:', e);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _refresh() {
        const edges = this._manager.dividerHandles();
        if (this._lastCount !== edges.length) {
            this._lastCount = edges.length;
            if (this._debug())
                console.log(`[auto-tiler] divisórias elásticas prontas: ${edges.length}`);
        }
        const keep = new Set(edges.map(e => e.key));
        for (const [key, entry] of this._handles) {
            if (!keep.has(key)) {
                entry.actor.destroy();
                this._handles.delete(key);
            }
        }
        for (const edge of edges) {
            const r = edge.rect;
            let entry = this._handles.get(edge.key);
            if (!entry) {
                const actor = new St.Widget({reactive:true, can_focus:true, track_hover:true,
                    accessible_name:'Redimensionar divisão de janelas'});
                if (Clutter.CursorType?.DEFAULT !== undefined)
                    actor.set_cursor_type?.(Clutter.CursorType.DEFAULT);
                entry = {actor, edge, rectKey:null};
                this._handles.set(edge.key, entry);
                // Just a precise hit strip, not a permanent overlay or strut.
                Main.layoutManager.addChrome(actor, {affectsStruts:false, trackFullscreen:true});
                // Visible grip inside the gap. The grip is not reactive.
                entry.mark = new St.Widget({reactive:false,
                    style:'background-color: rgba(255,255,255,0.65); border-radius: 99px;'});
                entry.mark.hide();
                actor.add_child(entry.mark);
                for (const signal of ['enter-event', 'leave-event']) {
                    actor.connect(signal, () => {
                        entry.hovered = signal === 'enter-event';
                        this._syncGrip(entry);
                        return Clutter.EVENT_PROPAGATE;
                    });
                }
                actor.connect('captured-event', (_a,event) => this._event(entry, event));
                actor.connect('button-press-event', (_a,event) => this._begin(entry, event));
                actor.connect('touch-event', (_a,event) => {
                    if (event.type() === Clutter.EventType.TOUCH_BEGIN)
                        return this._begin(entry, event);
                    return Clutter.EVENT_PROPAGATE;
                });
            }
            entry.edge = edge;
            const key = [r.x,r.y,r.width,r.height].join(',');
            if (key !== entry.rectKey) {
                entry.actor.set_position(r.x,r.y);
                entry.actor.set_size(r.width,r.height);
                entry.rectKey = key;
            }
            this._syncGrip(entry);
        }
    }

    _updateGrip(entry, point) {
        const delta = this._manager.updateDivider(point) ?? 0;
        // Move only the visual: keep the original hit strip alive for the
        // grab, on both the gesture and fallback input paths.
        entry.mark.set_translation(entry.edge.axis === 'x' ? delta : 0,
            entry.edge.axis === 'y' ? delta : 0, 0);
    }

    _begin(entry, event) {
        const touch = event.type() === Clutter.EventType.TOUCH_BEGIN;
        const sequence = touch ? event.get_event_sequence?.() : null;
        const stage = global.stage;
        if (this._grab || this._destroying || stage.get_grab_actor?.() ||
            (touch ? sequence == null : event.get_button() !== (Clutter.BUTTON_PRIMARY ?? 1)))
            return Clutter.EVENT_PROPAGATE;
        try {
            const [x,y] = event.get_coords();
            if (!this._manager.beginDivider(entry.edge, {x,y}))
                return Clutter.EVENT_PROPAGATE;
            // Cancel a pending native release or earlier elastic handoff.
            this.interrupt();
            const oldFocus = stage.get_key_focus();
            const grab = stage.grab(entry.actor);
            if (grab)
                this._grab = {grab, entry, stage, oldFocus, sequence, watchId:0, noButton:0};
            if (!grab || grab.is_revoked?.()) {
                this._finish(false);
                return Clutter.EVENT_PROPAGATE;
            }
            stage.set_key_focus(entry.actor);
            const state = this._grab;
            state.watchId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
                if (this._grab !== state)
                    return GLib.SOURCE_REMOVE;
                const superseded = stage.get_grab_actor && stage.get_grab_actor() !== entry.actor;
                const mask = Clutter.ModifierType.BUTTON1_MASK;
                if (!touch && mask) {
                    const [, , modifiers] = global.get_pointer();
                    state.noButton = modifiers & mask ? 0 : state.noButton + 1;
                }
                if (grab.is_revoked?.() || superseded || state.noButton >= 2) {
                    state.watchId = 0;
                    this._finish(false);
                    return GLib.SOURCE_REMOVE;
                }
                return GLib.SOURCE_CONTINUE;
            });
            this._syncGrip(entry);
            if (this._debug())
                console.log('[auto-tiler] divisória elástica: arrasto iniciado');
            return Clutter.EVENT_STOP;
        } catch (e) {
            this._finish(false);
            console.error('[auto-tiler] arrasto de divisória:', e);
            return Clutter.EVENT_PROPAGATE;
        }
    }

    _event(entry, event) {
        const state = this._grab;
        if (state?.entry !== entry)
            return Clutter.EVENT_PROPAGATE;
        try {
            const kind = event.type();
            const type = Clutter.EventType;
            if (kind === type.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
                this._finish(false);
            } else if (state.sequence != null) {
                if (event.get_event_sequence?.() !== state.sequence)
                    return Clutter.EVENT_STOP;
                if (kind === type.TOUCH_CANCEL) {
                    this._finish(false);
                } else if (kind === type.TOUCH_UPDATE || kind === type.TOUCH_END) {
                    const [x,y] = event.get_coords();
                    this._updateGrip(entry, {x,y});
                    if (kind === type.TOUCH_END)
                        this._finish(true);
                }
            } else if (kind === type.MOTION ||
                (kind === type.BUTTON_RELEASE && event.get_button() === (Clutter.BUTTON_PRIMARY ?? 1))) {
                const [x,y] = event.get_coords();
                this._updateGrip(entry, {x,y});
                if (kind === type.BUTTON_RELEASE)
                    this._finish(true);
            }
        } catch (e) {
            this._finish(false);
            console.error('[auto-tiler] arrasto de divisória:', e);
        }
        return Clutter.EVENT_STOP;
    }

    _finish(commit) {
        const captured = this._grab;
        this._grab = null;
        try {
            if (captured) {
                if (captured.watchId)
                    GLib.Source.remove(captured.watchId);
                const {entry,stage,oldFocus,grab} = captured;
                // Always release the input before touching the decoration.
                const focused = stage.get_key_focus() === entry.actor;
                grab.dismiss();
                if (focused && stage.get_key_focus() === entry.actor)
                    stage.set_key_focus(oldFocus?.mapped ? oldFocus : null);
                entry.hovered = false;
                entry.mark.hide();
                entry.mark.set_translation(0, 0, 0);
            }
        } finally {
            this._manager.endDivider(commit);
            this.refresh();
        }
    }

    interrupt() {
        this._restoreResizeCursor();
        this._nativeResize = null;
        if (this._nativeReleaseId)
            GLib.Source.remove(this._nativeReleaseId);
        this._nativeReleaseId = 0;
        if (this._grab)
            this._finish(false);
        this.visual.reset();
    }

    destroy() {
        this._destroying = true;
        this.interrupt();
        if (this._idle)
            GLib.Source.remove(this._idle);
        for (const [obj,id] of this._signals)
            obj.disconnect(id);
        for (const {actor} of this._handles.values())
            actor.destroy();
        this._handles.clear();
    }
}
