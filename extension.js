// Ponto de entrada: liga o GNOME Shell aos módulos da extensão.
// Só este ficheiro, prefs.js e ui/*.js importam módulos do Shell/GI; o resto do
// código é independente e testável em Node através do objecto `host`.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {getLoginManager} from 'resource:///org/gnome/shell/misc/loginManager.js';

import {dockArrivalFrameReady} from './lib/dock-workspace-move.js';
import {EffectsController} from './lib/effects.js';
import {moveToLaunchWorkspace} from './lib/fullscreen-launch.js';
import {TilerSettings} from './lib/settings.js';
import {StartupGuard} from './lib/startup.js';
import {WakeRecovery} from './lib/wake-recovery.js';
import {WindowManager} from './lib/window-manager.js';
import {addDialogPositionConstraint} from './ui/dialog-constraint.js';
import {DockWorkspaceMove} from './ui/dock-workspace-move.js';
import {DesktopEffects} from './ui/desktop-effects.js';
import {OverviewClarity} from './ui/overview-clarity.js';
import {DropHint} from './ui/drop-hint.js';
import {FloatingPanel} from './ui/floating-panel.js';
import {NativeEffects} from './ui/native-effects.js';
import {attachSnapshotCorners, warmSnapshotCorners} from './ui/snapshot-corners.js';
import {FocusBorder} from './ui/focus-border.js';
import {QuickSettingsToggle} from './ui/quick-settings.js';
import {RestoreLayoutButton} from './ui/restore-button.js';
import {ResizeDivider} from './ui/resize-divider.js';
import {SendBackButton} from './ui/send-back-button.js';
import {WorkspaceNumbers} from './ui/workspace-numbers.js';
import {SystemMonitor} from './ui/system-monitor.js';
import {TaskbarSkin} from './ui/taskbar-skin.js';
import {UnifiedTaskbar} from './ui/unified-taskbar.js';
import {WindowAnimator} from './ui/window-animator.js';
import {startLayoutWobble} from './ui/layout-wobble.js';
import {TabSwitchMotion} from './ui/tab-switch-motion.js';
import {TabGroupBadge} from './ui/tab-group-badge.js';
import {WindowTabKeys} from './ui/window-tab-keys.js';
import {WindowTabsMenu} from './ui/window-tabs.js';

function resizeSides(op) {
    const name = ['N','NE','E','SE','S','SW','W','NW'].find(n =>
        Meta.GrabOp[`RESIZING_${n}`] !== undefined && Meta.GrabOp[`RESIZING_${n}`] === op);
    return name?.toLowerCase() ?? '';
}

