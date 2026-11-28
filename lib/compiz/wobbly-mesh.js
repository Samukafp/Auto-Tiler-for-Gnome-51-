// Adapter for the Compiz Windows Effect Realistic preset. The spring solve is
// upstream's WobblyModel; the surface is a bicubic Bézier patch on its 16 nodes.
import {WobblyModel} from './wobbly-model.js';

export const WOBBLY_TILES = 6;

function bernstein(t) {
    const q = 1 - t;
    return [q ** 3, 3 * t * q * q, 3 * t * t * q, t ** 3];
}
const bases = Array.from({length: WOBBLY_TILES + 1}, (_, i) => bernstein(i / WOBBLY_TILES));
const weights = bases.flatMap(v => bases.map(u => v.flatMap(y => u.map(x => x * y))));

export class CompizWobblyMesh {
    constructor(width, height, grabX, grabY) {
        this.width = width;
        this.height = height;
        this.offsetX = 0;
        this.offsetY = 0;
        this.model = new WobblyModel({sizeX: width, sizeY: height, friction: 3.5, springK: 3.8, mass: 70});
        this.model.grab(grabX, grabY);
        this.mesh = new Float64Array(weights.length * 2);
        this.redraw();
    }

    move(dx, dy) {
        this.offsetX -= dx;
        this.offsetY -= dy;
        this.model.move(dx, dy);
        this.dirty = true;
    }

    step(ms) {
        // The upstream speed divider is 12. Keep long/dropped frames bounded.
        this.model.step(Math.min(50, Math.max(0, ms)) / 12);
        this.redraw();
    }

    redraw() {
        const nodes = this.model.objects;
        for (let i = 0; i < weights.length; i++) {
            let x = this.offsetX, y = this.offsetY;
            const w = weights[i];
            for (let j = 0; j < nodes.length; j++) {
                x += w[j] * nodes[j].x;
                y += w[j] * nodes[j].y;
            }
            this.mesh[2 * i] = x;
            this.mesh[2 * i + 1] = y;
        }
    }

    vertex(u, v, width, height) {
        const col = Math.max(0, Math.min(WOBBLY_TILES, Math.round(u * WOBBLY_TILES)));
        const row = Math.max(0, Math.min(WOBBLY_TILES, Math.round(v * WOBBLY_TILES)));
        const i = 2 * (row * (WOBBLY_TILES + 1) + col);
        return [this.mesh[i] * width / this.width, this.mesh[i + 1] * height / this.height];
    }

    get moving() {
        return Boolean(this.model.movement);
    }
}
