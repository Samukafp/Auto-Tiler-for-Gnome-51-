import {CompizWobblyMesh} from './wobbly-mesh.js';

/**
 * The automatic equivalent of the drag pointer: use the strongest moving
 * edge. Comparing both ends catches a pure resize even when x/y are fixed.
 */
export function movingGrip(from, to) {
    const edge = (a, b, start, size) => {
        const first = b[start] - a[start];
        const last = first + b[size] - a[size];
        const value = Math.abs(last) >= Math.abs(first) ? last : first;
        // Equal ends are translation: pull the edge leading the movement.
        const fraction = first === last ? (value > 0 ? 1 : 0) : value === first ? 0 : 1;
        return {fraction, distance: Math.abs(value)};
    };
    const x = edge(from, to, 'x', 'width'), y = edge(from, to, 'y', 'height');
    return {
        u: x.distance > 0 && x.distance >= y.distance * 0.43 ? x.fraction : 0.5,
        v: y.distance > 0 && y.distance >= x.distance * 0.43 ? y.fraction : 0.5,
        distance: Math.max(x.distance, y.distance),
    };
}

const clamp = (value, bound) => Math.max(-bound, Math.min(bound, value));
const MAX_BEND_PX = 52;

export class LayoutImpulse {
    constructor(width, height, grip, rect) {
        this.model = new CompizWobblyMesh(width, height, width * grip.u, height * grip.v);
        this.tiles = this.model.tiles;
        this.grip = grip;
        this.previous = rect;
        this.elapsed = 0;
        this.weight = 1;
        this.amplitudeX = this.amplitudeY = 1;
    }

    step(rect, elapsed, duration) {
        const {grip, model} = this;
        const prev = this.previous;
        const dt = Math.max(0, elapsed - this.elapsed);
        const advance = Math.min(1, dt / 16);
        const sx = Math.max(0.12, rect.width / model.width);
        const sy = Math.max(0.12, rect.height / model.height);
        const dx = rect.x - prev.x + grip.u * (rect.width - prev.width);
        const dy = rect.y - prev.y + grip.v * (rect.height - prev.height);
        // Large workspace changes can travel far in one frame. Limit the
        // impulse in screen pixels to prevent foldover at the driven edge.
        if (advance > 0)
            model.move(clamp(dx * 0.72, 36 * advance) / sx, clamp(dy * 0.72, 36 * advance) / sy);
        model.step(dt);
        this.elapsed = elapsed;
        this.previous = rect;
        // Scale an entire axis, not individual vertices: point clipping
        // flattens the bowed portion into a rigid step. A Bézier patch lies
        // within the convex hull of its control points.
        const nodes = model.model.objects, columns = model.model.GRID_WIDTH, rows = model.model.GRID_HEIGHT;
        let portX = 0, portY = 0;
        for (let i = 0; i < nodes.length; i++) {
            portX = Math.max(portX, Math.abs(nodes[i].x + model.offsetX - (i % columns) * model.width / (columns - 1)));
            portY = Math.max(portY, Math.abs(nodes[i].y + model.offsetY - Math.floor(i / columns) * model.height / (rows - 1)));
        }
        this.amplitudeX = Math.min(1, model.width * 0.18 / portX, MAX_BEND_PX / (sx * portX));
        this.amplitudeY = Math.min(1, model.height * 0.18 / portY, MAX_BEND_PX / (sy * portY));
        // No second tail after tiling finishes. Blend back to the exact
        // rectangle over the last third of the original animation.
        const t = Math.max(0, Math.min(1, (1 - elapsed / duration) / 0.34));
        this.weight = t * t * (3 - 2 * t);
    }

    _shape(x, y, px, py) {
        return [x + (px - x) * this.amplitudeX * this.weight,
            y + (py - y) * this.amplitudeY * this.weight];
    }

    vertex(u, v, width, height) {
        const [x,y] = this.model.vertex(u, v, width, height);
        return this._shape(u * width, v * height, x, y);
    }

    displacedPoint(x, y, width, height) {
        const [px,py] = this.model.displacedPoint(x, y, width, height);
        return this._shape(x, y, px, py);
    }
}
