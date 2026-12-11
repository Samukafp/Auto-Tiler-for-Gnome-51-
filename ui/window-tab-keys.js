// Global GNOME shortcuts for tab groups. Mutter, rather than a stage handler,
// sees keyboard events going to Wayland clients.
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {normalizeOpenTabsShortcut, OPEN_TABS_KEY} from '../lib/tab-shortcuts.js';

const CHORDS = [
    ['<Mod5>Left', 'prev'],
    ['<Mod5>Right', 'next'],
    // GNOME reserves these for workspaces by default. Mutter refuses a
    // conflicting grab; do not change or disable the user's system shortcuts.
    ['<Control><Alt>Left', 'prev'],
    ['<Control><Alt>Right', 'next'],
];

export class WindowTabKeys {
    constructor(canCycle, cycle, options = {}) {
        this._canCycle = canCycle;
        this._cycle = cycle;
        this._canOpen = options.canOpen;
        this._open = options.open;
        this._settings = options.settings;
        this._display = global.display;
        this._shell = global.window_manager;
        this._bindings = new Map(); // binding name -> action ID
        this._actions = new Map(); // action ID -> {name, kind}
        this._filterId = 0;
        this._activateId = 0;
        this._changedId = 0;
        try {
            // A TRUE result vetoes only our binding; Mutter then passes the
            // original physical event to the app, with no simulated key.
            this._filterId = this._shell.connect('filter-keybinding', (_shell, binding) => {
                const entry = this._actions.get(this._bindings.get(binding.get_name()));
                return Boolean(entry && !this._canDispatch(entry.kind));
            });
            this._activateId = this._display.connect('accelerator-activated', (_display, action) => {
                const entry = this._actions.get(action);
                if (!entry || !this._canDispatch(entry.kind))
                    return;
                try {
                    if (entry.kind === 'open')
                        this._open();
                    else
                        this._cycle(entry.kind);
                } catch (e) {
                    console.error('[auto-tiler] atalhos de separadores:', e);
                }
            });

            for (const [chord, kind] of CHORDS)
                this._grab(chord, kind);

            if (this._settings) {
                this._changedId = this._settings.connect(`changed::${OPEN_TABS_KEY}`, () => {
                    try {
                        this._syncOpen();
                    } catch (e) {
                        console.error('[auto-tiler] atalho do menu de separadores:', e);
                    }
                });
                this._syncOpen();
            }
        } catch (e) {
            this.destroy();
            throw e;
        }
    }

    _grab(chord, kind) {
        const action = this._display.grab_accelerator(chord, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT);
        // External grabs do not override existing GNOME shortcuts.
        if (action === Meta.KeyBindingAction.NONE)
            return;
        const name = Meta.external_binding_name_for_action(action);
        this._actions.set(action, {name, kind});
        this._bindings.set(name, action);
        Main.wm.allowKeybinding(name, Shell.ActionMode.NORMAL);
    }

    _ungrab(action, entry) {
        Main.wm.allowKeybinding(entry.name, Shell.ActionMode.NONE);
        this._display.ungrab_accelerator(action);
        this._bindings.delete(entry.name);
        this._actions.delete(action);
    }

    _syncOpen() {
        for (const [action, entry] of this._actions) {
            if (entry.kind === 'open')
                this._ungrab(action, entry);
        }
        // Mutter resolves "g" to its keycode before applying Mod5. With the
        // Portuguese layout this physical key can emit ŋ, not "g", under AltGr.
        for (const chord of new Set(this._settings.get_strv(OPEN_TABS_KEY).map(normalizeOpenTabsShortcut))) {
            if (chord)
                this._grab(chord, 'open');
        }
    }

    _canDispatch(kind) {
        if (Main.actionMode !== Shell.ActionMode.NORMAL)
            return false;
        try {
            return kind === 'open' ? this._canOpen?.() === true : this._canCycle() === true;
        } catch (e) {
            console.error('[auto-tiler] atalhos de separadores:', e);
            return false;
        }
    }

    destroy() {
        if (this._changedId) {
            this._settings.disconnect(this._changedId);
            this._changedId = 0;
        }
        if (this._activateId) {
            this._display.disconnect(this._activateId);
            this._activateId = 0;
        }
        // Retain the filter as a guard until all of our actions are gone.
        for (const [action, entry] of this._actions)
            this._ungrab(action, entry);
        if (this._filterId) {
            this._shell.disconnect(this._filterId);
            this._filterId = 0;
        }
    }
}