export default class AutoTilerExtension extends Extension {
    enable() {
        this._startupGuard ??= new StartupGuard(
            () => Math.floor(GLib.get_monotonic_time() / 1000),
            () => Main.layoutManager?._startingUp);
        this._full = false; // tiling completo a correr? (só com a sessão desbloqueada)
        this._settings = new TilerSettings(this.getSettings());
        // Os números dos workspaces vivem também no ecrã de bloqueio (session-modes inclui
        // 'unlock-dialog'); todo o resto (tiling, bordas, atalhos) só corre com a sessão desbloqueada.
        this._numbers = null;
        try {
            this._numbers = new WorkspaceNumbers(this._settings);
        } catch (e) {
            console.error('[auto-tiler]', e);
        }
        this._wakeRecovery = new WakeRecovery({
            ready: () => this._full && Main.sessionMode.currentMode === 'user',
            addTimeout: (ms, fn) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                fn();
                return GLib.SOURCE_REMOVE;
            }),
            removeTimeout: id => GLib.Source.remove(id),
            pause: () => this._prepareSuspend(),
            recover: step => this._recoverResume(step),
            logError: error => console.error('[auto-tiler] suspensão:', error),
        });
        try {
            this._loginManager = getLoginManager();
            this._sleepId = this._loginManager.connect('prepare-for-sleep', (_manager, sleeping) =>
                this._wakeRecovery?.sleepChanged(sleeping));
            if (this._loginManager.preparingForSleep)
                this._wakeRecovery.sleepChanged(true);
        } catch (error) {
            console.error('[auto-tiler] aviso de suspensão:', error);
        }
        this._returningFromLock = false;
        this._unlockStartId = 0;
        this._shieldActor = Main.screenShield?.actor ?? null;
        this._shieldId = this._shieldActor?.connect('notify::visible', () => {
            if (this._returningFromLock)
                this._syncMode();
        }) ?? 0;
        this._modeId = Main.sessionMode.connect('updated', () => this._syncMode());
        this._syncMode();
    }

    _syncMode() {
        const mode = Main.sessionMode.currentMode;
        const locked = mode === 'unlock-dialog';
        try {
            if (locked) {
                this._returningFromLock = true;
                this._cancelUnlockStart();
                if (this._full)
                    this._stopFull();
            } else if (mode === 'user' && !this._full) {
                if (!this._returningFromLock) {
                    this._startFull();
                } else if (!this._shieldActor?.visible && !this._unlockStartId) {
                    // Shell switches to 'user' before the lock curtain is offstage.
                    // Give the desktop its first frames before rebuilding our UI.
                    this._unlockStartId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 120, () => {
                        this._unlockStartId = 0;
                        if (!this._settings || this._full || Main.sessionMode.currentMode !== 'user' ||
                            this._shieldActor?.visible)
                            return GLib.SOURCE_REMOVE;
                        this._returningFromLock = false;
                        try { this._startFull(true); } catch (e) { console.error('[auto-tiler]', e); }
                        this._numbers?.refresh(false);
                        this._wakeRecovery?.modeChanged();
                        return GLib.SOURCE_REMOVE;
                    });
                }
            } else if (mode !== 'user') {
                this._cancelUnlockStart();
            }
        } catch (e) {
            console.error('[auto-tiler]', e);
        }
        this._numbers?.refresh(locked || this._returningFromLock);
        this._wakeRecovery?.modeChanged();
    }

    _cancelUnlockStart() {
        if (this._unlockStartId)
            GLib.Source.remove(this._unlockStartId);
        this._unlockStartId = 0;
    }

    _prepareSuspend() {
        // Every step cleans up the effects it owns, without changing GNOME settings.
        for (const stop of [
            () => this._tabsMenu?.close(),
            () => this._tabSwitchMotion?.cancel(),
            () => this._desktopEffects?.interrupt(),
            () => this._nativeEffects?.interrupt(),
            () => this._ui?.find(piece => piece instanceof FloatingPanel)?.interrupt(),
            () => this._manager?.quiesceForSleep(),
        ]) {
            try { stop(); } catch (error) { console.error('[auto-tiler] suspensão:', error); }
        }
    }

    _recoverResume(step) {
        // Layout and chrome are independent: a third-party panel error
        // must not prevent recovery of the windows.
        for (const refresh of [
            () => this._manager?.recoverAfterSleep(step === 0),
            () => {
                const panel = this._ui?.find(piece => piece instanceof FloatingPanel);
                if (step === 0)
                    panel?.wakeRefresh();
                else
                    panel?.refresh();
            },
            () => this._numbers?.refresh(false),
            () => this._resizeDivider?.refresh(),
            () => this._tabBadge?.refresh(),
        ]) {
            try { refresh(); } catch (error) { console.error('[auto-tiler] retoma:', error); }
        }
    }

    _resetMonitorVisuals() {
        for (const reset of [
            () => this._tabsMenu?.close(),
            () => this._tabSwitchMotion?.cancel(),
            () => this._nativeEffects?.interrupt(),
            () => this._desktopEffects?.interrupt(),
            () => this._focusBorder?.monitorChanged(),
            () => this._dropHint?.hide(true),
        ]) {
            try { reset(); } catch (error) { console.error('[auto-tiler] mudança de monitor:', error); }
        }
    }

    _startFull(afterUnlock = false) {
        this._full = true;
        this._cornerWarmup = warmSnapshotCorners();
        this._animator = new WindowAnimator((_win, actor) =>
            this._settings.animationsEnabled && this._settings.wobblyLayout &&
            !this._startupGuard.active() && !this._desktopEffects?.wobbling(actor) &&
            !this._desktopEffects?.owns(actor),
        (win, actor, transition, from, to, enabled) =>
            startLayoutWobble(win, actor, transition, from, to, enabled,
                window => this._focusBorder?.createWobbleOutline(window)));
        this._dropHint = null;
        this._resizeDivider = null;
        this._manager = new WindowManager(this._createHost(), this._settings);
        console.log(`[auto-tiler] v${this.metadata['version-name']} activada; tiling=${this._settings.tilingEnabled}, ` +
            `limite=${this._settings.maxWindows}`);
        this._manager.enable(this._savedOrder ?? [], this._savedFullscreen ?? [], this._savedResumeState, {afterUnlock});
        this._savedFullscreen = null;
        this._savedResumeState = null;
        this._healId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            this._manager?.heal();
            return GLib.SOURCE_CONTINUE;
        });

        // Extensões de efeitos (Compiz): geridas conforme o tiling e o fullscreen.
        this._effects = new EffectsController({
            isInstalled: uuid => Boolean(Main.extensionManager.lookup(uuid)),
            // ExtensionState.ENABLED === 1
            isEnabled: uuid => Main.extensionManager.lookup(uuid)?.state === 1,
            setEnabled: (uuid, on) => (on
                ? Main.extensionManager.enableExtension(uuid)
                : Main.extensionManager.disableExtension(uuid)),
            addTimeout: (ms, fn) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                fn();
                return GLib.SOURCE_REMOVE;
            }),
            removeTimeout: id => GLib.Source.remove(id),
            log: message => console.log('[auto-tiler]', message),
            logError: error => console.error('[auto-tiler]', error),
        }, this._settings, () => this._manager?.hasFullscreen() ?? false);
        this._unsubscribeEffects = this._manager.onStateChanged(() => this._effects?.sync());
        this._effectsChangedId = this._settings.gsettings.connect('changed', (_settings, key) => {
            if (['manage-effect-extensions', 'effects-in-fullscreen', 'effect-extensions', 'tiling-enabled'].includes(key))
                this._effects?.sync();
        });
        // O Shell avisa directamente quando um monitor entra/sai de fullscreen.
        this._fullscreenId = global.display.connect('in-fullscreen-changed', () => this._syncEffectsLater());
        this._effectsIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._effectsIdle = 0;
            this._effects?.sync();
            return GLib.SOURCE_REMOVE;
        });

        // Cada peça de interface é independente: se uma falhar, as outras continuam.
        this._ui = [];
        for (const create of [
            () => new QuickSettingsToggle(this._settings.gsettings, this.path),
            () => new TaskbarSkin(this._settings.gsettings, this.dir.get_child('taskbar-skin.css')),
            () => new SystemMonitor(this._settings.gsettings, this.dir.get_child('icons').get_child('monitor')),
            () => new RestoreLayoutButton(this._manager, this._settings),
            () => new SendBackButton(this._manager),
            () => new DockWorkspaceMove(
                (win, workspace, origin) => this._manager?.moveFromDock(win, workspace, origin) ?? false,
                (app, workspace) => this._manager?.selectTabFromDock(app, workspace) ?? false),
            () => (this._tabSwitchMotion = new TabSwitchMotion({
                allowed: () => this._settings.animationsEnabled && this._settings.tilingEnabled &&
                    this._settings.windowTabsEnabled && !this._startupGuard.active() && !this._manager?.monitorSettling &&
                    !Main.overview.visible && !Main.overview.animationInProgress && this._animator.allowed(),
                duration: () => this._settings.animationDuration,
                changed: () => this._tabBadge?.refresh(),
                panelInset: (monitor, area) =>
                    this._ui?.find(piece => piece instanceof FloatingPanel)?.dockedInset(monitor, area) ?? 0,
            })),
            () => (this._tabsMenu = new WindowTabsMenu(this._manager, () => this._tabBadge?.refresh())),
            () => (this._tabBadge = new TabGroupBadge(this._manager,
                () => this._tabsMenu?.isOpen || this._tabSwitchMotion?.active)),
            () => new FloatingPanel(this._settings, {
                startupBusy: () => this._startupGuard.active(),
                pendingOpeningUnmaximize: win => this._manager?.hasPendingOpeningUnmaximize(win) ?? false,
                nativeSizeBusy: monitor => this._nativeEffects?.nativeSizeBusy(monitor, true) ?? false,
            }),
            () => (this._unifiedTaskbar = new UnifiedTaskbar(this._settings.gsettings, {
                moveWindow: (win, workspace, origin) =>
                    this._manager?.moveFromDock(win, workspace, origin) ?? false,
                selectTab: (app, workspace) => this._manager?.selectTabFromDock(app, workspace) ?? false,
                nativeSizeBusy: monitor => this._nativeEffects?.nativeSizeBusy(monitor, true) ?? false,
                beforeActivate: () => this._ui?.find(piece => piece instanceof FloatingPanel)?.setSuppressed(true),
                onActiveChanged: active => {
                    this._taskbarOwnsPanel = active;
                    if (this._full) {
                        this._ui?.find(piece => piece instanceof FloatingPanel)?.setSuppressed(active);
                        this._manager?.scheduleLayout();
                    }
                },
            })),
            () => new OverviewClarity(this._settings.gsettings, Main.overview, global.window_manager,
                () => global.get_window_actors()),
            () => (this._desktopEffects = new DesktopEffects(this._settings.gsettings,
                win => this._animator.cancel(win), win => this._focusBorder?.createWobbleOutline(win),
                win => this._dockIconsFor(win), () => this._manager?.monitorSettling ?? false)),
            () => (this._nativeEffects = new NativeEffects(this._settings, win => this._manager?.restoreSolo(win) ?? false,
                win => this._manager?.soloRestoreTarget(win) ?? null,
                () => this._startupGuard.active(),
                (actor,rect,restoring,enteringFullscreen,leavingFullscreen) =>
                    this._desktopEffects?.requestSizeWobble(actor,rect,restoring,
                        enteringFullscreen,leavingFullscreen) ?? false,
                win => this._manager?.claimDockAutoUnmaximize(win) ?? false,
                () => {
                    if (!this._full)
                        return;
                    this._ui?.find(piece => piece instanceof FloatingPanel)?.refresh();
                    this._unifiedTaskbar?.refresh();
                    this._manager?.scheduleLayout();
                },
                win => this._manager?.restoreTiled(win) ?? false,
                (snapshot, duration) => this._desktopEffects?.decorateSizeSnapshot(snapshot, duration),
                attachSnapshotCorners, () => this._manager?.monitorSettling ?? false)),
            () => (this._resizeDivider = new ResizeDivider(this._manager,
                () => this._settings.resizeJelly && this._settings.animationsEnabled &&
                    !Main.layoutManager._startingUp && !this._manager?.monitorSettling && this._animator.allowed(),
                () => this._settings.debugLog, {
                    showGrip: () => this._settings.resizeGrip, settings: this._settings.gsettings, resizeSides,
                    gripInsets: edge => {
                        const focus = global.display.focus_window?.get_id();
                        const width = this._settings.focusBorderEnabled ? this._settings.focusBorderWidth : 0;
                        return [edge.id === focus ? width : 0, edge.other === focus ? width : 0];
                    },
                    reflowAllowed: () => this._settings.animationsEnabled &&
                        !this._startupGuard.active() && !this._manager?.monitorSettling && this._animator.allowed(),
                })),
            () => (this._focusBorder = new FocusBorder(this._settings, win =>
                Boolean(this._resizeDivider?.visual.has(win) || this._animator?.isRunning(win) ||
                    this._animator?.continuityFrame(win)),
                win => this._animator?.continuityFrame(win),
                actor => this._desktopEffects?.wobbling(actor) || this._animator?.wobbling(actor))),
            () => {
                const border = this._ui.find(piece => piece instanceof FocusBorder);
                this._dropHint = new DropHint(this._settings, () => border?.colors() ??
                    {c1: this._settings.focusBorderColor});
                return this._dropHint;
            },
        ]) {
            try {
                this._ui.push(create());
            } catch (e) {
                console.error('[auto-tiler]', e);
            }
        }

        const bind = (name, handler) => Main.wm.addKeybinding(
            name,
            this._settings.gsettings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL,
            handler);
        bind('toggle-float', () => this._manager?.toggleFloat());
        bind('restore-layout', () => this._manager?.restoreLayout());
        bind('toggle-tiling', () => this._manager?.toggleTiling());
        for (const dir of ['left', 'right', 'up', 'down'])
            bind(`swap-${dir}`, () => this._manager?.swapDirection(dir));
        bind('focus-next', () => this._manager?.focusNext());
        bind('toggle-pin', () => this._manager?.togglePin());
        bind('next-window-tab', () => this._manager?.tabAction('next'));
        try {
            this._ui.push(new WindowTabKeys(() => this._manager?.canCycleTabs() ?? false,
                direction => this._manager?.tabAction(direction) ?? false, {
                    settings: this._settings.gsettings,
                    canOpen: () => {
                        const state = this._manager?.tabActions();
                        return Boolean(this._tabsMenu && (state?.tabs.length || state?.candidates.length));
                    },
                    open: () => {
                        if (this._tabsMenu?.open())
                            this._tabBadge?.refresh();
                    },
                }));
        } catch (e) {
            console.error('[auto-tiler]', e);
        }
        if (afterUnlock && !this._wakeRecovery?.blocked)
            this._manager?.scheduleLayout();
    }

    /** Depois do Shell actualizar o estado dos monitores (o seu handler corre antes do nosso idle). */
    _syncEffectsLater() {
        if (this._effectsIdle)
            return;
        this._effectsIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._effectsIdle = 0;
            this._manager?._notifyState();
            this._effects?.sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Em GNOME Shell 51 disable() não pode ser assíncrona.
    disable() {
        if (this._modeId)
            Main.sessionMode.disconnect(this._modeId);
        this._modeId = 0;
        this._cancelUnlockStart();
        if (this._shieldId)
            this._shieldActor?.disconnect(this._shieldId);
        this._shieldId = 0;
        this._shieldActor = null;
        this._returningFromLock = false;
        if (this._sleepId)
            this._loginManager.disconnect(this._sleepId);
        this._sleepId = 0;
        this._loginManager = null;
        this._wakeRecovery?.destroy();
        this._wakeRecovery = null;
        this._stopFull();
        this._savedResumeState = null;
        this._savedFullscreen = null;
        this._dockManualWorkspaces = null;
        this._numbers?.destroy();
        this._numbers = null;
        this._keyboard = null;
        this._settings?.destroy();
        this._settings = null;
    }

    _stopFull() {
        if (!this._full)
            return;
        this._full = false;
        this._cornerWarmup?.();
        this._cornerWarmup = null;
        if (this._healId)
            GLib.Source.remove(this._healId);
        this._healId = 0;
        Main.wm.removeKeybinding('toggle-float');
        Main.wm.removeKeybinding('toggle-tiling');
        Main.wm.removeKeybinding('restore-layout');
        for (const name of ['swap-left', 'swap-right', 'swap-up', 'swap-down', 'focus-next', 'toggle-pin',
            'next-window-tab'])
            Main.wm.removeKeybinding(name);

        for (const piece of this._ui ?? []) {
            try {
                piece.destroy();
            } catch (e) {
                console.error('[auto-tiler]', e);
            }
        }
        this._ui = null;
        this._unifiedTaskbar = null;
        this._taskbarOwnsPanel = false;
        this._desktopEffects = null;
        this._nativeEffects = null;
        this._focusBorder = null;
        this._dropHint = null;
        this._resizeDivider = null;
        this._tabsMenu = null;
        this._tabSwitchMotion = null;
        this._tabBadge = null;

        if (this._fullscreenId)
            global.display.disconnect(this._fullscreenId);
        this._fullscreenId = 0;
        if (this._effectsIdle)
            GLib.Source.remove(this._effectsIdle);
        this._effectsIdle = 0;
        if (this._effectsChangedId)
            this._settings?.gsettings.disconnect(this._effectsChangedId);
        this._effectsChangedId = 0;
        this._unsubscribeEffects?.();
        this._unsubscribeEffects = null;
        // Só quando o utilizador desliga a extensão (não ao bloquear o ecrã / terminar a sessão).
        if (Main.sessionMode.currentMode === 'user')
            this._effects?.restore();
        this._effects?.destroy();
        this._effects = null;

        this._savedOrder = this._manager?.exportOrder() ?? this._savedOrder;
        this._savedFullscreen = this._manager?.exportFullscreenWorkspaces() ?? null;
        this._savedResumeState = this._manager?.exportSessionLayout() ?? null;
        this._manager?.destroy();
        this._manager = null;
        this._animator?.cancelAll();
        this._animator = null;
    }

    /** A dock da Dash to Dock: a API da extensão (dash visível) e, como alternativa, o contentor. */
    _dockActors() {
        const actors = [];
        try {
            const ext = Main.extensionManager.lookup('dash-to-dock@micxgx.gmail.com');
            const manager = ext?.stateObj?.dockManager;
            const docks = manager?._allDocks ?? (manager?.mainDock ? [manager.mainDock] : []);
            for (const dock of docks) {
                const visual = dock.dash ?? dock._box ?? dock;
                if (visual?.get_transformed_position)
                    actors.push(visual);
            }
        } catch {
            // sem API: usa o contentor
        }
        for (const actor of Main.uiGroup.get_children()) {
            if (actor.name !== 'dashtodockContainer')
                continue;
            actors.push(actor);
            // O contentor pode ter altura 0 (a dock vive nos filhos): o dash é o que se vê.
            const found = [];
            const walk = (node, depth) => {
                if (depth > 5 || !node.get_children)
                    return;
                for (const child of node.get_children()) {
                    const cls = child.constructor?.name ?? '';
                    if (child.name === 'dash' || /DockDash/.test(cls))
                        found.push(child);
                    walk(child, depth + 1);
                }
            };
            walk(actor, 0);
            actors.push(...found);
        }
        return actors;
    }

    _dockIconsFor(win) {
        if (this._taskbarOwnsPanel)
            return this._unifiedTaskbar?.iconsFor(win) ?? [];
        const matches = [];
        try {
            const app = Shell.WindowTracker.get_default().get_window_app(win);
            if (!app)
                return matches;
            const id = app.get_id();
            for (const dash of new Set(this._dockActors())) {
                for (const item of dash._box?.get_children?.() ?? []) {
                    const button = item.child?._delegate ?? item.child;
                    if (item.animatingOut || !button?.app ||
                        (button.app !== app && (!id || button.app.get_id() !== id)))
                        continue;
                    const icon = button.icon?.icon ?? button;
                    if (!icon.get_stage?.() || !icon.has_allocation?.())
                        continue;
                    const [x,y] = icon.get_transformed_position();
                    const [width,height] = icon.get_transformed_size();
                    if ([x,y,width,height].every(Number.isFinite) && width > 1 && height > 1) {
                        const monitorIndex = dash._monitorIndex;
                        matches.push({x,y,width,height,
                            horizontal: typeof dash._isHorizontal === 'boolean' ? dash._isHorizontal : undefined,
                            monitorIndex: Number.isInteger(monitorIndex) && monitorIndex >= 0 ? monitorIndex : undefined});
                    }
                }
            }
        } catch {
            // A different dock or an icon being removed can still provide native geometry.
        }
        return matches;
    }

    _createHost() {
        const animator = this._animator;
        let windowGrabActive = false;
        return {
            display: global.display,
            shellWm: global.window_manager,
            workspaceManager: global.workspace_manager,
            dockManualWorkspaces: this._dockManualWorkspaces ??= new WeakMap(),
            activeMonitor: () => global.display.get_current_monitor?.(),
            layoutManager: Main.layoutManager,
            monitorVisualsChanged: () => this._resetMonitorVisuals(),
            windowTypeNormal: Meta.WindowType.NORMAL,
            dialogTypes: [Meta.WindowType.DIALOG, Meta.WindowType.MODAL_DIALOG],
            monitorGeometry: monitor => Main.layoutManager.monitors[monitor],
            addDialogPositionConstraint: (win, position) => addDialogPositionConstraint(win, position, error => console.error('[auto-tiler] seletor:', error)),
            addIdle: callback => GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                callback();
                return GLib.SOURCE_REMOVE;
            }),
            // Espaço que a barra flutuante deixaria no topo se estivesse flutuante (0 se já o está a ocupar).
            barInset: (monitor, area) => this._ui?.find(piece => piece instanceof FloatingPanel)?.dockedInset(monitor, area) ?? 0,
            refreshFloatingPanel: () => this._ui?.find(piece => piece instanceof FloatingPanel)?.refresh(),
            listWindows: () => global.get_window_actors()
                .map(actor => actor.meta_window)
                .filter(win => win !== null),
            addTimeout: (ms, callback) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                callback();
                return GLib.SOURCE_REMOVE;
            }),
            removeTimeout: id => GLib.Source.remove(id),
            // Reutiliza workspaces existentes; só cria um novo quando o índice não existe.
            moveWindowToWorkspace: (win, index) => {
                const manager = global.workspace_manager;
                while (manager.n_workspaces <= index)
                    manager.append_new_workspace(false, global.get_current_time());
                win.change_workspace_by_index(index, false);
            },
            canRouteLaunch: win => {
                const monitor = win.get_monitor();
                return monitor >= 0 && (!Meta.prefs_get_workspaces_only_on_primary() ||
                    monitor === Main.layoutManager.primaryIndex); // não teletransportar entre monitores
            },
            isolateFullscreenLaunch: (win, source, follow) => moveToLaunchWorkspace({
                manager: global.workspace_manager, win, source, follow,
                dynamic: Meta.prefs_get_dynamic_workspaces(),
                timestamp: global.get_current_time(),
            }),
            activateWorkspace: workspace => workspace.activate(global.get_current_time()),
            applicationInfo: win => Shell.WindowTracker.get_default().get_window_app(win)?.get_app_info(),
            inFullscreen: () => Main.layoutManager.monitors.some(m => m.inFullscreen),
            showDropHint: rect => this._dropHint?.show(rect),
            hideDropHint: () => this._dropHint?.hide(),
            overviewVisible: () => Main.overview.visible,
            prepareTabSwitch: (before, after, slot) => this._tabSwitchMotion?.prepare(before, after, slot),
            dividersChanged: () => this._resizeDivider?.refresh(),
            dividerInterrupted: () => this._resizeDivider?.interrupt(),
            previewDivider: moves => this._resizeDivider?.visual.preview(moves),
            releaseDivider: (moves, axis) => this._resizeDivider?.visual.release(moves, axis),
            dividerBlockers: group => global.get_window_actors()
                .filter(actor => actor.mapped && actor.meta_window && !group.includes(actor.meta_window) &&
                    !actor.meta_window.minimized && actor.meta_window.showing_on_its_workspace())
                .map(actor => actor.meta_window.get_frame_rect()),
            // Há um arrasto/redimensionamento do utilizador a decorrer?
            // GNOME 51 removeu get_grab_op do Display: usa os sinais do Mutter.
            setGrabActive: active => { windowGrabActive = active; },
            grabActive: () => typeof global.display.get_grab_op === 'function'
                ? global.display.get_grab_op() !== Meta.GrabOp.NONE : windowGrabActive,
            // O Mutter 51 já não tem end_grab_op: cancela-se o redimensionamento como o Esc do
            // utilizador faz (o Mutter devolve a janela ao tamanho de antes do arrasto).
            isResizeGrab: op => ['RESIZING_N', 'RESIZING_NE', 'RESIZING_E', 'RESIZING_SE', 'RESIZING_S', 'RESIZING_SW',
                'RESIZING_W', 'RESIZING_NW'].some(name => Meta.GrabOp[name] !== undefined && Meta.GrabOp[name] === op),
            // Pré-visualização só do actor (sem pedir tamanho à janela): estica-se em torno do canto
            // da moldura até ao tamanho que a janela vai ter. (Cortar com set_clip em vez de comprimir
            // não tem efeito no GNOME 51, confirmado pelo utilizador na 1.5.0.)
            previewRect: (win, rect) => {
                const actor = win.get_compositor_private();
                const f = win.get_frame_rect();
                if (!actor || f.width <= 0 || f.height <= 0 || actor.width <= 0 || actor.height <= 0)
                    return;
                actor.set_pivot_point((f.x - actor.x) / actor.width, (f.y - actor.y) / actor.height);
                actor.scale_x = rect.width / f.width;
                actor.scale_y = rect.height / f.height;
                actor.translation_x = rect.x - f.x;
                actor.translation_y = rect.y - f.y;
            },
            clearPreview: win => {
                const actor = win.get_compositor_private();
                if (!actor)
                    return;
                actor.scale_x = 1;
                actor.scale_y = 1;
                actor.translation_x = 0;
                actor.translation_y = 0;
            },
            isMoveGrab: op => Meta.GrabOp.MOVING !== undefined && Meta.GrabOp.MOVING === op,
            // Arestas pegadas num redimensionamento ('n','se',...), ou '' se não for reconhecido.
            resizeSides,
            endGrab: () => {
                try {
                    this._keyboard ??= global.stage.context.get_backend().get_default_seat()
                        .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
                    const now = GLib.get_monotonic_time();
                    this._keyboard.notify_keyval(now, Clutter.KEY_Escape, Clutter.KeyState.PRESSED);
                    this._keyboard.notify_keyval(now + 1000, Clutter.KEY_Escape, Clutter.KeyState.RELEASED);
                } catch (e) {
                    console.error('[auto-tiler] não consegui terminar o arrasto:', e);
                }
            },
            pointer: () => {
                const [x, y] = global.get_pointer();
                return {x, y};
            },
            nativeSizeBusy: () => this._nativeEffects?.nativeSizeBusy() ?? false,
            sleepPaused: () => this._wakeRecovery?.blocked ?? false,
            monitorsReady: () => Main.layoutManager.monitors.some(m => m.width > 0 && m.height > 0),
            startupBusy: () => this._startupGuard.active(),
            animationsAllowed: () => !this._startupGuard.active() && !this._manager?.monitorSettling && animator.allowed(),
            canStageDockArrival: win => {
                const actor = win.get_compositor_private();
                return Boolean(actor && typeof actor.connect === 'function' && !Main.overview.visible &&
                    !Main.overview.animationInProgress && !actor.__animationInfo &&
                    !Main.wm?._mapping?.has(actor) && !Main.wm?._unminimizing?.has(actor) &&
                    !Main.wm?._minimizing?.has(actor) && !Main.wm?._destroying?.has(actor) &&
                    !this._desktopEffects?.owns(actor) && !this._desktopEffects?.wobbling(actor));
            },
            dockArrivalReady: (win, target) => dockArrivalFrameReady(win.get_frame_rect(),
                win.get_buffer_rect(), win.get_compositor_private(), target),
            wantsDockOpen: (win,allowMaximized) => this._desktopEffects?.wantsDockOpen(win,allowMaximized) ?? false,
            dockOpenBusy: (win,target) => this._desktopEffects?.dockOpenBusy(win,target) ?? false,
            openFromDock: win => this._desktopEffects?.openFromDock(win) ?? false,
            animateWindow: (win, from, to, ms, fade, soft, wait, visible) => {
                const actor = win.get_compositor_private();
                if (!this._desktopEffects?.owns(actor) && !this._desktopEffects?.wobbling(actor))
                    animator.animate(win, from, to, ms, fade, soft, wait, visible);
            },
            captureWindowInsets: win => animator.captureInsets(win),
            captureWindowMotion: (win, frame) => animator.captureMotion(win, frame),
            visualFrame: win => animator.visualFrame(win),
            eventTime: () => global.get_current_time(),
            activate: (win, time = global.get_current_time()) => win.activate(time),
            setOpacity: (win, value) => {
                const actor = win.get_compositor_private();
                if (actor && !this._desktopEffects?.owns(actor))
                    actor.opacity = value;
            },
            // Tira as transições do Shell (animação de abertura própria) para pôr a nossa no lugar.
            // remove_all_transitions deixa a escala/posição a meio da animação do Shell (0.9 → a
            // janela ficava 10 % mais pequena): repõe-as.
            cancelShellEffects: win => {
                const actor = win.get_compositor_private();
                if (!actor)
                    return;
                actor.remove_all_transitions();
                actor.set_pivot_point(0, 0);
                actor.set({scale_x: 1, scale_y: 1, translation_x: 0, translation_y: 0});
            },
            canCancelForStateChange: win => !win.get_compositor_private()?.__animationInfo,
            // A barra única já reserva altura na área publicada pelo Mutter.
            hasUnifiedTaskbar: () => this._taskbarOwnsPanel,
            // Altura da Dash to Dock em baixo no monitor principal (0 se não houver).
            dockHeight: () => {
                try {
                    const monitor = Main.layoutManager.primaryMonitor;
                    if (!monitor)
                        return 0;
                    const bottom = monitor.y + monitor.height;
                    let best = 0;
                    for (const actor of this._dockActors()) {
                        if (!actor.visible)
                            continue;
                        const [x, y] = actor.get_transformed_position();
                        const [w, h] = actor.get_transformed_size();
                        // Dock em baixo: o que conta é a ALTURA do dash, e não a distância ao fundo do
                        // ecrã. Com o autohide da Dash to Dock o dash desce até fora do ecrã (y = fundo) e
                        // a distância passava a 0 / valores intermédios durante a animação.
                        if (w > h && h > 8 && y + h >= bottom - 2 && y >= bottom - h - 2 &&
                            x >= monitor.x - 1 && x < monitor.x + monitor.width)
                            best = Math.max(best, Math.round(h));
                    }
                    return best;
                } catch {
                    return 0;
                }
            },
            // Para o journal quando a dock não é medida: o que existe no ecrã com "dock" no nome.
            dockDiagnostic: () => {
                try {
                    const ext = Main.extensionManager.lookup('dash-to-dock@micxgx.gmail.com');
                    const names = Main.uiGroup.get_children()
                        .filter(a => /dock|dash/i.test(`${a.name} ${a.constructor?.name}`))
                        .map(a => {
                            const [x, y] = a.get_transformed_position();
                            const [w, h] = a.get_transformed_size();
                            return `${a.name || '?'}/${a.constructor?.name}@${Math.round(x)},${Math.round(y)} ${Math.round(w)}x${Math.round(h)}${a.visible ? '' : ' oculto'}`;
                        });
                    const inner = [];
                    const walk = (node, depth) => {
                        if (depth > 4 || !node.get_children)
                            return;
                        for (const child of node.get_children()) {
                            const [x, y] = child.get_transformed_position();
                            const [w, h] = child.get_transformed_size();
                            inner.push(`${'>'.repeat(depth + 1)}${child.name || '?'}/${child.constructor?.name}` +
                                `@${Math.round(x)},${Math.round(y)} ${Math.round(w)}x${Math.round(h)}${child.visible ? '' : ' oculto'}`);
                            walk(child, depth + 1);
                        }
                    };
                    for (const a of Main.uiGroup.get_children()) {
                        if (a.name === 'dashtodockContainer')
                            walk(a, 0);
                    }
                    return `extensão dash-to-dock ${ext ? `estado ${ext.state}` : 'não encontrada'}; ` +
                        `candidatos: ${names.join(' | ') || 'nenhum'}; dentro: ${inner.slice(0, 14).join(' | ')}`;
                } catch (e) {
                    return `erro: ${e.message}`;
                }
            },
            actorInfo: win => {
                try {
                    const actor = win.get_compositor_private();
                    if (!actor)
                        return 'sem actor';
                    const b = win.get_buffer_rect();
                    return `buffer ${b.width}x${b.height}+${b.x}+${b.y} actor ${Math.round(actor.x)},${Math.round(actor.y)} ` +
                        `${Math.round(actor.width)}x${Math.round(actor.height)} escala ${actor.scale_x.toFixed(2)}x${actor.scale_y.toFixed(2)} ` +
                        `opacidade ${actor.opacity} visível ${actor.visible}`;
                } catch (e) {
                    return `erro ${e.message}`;
                }
            },
            // Avisa quando a Dash to Dock muda de tamanho/posição ou aparece/desaparece.
            watchDock: callback => {
                const watched = new Map();
                const attach = actor => {
                    if (actor.name !== 'dashtodockContainer' || watched.has(actor))
                        return;
                    watched.set(actor, ['notify::height', 'notify::width', 'notify::y', 'notify::visible']
                        .map(name => actor.connect(name, callback)));
                };
                for (const actor of Main.uiGroup.get_children())
                    attach(actor);
                const addedId = Main.uiGroup.connect('child-added', (_group, actor) => {
                    attach(actor);
                    callback();
                });
                const removedId = Main.uiGroup.connect('child-removed', (_group, actor) => {
                    watched.delete(actor);
                    callback();
                });
                return () => {
                    Main.uiGroup.disconnect(addedId);
                    Main.uiGroup.disconnect(removedId);
                    for (const [actor, ids] of watched) {
                        for (const id of ids) {
                            try {
                                actor.disconnect(id);
                            } catch {
                                // actor já destruído
                            }
                        }
                    }
                    watched.clear();
                };
            },
            // Rede de segurança: janela invisível (opacidade 0) sem nenhuma animação nossa a tratar dela.
            revealStuck: win => {
                const actor = win.get_compositor_private();
                if (!actor || this._desktopEffects?.owns(actor) || this._desktopEffects?.wobbling(actor) ||
                    this._nativeEffects?.ownsSizeCover(actor) || animator.isBusy(win) ||
                    actor.opacity > 1 || !actor.visible)
                    return false;
                actor.remove_all_transitions();
                actor.opacity = 255;
                return true;
            },
            // Mantém a janela a opacidade 0 (a limpeza do Shell repõe 255) até ser libertada.
            holdHidden: win => {
                const actor = win.get_compositor_private();
                if (!actor)
                    return null;
                const hold = () => {
                    if (actor.opacity !== 1)
                        actor.opacity = 1;
                };
                hold();
                const id = actor.connect('notify::opacity', hold);
                return () => {
                    try {
                        actor.disconnect(id);
                    } catch {
                        // actor destruído
                    }
                };
            },
            // Escala/deslocamento deixados no actor sem nenhuma animação nossa a decorrer.
            stuckTransform: win => {
                const actor = win.get_compositor_private();
                if (!actor || animator.isRunning(win) || actor.get_transition?.('scale-x'))
                    return null;
                const off = Math.abs(actor.scale_x - 1) > 0.005 || Math.abs(actor.scale_y - 1) > 0.005 ||
                    Math.abs(actor.translation_x) > 0.5 || Math.abs(actor.translation_y) > 0.5;
                return off ? {sx: actor.scale_x, sy: actor.scale_y} : null;
            },
            resetTransform: win => {
                const actor = win.get_compositor_private();
                if (!actor)
                    return;
                actor.remove_all_transitions();
                actor.set_pivot_point(0, 0);
                actor.set({scale_x: 1, scale_y: 1, translation_x: 0, translation_y: 0});
            },
            cancelAnimation: win => animator.cancel(win),
            cancelAllAnimations: () => animator.cancelAll(),
            tabsChanged: () => this._tabBadge?.refresh(),
            now: () => Math.floor(GLib.get_monotonic_time() / 1000),
            log: message => console.log('[auto-tiler]', message),
            logError: error => console.error('[auto-tiler]', error),
        };
    }
}
