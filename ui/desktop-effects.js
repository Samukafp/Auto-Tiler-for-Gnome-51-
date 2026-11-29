import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {clamp, chooseDockTarget, genieTiles, genieVertex, sizeWobbleVertex} from '../lib/desktop-motion.js';
import {CompizWobblyMesh, WOBBLY_TILES} from '../lib/compiz/wobbly-mesh.js';
import {redrawDuringScreencast, screencastActive, traceRecording} from './recording-redraw.js';

const WOBBLE = 'auto-tiler-drag-wobble';
const GENIE = 'auto-tiler-minimize-genie';
const COMPIZ_WOBBLE = 'compiz-windows-effect@hermes83.github.com';
const hasOtherMesh = actor => actor.get_effects?.().some(effect => effect instanceof Clutter.DeformEffect);
const COMPIZ_LAMP = 'compiz-alike-magic-lamp-effect@hermes83.github.com';
const WOBBLE_WINDOW_TYPES = new Set([Meta.WindowType.NORMAL, Meta.WindowType.DIALOG,
    Meta.WindowType.MODAL_DIALOG].filter(Number.isInteger));

const Mesh = GObject.registerClass(class AutoTilerDesktopMesh extends Clutter.DeformEffect {
    _init(kind, data, captureKind) {
        super._init();
        this.kind = kind;
        this.data = data;
        this.captureKind = captureKind;
        const tiles = data.tiles ?? WOBBLY_TILES;
        this.set_n_tiles(...(kind === GENIE ? genieTiles(data.target.edge) : [tiles, tiles]));
    }

    vfunc_paint_target(node, context) {
        if (screencastActive()) {
            try {
                const fb = context.get_framebuffer();
                // Stage paint_view clears depth. Stage paint_to_framebuffer
                // in Mutter 51.1 doesn't, but DeformEffect depth-tests both.
                // Clear only depth in offscreen targets, never the image.
                if (Cogl.Offscreen && fb instanceof Cogl.Offscreen && Cogl.BufferBit?.DEPTH &&
                    !this.get_actor()?.peek_stage_views?.().some(view => view.get_framebuffer?.() === fb)) {
                    fb.clear4f(Cogl.BufferBit.DEPTH, 0,0,0,0);
                    if (!this._capturePaintLogged) {
                        this._capturePaintLogged = true;
                        traceRecording(this.captureKind, 'profundidade da captura limpa');
                    }
                }
            } catch (e) {
                if (!this._capturePaintFailed) {
                    this._capturePaintFailed = true;
                    console.debug(`[auto-tiler] gravação: falha ao limpar profundidade: ${e.message}`);
                }
            }
        }
        super.vfunc_paint_target(node, context);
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
    constructor(settings, cancelLayoutMotion, makeWobbleOutline = () => null, dockIcons = () => []) {
        this._settings = settings;
        this._cancelLayoutMotion = cancelLayoutMotion;
        this._makeWobbleOutline = makeWobbleOutline;
        this._dockIcons = dockIcons;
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
                this._startGenie(shell, actor, false);
            }), true);
            on(this._shell, 'unminimize', safe((shell, actor) => {
                this._startGenie(shell, actor, true);
            }), true);
            on(this._shell, 'kill-window-effects', safe((_shell, actor) => this._stopActor(actor)), true);
            on(this._shell, 'destroy', safe((_shell, actor) => this._stopActor(actor)), true);
            on(global.workspace_manager, 'active-workspace-changed', safe(() => this._stopAll()));
            on(Main.overview, 'showing', safe(() => this._stopAll()));
            for (const key of ['animations-enabled', 'wobbly-drag', 'wobbly-size', 'genie-minimize', 'genie-open'])
                on(settings, `changed::${key}`, safe(() => this._stopAll()));
        } catch (error) {
            this.destroy();
            throw error;
        }
    }

    _allowed(key) {
        const system = St.Settings.get();
        // Interactive grabs already arrive from the compositor after the
        // session can accept input. No fixed post-login animation embargo.
        return !Main.layoutManager._startingUp && !Main.overview.visible &&
            this._settings.get_boolean('animations-enabled') &&
            this._settings.get_boolean(key) && system.enable_animations &&
            (!St.ReducedMotion || system.reducedMotion !== St.ReducedMotion.REDUCE);
    }

    _startWobble(win, op) {
        this._cancelSizeRequest();
        this._stopWobble();
        const moving = op === Meta.GrabOp.MOVING ||
            (Meta.GrabOp.MOVING_UNCONSTRAINED !== undefined && op === Meta.GrabOp.MOVING_UNCONSTRAINED);
        if (!moving || !this._allowed('wobbly-drag') || externalEnabled(COMPIZ_WOBBLE) ||
            !WOBBLE_WINDOW_TYPES.has(win?.get_window_type()) || win.is_attached_dialog?.() ||
            win.allows_move?.() === false || win.is_fullscreen() || win.minimized ||
            win.maximized_horizontally || win.maximized_vertically)
            return;
        const actor = win.get_compositor_private();
        const parent = global.window_group?.get_parent();
        if (!parent || parent !== Main.layoutManager.uiGroup || !actor?.visible || actor.opacity <= 1 ||
            actor.width <= 1 || actor.height <= 1 || actor.__animationInfo || hasOtherMesh(actor))
            return;
        const [px, py] = global.get_pointer();
        const data = new CompizWobblyMesh(actor.width, actor.height, px - actor.x, py - actor.y);
        this._paintWobble(win, actor, parent, data);
    }

    requestSizeWobble(actor, old, restoring, fullscreen = false, leavingFullscreen = false) {
        this._cancelSizeRequest();
        const win = actor?.meta_window;
        const parent = global.window_group?.get_parent();
        if (!win || win.get_window_type() !== Meta.WindowType.NORMAL ||
            (win.is_fullscreen() && !fullscreen && !leavingFullscreen) ||
            !old || old.width < 2 || old.height < 2 || !actor.mapped || !parent ||
            parent !== Main.layoutManager.uiGroup || !this._allowed('wobbly-size') ||
            externalEnabled(COMPIZ_WOBBLE) || this._lamps.has(actor))
            return false;
        this._stopWobble();
        let tries = 0, seenNative = false;
        const request = {actor, source:0};
        this._sizeRequest = request;
        request.source = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            const stop = () => {
                this._sizeRequest = null;
                return GLib.SOURCE_REMOVE;
            };
            try {
                if (!actor.mapped || !actor.visible ||
                    (win.is_fullscreen() && !fullscreen && !leavingFullscreen) || win.minimized ||
                    !this._allowed('wobbly-size') || ++tries >= 28)
                    return stop();
                const info = actor.__animationInfo;
                if (!info)
                    return seenNative ? stop() : GLib.SOURCE_CONTINUE;
                seenNative = true;
                const transition = ['scale-x','scale-y','translation-x','translation-y']
                    .map(name => actor.get_transition(name)).find(Boolean);
                if (info.frozen || !transition)
                    return GLib.SOURCE_CONTINUE;
                const remaining = transition.get_duration() - transition.get_elapsed_time();
                if (remaining < 60)
                    return stop(); // never play a second effect after the resize
                const f = win.get_frame_rect(), b = win.get_buffer_rect();
                const near = (a,c) => Math.abs(a-c) <= 3;
                const changed = ['x','y','width','height'].some(k => !near(f[k],old[k]));
                const ready = changed && actor.opacity === 255 && actor.width > 1 && actor.height > 1 &&
                    near(actor.x,b.x) && near(actor.y,b.y) && near(actor.width,b.width) &&
                    near(actor.height,b.height) && b.width >= f.width-3 && b.height >= f.height-3 &&
                    b.width <= f.width+64 && b.height <= f.height+64;
                if (!ready || (fullscreen && !win.is_fullscreen()) || (leavingFullscreen && win.is_fullscreen()))
                    return GLib.SOURCE_CONTINUE;
                this._sizeRequest = null;
                if (!hasOtherMesh(actor)) {
                    const data = new CompizWobblyMesh(actor.width, actor.height, 0, 0,
                        restoring ? 'unmaximize' : 'maximize');
                    this._paintWobble(win, actor, parent, data,
                        {info,transition,remaining,fullscreen,leavingFullscreen});
                }
                return GLib.SOURCE_REMOVE;
            } catch (error) {
                console.error('[auto-tiler] molas ao mudar de tamanho:', error);
                return stop();
            }
        });
        return true;
    }

    _cancelSizeRequest(actor = null) {
        const request = this._sizeRequest;
        if (!request || (actor && actor !== request.actor))
            return;
        this._sizeRequest = null;
        if (request.source)
            GLib.Source.remove(request.source);
    }

    _paintWobble(win, actor, parent, data, size = null) {
        // Deform a separate paint layer. The original window can keep its
        // native culling and the Rounded Window Corners shaders, but none
        // of those can cut off the final deformed mesh.
        const captureKind = size ? (size.fullscreen || size.leavingFullscreen ? 'fullscreen' : 'maximização') : 'wobbly';
        const clone = new Clutter.Clone({source: actor, reactive: false, clip_to_allocation: false});
        const hiddenOpacity = 0;
        const entry = {win, actor, clone, surface:clone, size, hiddenOpacity, released:Boolean(size), elapsed:0,
            x: actor.x, y: actor.y, quiet: 0, settled: 0, opacity: actor.opacity};
        this._drag = entry;
        try {
            // Composite both textures before applying one deformation. Two
            // separately tessellated rectangles can drift between mesh nodes.
            const adapter = this._composeWobble(entry, data);
            const {surface} = entry;
            const gain = size ? clamp(this._settings.get_int('wobbly-size-strength'),20,75)/100 : 0;
            const maxSlide = 6 + 46*gain;
            entry.phase = 0;
            const weighted = size ? {tiles:data.tiles, vertex:(u,v,w,h) => {
                const [x,y] = adapter.vertex(u,v,w,h);
                return sizeWobbleVertex(u,v,w,h,x,y,surface.scale_x,surface.scale_y,gain,
                    entry.phase,size.fullscreen || size.leavingFullscreen);
            }} : adapter;
            const effect = entry.effect = new Mesh(WOBBLE, weighted, captureKind);
            const timeline = entry.timeline = new Clutter.Timeline({actor:surface,
                duration:size ? Math.ceil(size.remaining) : 600000});
            parent.insert_child_above(surface, global.window_group);
            this._placeWobble(entry);
            surface.add_effect_with_name(WOBBLE, effect);
            entry.outline?.area.queue_repaint();
            surface.opacity = entry.opacity;
            entry.opacityId = actor.connect('notify::opacity', () => {
                // Track opacity changes while the single visible clone paints.
                if (actor.opacity === hiddenOpacity)
                    return;
                entry.opacity = actor.opacity;
                surface.opacity = actor.opacity;
                actor.opacity = hiddenOpacity;
            });
            actor.opacity = hiddenOpacity;
            entry.destroyId = actor.connect('destroy', () => this._stopWobble(true));
            if (size?.info.clone?.visible) {
                size.info.clone.hide();
                entry.hiddenNative = true;
            }
            entry.frameId = timeline.connect('new-frame', (_, elapsed) => {
                try {
                    if (this._drag !== entry)
                        return;
                    if (!actor.visible || win.minimized || (win.is_fullscreen() && !size?.fullscreen) ||
                        (size ? actor.__animationInfo !== size.info : actor.__animationInfo)) {
                        this._stopWobble();
                        return;
                    }
                    const ms = Math.max(0, elapsed - entry.elapsed);
                    entry.elapsed = elapsed;
                    if (size)
                        entry.phase = clamp(elapsed/size.remaining,0,1);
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
                    this._placeWobble(entry);
                    if (data.moving || data.dirty || entry.released) {
                        data.step(ms);
                        data.dirty = false;
                        effect.invalidate();
                        entry.captureBounds = redrawDuringScreencast(surface,
                            size ? maxSlide + 8 : surface.width * .35,
                            size ? maxSlide + 8 : surface.height * .35, entry.captureBounds);
                        entry.quiet = data.moving ? 0 : entry.quiet + ms;
                    }
                    if (entry.outline?.area.visible && entry.outline.animated?.() &&
                        (entry.lastRepaint === undefined || elapsed - entry.lastRepaint >= 33)) {
                        entry.lastRepaint = elapsed;
                        entry.outline.area.queue_repaint();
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

    _composeWobble(entry, data) {
        let outline;
        let group;
        try {
            outline = this._makeWobbleOutline(entry.win);
            if (!outline)
                return data; // keep the original direct mesh when no outline is visible
            group = new Clutter.Actor({reactive:false, clip_to_allocation:false,
                layout_manager:new Clutter.FixedLayout()});
            group.add_child(outline.area);
            group.insert_child_below(entry.clone, outline.area);
            entry.outline = outline;
            entry.surface = group;
            entry.padX = entry.padY = 0;
            return {tiles:data.tiles, vertex:(u,v,w,h) => {
                const px = entry.padX, py = entry.padY;
                const [x,y] = data.displacedPoint(u*w-px, v*h-py, entry.paintWidth, entry.paintHeight);
                return [x+px,y+py];
            }};
        } catch (error) {
            if (group && entry.clone.get_parent() === group)
                group.remove_child(entry.clone);
            outline?.area.destroy();
            group?.destroy();
            console.error('[auto-tiler] contorno elástico:', error);
            return data;
        }
    }

    _outlineBox(entry) {
        const {outline, win} = entry;
        const {area} = outline;
        if (!outline.enabled()) {
            area.hide();
            return null;
        }
        const frame = win.get_frame_rect(), buffer = win.get_buffer_rect();
        // The stroke was entirely outside the frame. Put its inner pixel
        // over the window edge to cover fractional-scale antialiasing.
        const pad = Math.max(0,outline.width()-1);
        const x = frame.x-buffer.x-pad, y = frame.y-buffer.y-pad;
        const w = frame.width+2*pad, h = frame.height+2*pad;
        if (![x,y,w,h].every(Number.isFinite) || w <= 1 || h <= 1) {
            area.hide();
            return null;
        }
        return {x,y,w,h};
    }

    _placeWobble(entry) {
        const {actor, clone, surface, outline} = entry;
        const [x, y] = actor.get_transformed_position();
        const [width, height] = actor.get_transformed_size();
        if (![x, y, width, height].every(Number.isFinite) || width <= 1 || height <= 1)
            return;
        const baseWidth = actor.width, baseHeight = actor.height;
        if (baseWidth <= 1 || baseHeight <= 1)
            return;
        if (entry.paintWidth !== baseWidth || entry.paintHeight !== baseHeight) {
            clone.set_size(baseWidth, baseHeight);
            entry.paintWidth = baseWidth;
            entry.paintHeight = baseHeight;
        }
        const sx = width / baseWidth, sy = height / baseHeight;
        let padX = 0, padY = 0;
        if (outline) {
            const box = this._outlineBox(entry);
            // Always leave a small, stable padding even if focus changes.
            const pad = Math.ceil(outline.width())+2;
            padX = Math.max(pad, Math.ceil(-(box?.x ?? 0))+1);
            padY = Math.max(pad, Math.ceil(-(box?.y ?? 0))+1);
            const w = padX+Math.max(baseWidth+pad, (box?.x ?? 0)+(box?.w ?? 0)+1);
            const h = padY+Math.max(baseHeight+pad, (box?.y ?? 0)+(box?.h ?? 0)+1);
            entry.padX = padX;
            entry.padY = padY;
            if (surface.width !== w || surface.height !== h)
                surface.set_size(w,h);
            if (clone.x !== padX || clone.y !== padY)
                clone.set_position(padX,padY);
            if (box) {
                const {area} = outline;
                if (area.x !== padX+box.x || area.y !== padY+box.y)
                    area.set_position(padX+box.x,padY+box.y);
                if (area.width !== box.w || area.height !== box.h)
                    area.set_size(box.w,box.h);
                if (!area.visible)
                    area.show();
            }
        }
        const left = x-padX*sx, top = y-padY*sy;
        if (surface.x !== left || surface.y !== top)
            surface.set_position(left,top);
        if (surface.scale_x !== sx || surface.scale_y !== sy)
            surface.set_scale(sx,sy);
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

    _stopWobble(disposed = false) {
        if (!this._drag)
            return;
        const entry = this._drag;
        this._drag = null;
        try {
            if (entry.watchdog)
                GLib.Source.remove(entry.watchdog);
            if (entry.timeline)
                this._remove({...entry, actor: entry.surface}, WOBBLE);
        } finally {
            try {
                entry.surface.destroy();
            } finally {
                if (!disposed) {
                    for (const id of [entry.opacityId, entry.destroyId]) {
                        if (id)
                            entry.actor.disconnect(id);
                    }
                    if (entry.opacityId && entry.actor.opacity === entry.hiddenOpacity)
                        entry.actor.opacity = entry.opacity;
                    if (entry.hiddenNative && entry.actor.__animationInfo === entry.size.info)
                        entry.size.info.clone?.show();
                }
            }
        }
    }

    wobbling(actor) {
        return this._drag?.actor === actor;
    }

    owns(actor) {
        return this._lamps.has(actor);
    }

    wantsDockOpen(win, allowMaximized = false) {
        return this._allowed('genie-open') && !externalEnabled(COMPIZ_LAMP) &&
            win.get_window_type() === Meta.WindowType.NORMAL && !win.minimized && !win.is_fullscreen() &&
            !win.get_transient_for?.() && !win.is_attached_dialog?.() &&
            (allowMaximized || (!win.maximized_horizontally && !win.maximized_vertically));
    }

    dockOpenBusy(win, target = null) {
        if (!this.wantsDockOpen(win))
            return false;
        const actor = win.get_compositor_private();
        if (!actor || !actor.visible || actor.__animationInfo || this._wm?._mapping?.has(actor) ||
            actor.width <= 1 || actor.height <= 1)
            return true;
        const f = win.get_frame_rect(), b = win.get_buffer_rect();
        const realPixels = Math.abs(actor.width-b.width)<=3 && Math.abs(actor.height-b.height)<=3 &&
            b.width >= f.width-3 && b.height >= f.height-3 &&
            b.width <= f.width+64 && b.height <= f.height+64;
        return !realPixels || (target &&
            ['x','y','width','height'].some(k => Math.abs(f[k]-target[k]) > 16));
    }

    openFromDock(win) {
        try {
            return this._startGenie(null, win.get_compositor_private(), true, true) === true;
        } catch (error) {
            console.error('[auto-tiler] abrir da dock:', error);
            return false;
        }
    }

    _startGenie(shell, actor, restoring, opening = false) {
        const wm = this._wm;
        const win = actor?.meta_window;
        const key = opening ? 'genie-open' : 'genie-minimize';
        const running = restoring ? wm?._unminimizing : wm?._minimizing;
        const complete = restoring ? wm?._unminimizeWindowDone : wm?._minimizeWindowDone;
        const parent = global.window_group?.get_parent();
        // Only take over a native animation the Shell already started.
        if (!this._allowed(key) || externalEnabled(COMPIZ_LAMP) ||
            parent !== Main.layoutManager.uiGroup || !parent ||
            (opening ? (!win || !this.wantsDockOpen(win)) :
                (!running?.has(actor) || typeof complete !== 'function')) ||
            win?.get_window_type() !== Meta.WindowType.NORMAL || !actor.visible ||
            actor.__animationInfo || win.is_fullscreen() ||
            actor.width <= 1 || actor.height <= 1 || hasOtherMesh(actor) ||
            this._lamps.has(actor) || this._lamps.size >= 3)
            return;
        const [hasIcon, icon] = win.get_icon_geometry();
        const destination = chooseDockTarget(Main.layoutManager.monitors, win.get_monitor(),
            this._dockIcons(win), hasIcon ? icon : null);
        if (!destination)
            return;
        const rect = win.get_buffer_rect();
        const target = {...destination, x: destination.x - rect.x, y: destination.y - rect.y};
        const data = {target, progress: restoring ? 1 : 0};
        const duration = clamp(this._settings.get_int('genie-minimize-duration'), 140, 650);
        // The compositor may lower the real window during minimize. Animate
        // a non-reactive clone between the normal windows and the Shell chrome.
        const captureKind = opening ? 'abertura' : restoring ? 'restauro' : 'minimização';
        const animationOpacity = 0;
        const clone = new Clutter.Clone({source: actor, reactive: false});
        const effect = new Mesh(GENIE, data, captureKind);
        const timeline = new Clutter.Timeline({actor: clone, duration});
        const entry = {actor, clone, effect, timeline, shell, running, complete, opening, started: false};
        this._lamps.set(actor, entry);
        try {
            parent.insert_child_above(clone, global.window_group);
            clone.set_position(rect.x, rect.y);
            clone.set_size(actor.width, actor.height);
            clone.add_effect_with_name(GENIE, effect);
            // Stopping the native easing is synchronous. Suppress its callback
            // only for this operation; the native completion still runs once.
            if (!opening)
                running.delete(actor);
            entry.started = true;
            try {
                if (opening) {
                    // GNOME's async map or another resize may set opacity
                    // after this hook. Keep the single clone visible, not both.
                    entry.opacityId = actor.connect('notify::opacity', () => {
                        if (actor.opacity !== animationOpacity)
                            actor.opacity = animationOpacity;
                    });
                }
                actor.remove_all_transitions();
                this._cancelLayoutMotion(win);
                actor.set_position(rect.x, rect.y);
                actor.set_scale(1, 1);
                actor.set_pivot_point(0, 0);
                actor.translation_x = 0;
                actor.translation_y = 0;
                actor.opacity = animationOpacity;
            } finally {
                if (!opening)
                    running.add(actor);
            }
            let x = rect.x, y = rect.y, width = actor.width, height = actor.height;
            entry.frameId = timeline.connect('new-frame', (_, elapsed) => {
                try {
                if (restoring) {
                        // If tiling resized the app while it was coming back,
                        // finish at its live buffer rather than flashing the old slot.
                        const next = win.get_buffer_rect();
                        if (actor.width > 1 && actor.height > 1 &&
                            (next.x !== x || next.y !== y || actor.width !== width || actor.height !== height)) {
                            x = next.x; y = next.y; width = actor.width; height = actor.height;
                            clone.set_position(x, y);
                            clone.set_size(width, height);
                            target.x = destination.x - x;
                            target.y = destination.y - y;
                        }
                    }
                    const t = clamp(elapsed / duration, 0, 1);
                    data.progress = restoring ? 1 - t : t;
                    effect.invalidate();
                    entry.captureBounds = redrawDuringScreencast(clone,
                        12 + (width + Math.abs(target.x)) / 7,
                        12 + (height + Math.abs(target.y)) / 7, entry.captureBounds, destination);
                    if (!entry.captureBounds)
                        parent.queue_redraw();
                } catch (error) {
                    this._stopGenie(actor);
                    console.error('[auto-tiler] efeito da dock:', error);
                }
            });
            entry.endId = timeline.connect('completed', () => this._stopGenie(actor));
            entry.watchdog = GLib.timeout_add(GLib.PRIORITY_DEFAULT, duration + 100, () => {
                entry.watchdog = 0;
                this._stopGenie(actor);
                return GLib.SOURCE_REMOVE;
            });
            timeline.start();
            return true;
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
            this._remove({...entry, actor: entry.clone}, GENIE);
        } finally {
            try {
                entry.clone.destroy();
            } finally {
                // Native kill may already have taken care of a minimize.
                if (entry.started) {
                    if (entry.opening) {
                        try {
                            if (entry.opacityId)
                                actor.disconnect(entry.opacityId);
                        } finally {
                            actor.opacity = 255;
                        }
                    } else if (entry.running.has(actor))
                        entry.complete.call(this._wm, entry.shell, actor);
                }
            }
        }
    }

    _stopActor(actor) {
        this._cancelSizeRequest(actor);
        if (this._drag?.actor === actor)
            this._stopWobble();
        this._stopGenie(actor);
    }

    _stopAll() {
        this._cancelSizeRequest();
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
