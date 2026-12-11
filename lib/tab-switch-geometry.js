// The selected card starts behind the current one. The old card gives way
// as the new one settles. Geometry and focus are not changed here.
const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));
const smooth = t => t * t * (3 - 2 * t);
const ENTRY_POWER = 3.1;
const BOUNCE_START = 0.56;
const BOUNCE_PEAK = 0.82;

function dropAndBounce(p, height, rise) {
    if (p >= 1)
        return 0;
    if (p <= BOUNCE_START)
        return -rise * (1 - p) ** ENTRY_POWER;
    const overshoot = clamp(height * 0.024, 12, 23);
    if (p >= BOUNCE_PEAK)
        return overshoot * (1 - smooth((p - BOUNCE_PEAK) / (1 - BOUNCE_PEAK)));

    // Keep the original drop's velocity at the join, then ease to a stop
    // just below the slot. Only the visual card moves, never the tile.
    const span = BOUNCE_PEAK - BOUNCE_START;
    const t = (p - BOUNCE_START) / span;
    const y0 = -rise * (1 - BOUNCE_START) ** ENTRY_POWER;
    const velocity = rise * ENTRY_POWER * (1 - BOUNCE_START) ** (ENTRY_POWER - 1);
    const blend = smooth(t);
    return y0 * (1 - blend) + overshoot * blend + span * velocity * t * (1 - t) ** 2;
}

/** Top of the visible window frame, rotated/scaled around the buffer centre. */
export function tabFrameTop(frame, buffer, scale, angle, dy = 0) {
    const radians = angle * Math.PI / 180;
    const sin = Math.sin(radians), cos = Math.cos(radians);
    const pivotX = buffer.x + buffer.width / 2, pivotY = buffer.y + buffer.height / 2;
    const cx = frame.x + frame.width / 2 - pivotX, cy = frame.y + frame.height / 2 - pivotY;
    return pivotY + scale * (sin * cx + cos * cy -
        Math.abs(sin) * frame.width / 2 - Math.abs(cos) * frame.height / 2) + dy;
}

export function tabCardPose(progress, height, width, space = null) {
    const p = clamp(progress, 0, 1);
    const enter = 1 - (1 - p) ** ENTRY_POWER;
    const rise = clamp(height * 0.33, 64, 235);
    const edge = space ? Math.min(space.bounds.y, space.frame.y) : null;
    const runway = space ? Math.max(0, space.frame.y - edge) : rise;
    const constrained = clamp(1 - runway / rise, 0, 1);
    // A top-row card has almost no room above it. Start it compact so its
    // actual header and corners move under the panel instead of being clipped.
    const scale = 1 - 0.075 * (1 - enter) - 0.145 * constrained * (1 - p) ** 2.25;
    const angle = p === 1 ? 0 : -6.2 * (1 - p) ** 2.4;
    let vertical = dropAndBounce(p, height, rise);
    if (space && p < 1) {
        const unshiftedTop = tabFrameTop(space.frame, space.buffer, scale, angle);
        if (Number.isFinite(unshiftedTop))
            vertical = Math.max(vertical, edge - unshiftedTop);
    }
    const retreat = smooth(clamp((p - 0.12) / 0.76, 0, 1));
    const reveal = smooth(clamp((p - 0.27) / 0.53, 0, 1));
    return {
        front: {
            translation_x: (1 - enter) * clamp(width * 0.025, 5, 22),
            translation_y: vertical,
            rotation_angle_z: angle,
            scale_x: scale,
            scale_y: scale,
            opacity: Math.round(255 * smooth(clamp(p / 0.12, 0, 1))),
        },
        back: {
            // The outgoing card actually stays on top until it disappears.
            // Move it down and slightly aside before fading so the next
            // title bar is revealed by overlap, not by a sudden z-order swap.
            translation_x: retreat * clamp(width * 0.025, 8, 25),
            translation_y: retreat * clamp(height * 0.075, 18, 68),
            rotation_angle_z: retreat * 2.3,
            scale_x: 1 - retreat * 0.09,
            scale_y: 1 - retreat * 0.09,
            opacity: Math.round(255 * (1 - reveal)),
        },
    };
}

export function tabBufferReady(frame, buffer, actor, slot) {
    const close = (a, b) => Math.abs(a - b) <= 3;
    return Boolean(actor?.mapped && actor.visible && frame && buffer && slot &&
        frame.width > 1 && frame.height > 1 &&
        ['x','y','width','height'].every(k => close(frame[k], slot[k]) && close(actor[k], buffer[k])) &&
        buffer.width >= frame.width - 3 && buffer.height >= frame.height - 3 &&
        buffer.width <= frame.width + 64 && buffer.height <= frame.height + 64 &&
        Math.abs(actor.scale_x - 1) <= 0.01 && Math.abs(actor.scale_y - 1) <= 0.01);
}
