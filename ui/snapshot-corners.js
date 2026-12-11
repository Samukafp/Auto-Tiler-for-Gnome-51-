// Round only the temporary size-animation surface. Never change another
// extension's settings or the real window's paint effects.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const RWC = 'rounded-window-corners@ztrahmet.github.io';
const SQUARE = [0,0,0,0];
const lerp = (a,b,t) => a+(b-a)*t;
const mixRadius = (a,b,t) => a.map((v,i)=>lerp(v,b[i],t));
const sane = radii => Array.isArray(radii) && radii.length === 4 &&
    radii.every(r => Number.isFinite(r) && r >= 0);
const declarations = `
uniform vec4 stCorners;
uniform vec2 stSize;
`;
const body = `
vec2 xy = cogl_tex_coord0_in.st * (stSize + 3.0) - 1.0;
vec2 p = xy - stSize * 0.5;
vec2 rPair = p.x < 0.0 ? stCorners.xw : stCorners.yz;
float r = p.y < 0.0 ? rPair.x : rPair.y;
if (r > 0.01) {
    vec2 inset = abs(p) - stSize * 0.5 + r;
    if (inset.x > 0.0 && inset.y > 0.0)
        cogl_color_out *= clamp(r - length(inset) + 0.6, 0.0, 1.0);
}
`;
const Clip = GObject.registerClass(
class SuperTilerSnapshotCorners extends Clutter.ShaderEffect {
    vfunc_get_static_snippet() {
        return Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, declarations, body);
    }
});

export function attachSnapshotCorners(source, snapshot, restoring) {
    const ext = Main.extensionManager.lookup(RWC);
    const tracker = ext?.state === 1 ? ext.stateObj?._tracker : null;
    const record = tracker?._windows?.get?.(source);
    const normal = record?._style?.normal?.radii;
    if (!sane(normal) || !normal.some(r => r > 0) ||
        !tracker.roundingFor?.(source.meta_window, record._toolkit))
        return null;

    // Respect each app's own corner sizes and Rounded Window Corners'
    // maximized preference. The rounded -> square change is part of the move,
    // not an instant switch at its start.
    const maximized = tracker.roundsMaximized ? normal : SQUARE;
    const from = restoring ? maximized : normal;
    const to = restoring ? normal : maximized;
    const animating = from.some((r,i) => r !== to[i]);
    const clip = new Clip();
    snapshot.add_effect_with_name('auto-tiler-size-corners', clip);
    clip.set_uniform_float('stSize', 2, [snapshot.width, snapshot.height]);
    const update = (radii) => {
        const gain = Math.max(.25, Math.min(snapshot.scale_x, snapshot.scale_y));
        const values = radii.map(r=>Math.min(Math.min(snapshot.width,snapshot.height)/2, r/gain));
        clip.set_uniform_float('stCorners',4,values);
        clip.queue_repaint();
    };
    update(from);
    let timer = null;
    return {
        start(duration) {
            timer = new Clutter.Timeline({actor:snapshot, duration});
            timer.connect('new-frame', () => {
                const f = timer.get_progress();
                // Keep the originating corner shape until the window moves.
                // Match the destination before crossfading back to it.
                const t = Math.max(0, Math.min(1, (f-.08)/.88));
                update(animating ? mixRadius(from,to,t*t*(3-2*t)) : from);
            });
            timer.start();
        },
        destroy() {
            timer?.stop();
            timer = null;
            if (snapshot.get_effect('auto-tiler-size-corners') === clip)
                snapshot.remove_effect(clip);
        },
    };
}

export function warmSnapshotCorners() {
    // GPU driver compilation can take a frame or two on first use. Prime
    // this small shader off the interaction path, only if RWC is active.
    let warmup = 0, afterPaint = 0, cleanup = 0, actor = null;
    const dispose = () => {
        if (warmup) GLib.Source.remove(warmup);
        if (afterPaint) global.stage.disconnect(afterPaint);
        if (cleanup) GLib.Source.remove(cleanup);
        warmup = afterPaint = cleanup = 0;
        actor?.destroy();
        actor = null;
    };
    warmup = GLib.timeout_add(GLib.PRIORITY_LOW, 750, () => {
        warmup = 0;
        if (Main.extensionManager.lookup(RWC)?.state !== 1)
            return GLib.SOURCE_REMOVE;
        try {
            actor = new St.Widget({width:8,height:8,opacity:1,reactive:false,
                style:'background-color: black;'});
            const effect = new Clip();
            actor.add_effect(effect);
            effect.set_uniform_float('stSize',2,[8,8]);
            effect.set_uniform_float('stCorners',4,[3,3,3,3]);
            Main.uiGroup.add_child(actor);
            afterPaint = global.stage.connect('after-paint', () => {
                if (!cleanup) cleanup = GLib.idle_add(GLib.PRIORITY_LOW, () => {
                    cleanup = 0;
                    dispose();
                    return GLib.SOURCE_REMOVE;
                });
            });
        } catch { dispose(); }
        return GLib.SOURCE_REMOVE;
    });
    return dispose;
}

