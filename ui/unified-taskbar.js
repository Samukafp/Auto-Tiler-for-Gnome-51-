// The visual bar and its stable work-area reservation are separate Shell actors.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {AppMenu} from 'resource:///org/gnome/shell/ui/appMenu.js';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ControlsState} from 'resource:///org/gnome/shell/ui/overviewControls.js';
import {PopupMenuItem, PopupMenuManager} from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {findRemoteDockWindow} from '../lib/dock-workspace-move.js';
import {TaskbarFlourish} from '../lib/taskbar-flourish.js';
import {TaskbarBlur} from './taskbar-blur.js';
import {MusicPill} from './music-pill.js';
import {taskbarMetrics, wantedWidth} from './taskbar-metrics.js';

const POSITIONS = ['super-tiler-taskbar-full', 'super-tiler-taskbar-floating'];
const SIZE_KEYS = {
    icon: ['dock-bar-icon-size', 32],
    height: ['dock-bar-height', 54],
    spacing: ['dock-bar-icon-spacing', 6],
    side: ['dock-bar-side-margin', 8],
    bottom: ['dock-bar-bottom-margin', 8],
};
const SETTINGS = ['dock-unified', 'dock-style', 'dock-separators', 'dock-music-pill',
    'dock-extra-indicators', 'dock-bar-reserve', 'dock-bar-alignment', 'dock-bar-native-blur', 'dock-bar-blur-radius', 'dock-icon-magnification', 'dock-bar-app-order', 'dock-bar-manual-order', 'dock-bar-section-order', 'dock-bar-quick-divider', 'workspace-numbers', 'animations-enabled', ...Object.values(SIZE_KEYS).map(([key]) => key)];
const CONFLICTS = ['dash-to-panel@jderose9.github.com', 'dash2dock-lite@icedman.github.com'];
const dockRoot = actor => actor?.name === 'dashtodockContainer' &&
    actor.dash?.showAppsButton && actor._slider;
const separator = () => new St.Widget({
    style_class: 'super-tiler-taskbar-divider',
    y_align: Clutter.ActorAlign.CENTER,
});
const isFullscreen = win => win?.is_fullscreen?.() ?? win?.fullscreen;
const disconnect = (obj, id) => {
    try { if (id) obj.disconnect(id); } catch { /* a Shell actor is already disposed */ }
};

const changeOther = (Clutter.ModifierType.CONTROL_MASK | Clutter.ModifierType.MOD1_MASK |
    Clutter.ModifierType.MOD3_MASK | Clutter.ModifierType.MOD4_MASK |
    Clutter.ModifierType.MOD5_MASK | Clutter.ModifierType.SUPER_MASK |
    Clutter.ModifierType.META_MASK | Clutter.ModifierType.HYPER_MASK);
const inlineStyle = actor => actor.get_style?.() ?? actor.style ?? '';
const onAllowedSession = () => Main.sessionMode.currentMode === 'user' && !Main.sessionMode.isLocked;

export class UnifiedTaskbar {
    constructor(gsettings, callbacks = {}) {
        this._settings = gsettings;
        this._callbacks = callbacks;
        this._panel = Main.panel;
        this._panelBox = Main.layoutManager.panelBox;
        this._apps = Shell.AppSystem.get_default();
        this._tracker = Shell.WindowTracker.get_default();
        this._favorites = AppFavorites.getAppFavorites();
        this._ids = [];
        this._ownedDocks = new Map();
        this._windows = new Map();
        this._items = new Map();
        this._idle = 0;
        this._snapshot = null;
        this._nativeBoxes = [];
        this._nativeSignals = [];
        this._destroyed = false;
        this._failed = false;
        try {
            for (const key of SETTINGS)
                this._connect(gsettings, 'changed::' + key, () => {
                    if (key === 'dock-unified')
                        this._failed = false;
                    this._queue();
                });
            this._connect(Main.sessionMode, 'updated', () => this._sync());
            this._connect(Main.overview, 'showing', () => {
                this._inOverview = true;
                this._queue();
            });
            this._connect(Main.overview, 'hidden', () => {
                this._inOverview = false;
                this._queue();
            });
            this._connect(Main.layoutManager, 'monitors-changed', () => this._monitorChanged());
            this._connect(Main.layoutManager, 'startup-complete', () => this._queue());
            this._connect(Main.extensionManager, 'extension-state-changed', () => this._queue());
            this._connect(global.display, 'in-fullscreen-changed', () => this._queue());
            this._connect(global.display, 'window-created', (_d, win) => {
                if (this.active) this._watch(win);
                this._queue();
            });
            this._connect(global.display, 'notify::focus-window', () => this._queue());
            this._connect(global.workspace_manager, 'active-workspace-changed', () => this._queue());
            this._connect(global.workspace_manager, 'notify::n-workspaces', () => this._queue());
            this._connect(this._apps, 'app-state-changed', () => this._queue());
            this._connect(this._favorites, 'changed', () => this._queue());
            this._connect(Main.uiGroup, 'child-added', (_group, actor) => {
                if (dockRoot(actor)) this._queue();
            });
            this._connect(Main.uiGroup, 'child-removed', (_group, actor) => {
                if (this._ownedDocks.has(actor)) this._restoreDock(actor);
            });
            for (const property of ['height', 'x', 'y', 'width'])
                this._connect(this._panelBox, 'notify::' + property, () => {
                    if (this.active) this._queue();
                });
            this._queue();
        } catch (e) {
            this.destroy();
            throw e;
        }
    }

    get active() {
        return this._snapshot !== null;
    }

    get barActor() {
        return this.active ? this._row : null;
    }

    _connect(obj, signal, callback) {
        this._ids.push([obj, obj.connect(signal, callback)]);
    }

    _watch(win) {
        if (!win || this._windows.has(win))
            return;
        const ids = [];
        this._windows.set(win, ids);
        for (const signal of ['notify::fullscreen', 'notify::maximized-horizontally',
            'notify::maximized-vertically', 'notify::minimized', 'workspace-changed', 'unmanaged']) {
            try {
                ids.push(win.connect(signal, () => {
                    if (signal === 'unmanaged')
                        this._unwatch(win);
                    this._queue();
                }));
            } catch { /* unsupported optional signal */ }
        }
    }

    _unwatch(win) {
        const ids = this._windows.get(win);
        this._windows.delete(win);
        for (const id of ids ?? [])
            disconnect(win, id);
    }

    refresh() {
        this._queue();
    }

