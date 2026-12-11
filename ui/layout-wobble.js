import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {LayoutImpulse, movingGrip} from '../lib/compiz/layout-impulse.js';
import {clearRecordingDepth} from './recording-depth.js';
import {redrawDuringScreencast} from './recording-redraw.js';
import {composeWobble, placeWobble} from './wobble-surface.js';

const NAME = 'auto-tiler-layout-spring';
const LayoutMesh = GObject.registerClass(class AutoTilerLayoutMesh extends Clutter.DeformEffect {
    _init(data) {
        super._init();
        this.data = data;
        this.set_n_tiles(data.tiles, data.tiles);
    }

    vfunc_paint_target(node, context) {
        clearRecordingDepth(this, context, 'molas do tiling');
        super.vfunc_paint_target(node, context);
    }

    vfunc_modify_paint_volume() { return false; }

    vfunc_deform_vertex(w, h, v) {
        if (w > 0 && h > 0)
            [v.x,v.y] = this.data.vertex(v.tx ?? v.x / w, v.ty ?? v.y / h, w, h);
    }
});

function transformed(actor) {
    const [x,y] = actor.get_transformed_position();
    const [width,height] = actor.get_transformed_size();
    if (![x,y,width,height].every(Number.isFinite) || width <= 1 || height <= 1)
        return null;
    return {x,y,width,height};
}

/**
 * Put the affine motion's actual visual transform through the same spring
 * and paint layer as an interactive drag. Leave its real geometry alone.
 */
export function startLayoutWobble(win, actor, transition, from, to, enabled, makeOutline) {
    const parent = global.window_group?.get_parent();
    const duration = transition.get_duration();
    const onWorkspace = () => {
        const workspace = global.workspace_manager?.get_active_workspace?.();
        return !workspace || !win.get_workspace || win.is_on_all_workspaces?.() || win.get_workspace() === workspace;
    };
    const active = () => enabled() && !Main.overview?.visible && !Main.layoutManager._startingUp &&
        onWorkspace() && actor.mapped && actor.visible && !actor.__animationInfo &&
        !win.minimized && !win.is_fullscreen?.() && !win.maximized_horizontally && !win.maximized_vertically;
    if (!parent || parent !== Main.layoutManager.uiGroup || !active() || actor.width <= 1 || actor.height <= 1 ||
        !Number.isFinite(duration) || duration <= 0)
        return null;

    const grip = movingGrip(from, to);
    const rect = transformed(actor);
    if (grip.distance < 3 || !rect)
        return null;
    const data = new LayoutImpulse(actor.width, actor.height, grip, rect);
    const clone = new Clutter.Clone({source: actor, reactive:false, clip_to_allocation:false});
    const entry = {win, actor, clone, surface:clone, opacity:actor.opacity};
    let opacityId = 0, frameId = 0, workspaceId = 0;
    let captureBounds = null, stopped = false, lastOutline = 0;
    const workspaces = global.workspace_manager;
    const handle = {
        actor,
        get opacity() { return entry.opacity; },
        get active() { return !stopped; },
        stop(actorGone = false) {
            if (stopped)
                return;
            stopped = true;
            try { if (frameId) transition.disconnect(frameId); } catch { /* transition destroyed */ }
            try { if (workspaceId) workspaces.disconnect(workspaceId); } catch { /* session ending */ }
            if (!actorGone) {
                try { if (opacityId) actor.disconnect(opacityId); } catch { /* actor destroyed */ }
            }
            try {
                entry.surface.destroy();
            } finally {
                if (!actorGone && opacityId && actor.opacity === 0)
                    actor.opacity = entry.opacity;
            }
        },
    };
    try {
        const adapter = composeWobble(entry, data, makeOutline);
        const effect = new LayoutMesh(adapter);
        parent.insert_child_above(entry.surface, global.window_group);
        placeWobble(entry);
        entry.surface.add_effect_with_name(NAME, effect);
        entry.surface.opacity = entry.opacity;
        entry.outline?.area.queue_repaint();
        opacityId = actor.connect('notify::opacity', () => {
            if (actor.opacity === 0)
                return;
            entry.opacity = actor.opacity;
            entry.surface.opacity = entry.opacity;
            actor.opacity = 0;
        });
        actor.opacity = 0;
        workspaceId = workspaces?.connect('active-workspace-changed', () => handle.stop()) ?? 0;
        const connect = transition.connect_after?.bind(transition) ?? transition.connect.bind(transition);
        frameId = connect('new-frame', (_timeline, elapsed) => {
            try {
                if (!active()) {
                    handle.stop();
                    return;
                }
                const current = transformed(actor);
                if (!current) {
                    handle.stop();
                    return;
                }
                data.step(current, elapsed, duration);
                placeWobble(entry);
                effect.invalidate();
                captureBounds = redrawDuringScreencast(entry.surface, 58, 58, captureBounds);
                if (entry.outline?.area.visible && entry.outline.animated?.() && elapsed - lastOutline >= 33) {
                    lastOutline = elapsed;
                    entry.outline.area.queue_repaint();
                }
            } catch (error) {
                handle.stop();
                console.debug('[auto-tiler] molas do tiling:', error);
            }
        });
        return handle;
    } catch (error) {
        handle.stop();
        console.debug('[auto-tiler] molas do tiling:', error);
        return null;
    }
}
