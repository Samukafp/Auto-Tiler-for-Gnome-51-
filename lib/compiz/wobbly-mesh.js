// Adapter for the Compiz Windows Effect Realistic preset. The spring solve is
// upstream's WobblyModel; the surface is a bicubic Bézier patch on its 16 nodes.
import {WobblyModel} from './wobbly-model.js';

export const WOBBLY_TILES = 16;

function bernstein(t) {
    const q = 1 - t;
    return [q ** 3, 3 * t * q * q, 3 * t * t * q, t ** 3];
}
const weightsByTiles = new Map();
function gridWeights(tiles) {
    if (!weightsByTiles.has(tiles)) {
        const bases = Array.from({length:tiles+1}, (_,i) => bernstein(i/tiles));
        weightsByTiles.set(tiles, bases.flatMap(v => bases.map(u => v.flatMap(y => u.map(x => x*y)))));
    }
    return weightsByTiles.get(tiles);
}

export class CompizWobblyMesh {
    constructor(width, height, grabX, grabY, operation = 'move') {
        this.width = width;
        this.height = height;
        this.offsetX = 0;
        this.offsetY = 0;
        this.model = new WobblyModel({sizeX: width, sizeY: height, friction: 3.5, springK: 3.8, mass: 70});
        this.tiles = operation === 'maximize' ? 18 : WOBBLY_TILES;
        this.weights = gridWeights(this.tiles);
        if (operation === 'maximize')
            this.model.maximize();
        else if (operation === 'unmaximize')
            this.model.unmaximize();
        else
            this.model.grab(grabX, grabY);
        this.mesh = new Float64Array(this.weights.length * 2);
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
        for (let i = 0; i < this.weights.length; i++) {
            let x = this.offsetX, y = this.offsetY;
            const w = this.weights[i];
            for (let j = 0; j < nodes.length; j++) {
                x += w[j] * nodes[j].x;
                y += w[j] * nodes[j].y;
            }
            this.mesh[2 * i] = x;
            this.mesh[2 * i + 1] = y;
        }
    }

    vertex(u, v, width, height) {
        const n = this.tiles;
        const col = Math.max(0, Math.min(n, Math.round(u*n)));
        const row = Math.max(0, Math.min(n, Math.round(v*n)));
        const i = 2 * (row * (n+1) + col);
        return [this.mesh[i] * width / this.width, this.mesh[i + 1] * height / this.height];
    }

    // Sample the same grid between the window's GPU vertices. Points in
    // the thin outline can sit just outside the window, so keep their
    // original offset and borrow the displacement at the nearest edge.
    displacedPoint(x, y, width, height) {
        const u = Math.max(0, Math.min(1, x / width));
        const v = Math.max(0, Math.min(1, y / height));
        const n = this.tiles, gx = u*n, gy = v*n;
        const x0 = Math.min(n-1, Math.floor(gx));
        const y0 = Math.min(n-1, Math.floor(gy));
        const a = gx - x0, b = gy - y0, stride = 2 * (n+1);
        const corner = y0 * stride + x0 * 2;
        const sample = i => (1-b) * ((1-a)*this.mesh[i] + a*this.mesh[i+2]) +
            b * ((1-a)*this.mesh[i+stride] + a*this.mesh[i+stride+2]);
        return [x + width * (sample(corner) / this.width - u),
            y + height * (sample(corner+1) / this.height - v)];
    }

    get moving() {
        return Boolean(this.model.movement);
    }
}