    _queue() {
        if (this._destroyed || this._idle || (!this.active && !this._settings.get_boolean('dock-unified')))
            return;
        this._idle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._idle = 0;
            this._sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _monitorChanged() {
        this._stopBarMotion();
        this._barTarget = null;
        this._hoverArea = null;
        this._closeAppMenu();
        this._clearHide();
        this._queue();
    }

    _allowed(monitor) {
        return !this._destroyed && !this._failed && monitor && onAllowedSession() &&
            !Main.layoutManager._startingUp &&
            this._settings.get_boolean('dock-unified') &&
            this._panel.get_parent() === this._panelBox &&
            (this.active || [this._panel._leftBox, this._panel._centerBox, this._panel._rightBox]
                .every(box => box?.get_parent() === this._panel)) &&
            !CONFLICTS.some(uuid => Main.extensionManager.lookup?.(uuid)?.state === 1);
    }

    _sync() {
        try {
            const monitor = Main.layoutManager.primaryMonitor;
            if (!this._allowed(monitor)) {
                this._unmount();
                return;
            }
            const workspace = global.workspace_manager.get_active_workspace();
            let maximized = false;
            let fullscreen = Boolean(monitor.inFullscreen) && !this._inOverview;
            for (const actor of global.get_window_actors?.() ?? []) {
                const win = actor.meta_window;
                if (this.active) this._watch(win);
                if (!win || win.minimized || win.get_monitor() !== monitor.index ||
                    (win.get_workspace() !== workspace && !win.is_on_all_workspaces?.()))
                    continue;
                fullscreen ||= Boolean(isFullscreen(win)) && !this._inOverview;
                maximized ||= Boolean(win.maximized_horizontally && win.maximized_vertically);
            }
            if (!this.active && !this._mount(monitor))
                return;
            const mode = this._settings.get_string('dock-style');

            this._updateSeparatorsAndMusic();
            this._syncWorkspace(workspace, monitor.width);
            const sizes = Object.fromEntries(Object.entries(SIZE_KEYS).map(([name, [key, fallback]]) =>
                [name, this._settings.get_int?.(key) ?? fallback]));
            this._syncDocks(monitor);
            this._syncApps(sizes.icon);
            this._syncSections();
            this._place(monitor, mode, maximized, sizes, fullscreen);
            this._syncOverviewDash();
            this._blur?.sync(this._settings.get_boolean('dock-bar-native-blur'),
                this._settings.get_int?.('dock-bar-blur-radius'), this._modeClass === POSITIONS[1]);
            this._flourish?.setItems([...this._items.values()].map(({button, stack}) =>
                ({button, icon: stack})));
            this._flourish?.refresh();
        } catch (e) {
            this._failed = true;
            this._unmount();
            console.error('[auto-tiler] barra unificada:', e);
        }
    }

    _mount(monitor) {
        // Unknown replacement panels may keep the same actor IDs. Don't try
        // to take over a panel another extension already moved elsewhere.
        if (Math.abs(this._panelBox.y - monitor.y) > 128 ||
            Math.abs(this._panelBox.x - monitor.x) > 128)
            return false;
        this._takingPanel = true;
        this._callbacks.beforeActivate?.();
        this._snapshot = {visible: this._panel.visible, boxVisible: this._panelBox.visible};
        this._suppressStockPanel();
        this._inOverview = this._inOverview || Main.overview.visible || Main.overview.visibleTarget;
        this._row = new St.BoxLayout({
            style_class: 'super-tiler-taskbar',
            reactive: true,
            x_expand: true,
        });
        this._shelf = new St.BoxLayout({
            style_class: 'super-tiler-taskbar-shelf',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._row.add_child(this._shelf);
        this._launcherIcon = new St.Icon({icon_name: 'view-app-grid-symbolic', icon_size: 24});
        const launcher = this._launcher = new St.Button({
            reactive: true, track_hover: true, can_focus: true,
            accessible_name: 'Mostrar aplicações',
            style_class: 'super-tiler-taskbar-action super-tiler-taskbar-launcher',
            child: this._launcherIcon,
        });
        launcher.connect('clicked', () => {
            const overview = Main.overview;
            if (overview.animationInProgress) return;
            const native = overview.dash?.showAppsButton;
            if (overview.visible && native)
                native.checked = !native.checked;
            else if (typeof overview.showApps === 'function')
                overview.showApps();
            else
                overview.show(ControlsState.APP_GRID);
        });
        this._shelf.add_child(launcher);
        this._appsLine = separator();
        this._shelf.add_child(this._appsLine);
        this._scroll = new St.ScrollView({
            style_class: 'super-tiler-taskbar-scroll',
            hscrollbar_policy: St.PolicyType.EXTERNAL,
            vscrollbar_policy: St.PolicyType.NEVER,
            overlay_scrollbars: true,
            enable_mouse_scrolling: false,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: true,
        });
        this._appBox = new St.BoxLayout({style_class: 'super-tiler-taskbar-apps',
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
        const viewport = this._viewport = new St.Viewport({
            layout_manager: new Clutter.BinLayout(), clip_to_view: true,
        });
        viewport.add_child(this._appBox);
        this._scroll.set_child(viewport);
        this._scroll.connect('scroll-event', (_actor, event) => this._scrollApps(event));
        this._appLane = new St.Widget({layout_manager: new Clutter.BinLayout(),
            y_align: Clutter.ActorAlign.CENTER});
        this._row.add_child(this._appLane);
        this._appLane.add_child(this._scroll);
        // Flourish does not register a custom taskbar. Consume its active
        // motion recipe read-only so it can't steal input or resize this row.
        const system = St.Settings?.get?.();
        const laters = global.compositor?.get_laters?.();
        this._flourish = new TaskbarFlourish(this._row, {
            status: () => this._settings.get_boolean('animations-enabled'),
            fallback: () => this._settings.get_boolean('dock-icon-magnification'),
            pointer: () => global.get_pointer?.(),
            stage: global.stage,
            modes: Clutter.AnimationMode,
            system,
            extensionManager: Main.extensionManager,
            eventTypes: Clutter.EventType,
            reducedMotion: () => St.ReducedMotion && system &&
                (system.reducedMotion ?? system.reduced_motion) === St.ReducedMotion.REDUCE,
            clip: this._scroll,
            lane: this._appLane,
            scheduleFrame: laters ? callback => laters.add(Meta.LaterType.BEFORE_REDRAW,
                () => { callback(); return false; }) : null,
            cancelFrame: laters ? id => laters.remove(id) : null,
            now: () => GLib.get_monotonic_time() / 1000,
            createTimeline: Clutter.Timeline ?
                actor => new Clutter.Timeline({actor, duration: 1000, repeat_count: -1}) : null,
        });

        this._right = new St.Widget({layout_manager: new Clutter.BinLayout(),
            y_align: Clutter.ActorAlign.CENTER});
        this._tray = new St.BoxLayout({
            style_class: 'super-tiler-taskbar-tray',
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
            clip_to_allocation: true,
        });
        this._right.add_child(this._tray);
        this._row.add_child(this._right);
        this._trayLine = separator();
        this._tray.add_child(this._trayLine);
        this._mediaSlot = new St.BoxLayout({y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._tray.add_child(this._mediaSlot);
        this._workspaceLabel = new St.Label({text: '1', y_align: Clutter.ActorAlign.CENTER});
        const workspaceContent = new St.BoxLayout({style_class: 'super-tiler-taskbar-workspace-content'});
        workspaceContent.add_child(new St.Icon({icon_name: 'view-grid-symbolic', icon_size: 15,
            y_align: Clutter.ActorAlign.CENTER}));
        workspaceContent.add_child(this._workspaceLabel);
        this._workspaceButton = new St.Button({
            reactive: true, track_hover: true, can_focus: true,
            style_class: 'super-tiler-taskbar-action super-tiler-taskbar-workspace',
            child: workspaceContent,
        });
        this._workspaceButton.connect('clicked', () => Main.overview.show());
        this._workspaceButton.connect('scroll-event', (_actor, event) => this._scrollWorkspaces(event));
        this._workspaceSlot = new St.BoxLayout({y_align: Clutter.ActorAlign.CENTER});
        this._workspaceSlot.add_child(this._workspaceButton);
        this._shelf.add_child(this._workspaceSlot);

        // Reserve the left-box extras only if enabled. Keep the provider boxes
        // intact so native menus and updates still use their original actors.
        this._extras = new St.BoxLayout({visible: false, clip_to_allocation: true});
        this._shelf.add_child(this._extras);
        this._borrowNativeBox(this._panel._leftBox, this._extras);
        this._borrowNativeBox(this._panel._rightBox, this._tray);
        this._quickLine = separator();
        this._tray.add_child(this._quickLine);
        this._quickSlot = new St.BoxLayout({style_class: 'super-tiler-taskbar-quick-slot',
            y_align: Clutter.ActorAlign.CENTER});
        this._tray.add_child(this._quickSlot);
        this._borrowNativeBox(this._panel._centerBox, this._tray);
        this._clockSlot = new St.BoxLayout({style_class: 'super-tiler-taskbar-clock-slot',
            x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.CENTER});
        this._tray.add_child(this._clockSlot);
        this._panel.hide();
        this._strut = new Clutter.Actor({name: 'superTilerTaskbarStrut', reactive: false, opacity: 0});
        this._edge = new St.Widget({name: 'superTilerTaskbarEdge', reactive: true, visible: false});
        const layout = Main.layoutManager;
        layout.addTopChrome(this._edge, {affectsStruts: false});
        this._blur = new TaskbarBlur(this._row);
        layout.addTopChrome(this._row, {affectsStruts: false});
        this._edge.connect('enter-event', () => {
            this._row.show();
            this._scheduleHide();
            return Clutter.EVENT_PROPAGATE;
        });
        this._row.connect('leave-event', () => {
            this._scheduleHide();
            return Clutter.EVENT_PROPAGATE;
        });
        for (const actor of global.get_window_actors?.() ?? [])
            this._watch(actor.meta_window);
        this._notifyActive(true);
        return true;
    }

    _suppressStockPanel() {
        const box = this._panelBox;
        const layout = Main.layoutManager;
        // Blur my Shell v72 paints a separate child of panelBox, not a
        // child of the foreground panel. Hide the parent and leave BMS intact.
        const tracked = layout._trackedActors?.find(record => record.actor === box);
        if (tracked && typeof layout.untrackChrome === 'function' && typeof layout.trackChrome === 'function') {
            layout.untrackChrome(box);
            this._panelChrome = {affectsStruts: tracked.affectsStruts, trackFullscreen: tracked.trackFullscreen};
        }
        this._panelBoxVisibility = box.connect('notify::visible', () => {
            if (this.active && box.visible)
                box.hide();
        });
        if (box.visible) box.hide();
    }

    _restoreStockPanel(snapshot) {
        disconnect(this._panelBox, this._panelBoxVisibility);
        this._panelBoxVisibility = 0;
        if (snapshot.boxVisible) this._panelBox.show();
        if (this._panelChrome) {
            const params = this._panelChrome;
            this._panelChrome = null;
            try { Main.layoutManager.trackChrome(this._panelBox, params); } catch { /* shutdown */ }
        }
    }

    _syncSections() {
        this._syncClock();
        const native = this._panel.statusArea?.quickSettings;
        const actor = native?.container ?? native;
        if (this._quickBorrow && this._quickBorrow.actor !== actor)
            this._returnQuickSettings();
        const parent = this._panel._rightBox;
        if (actor?.get_parent?.() === parent && !this._quickBorrow) {
            this._quickBorrow = {actor, parent, index: parent.get_children().indexOf(actor)};
            parent.remove_child(actor);
            this._quickSlot.add_child(actor);
        }
        this._quickSlot.visible = Boolean(this._quickBorrow);
        this._quickLine.visible = this._quickSlot.visible &&
            parent.get_children().some(child => child.visible) &&
            this._settings.get_boolean('dock-bar-quick-divider') !== false;
        const mode = this._settings.get_string('dock-bar-section-order');
        const sequence = mode === 'apps-left' ? [this._appLane, this._shelf, this._right] :
            mode === 'apps-right' ? [this._shelf, this._right, this._appLane] :
                [this._shelf, this._appLane, this._right];
        let before = null;
        for (const piece of sequence) {
            if (piece.get_previous_sibling() !== before) {
                if (before) this._row.set_child_above_sibling(piece, before);
                else this._row.set_child_below_sibling(piece, null);
            }
            before = piece;
        }
    }

    _syncClock() {
        const menu = this._panel.statusArea?.dateMenu;
        const actor = menu?.container ?? menu;
        const parent = this._panel._centerBox;
        if (this._clockBorrow && this._clockBorrow.actor !== actor)
            this._returnClock();
        if (actor?.get_parent?.() === parent && !this._clockBorrow) {
            this._clockBorrow = {actor, parent, index: parent.get_children().indexOf(actor), menu};
            parent.remove_child(actor);
            this._clockSlot.add_child(actor);
        }
        this._clockSlot.visible = Boolean(this._clockBorrow);
        // A native top-centred clock mirrors the notifications dot. For a
        // trailing clock retain the actual dot but move its dummy pad aside.
        const patch = this._clockBorrow;
        if (patch?.menu?._clockDisplay && patch.menu?._indicator && !patch.pad) {
            const box = patch.menu._clockDisplay.get_parent?.();
            const children = box?.get_children?.() ?? [];
            if (children.length === 3 && children[1] === patch.menu._clockDisplay &&
                children[2] === patch.menu._indicator) {
                patch.pad = children[0];
                patch.padBox = box;
                box.remove_child(patch.pad);
            }
        }
    }

    _returnClock() {
        const entry = this._clockBorrow;
        this._clockBorrow = null;
        if (!entry) return;
        try {
            if (entry.pad && !entry.pad.get_parent())
                entry.padBox.insert_child_at_index(entry.pad, 0);
        } catch { /* control was recreated */ }
        try {
            if (entry.actor.get_parent() === this._clockSlot) {
                this._clockSlot.remove_child(entry.actor);
                entry.parent.insert_child_at_index(entry.actor,
                    Math.min(entry.index, entry.parent.get_children().length));
            }
        } catch { /* control was recreated */ }
    }

    _returnQuickSettings() {
        const entry = this._quickBorrow;
        this._quickBorrow = null;
        if (!entry) return;
        try {
            if (entry.actor.get_parent() === this._quickSlot) {
                this._quickSlot.remove_child(entry.actor);
                entry.parent.insert_child_at_index(entry.actor,
                    Math.min(entry.index, entry.parent.get_children().length));
            }
        } catch { /* control was replaced during logout */ }
    }

    _borrowNativeBox(actor, target) {
        const original = this._panel.get_children();
        const removed = this._nativeBoxes.map(record => record.index).sort((a, b) => a - b);
        let index = original.indexOf(actor);
        for (const earlier of removed)
            if (earlier <= index) index++;
        this._nativeBoxes.push({actor, index, target});
        this._panel.remove_child(actor);
        target.add_child(actor);
        for (const signal of ['child-added', 'child-removed', 'notify::allocation'])
            this._nativeSignals.push([actor, actor.connect(signal, () => this._queue())]);
    }

    _restoreNativeBoxes() {
        for (const [obj, id] of this._nativeSignals.splice(0))
            disconnect(obj, id);
        for (const indicator of Object.values(this._panel.statusArea ?? {})) {
            try { if (indicator?.menu?.isOpen) indicator.menu.close(false); } catch { /* closing in Shell */ }
        }
        // Never destroy a row that still owns any borrowed Shell actors.
        const records = this._nativeBoxes.splice(0).sort((a, b) => a.index - b.index);
        for (const {actor, index, target} of records) {
            try {
                const parent = actor.get_parent();
                if (parent === target)
                    target.remove_child(actor);
                if (!actor.get_parent())
                    this._panel.insert_child_at_index(actor, Math.min(index, this._panel.get_children().length));
            } catch (e) {
                console.error('[auto-tiler] repor controlos da barra:', e);
            }
        }
        return !records.some(({actor, target}) => {
            try { return actor.get_parent() === target; } catch { return false; }
        });
    }

    _syncWorkspace(workspace, width) {
        const nativeLeft = this._panel._leftBox;
        const widget = this._panel.statusArea?.['auto-tiler-workspaces'];
        const numbers = widget?.container ?? widget;
        const current = this._workspaceBorrow;
        if (current && current.actor !== numbers)
            this._returnWorkspace();
        if (numbers?.get_parent?.() === nativeLeft && !this._workspaceBorrow) {
            const index = nativeLeft.get_children().indexOf(numbers);
            this._workspaceBorrow = {actor: numbers, index, parent: nativeLeft};
            nativeLeft.remove_child(numbers);
            this._workspaceSlot.add_child(numbers);
        }
        const extra = width >= 850 && this._settings.get_boolean('dock-extra-indicators');
        this._mediaSlot.visible = width >= 850 && Boolean(this._pill?.actor.visible);
        this._extras.visible = extra;
        this._workspaceButton.visible = !this._workspaceBorrow;
        const index = (workspace?.index?.() ?? 0) + 1;
        const count = global.workspace_manager.n_workspaces ?? 1;
        const name = `Espaço de trabalho ${index} de ${count}. Mostrar vista geral`;
        if (this._workspaceLabel.text !== String(index)) this._workspaceLabel.text = String(index);
        if (this._workspaceButton.accessible_name !== name) this._workspaceButton.accessible_name = name;
    }

    _returnWorkspace() {
        const entry = this._workspaceBorrow;
        this._workspaceBorrow = null;
        if (!entry)
            return;
        try {
            if (entry.actor.get_parent() === this._workspaceSlot) {
                this._workspaceSlot.remove_child(entry.actor);
                entry.parent.insert_child_at_index(entry.actor,
                    Math.min(entry.index, entry.parent.get_children().length));
            }
        } catch { /* indicator disabled while taskbar was active */ }
    }

    _syncOverviewDash() {
        const dash = Main.overview.dash;
        if (!dash?.get_parent?.() || dash === this._overviewDash)
            return;
        this._restoreOverviewDash();
        // The unified bar takes the old dock's place in Overview too.
        // Hide the native dash rather than leave invisible reactive buttons.
        const old = {actor: dash, visible: dash.visible, id: 0};
        this._overviewDash = dash;
        this._overviewDashOriginal = old;
        old.id = dash.connect('notify::visible', () => {
            if (this.active && dash.visible) dash.hide();
        });
        if (dash.visible) dash.hide();
    }

    _restoreOverviewDash() {
        const old = this._overviewDashOriginal;
        this._overviewDash = this._overviewDashOriginal = null;
        if (!old) return;
        try {
            old.actor.disconnect(old.id);
            if (old.visible && !old.actor.visible) old.actor.show();
        } catch { /* dash was replaced */ }
    }

    _clearHide() {
        if (this._hideTimer)
            GLib.Source.remove(this._hideTimer);
        this._hideTimer = 0;
    }

    _scheduleHide() {
        if (!this._autohide || this._inOverview || !this._row?.visible || !this._hoverArea || this._hideTimer)
            return;
        this._hideTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 220, () => {
            this._hideTimer = 0;
            if (!this._autohide || this._inOverview || !this._row?.visible || !this._hoverArea)
                return GLib.SOURCE_REMOVE;
            const [x, y] = global.get_pointer?.() ?? [-1, -1];
            const {left, top, right, bottom} = this._hoverArea;
            const inside = x >= left && x < right && y >= top && y < bottom;
            if (this._menu?.isOpen || Object.values(this._panel.statusArea ?? {})
                .some(item => item?.menu?.isOpen)) {
                this._scheduleHide();
            } else if (!inside) {
                this._row.hide();
            } else if (y >= this._row.y + this._row.height) {
                // In the gap below a floating bar, look again if the mouse
                // leaves without ever entering the row.
                this._scheduleHide();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _scrollWorkspaces(event) {
        const direction = event.get_scroll_direction();
        if (direction === Clutter.ScrollDirection.SMOOTH)
            return Clutter.EVENT_PROPAGATE;
        const previous = direction === Clutter.ScrollDirection.LEFT || direction === Clutter.ScrollDirection.UP;
        const manager = global.workspace_manager;
        const index = manager.get_active_workspace().index() + (previous ? -1 : 1);
        if (index >= 0 && index < manager.n_workspaces)
            manager.get_workspace_by_index(index)?.activate(event.get_time());
        return Clutter.EVENT_STOP;
    }

    _notifyActive(active) {
        try {
            (this._callbacks.onActiveChanged ?? this._callbacks.onChanged)?.(active);
        } catch (e) {
            console.error('[auto-tiler] estado da barra unificada:', e);
        }
    }

    _place(monitor, mode, maximized, sizes, fullscreen = false) {
        const {x, y, width, height} = monitor;
        const trayChildren = this._tray.get_children().filter(actor => actor.visible);
        const requestedTray = trayChildren.reduce((sum, actor) =>
            sum + actor.get_preferred_width(-1)[1], 0) + Math.max(0, trayChildren.length - 1) * 5;
        const statusWidth = [this._workspaceSlot, this._extras].filter(actor => actor.visible)
            .reduce((sum, actor) => sum + actor.get_preferred_width(-1)[1] + 5, 0);
        const visualMode = fullscreen ? 'full' : mode;
        const metrics = taskbarMetrics(width, visualMode, maximized, sizes, this._items.size,
            {launcher: this._appsLine.visible, favorites: Boolean(this._favoritesLine)}, requestedTray, statusWidth);
        const state = metrics.floating ? POSITIONS[1] : POSITIONS[0];
        const previousState = this._modeClass;
        const motion = this._barMotion;
        const initial = this._row.visible && this._barTarget
            ? {x: this._row.x + this._row.translation_x,
                y: this._row.y + this._row.translation_y,
                width: this._row.width * this._row.scale_x,
                radius: motion?.radius ?? (previousState === POSITIONS[1] ? 18 : 0)}
            : null;
        if (this._modeClass !== state) {
            if (this._modeClass)
                this._row.remove_style_class_name(this._modeClass);
            this._row.add_style_class_name(state);
            this._modeClass = state;
        }
        if (this._panel.visible) this._panel.hide();

        const resize = (actor, property, value) => {
            if (actor[property] !== value) actor[property] = value;
        };
        const reserve = !fullscreen && this._settings.get_boolean('dock-bar-reserve') !== false;
        const fullscreenChanged = fullscreen !== this._fullscreen;
        this._fullscreen = fullscreen;
        const previousAutohide = this._autohide;
        this._autohide = !reserve;
        const rightAligned = this._settings.get_string('dock-bar-alignment') === 'right';
        const barShift = rightAligned && metrics.compact ? metrics.inner : 0;
        const barLeft = x + metrics.side + barShift;
        resize(this._row, 'width', width - 2 * metrics.side);
        resize(this._row, 'height', metrics.barHeight);
        resize(this._edge, 'width', width - 2 * metrics.side);
        resize(this._edge, 'height', 3);
        this._edge.set_position(barLeft, y + height - 3);
        this._edge.visible = !reserve && !this._inOverview;
        const bottom = y + height;
        const top = bottom - metrics.barHeight - metrics.bottom;
        this._row.set_position(barLeft, top);
        this._moveBar({x:barLeft, y:top, width:width - 2 * metrics.side, height:metrics.barHeight,
            radius:metrics.floating ? 18 : 0}, initial, previousState !== state,
            !fullscreen && !fullscreenChanged && !this._inOverview && reserve);
        this._hoverArea = {left: barLeft, top, right: barLeft + this._row.width, bottom};
        if (reserve || this._inOverview) {
            this._clearHide();
            this._row.show();
        } else if (fullscreenChanged || previousAutohide !== this._autohide) {
            this._row.hide();
        } else {
            this._scheduleHide();
        }
        // Keep resize animations independent from adaptive margins. An
        // invisible non-reactive strip, not the visible bar, owns the strut.
        if (!reserve && this._strut.get_parent()) {
            // GNOME 51 computes struts even for hidden tracked actors.
            Main.layoutManager.removeChrome(this._strut);
        } else if (reserve &&
            (!this._strut.get_parent() || !this._callbacks.nativeSizeBusy?.(monitor.index))) {
            const stableBottom = mode === 'full' ? 0 : sizes.bottom;
            const reserveHeight = metrics.barHeight + stableBottom;
            resize(this._strut, 'width', width);
            resize(this._strut, 'height', reserveHeight);
            this._strut.set_position(x, bottom - reserveHeight);
            if (!this._strut.get_parent())
                Main.layoutManager.addChrome(this._strut, {affectsStruts: true});
        }
        resize(this._shelf, 'width', metrics.left);
        resize(this._right, 'width', metrics.right);
        resize(this._tray, 'width', metrics.tray);
        resize(this._appLane, 'width', metrics.apps);
        resize(this._scroll, 'width', metrics.apps);
        resize(this._scroll, 'height', Math.max(metrics.barHeight - 4, sizes.icon + 12));
        resize(this._launcher, 'width', metrics.button);
        resize(this._launcher, 'height', metrics.button);
        resize(this._launcherIcon, 'icon_size', Math.round(sizes.icon * 0.66));
        const spacing = `spacing: ${sizes.spacing}px;`;
        if (inlineStyle(this._appBox) !== spacing)
            this._appBox.set_style(spacing);
        const minWidth = wantedWidth(this._items.size, metrics.button, sizes.spacing,
            Boolean(this._favoritesLine));
        // A wide running-app list needs a left-aligned scroll origin, not a
        // centred strip extending into negative coordinates.
        const overflowing = minWidth > metrics.apps;
        const sectionOrder = this._settings.get_string('dock-bar-section-order');
        const align = sectionOrder === 'apps-left' ? Clutter.ActorAlign.START :
            rightAligned || sectionOrder === 'apps-right' ? Clutter.ActorAlign.END : Clutter.ActorAlign.CENTER;
        resize(this._appBox, 'x_align', overflowing ? Clutter.ActorAlign.START : align);
        // St.ScrollView clips painted child content, even with no visible
        // scrollbar. Keep it only for actual overflow and leave the normal
        // lane unclipped so the icons can rise without being cut.
        const target = overflowing ? this._viewport : this._appLane;
        const parent = this._appBox.get_parent();
        if (parent !== target) {
            parent?.remove_child(this._appBox);
            target.add_child(this._appBox);
        }
        resize(this._scroll, 'clip_to_allocation', overflowing);
        if (!overflowing) {
            const adjustment = this._scroll.get_hadjustment?.();
            if (adjustment && adjustment.value !== adjustment.lower)
                adjustment.value = adjustment.lower;
        }
        this._appLane.visible = metrics.apps >= Math.min(metrics.button, 24) && this._items.size > 0;
        this._scroll.visible = overflowing;
        this._iconStride = metrics.button + sizes.spacing;

    }

    _moveBar(target, from, stateChanged, animate) {
        const last = this._barTarget;
        const same = last && Object.keys(target).every(key => target[key] === last[key]);
        const system = St.Settings.get();
        const allowed = animate && this._settings.get_boolean('animations-enabled') &&
            this._settings.get_boolean('panel-animations-enabled') && system.enable_animations &&
            (!St.ReducedMotion || system.reducedMotion !== St.ReducedMotion.REDUCE);
        if (same && (!this._barMotion || allowed))
            return;
        this._barTarget = target;
        this._stopBarMotion();
        if (!allowed || !from || !stateChanged || same)
            return;

        const row = this._row;
        const track = new Clutter.Timeline({actor: row, duration: 180});
        const motion = {track, radius: from.radius};
        this._barMotion = motion;
        row.set_pivot_point(0, 0);
        const render = p => {
            const mix = (a,b) => a + (b-a)*p;
            const x = mix(from.x,target.x), y = mix(from.y,target.y);
            const width = mix(from.width,target.width);
            const radius = mix(from.radius,target.radius);
            motion.radius = radius;
            row.translation_x = x - target.x;
            row.translation_y = y - target.y;
            row.scale_x = width / target.width;
            const paintedRadius = Math.round(radius);
            if (paintedRadius !== motion.paintedRadius) {
                motion.paintedRadius = paintedRadius;
                row.set_style(`border-radius: ${paintedRadius}px;`);
            }
            this._blur?.setPose({x,y,width,height:target.height},radius);
        };
        track.connect('new-frame', () => {
            if (this._barMotion === motion) {
                const f = track.get_progress();
                render(f < 0.5 ? 2*f*f : 1-2*(1-f)*(1-f));
            }
        });
        track.connect('completed', () => {
            if (this._barMotion === motion)
                this._stopBarMotion();
        });
        render(0);
        track.start();
    }

    _stopBarMotion() {
        const motion = this._barMotion;
        if (!motion)
            return;
        this._barMotion = null;
        motion.track.stop();
        if (this._row) {
            this._row.translation_x = this._row.translation_y = 0;
            this._row.scale_x = 1;
            this._row.set_style(null);
        }
        this._blur?.setPose(null);
    }

    _updateSeparatorsAndMusic() {
        const dividers = this._settings.get_boolean('dock-separators');
        this._trayLine.visible = dividers;
        this._appsLine.visible = dividers;
        if (!this._settings.get_boolean('dock-music-pill')) {
            this._destroyPill();
            return;
        }
        if (!this._pill) {
            try {
                this._pill = new MusicPill();
                this._musicShelf = new St.BoxLayout({
                    style_class: 'super-tiler-taskbar-music',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                this._musicLine = separator();
                this._musicShelf.add_child(this._pill.actor);
                this._musicShelf.add_child(this._musicLine);
                this._mediaSlot.add_child(this._musicShelf);
            } catch (e) {
                this._destroyPill();
                console.error('[auto-tiler] música da barra:', e);
            }
        }
        if (this._musicLine)
            this._musicLine.visible = dividers && this._pill.actor.visible;
        if (this._pill && !this._musicSignal)
            this._musicSignal = this._pill.actor.connect('notify::visible', () => {
                if (this._mediaSlot) this._mediaSlot.visible = this._pill.actor.visible;
                if (this._musicLine)
                    this._musicLine.visible = this._settings.get_boolean('dock-separators') && this._pill.actor.visible;
                this._queue();
            });
        if (this._mediaSlot)
            this._mediaSlot.visible = this._pill.actor.visible;
    }

    _destroyPill() {
        disconnect(this._pill?.actor, this._musicSignal);
        this._musicSignal = 0;
        this._pill?.destroy();
        this._pill = null;
        this._musicShelf?.destroy();
        this._musicShelf = this._musicLine = null;
        if (this._mediaSlot) this._mediaSlot.visible = false;
    }

    _syncDocks(monitor) {
        for (const actor of Main.uiGroup.get_children()) {
            if (!dockRoot(actor))
                continue;
            const index = actor.monitorIndex ?? actor._monitorIndex ?? actor._monitor?.index;
            if (index !== monitor.index && !(index === undefined && actor.isMain))
                continue;
            if (!this._ownedDocks.has(actor)) {
                const record = {
                    shown: actor.visible,
                    visible: actor.connect('notify::visible', () => {
                        if (this.active && actor.visible)
                            actor.hide();
                    }),
                    destroy: actor.connect('destroy', () => this._ownedDocks.delete(actor)),
                };
                this._ownedDocks.set(actor, record);
            }
            if (actor.visible)
                actor.hide();
        }
        for (const actor of this._ownedDocks.keys()) {
            const index = actor.monitorIndex ?? actor._monitorIndex ?? actor._monitor?.index;
            if (index !== monitor.index && !(index === undefined && actor.isMain))
                this._restoreDock(actor);
        }
    }

    _restoreDock(actor) {
        const record = this._ownedDocks.get(actor);
        this._ownedDocks.delete(actor);
        if (!record)
            return;
        disconnect(actor, record.visible);
        disconnect(actor, record.destroy);
        const monitor = Main.layoutManager.monitors[actor.monitorIndex ?? actor._monitorIndex] ??
            actor._monitor ?? Main.layoutManager.primaryMonitor;
        const tracked = Main.layoutManager._trackedActors?.find(record => record.actor === actor);
        if (record.shown && !actor.visible && !(monitor?.inFullscreen && tracked?.trackFullscreen))
            actor.show();
    }

    _scrollApps(event) {
        const adjustment = this._scroll.get_hadjustment?.() ??
            this._scroll.get_hscroll_bar?.()?.get_adjustment();
        if (!adjustment)
            return Clutter.EVENT_PROPAGATE;
        const direction = event.get_scroll_direction();
        let delta;
        if (direction === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            delta = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
        } else {
            delta = direction === Clutter.ScrollDirection.UP || direction === Clutter.ScrollDirection.LEFT ? -1 : 1;
        }
        if (!delta || adjustment.upper <= adjustment.page_size)
            return Clutter.EVENT_PROPAGATE;
        adjustment.value = Math.max(adjustment.lower,
            Math.min(adjustment.upper - adjustment.page_size, adjustment.value + delta * this._iconStride));
        return Clutter.EVENT_STOP;
    }

    _syncApps(iconSize) {
        const favorites = this._favorites.getFavorites();
        const favoriteIds = new Set(favorites.map(app => app.get_id()));
        const running = this._apps.get_running();
        const runningIds = new Set(running.map(app => app.get_id()));
        // Shell sorts get_running() partly by recency; keep already displayed
        // non-favourites in place instead of shuffling them on every click.
        const stableRunning = [
            ...[...this._items.values()].map(({app}) => app).filter(app => runningIds.has(app.get_id())),
            ...running,
        ];
        const wanted = new Map();
        for (const app of [...favorites, ...stableRunning])
            if (!wanted.has(app.get_id()))
                wanted.set(app.get_id(), app);
        const mode = this._settings.get_string('dock-bar-app-order');
        const groupOrder = this._settings.get_boolean('dock-separators');
        const manual = this._settings.get_strv?.('dock-bar-manual-order') ?? [];
        const rank = new Map(manual.map((id, i) => [id, i]));
        if (mode === 'alphabetical' || mode === 'manual') {
            const sorted = [...wanted].sort(([key, app], [otherKey, otherApp]) => {
                if (groupOrder && favoriteIds.has(key) !== favoriteIds.has(otherKey))
                    return favoriteIds.has(key) ? -1 : 1;
                return mode === 'alphabetical' ? app.get_name().localeCompare(otherApp.get_name()) :
                    (rank.get(key) ?? Infinity) - (rank.get(otherKey) ?? Infinity);
            });
            wanted.clear();
            for (const pair of sorted) wanted.set(...pair);
        }
        this._shownOrder = [...wanted.keys()];
        this._favoriteIds = favoriteIds;
        for (const [id, item] of this._items) {
            if (wanted.get(id) === item.app)
                continue;
            if (this._menu?.sourceActor === item.button)
                this._closeAppMenu();
            item.button.destroy();
            this._items.delete(id);
        }
        const showAppsDivider = this._settings.get_boolean('dock-separators') &&
            favoriteIds.size > 0 && wanted.size > favoriteIds.size;
        if (showAppsDivider && !this._favoritesLine) {
            this._favoritesLine = separator();
            this._appBox.add_child(this._favoritesLine);
        } else if (!showAppsDivider && this._favoritesLine) {
            this._favoritesLine.destroy();
            this._favoritesLine = null;
        }
        const focused = this._tracker.focus_app?.get_id();
        const resizeIcons = this._iconSize !== iconSize;
        this._iconSize = iconSize;
        let before = null;
        let positionedSeparator = false;
        for (const [id, app] of wanted) {
            if (this._favoritesLine && !favoriteIds.has(id) && !positionedSeparator) {
                if (this._favoritesLine.get_previous_sibling() !== before)
                    this._appBox.set_child_above_sibling(this._favoritesLine, before);
                before = this._favoritesLine;
                positionedSeparator = true;
            }
            if (!this._items.has(id))
                this._items.set(id, this._createItem(app, iconSize));
            const item = this._items.get(id);
            if (resizeIcons && item.iconSize !== iconSize)
                this._resizeItem(item, iconSize);
            const {button, runningMark} = item;
            const active = focused === id;
            if (item.focused !== active) {
                item.focused = active;
                if (active) button.add_style_pseudo_class('checked');
                else button.remove_style_pseudo_class('checked');
            }
            const markerOpacity = runningIds.has(id) ? 255 : 0;
            if (runningMark.opacity !== markerOpacity) runningMark.opacity = markerOpacity;
            if (button.get_previous_sibling() !== before) {
                if (before)
                    this._appBox.set_child_above_sibling(button, before);
                else
                    this._appBox.set_child_below_sibling(button, null);
            }
            before = button;
        }
    }

    _createItem(app, iconSize) {
        const icon = app.create_icon_texture(iconSize);
        icon.x_align = Clutter.ActorAlign.CENTER;
        icon.y_align = Clutter.ActorAlign.CENTER;
        const runningMark = new St.Widget({
            opacity: 0, style_class: 'super-tiler-taskbar-mark', x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
        });
        const stack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: iconSize + 10, height: iconSize + 10,
            style_class: 'super-tiler-taskbar-item-content',
        });
        stack.add_child(icon);
        stack.add_child(runningMark);
        const button = new St.Button({
            reactive: true, can_focus: true, track_hover: true,
            style_class: 'super-tiler-taskbar-action super-tiler-taskbar-item',
            width: iconSize + 10, height: iconSize + 10,
            button_mask: (St.ButtonMask.PRIMARY ?? St.ButtonMask.ONE) |
                (St.ButtonMask.MIDDLE ?? St.ButtonMask.TWO) | (St.ButtonMask.SECONDARY ?? St.ButtonMask.THREE),
            accessible_name: app.get_name(),
            child: stack,
        });
        const item = {app, button, icon, iconSize, stack, runningMark};
        button.connect('clicked', (_button, click) => this._activate(app, button, item.icon, click));
        this._appBox.add_child(button);
        return item;
    }

    _resizeItem(item, size) {
        const next = item.app.create_icon_texture(size);
        next.x_align = next.y_align = Clutter.ActorAlign.CENTER;
        item.icon.destroy();
        item.stack.insert_child_at_index(next, 0);
        item.icon = next;
        item.iconSize = size;
        item.button.width = item.button.height = item.stack.width = item.stack.height = size + 10;
    }

    _activate(app, button, icon, click) {
        try {
            if (click === Clutter.BUTTON_SECONDARY) {
                this._showAppMenu(app, button);
                return;
            }
            if (click === Clutter.BUTTON_MIDDLE) {
                app.open_new_window(-1);
                return;
            }
            const event = Clutter.get_current_event();
            const state = event?.get_state?.() ?? 0;
            const workspace = global.workspace_manager.get_active_workspace();
            const shift = Boolean(state & Clutter.ModifierType.SHIFT_MASK);
            if (!(state & changeOther) && shift) {
                const win = findRemoteDockWindow(app, workspace, Meta.WindowType.NORMAL);
                const move = this._callbacks.moveWindow ?? this._callbacks.moveFromDock;
                if (win && move?.(win, workspace, this._geometry(icon))) {
                    Main.activateWindow(win, event?.get_time?.() ?? global.get_current_time());
                    return;
                }
                if (!win) {
                    app.open_new_window(-1);
                    return;
                }
            } else if (!(state & changeOther) &&
                (this._callbacks.selectTab ?? this._callbacks.selectTabFromDock)?.(app, workspace)) {
                return;
            }
            const focused = global.display.focus_window;
            if (!shift && !(state & changeOther) && focused &&
                focused.get_workspace() === workspace && focused.get_window_type() === Meta.WindowType.NORMAL &&
                this._tracker.get_window_app(focused) === app && focused.can_minimize?.()) {
                focused.minimize();
                return;
            }
            app.activate();
        } catch (e) {
            console.error('[auto-tiler] aplicação da barra:', e);
        }
    }

    _shiftApp(appId, step) {
        const order = [...(this._shownOrder ?? [])];
        const from = order.indexOf(appId);
        const to = from + step;
        if (from < 0 || to < 0 || to >= order.length)
            return false;
        if (this._settings.get_boolean('dock-separators') &&
            this._favoriteIds.has(appId) !== this._favoriteIds.has(order[to]))
            return false;
        const old = this._settings.get_strv('dock-bar-manual-order');
        const set = new Set(order);
        [order[from], order[to]] = [order[to], order[from]];
        this._settings.set_strv('dock-bar-manual-order', [...order, ...old.filter(id => !set.has(id))]);
        this._settings.set_string('dock-bar-app-order', 'manual');
        return true;
    }

    _showAppMenu(app, button) {
        this._closeAppMenu();
        const menu = new AppMenu(button, St.Side.BOTTOM, {favoritesSection: true, showSingleWindows: true});
        this._menu = menu;
        this._menuManager = new PopupMenuManager(button);
        Main.uiGroup.add_child(menu.actor);
        menu.actor.hide();
        menu.setApp(app);
        if (typeof PopupMenuItem === 'function' && this._settings.set_strv) {
            for (const [step, label] of [[-1, 'Mover ícone para a esquerda'], [1, 'Mover ícone para a direita']]) {
                const index = this._shownOrder.indexOf(app.get_id());
                const other = this._shownOrder[index + step];
                if (!other || (this._settings.get_boolean('dock-separators') &&
                    this._favoriteIds.has(other) !== this._favoriteIds.has(app.get_id())))
                    continue;
                const move = new PopupMenuItem(label);
                move.connect('activate', () => this._shiftApp(app.get_id(), step));
                menu.addMenuItem(move);
            }
        }
        this._menuManager.addMenu(menu);
        menu.connect('open-state-changed', (_menu, opened) => this._flourish?.suspend(opened));
        this._flourish?.suspend(true);
        menu.open();
    }

    _closeAppMenu() {
        const menu = this._menu;
        const manager = this._menuManager;
        this._menu = this._menuManager = null;
        if (!menu)
            return;
        this._flourish?.suspend(false);
        try { menu.close({animate: false}); } catch { /* shell teardown */ }
        try { manager?.removeMenu(menu); } catch { /* shell teardown */ }
        menu.destroy();
        this._scheduleHide();
    }

    _geometry(actor) {
        if (!actor?.mapped || !actor.has_allocation?.())
            return undefined;
        const [x, y] = actor.get_transformed_position();
        const [width, height] = actor.get_transformed_size();
        if (![x, y, width, height].every(Number.isFinite) || width <= 1 || height <= 1)
            return undefined;
        return {x, y, width, height, horizontal: true, monitorIndex: Main.layoutManager.primaryMonitor?.index};
    }

    iconsFor(win) {
        if (!this.active)
            return [];
        try {
            const app = this._tracker.get_window_app(win);
            const item = this._items.get(app?.get_id());
            const rect = this._geometry(item?.icon);
            const clip = this._geometry(this._scroll.visible ? this._scroll : this._appLane);
            if (rect && clip && rect.x + rect.width > clip.x && rect.x < clip.x + clip.width)
                return [rect];
        } catch { /* the window or actor may be closing */ }
        return [];
    }

    _unmount() {
        const snapshot = this._snapshot;
        if (!snapshot) {
            if (this._takingPanel)
                this._releasePanelNotice();
            return;
        }
        this._snapshot = null;
        this._stopBarMotion();
        this._barTarget = null;
        this._clearHide();
        this._restoreOverviewDash();
        this._returnWorkspace();
        this._returnQuickSettings();
        this._returnClock();
        this._blur?.destroy();
        this._blur = null;
        for (const actor of [this._edge, this._strut]) {
            if (actor) actor.destroy();
        }
        this._edge = this._strut = null;
        this._autohide = this._fullscreen = undefined;
        try { this._flourish?.destroy(); } catch { /* optional motion actor tearing down */ }
        this._flourish = null;
        try { this._closeAppMenu(); } catch { /* actor tearing down */ }
        try { this._destroyPill(); } catch { /* actor tearing down */ }
        for (const dock of this._ownedDocks.keys()) {
            try { this._restoreDock(dock); } catch { /* actor tearing down */ }
        }
        for (const win of this._windows.keys())
            this._unwatch(win);
        this._items.clear();
        if (this._restoreNativeBoxes()) {
            try { this._row?.destroy(); } catch { /* actor tearing down */ }
        } else {
            // If another extension interfered during teardown, leave any
            // remaining Shell actor alive rather than destroying it.
            this._row?.hide();
        }
        this._row = this._right = this._tray = this._trayLine = this._mediaSlot = this._extras = null;
        this._quickSlot = this._quickLine = this._clockSlot = null;
        this._launcher = this._launcherIcon = this._viewport = null;
        this._workspaceButton = this._workspaceLabel = this._workspaceSlot = null;
        this._scroll = this._appBox = this._appLane = this._shelf = this._appsLine = this._favoritesLine = null;
        this._restoreStockPanel(snapshot);
        if (snapshot.visible)
            this._panel.show();
        this._modeClass = null;
        this._releasePanelNotice();
    }

    _releasePanelNotice() {
        this._takingPanel = false;
        this._notifyActive(false);
    }

    destroy() {
        this._destroyed = true;
        if (this._idle)
            GLib.Source.remove(this._idle);
        this._idle = 0;
        for (const [obj, id] of this._ids.splice(0))
            disconnect(obj, id);
        this._unmount();
    }
}
