// Shared motion policy; no animation can change a window's real geometry.
export function motionEnabled(settings, system, reduceValue) {
    return settings?.animationsEnabled !== false && system.enable_animations &&
        (reduceValue === undefined || system.reducedMotion !== reduceValue);
}

export function travelDuration(base, from, to) {
    const distance = Math.max(Math.abs(from.x - to.x), Math.abs(from.y - to.y),
        Math.abs(from.x + from.width - to.x - to.width),
        Math.abs(from.y + from.height - to.y - to.height));
    // Short adjustments feel immediate. Long moves keep enough travel time
    // to be readable, without exceeding the user's duration preference.
    const share = 0.46 + 0.48 * Math.min(1, Math.sqrt(distance / 700));
    return Math.max(1, Math.round(base * share));
}

export function transformedFrame(frame, actor) {
    const [px, py] = actor.get_pivot_point();
    const pivotX = actor.x + px * actor.width;
    const pivotY = actor.y + py * actor.height;
    return {x:pivotX + (frame.x - pivotX) * actor.scale_x + actor.translation_x,
        y:pivotY + (frame.y - pivotY) * actor.scale_y + actor.translation_y,
        width:frame.width * actor.scale_x, height:frame.height * actor.scale_y};
}
