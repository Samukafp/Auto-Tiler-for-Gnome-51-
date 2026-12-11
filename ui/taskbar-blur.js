import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// Supported by newer Blur my Shell releases. On older releases this class
// is inert: no extension state or settings are read/changed here.
const BMS_SKIP = 'bms-popup-blur-skip';
export const TASKBAR_RADIUS = 18;

export function matteBlurRect(row, radius = TASKBAR_RADIUS) {
    // Shell.BlurEffect paints a rectangle. Keep its corners inside the
    // foreground arc without clipping any moving icons or changing the tint.
    const {x, y, width, height} = row;
    const r = Math.min(radius, width / 2, height / 2);
    const v = Math.min(4, Math.floor(r));
    const h = Math.ceil(r - Math.sqrt(Math.max(0, 2 * r * v - v * v)));
    return {x:x+h, y:y+v, width:Math.max(1,width-2*h), height:Math.max(1,height-2*v)};
}

export class TaskbarBlur {
    constructor(row) {
        this._row = row;
        row.add_style_class_name(BMS_SKIP);
    }

    sync(enabled, intensity = 28, floating = true) {
        if (!enabled) {
            this._remove();
            return;
        }
        this._cornerRadius = floating ? TASKBAR_RADIUS : 0;
        try {
            if (!Shell.BlurEffect || Shell.BlurMode?.BACKGROUND === undefined)
                return;
            const radius = Number.isFinite(intensity) ? Math.round(Math.max(4, Math.min(48, intensity))) : 28;
            if (!this._backdrop) {
                this._effect = new Shell.BlurEffect({radius, brightness: 1, mode: Shell.BlurMode.BACKGROUND});
                this._backdrop = new St.Widget({name: 'superTilerTaskbarBackdrop',
                    style_class: BMS_SKIP, reactive: false, visible: false});
                this._backdrop.add_effect(this._effect);
                Main.layoutManager.addTopChrome(this._backdrop, {affectsStruts: false});
                this._row.get_parent().set_child_below_sibling(this._backdrop, this._row);
                this._showId = this._row.connect('notify::visible', () => this._fit());
            } else if (this._effect.radius !== radius) {
                this._effect.radius = radius;
            }
            this._fit();
        } catch (error) {
            // Preserve a usable bar, but never silently hide a blur failure.
            if (!this._reported) console.warn('[auto-tiler] desfoque da barra:', error);
            this._reported = true;
            this._remove();
        }
    }

    setPose(rect, radius) {
        this._pose = rect ? {rect, radius} : null;
        this._fit();
    }

    _fit() {
        if (!this._backdrop)
            return;
        const {x, y, width, height} = matteBlurRect(this._pose?.rect ?? this._row, this._pose?.radius ?? this._cornerRadius);
        const b = this._backdrop;
        const left = Math.round(x), top = Math.round(y);
        const w = Math.round(width), h = Math.round(height);
        if (b.x !== left || b.y !== top)
            b.set_position(left, top);
        if (b.width !== w || b.height !== h)
            b.set_size(w, h);
        this._backdrop.visible = this._row.visible;
    }

    _remove() {
        if (this._showId) this._row.disconnect(this._showId);
        this._showId = 0;
        this._backdrop?.destroy();
        this._backdrop = this._effect = null;
    }

    destroy() {
        this._remove();
        this._row.remove_style_class_name(BMS_SKIP);
    }
}
