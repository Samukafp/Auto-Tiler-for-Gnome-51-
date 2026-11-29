import Mtk from 'gi://Mtk';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export function screencastActive() {
    return Main.screenshotUI?.screencast_in_progress === true;
}

export function traceRecording(kind, status) {
    if (screencastActive())
        console.log(`[auto-tiler] gravação: ${kind} ${status}`);
}

// Mesh invalidation alone may reuse cached pixels. During
// GNOME Screencast, also repaint the actor and explicitly mark stage damage:
// the recorder schedules frames from damage on the captured stage views.
export function redrawDuringScreencast(actor, paddingX, paddingY, previous, target = null) {
    if (!screencastActive())
        return null;
    actor.queue_redraw();
    const stage = global.stage;
    if (!stage?.queue_redraw_with_clip)
        return null;

    const [x, y] = actor.get_transformed_position();
    const [w, h] = actor.get_transformed_size();
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0)
        return null;
    const current = {left: x - paddingX, top: y - paddingY,
        right: x + w + paddingX, bottom: y + h + paddingY};
    if (target) {
        current.left = Math.min(current.left, target.x - paddingX);
        current.top = Math.min(current.top, target.y - paddingY);
        current.right = Math.max(current.right, target.x + target.width + paddingX);
        current.bottom = Math.max(current.bottom, target.y + target.height + paddingY);
    }
    const left = Math.max(0, Math.floor(Math.min(current.left, previous?.left ?? current.left)));
    const top = Math.max(0, Math.floor(Math.min(current.top, previous?.top ?? current.top)));
    const right = Math.min(global.screen_width, Math.ceil(Math.max(current.right, previous?.right ?? current.right)));
    const bottom = Math.min(global.screen_height, Math.ceil(Math.max(current.bottom, previous?.bottom ?? current.bottom)));
    if (right > left && bottom > top) {
        try {
            stage.queue_redraw_with_clip(new Mtk.Rectangle({x:left, y:top, width:right-left, height:bottom-top}));
        } catch {
            // A missing boxed constructor must not stop a window animation.
            stage.queue_redraw();
        }
    }
    return current;
}
