// Marca do destino ao arrastar uma janela em tiling para cima de outra.
// O realce não reinicia enquanto o ponteiro continua sobre o mesmo destino.
import Clutter from 'gi://Clutter';
import St from 'gi://St';

import {parseColor} from '../lib/border-path.js';
import {motionEnabled} from '../lib/motion.js';

export class DropHint {
    constructor(settings, getColors) {
        this._settings = settings;
        this._getColors = getColors;
        this._token = 0;
        this._widget = new St.Widget({visible: false, reactive: false, opacity: 0});
        global.window_group.add_child(this._widget);
    }

    _motion() {
        return motionEnabled(this._settings, St.Settings.get(), St.ReducedMotion?.REDUCE);
    }

    show(rect) {
        const widget = this._widget;
        if (!widget)
            return;
        const color = this._getColors().c1;
        const radius = this._settings.focusBorderRadius;
        const style = `${color}:${radius}`;
        const key = `${rect.x}:${rect.y}:${rect.width}:${rect.height}`;
        if (this._style !== style) {
            const col = parseColor(color);
            const rgba = a => `rgba(${Math.round(col.r * 255)}, ${Math.round(col.g * 255)}, ${Math.round(col.b * 255)}, ${a})`;
            widget.set_style(`background-color: ${rgba(0.18)}; border: 2px solid ${rgba(0.82)}; border-radius: ${radius}px;`);
            this._style = style;
        }
        if (this._target === key && widget.visible)
            return;
        this._target = key;
        ++this._token;
        widget.remove_all_transitions();
        global.window_group.set_child_above_sibling(widget, null);
        const motion = this._motion();
        if (!widget.visible || !motion) {
            widget.set_position(rect.x, rect.y);
            widget.set_size(rect.width, rect.height);
            if (!motion)
                widget.opacity = 255;
            widget.show();
        }
        if (motion) {
            widget.ease({x:rect.x, y:rect.y, width:rect.width, height:rect.height,
                opacity:255, duration:125, mode:Clutter.AnimationMode.EASE_OUT_CUBIC});
        }
    }

    hide(immediate = false) {
        const widget = this._widget;
        if (!widget?.visible || (!immediate && this._target === null))
            return;
        this._target = null;
        const token = ++this._token;
        widget.remove_all_transitions();
        if (immediate || !this._motion()) {
            widget.opacity = 0;
            widget.hide();
            return;
        }
        widget.ease({opacity:0, duration:80, mode:Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: finished => {
                if (token === this._token && finished !== false) {
                    widget.opacity = 0;
                    widget.hide();
                }
            }});
    }

    destroy() {
        ++this._token;
        this._widget?.remove_all_transitions();
        this._widget?.destroy();
        this._widget = null;
    }
}
