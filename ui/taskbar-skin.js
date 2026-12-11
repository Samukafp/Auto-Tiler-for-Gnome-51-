// Optional cosmetic scope: no actor discovery, external preferences, effects,
// reparenting, or native method replacements.
import Gio from 'gi://Gio';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const KEY = 'dock-match-shell-style';
const CLASS = 'super-tiler-shell-skin';
const ACCESSIBILITY = 'org.gnome.desktop.a11y.interface';

function accessibilitySettings() {
    try {
        const schema = Gio.SettingsSchemaSource.get_default()?.lookup(ACCESSIBILITY, true);
        return schema?.has_key('high-contrast') ? new Gio.Settings({settings_schema: schema}) : null;
    } catch { return null; }
}

function contains(theme, file) {
    return theme?.get_custom_stylesheets?.()?.some(sheet => sheet === file || file.equal?.(sheet)) ?? false;
}

export class TaskbarSkin {
    constructor(settings, stylesheet) {
        this._settings = settings;
        this._stylesheet = stylesheet;
        this._group = Main.uiGroup;
        this._accessibility = accessibilitySettings();
        this._context = St.ThemeContext.get_for_stage(global.stage);
        this._ids = [];
        this._busy = false;
        this._destroyed = false;
        try {
            this._watch(settings, 'changed::' + KEY);
            this._watch(Main.sessionMode, 'updated');
            this._watch(this._accessibility, 'changed::high-contrast');
            this._watch(this._context, 'changed');
            this._sync();
        } catch (e) {
            this.destroy();
            throw e;
        }
    }

    _watch(obj, signal) {
        if (typeof obj?.connect === 'function')
            this._ids.push([obj, obj.connect(signal, () => this._sync())]);
    }

    _sync() {
        if (this._busy || this._destroyed)
            return;
        this._busy = true;
        try {
            const enabled = this._settings.get_boolean(KEY) &&
                !this._accessibility?.get_boolean('high-contrast') &&
                Main.sessionMode.currentMode === 'user' && !Main.sessionMode.isLocked;
            if (!enabled) {
                this._remove();
                return;
            }

            const current = this._context.get_theme();
            if (!current)
                return;
            // Shell copies custom stylesheets when its theme changes. Detect
            // that copy instead of loading a duplicate, then release the old
            // theme's copy while retaining ownership of our exact file.
            if (!contains(current, this._stylesheet))
                current.load_stylesheet(this._stylesheet);
            if (this._theme !== current) {
                const previous = this._theme;
                this._theme = current;
                if (contains(previous, this._stylesheet))
                    previous.unload_stylesheet(this._stylesheet);
            }
            this._group.add_style_class_name(CLASS);
        } catch (e) {
            this._remove();
            console.error('[auto-tiler] tema da barra:', e);
        } finally {
            this._busy = false;
        }
    }

    _remove() {
        this._group?.remove_style_class_name?.(CLASS);
        const installed = this._theme;
        this._theme = null;
        const current = this._context?.get_theme?.();
        for (const theme of new Set([installed, current])) {
            try {
                if (contains(theme, this._stylesheet))
                    theme.unload_stylesheet(this._stylesheet);
            } catch { /* A theme can be disposed during a Shell reload. */ }
        }
    }

    destroy() {
        this._destroyed = true;
        for (const [obj, id] of this._ids.splice(0)) {
            try { obj.disconnect(id); } catch { /* Shell is shutting down */ }
        }
        try { this._remove(); } catch { /* Session already disposed */ }
    }
}
