// Both drags and auto tiling deform the same window + outline paint layer.
import Clutter from 'gi://Clutter';

export function composeWobble(entry, data, makeOutline) {
    let outline;
    let group;
    try {
        outline = makeOutline(entry.win);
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

function outlineBox(entry) {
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

export function placeWobble(entry) {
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
        const box = outlineBox(entry);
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

