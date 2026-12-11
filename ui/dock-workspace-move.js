// Dash do GNOME / Dash to Dock: clique escolhe um separador; Shift+clique traz outra janela.
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {DockActivation} from '../lib/dock-workspace-move.js';

const DOCK_CONTAINER = 'dashtodockContainer';
const {SHIFT_MASK, CONTROL_MASK, MOD1_MASK, MOD4_MASK, SUPER_MASK, META_MASK, HYPER_MASK} = Clutter.ModifierType;
const OTHER_MODS = CONTROL_MASK | MOD1_MASK | MOD4_MASK | SUPER_MASK | META_MASK | HYPER_MASK;
// Mod2/Lock are NumLock/CapsLock, not deliberate click modifiers.
const PLAIN_EXCLUDE = SHIFT_MASK | OTHER_MODS | Clutter.ModifierType.MOD3_MASK |
    Clutter.ModifierType.MOD5_MASK | Clutter.ModifierType.BUTTON2_MASK | Clutter.ModifierType.BUTTON3_MASK;

export class DockWorkspaceMove {
    constructor(move, selectTab = null) {
        this._ids = [];
        this._activation = new DockActivation({
            normalType: Meta.WindowType.NORMAL,
            activeWorkspace: () => global.workspace_manager.get_active_workspace(),
            primaryAction: button => {
                if (button !== Clutter.BUTTON_PRIMARY)
                    return null;
                const event = Clutter.get_current_event();
                const type = event?.type();
                if (type !== Clutter.EventType.BUTTON_PRESS && type !== Clutter.EventType.BUTTON_RELEASE)
                    return null;
                const state = event.get_state();
                if ((state & SHIFT_MASK) && !(state & OTHER_MODS))
                    return {event, shift: true};
                return !(state & PLAIN_EXCLUDE) ? {event, shift: false} : null;
            },
            origin: icon => {
                const [x, y] = icon.get_transformed_position();
                const [width, height] = icon.get_transformed_size();
                return {x, y, width, height};
            },
            move,
            selectTab,
            activate: (win, time) => Main.activateWindow(win, time),
            logError: e => console.error('[auto-tiler] dock:', e),
        });
        try {
            this._connect(Main.uiGroup, 'child-added', (_group, actor) => {
                if (actor.name === DOCK_CONTAINER)
                    this._sync();
            });
            this._connect(Main.uiGroup, 'child-removed', (_group, actor) => {
                if (actor.name === DOCK_CONTAINER)
                    this._sync();
            });
            this._connect(Main.overview, 'showing', () => this._sync());
            this._sync();
        } catch (e) {
            this.destroy();
            throw e;
        }
    }

    _connect(obj, name, fn) {
        this._ids.push([obj, obj.connect(name, fn)]);
    }

    _sync() {
        try {
            const boxes = [Main.overview.dash?._box];
            for (const actor of Main.uiGroup.get_children()) {
                // DtD v105 creates actor.dash before staging the container as chrome.
                if (actor.name === DOCK_CONTAINER)
                    boxes.push(actor.dash?._box);
            }
            this._activation.sync(boxes);
        } catch (e) {
            console.error('[auto-tiler] dock:', e);
        }
    }

    destroy() {
        for (const [obj, id] of this._ids)
            obj.disconnect(id);
        this._ids.length = 0;
        this._activation.destroy();
    }
}
