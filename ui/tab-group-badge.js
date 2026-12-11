// Small read-only group cue beside the focused tile, never on the panel.
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export function badgeLocation(frame, area, width, height) {
    const clamp = (v, lower, upper) => Math.max(lower, Math.min(v, upper));
    return [Math.round(clamp(frame.x+(frame.width-width)/2, area.x, area.x+area.width-width)),
        Math.round(clamp(frame.y+frame.height+height+3 <= area.y+area.height
            ? frame.y+frame.height+3 : frame.y+frame.height-height-5, area.y, area.y+area.height-height))];
}

export class TabGroupBadge {
    constructor(manager, busy = () => false) {
        this._manager = manager;
        this._busy = busy;
        this._source = 0;
        this._win = null;
        this._winIds = [];
        this._signals = [];
        this._actor = new St.Label({
            reactive:false, can_focus:false, visible:false,
            style: 'padding: 2px 7px; border-radius: 10px; background-color: rgba(20,20,20,0.86);' +
                ' color: white; font-size: 0.8em; font-weight: bold;',
        });
        try {
            Main.layoutManager.addChrome(this._actor, {affectsStruts:false});
            for (const [obj, key] of [[global.display,'notify::focus-window'], [global.display,'grab-op-begin'],
                [global.display,'grab-op-end'], [global.display,'in-fullscreen-changed'], [global.workspace_manager,'active-workspace-changed'],
                [Main.overview,'showing'], [Main.overview,'hidden']])
                this._signals.push([obj,obj.connect(key, () => this.refresh())]);
            this.refresh();
        } catch (error) {
            this.destroy();
            throw error;
        }
    }

    refresh() {
        if (!this._actor || this._source)
            return;
        this._source = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._source = 0;
            try {
                this._update();
            } catch (error) {
                this._actor?.hide();
                console.debug('[auto-tiler] indicador de grupo:', error);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _update() {
        const state = this._manager.focusedTabGroup();
        this._watch(state?.win ?? null);
        if (!state || this._busy() || Main.overview.visible) {
            this._actor.hide();
            return;
        }
        const {win, position, count} = state;
        const frame = win.get_frame_rect();
        const area = win.get_work_area_for_monitor(win.get_monitor());
        if (!area || frame.width < 44 || frame.height < 40) {
            this._actor.hide();
            return;
        }
        this._actor.text = `▣ ${position}/${count}`;
        const [, width] = this._actor.get_preferred_width(-1);
        const [, height] = this._actor.get_preferred_height(width);
        this._actor.set_position(...badgeLocation(frame, area, width, height));
        this._actor.show();
    }

    _watch(win) {
        if (this._win === win)
            return;
        for (const id of this._winIds) {
            try { this._win.disconnect(id); } catch { /* already closed */ }
        }
        this._winIds = [];
        this._win = win;
        if (win) {
            for (const name of ['position-changed','size-changed','notify::minimized','unmanaging'])
                this._winIds.push(win.connect(name, () => this.refresh()));
        }
    }

    destroy() {
        if (this._source)
            GLib.Source.remove(this._source);
        this._source = 0;
        this._watch(null);
        for (const [obj,id] of this._signals)
            obj.disconnect(id);
        this._signals = [];
        this._actor?.destroy();
        this._actor = null;
    }
}
