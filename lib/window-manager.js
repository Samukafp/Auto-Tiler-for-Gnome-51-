// Coordenação geral: regista janelas, escuta o GNOME e agenda passagens de layout.
//
// Princípios que evitam conflitos com maximização e fullscreen:
//  1. O estado da janela é lido, nunca imposto. Janelas maximizadas ou em
//     fullscreen mantêm o seu lugar lógico no layout, mas a extensão nunca lhes
//     aplica geometria. (Única excepção, opcional: uma janela NOVA que abre
//     maximizada é desmaximizada uma vez, no instante em que abre.)
//  2. As alterações de tamanho só disparam trabalho adiado: convergência,
//     ocupação e confirmação de uma transição de estado.
//  3. Todas as reacções passam por uma passagem de layout agendada e idempotente.
//  4. Durante um arrasto, só as janelas vizinhas são ajustadas; a arrastada é
//     do utilizador.

import {Animator} from './animator.js';
import {dockArrivalOrigin, sameDockWorkspace} from './dock-workspace-move.js';
import {FloatingPolicy} from './floating.js';
import {FullscreenLaunch} from './fullscreen-launch.js';
import {exposedDividers, findDividers, planDivider} from './divider.js';
import {sameRect} from './layout.js';
import {MonitorTracker} from './monitors.js';
import {pickWorkspace} from './overflow.js';
import {centredFrame, clampToArea, needsCascade, restoreFrame, spreadSlot} from './geometry.js';
import {autoFloatReason, isFileChooser, isHandsOff, isLaunchHelper, isGameLaunch, isManageable, isOverlay} from './policy.js';
import {DialogPlacement} from './dialog-placement.js';
import {SignalManager} from './signals.js';
import {hintedFrameMinimum, minimumFrameSize, TilingEngine} from './tiling.js';
import {buildGroups} from './workspace.js';
import {WindowTabs} from './window-tabs.js';

const DEBOUNCE_MS = 24;
const MONITOR_SETTLE_MS = 320;
// A previous Wayland configure or a native restore can land after the
// immediate layout. Reconcile only around these transitions, never poll.
const LAYOUT_RECOVERY_MS = [80, 170, 400];
const LIVE_MS = 12;
const VERIFY_MS = 150;
const VERIFY_SETTLE_MS = 600; // apps lentas (a seguir a uma suspensão) demoram a aplicar o tamanho
const RESIZE_TOLERANCE = 2;
// Depois de uma janela sair do fullscreen, o relayout aplica-se sem animações durante este tempo.
const QUIET_AFTER_FULLSCREEN_MS = 900;
const HOLD_ABOVE_MS = 800; // regresso ao slot: tempo que as janelas trazidas ficam à frente
const SEND_BACK_FOCUS_MS = 160; // ignorar o eco de foco ao baixar a janela
const UNDER_RETRY_MS = 300; // janela mais pequena do que o pedido (app ainda a arrancar): repete o pedido
const UNDER_RETRIES = 20;
const CONVERGE_MS = 8000; // janela nova: reage ao PRÓPRIO size-changed da app e repõe o alvo
const CONVERGE_DELAY_MS = 60;
const CONVERGE_TRIES = 10;
const RECENT_MS = 8000; // janelas assim novas continuam a ser vigiadas (a app pode redimensionar-se sozinha)
// Janela "escondida" à espera de abrir: opacidade 1/255 e NÃO 0. Com 0 o Clutter nem a pinta, o
// Mutter não envia 'frame callbacks' e a app não redesenha ao novo tamanho (ficava a 90% ate ao fim da espera).
const HIDDEN_OPACITY = 1;
const OPEN_AWAIT_MS = 500; // aberturas: tempo máximo à espera de a janela ter lugar no tiling
const OPEN_OCCUPIED_MS = VERIFY_MS + VERIFY_SETTLE_MS + 135;
const OPEN_CHECK_MS = 30;
const OCCUPANCY_CHECK_MS = 32;
const OCCUPANCY_CHECK_LIMIT = 4;
const OPEN_CAPACITY_GRACE_MS = 180; // one bounded retry if real tiles still overlap
// A janela continua a receber frames enquanto aguarda o novo tamanho. Nunca
// atrasar indefinidamente uma janela se o cliente não confirmar a geometria.
const DOCK_ARRIVAL_MS = 220;
const DOCK_ARRIVAL_CHECK_MS = 24;

// Alterações de estado que obrigam a recalcular o layout.
const OPEN_GRACE_MS = 2500;   // fase de abertura em que "maximizada" é estado lembrado pela app
const LATE_UNMAX_DELAY_MS = 30;
const MOVE_THRESHOLD = 24;   // px: abaixo disto, soltar a janela não conta como "arrastar"
const MAX_OPEN_UNMAX = 2;
const MIN_VISIBLE_PX = 40;
const LATE_LAYOUT_MS = [1500, 1500, 3000, 4000, 5000, 10000]; // acumulam-se: 1,5 s ... ~25 s
const FRESH_MS = 1000; // janela acabada de mapear: conta como visível     // janelas mais pequenas do que isto não ocupam um slot

const WINDOW_SIGNALS = [
    'notify::maximized-horizontally',
    'notify::maximized-vertically',
    'notify::fullscreen',
    'workspace-changed',
];

export class WindowManager {
    /**
     * @param {object} host Fronteira com o GNOME Shell (ver extension.js).
     * @param {import('./settings.js').TilerSettings} settings
     */
    constructor(host, settings) {
        this._host = host;
        this._settings = settings;
        this._signals = new SignalManager();
        this._monitors = new MonitorTracker(host, (kind, win) => this._monitorChanged(kind, win),
            () => this._dockReserve(), (monitor, area) => this._host.barInset?.(monitor, area) ?? 0);
        this._floating = new FloatingPolicy();
        this._dialogs = new DialogPlacement(host);
        this._fullscreenLaunch = new FullscreenLaunch({
            ...host, isGameWindow: win => this._isGameWindow(win),
            onFullscreenLaunchSettled: () => this.scheduleLayout(),
        }, () => this._enabled && !host.sleepPaused?.() && this._settings.tilingEnabled && this._settings.launchFullscreenWorkspace &&
            typeof host.isolateFullscreenLaunch === 'function');
        this._engine = new TilingEngine(message => this._host.log(message), (rec, frame) => {
            if (this.monitorSettling || this._resumePass || this._layoutRecoveryPass ||
                !settings.animationsEnabled || !host.animationsAllowed?.() || rec.noAnim || rec.justOpened || rec.openAwait)
                return null;
            return host.captureWindowMotion?.(rec.win, frame) ?? null;
        }, (rec, observed) => this._slotMinimum(rec, observed));
        this._animator = new Animator(host, settings);

        this._records = new Map();
        this._manualDockWorkspaces = host.dockManualWorkspaces ?? new WeakMap();
        this._tabs = new WindowTabs({
            samePlace: (a, b) => this._workspaceOf(a) === this._workspaceOf(b) &&
                a.win.get_monitor() === b.win.get_monitor(),
            canGroup: rec => this._tabEligible(rec),
            canRetain: rec => this._tabEligible(rec, {retain:true}),
            activate: rec => this._host.activate?.(rec.win),
            transferSlot: (a, b) => this._transferTabSlot(a, b),
            prepareSwitch: (a, b) => this._host.prepareTabSwitch?.(a.win, b.win, a.lastTarget),
            logError: error => this._host.logError(error),
        });
        this._dockArrivals = new Map(); // record -> hold, before first paint on destination
        this._seq = 0;
        this._source = 0;
        this._liveSource = 0;
        this._verifySource = 0;
        this._underSource = 0;
        this._releaseVerifySource = 0;
        this._layoutRecoverySource = 0;
        this._inLayout = false;
        this._grab = null;
        this._previewed = new Set(); // janelas esticadas só visualmente durante um arrasto
        this._logTimers = new Set(); // temporizadores das linhas "janela nova"
        this._sendBackTimers = new Set();
        this._pendingLearn = null;
        this._enabled = false;
        this._listeners = new Set();
        this._lastState = {manualChanges: false, fullscreen: false, brought: false};
        this._focusSource = 0;
        this._hintSource = 0;
        this._hintShown = false;
        this._lateSource = 0;
    }

    /** Ids das janelas por ordem de antiguidade (para sobreviver a bloquear/suspender). */
    exportOrder() {
        return [...this._records.values()].sort((a, b) => a.seq - b.seq).map(rec => rec.id);
    }

    exportFullscreenWorkspaces() {
        return this._fullscreenLaunch.exportIsolated();
    }

    exportSessionLayout() {
        if (this._resumeState)
            return this._resumeState;
        const windows = [];
        for (const rec of this._records.values()) {
            try {
                windows.push({
                    win:rec.win, workspace:rec.win.get_workspace(), monitor:rec.win.get_monitor(),
                    override:rec.override, manual:rec.manual ? {...rec.manual} : null,
                    manualSig:rec.manualSig, original:rec.original ? {...rec.original} : null,
                });
            } catch (error) {
                this._host.logError(error);
            }
        }
        return {tabs:this._tabs.exportGroups(), windows};
    }

    _restoreSessionLayout() {
        const snapshot = this._resumeState;
        if (!snapshot || this._host.monitorsReady?.() === false)
            return;
        this._resumeState = null;
        if (!this._settings.tilingEnabled)
            return;
        const current = win => {
            const rec = this._records.get(win.get_id());
            return rec?.win === win ? rec : null;
        };
        for (const saved of snapshot.windows) {
            try {
                const rec = current(saved.win);
                if (!rec)
                    continue;
                rec.override = saved.override;
                if (rec.win.get_workspace() === saved.workspace && rec.win.get_monitor() === saved.monitor) {
                    rec.original = saved.original;
                    rec.manual = saved.manual;
                    rec.manualSig = saved.manualSig;
                }
            } catch (error) {
                this._host.logError(error);
            }
        }
        if (this._settings.windowTabsEnabled !== false)
            this._tabs.restoreGroups(snapshot.tabs, current);
    }

    /** Drop only operations that Auto Tiler owns. Keep groups and user minimizations. */
    quiesceForSleep() {
        if (!this._enabled)
            return;
        const safely = fn => { try { fn(); } catch (error) { this._host.logError(error); } };
        safely(() => this._host.dividerInterrupted?.());
        safely(() => this.endDivider(false));
        safely(() => this._host.setGrabActive?.(false));
        safely(() => this._endGrab());
        this._pendingLearn = null;
        this._restoreRecords?.clear();
        for (const key of ['_source','_restoreSource','_verifySource','_releaseVerifySource','_layoutRecoverySource',
            '_focusSource','_lateSource','_underSource','_dockTimer']) {
            if (this[key])
                safely(() => this._host.removeTimeout(this[key]));
            this[key] = 0;
        }
        for (const rec of this._dockArrivals.keys())
            safely(() => this._clearDockArrival(rec));
        for (const rec of this._records.values()) {
            rec.resizeAttempt = null;
            rec.seen = null;
            rec.layoutPressure = null;
            safely(() => this._fullscreenLaunch.cancel(rec.win));
            rec.holdAbove = false;
            rec.sendingBack = false;
            rec.sendBackUntil = 0;
            safely(() => this._releaseLaunchHold(rec));
            if (rec.openAwait)
                safely(() => this._endOpenAwait(rec, true));
            if (rec.openHidden) {
                rec.openHidden = false;
                rec.openVisualConsumed = true;
                safely(() => this._host.setOpacity?.(rec.win, 255));
            }
            for (const field of ['convSource','lateUnmaxPending','occupiedSource']) {
                if (rec[field])
                    safely(() => this._host.removeTimeout(rec[field]));
                rec[field] = 0;
            }
        }
        for (const timer of this._sendBackTimers)
            safely(() => this._host.removeTimeout(timer));
        this._sendBackTimers.clear();
        this._clearPreviews();
        safely(() => this._host.cancelAllAnimations?.());
    }

    recoverAfterSleep(first) {
        if (!this._enabled || this._host.sleepPaused?.() || this._grab || this._divider || this._host.grabActive?.())
            return;
        this._lastReserve = -1;
        this._resumePass = true;
        try {
            this._revealStuck();
            this.layoutNow();
            if (first)
                this._host.log('retoma: tiling revisto depois da suspensão');
        } finally {
            this._resumePass = false;
        }
    }

    enable(savedOrder = [], savedFullscreen = [], resumeState = null, {afterUnlock = false} = {}) {
        if (this._enabled)
            return;
        this._enabled = true;
        this._resumeState = resumeState;
        this._unwatchDock = this._host.watchDock?.(() => this._onDockChanged()) ?? null;

        const {display, shellWm, workspaceManager} = this._host;
        this._signals.connect(display, 'window-created', (_d, win) => {
            if (this._register(win)) {
                this.scheduleLayout();
                this._logNewWindow(win);
            }
        });
        // 'map' dá-nos a janela antes da primeira pintura: layout imediato, sem flicker.
        this._signals.connect(shellWm, 'map', (_wm, actor) => {
            if (!this._host.sleepPaused?.() && actor?.meta_window && !isLaunchHelper(actor.meta_window))
                this._dialogs.onMap(actor.meta_window);
            this._onMap(actor);
        });
        this._signals.connect(display, 'notify::focus-window', () => this._scheduleFocus());
        this._signals.connect(display, 'grab-op-begin', (_d, win, op) => {
            this._host.dividerInterrupted?.();
            this._host.setGrabActive?.(true);
            this._onGrabBegin(win, op);
            this._host.dividersChanged?.();
        });
        this._signals.connect(display, 'grab-op-end', () => {
            this._host.setGrabActive?.(false);
            this._onGrabEnd();
        });
        this._signals.connect(workspaceManager, 'active-workspace-changed', () => {
            this._fullscreenLaunch.workspaceActivated();
            for (const [rec, arrival] of this._dockArrivals) {
                if (!sameDockWorkspace(arrival.workspace, this._host.workspaceManager.get_active_workspace()))
                    this._clearDockArrival(rec);
            }
            this._host.dividerInterrupted?.();
            this.scheduleLayout();
            this._notifyState();
        });
        for (const name of ['workspace-added', 'workspace-removed'])
            this._signals.connect(workspaceManager, name, () => this.scheduleLayout());

        this._monitors.enable();
        this._disconnectSettings = this._settings.onChanged(key => this._onSettingChanged(key));

        // Janelas que já existiam não são "novas": a política de abertura não lhes toca.
        // Ao desbloquear o ecrã o GNOME desactiva e volta a activar a extensão: a ordem
        // que as janelas tinham é reposta (senão ficavam pela ordem de empilhamento).
        const rank = new Map(savedOrder.map((id, i) => [id, i]));
        const known = this._host.listWindows().map((win, i) => ({win, i, rank: rank.get(win.get_id()) ?? Infinity}));
        known.sort((a, b) => (a.rank === b.rank ? a.i - b.i : a.rank - b.rank));
        for (const {win} of known) {
            this._dialogs.ignore(win);
            this._register(win, {existing: true});
        }
        this._fullscreenLaunch.restoreIsolated(savedFullscreen, new Set(known.map(({win}) => win)));
        if (afterUnlock) {
            // The extension schedules one normal pass after restoring panel chrome.
            // These are already-mapped windows; avoid boot-time retries/animations.
            this._quietUntil = Date.now() + 500;
        } else {
            this.layoutNow();
            this._scheduleLateLayouts();
        }
    }

    /** Desliga tudo. Não altera o estado de nenhuma janela. */
    destroy() {
        this._enabled = false;
        for (const rec of this._dockArrivals.keys())
            this._clearDockArrival(rec);
        this.endDivider(false);
        this._host.setGrabActive?.(false);
        this._disconnectSettings?.();
        this._disconnectSettings = null;
        this._resumeState = null;
        this._dialogs.destroy();
        this._fullscreenLaunch.destroy();
        for (const key of ['_source', '_restoreSource', '_liveSource', '_verifySource', '_releaseVerifySource', '_layoutRecoverySource', '_focusSource', '_hintSource', '_lateSource', '_underSource']) {
            if (this[key]) {
                this._host.removeTimeout(this[key]);
                this[key] = 0;
            }
        }
        this._hideHint();
        this._unwatchDock?.();
        this._unwatchDock = null;
        if (this._dockTimer)
            this._host.removeTimeout(this._dockTimer);
        this._dockTimer = 0;
        for (const timer of this._logTimers)
            this._host.removeTimeout(timer);
        this._logTimers.clear();
        for (const timer of this._sendBackTimers)
            this._host.removeTimeout(timer);
        this._sendBackTimers.clear();
        this._restoreRecords?.clear();
        for (const rec of this._records.values()) {
            this._releaseLaunchHold(rec);
            if (rec.lateUnmaxPending)
                this._host.removeTimeout(rec.lateUnmaxPending);
            this._cancelOccupiedCheck(rec);
            if (rec.convSource) {
                this._host.removeTimeout(rec.convSource);
                rec.convSource = 0;
            }
            if (rec.openAwait) {
                this._endOpenAwait(rec, true); // nunca deixa uma janela invisível
            }
        }
        this._clearPreviews();
        this._dropAllAbove();
        this._signals.disconnectAll();
        this._tabs.clear();
        this._monitors.destroy();
        this._animator.destroy();
        this._records.clear();
        this._grab = null;
        this._pendingLearn = null;
        this._listeners.clear();
    }

    _tabEligible(rec, {retain = false} = {}) {
        if (!rec || this._records.get(rec.id) !== rec || !rec.opened ||
            (!retain && rec.openAwait) || rec.win.get_monitor() < 0 || this._workspaceOf(rec) < 0)
            return false;
        const {win} = rec;
        const handsOff = isHandsOff(win);
        const attached = win.has_attached_dialogs?.();
        if ((!retain && (handsOff || attached)) ||
            ((!retain || (!handsOff && !attached)) && win.can_minimize?.() === false) ||
            win.is_on_all_workspaces?.() || win.get_transient_for() ||
            win.is_attached_dialog() || isFileChooser(win) ||
            typeof win.minimize !== 'function' || typeof win.unminimize !== 'function')
            return false;
        // An existing group survives fullscreen/maximize and attached dialogs.
        // On session recovery the floating policy may still be unknown while
        // fullscreen. Keep the saved membership until normal geometry returns.
        const floating = this._floating.isFloating(rec, this._settings.snapshot());
        return floating === false || (retain && handsOff && floating === null);
    }

    // All tabs share one slot, so switching to an app with a different
    // minimum does not resize/reposition the other tiled windows.
    _slotMinimum(rec, observed = false) {
        const group = this._tabs?.groupOf(rec);
        let min = minimumFrameSize(rec);
        if (group?.members.length > 1) {
            min = group.members.reduce((size, member) => {
                const m = minimumFrameSize(member);
                return {width: Math.max(size.width, m?.width ?? 0),
                    height: Math.max(size.height, m?.height ?? 0)};
            }, {width: 0, height: 0});
        }
        if (!observed || !rec.layoutPressure)
            return min;
        this._clearStaleLayoutPressure(rec);
        const pressure = rec.layoutPressure;
        return pressure ? {width:Math.max(min?.width ?? 0,pressure.width),
            height:Math.max(min?.height ?? 0,pressure.height)} : min;
    }

    _clearStaleLayoutPressure(rec) {
        const existing = rec.layoutPressure;
        if (!existing)
            return false;
        const {win} = rec;
        if (win.minimized || isHandsOff(win) || win.get_workspace() !== existing.workspace ||
            win.get_monitor() !== existing.monitor) {
            rec.layoutPressure = null;
            return true;
        }
        const frame = win.get_frame_rect();
        const hint = hintedFrameMinimum(win);
        const stale = axis => existing[axis] > 0 &&
            (frame[axis] + RESIZE_TOLERANCE < existing[axis] ||
                (hint?.[axis] ?? 0) !== existing.hints[axis]);
        const width = stale('width'), height = stale('height');
        if (width || height) {
            if (width) existing.width = 0;
            if (height) existing.height = 0;
            if (!existing.width && !existing.height)
                rec.layoutPressure = null;
        }
        return width || height;
    }

    _transferTabSlot(a, b) {
        const heldWorkspace = this._manualDockWorkspaces.get(a.win);
        if (heldWorkspace && !this._manualDockWorkspaces.has(b.win)) {
            this._manualDockWorkspaces.delete(a.win);
            this._manualDockWorkspaces.set(b.win, heldWorkspace);
        }
        [a.seq, b.seq] = [b.seq, a.seq];
        [a.manual, b.manual] = [b.manual, a.manual];
        [a.manualSig, b.manualSig] = [b.manualSig, a.manualSig];
        // Keep a manually resized grid valid when its representative changes.
        const old = a.lastTarget;
        a.resizeAttempt = b.resizeAttempt = null;
        a.seen = b.seen = null;
        if (old)
            b.lastTarget = old;
        for (const rec of this._records.values()) {
            if (rec === a || !rec.manualSig)
                continue;
            const prefix = rec.manualSig.match(/^(?:master|scroll):/)?.[0] ?? '';
            const signature = rec.manualSig.slice(prefix.length).split('|');
            const before = signature.indexOf(String(a.id));
            if (before >= 0 && !signature.includes(String(b.id))) {
                signature[before] = String(b.id);
                rec.manualSig = prefix + signature.sort().join('|');
            }
        }
        // The new front window should go straight into its tab slot.
        b.noAnim = true;
    }

    _focusedTabRecord(anchorId = null) {
        if (!this._enabled || this._host.sleepPaused?.() || !this._settings.tilingEnabled || this._settings.windowTabsEnabled === false ||
            this._grab || this._divider || this._host.grabActive?.() || this._host.overviewVisible?.())
            return null;
        const focused = this._host.display.focus_window;
        const rec = anchorId === null ? (focused ? this._records.get(focused.get_id()) : null)
            : this._records.get(anchorId);
        const win = rec?.win;
        if (!this._tabEligible(rec) || win.minimized || this._overlaid(rec) ||
            this._workspaceOf(rec) !== this._activeWorkspaceIndex() || !rec.lastTarget)
            return null;
        return rec;
    }

    tabActions() {
        const rec = this._focusedTabRecord();
        if (!rec)
            return null;
        const group = this._tabs.groupOf(rec);
        const name = r => r.win.get_title?.() || r.win.get_wm_class() || 'Janela';
        return {
            active: group?.active.id ?? rec.id,
            activeTitle: name(rec),
            tabs: (group?.members ?? []).map(r => ({id: r.id, title: name(r)})),
            candidates: [...this._records.values()].filter(other =>
                other.lastTarget && this._tabs.mayAdd(rec, other)).map(r => ({id: r.id, title: name(r)})),
        };
    }

    focusedTabGroup() {
        const rec = this._focusedTabRecord();
        const group = this._tabs.groupOf(rec);
        if (!group || group.active !== rec || group.members.length < 2)
            return null;
        return {win: rec.win, position: group.members.indexOf(rec) + 1, count: group.members.length};
    }

    canCycleTabs() {
        return Boolean(this.focusedTabGroup());
    }

    tabPreview(id) {
        return this._focusedTabRecord(id)?.win.get_compositor_private?.() ?? null;
    }

    tabAction(action, id, anchorId = null) {
        const rec = this._focusedTabRecord(anchorId);
        if (!rec)
            return false;
        try {
            const target = this._records.get(id);
            const changed = action === 'add' && target?.lastTarget ? this._tabs.add(rec, target)
                : action === 'select' ? this._tabs.select(rec, target)
                : action === 'next' || action === 'prev' ? this._tabs.cycle(rec, action === 'prev' ? -1 : 1)
                : action === 'dissolve' ? this._tabs.dissolve(rec)
                : false;
            if (changed)
                this.layoutNow();
            return changed;
        } catch (error) {
            this._host.logError(error);
            return false;
        }
    }

    // ---- Interface para a UI (topbar, Quick Settings) --------------------

    /** Há proporções ajustadas à mão no workspace activo? */
    hasManualChanges() {
        const active = this._activeWorkspaceIndex();
        const config = this._settings.snapshot();
        for (const rec of this._records.values()) {
            try {
                if (rec.manual && this._workspaceOf(rec) === active && this._inTiling(rec, config))
                    return true;
            } catch (e) {
                this._host.logError(e);
            }
        }
        return false;
    }

    /** Há alguma janela em fullscreen (visível) no workspace activo? */
    hasFullscreen() {
        try {
            if (this._host.inFullscreen?.())
                return true; // o próprio Shell sabe se algum monitor está em fullscreen
        } catch (e) {
            this._host.logError(e);
        }
        const active = this._activeWorkspaceIndex();
        for (const rec of this._records.values()) {
            try {
                if (!rec.win.minimized && rec.win.is_fullscreen() && this._workspaceOf(rec) === active)
                    return true;
            } catch (e) {
                this._host.logError(e);
            }
        }
        return false;
    }

    /** Janelas trazidas para cima de um fullscreen/maximizada no workspace activo. */
    broughtRecords() {
        const active = this._activeWorkspaceIndex();
        const out = [];
        for (const rec of this._records.values()) {
            try {
                if (rec.overlayShown && !rec.win.minimized && this._workspaceOf(rec) === active && this._overlaid(rec))
                    out.push(rec);
            } catch (e) {
                this._host.logError(e);
            }
        }
        return out;
    }

    /**
     * Manda as janelas trazidas de volta para o seu lugar de tiling (por trás do fullscreen):
     * a animação de aparecer ao contrário — vão do sítio onde estão até ao slot a desvanecer.
     */
    sendBrought() {
        const brought = this.broughtRecords();
        if (brought.length === 0)
            return;
        const workspace = this._host.workspaceManager.get_active_workspace();
        const timestamp = this._host.eventTime?.();
        const sending = [];
        let ms = 0;
        // Put every member in the handoff state before geometry can emit focus signals.
        for (const rec of brought) {
            rec.sendingBack = true;
            rec.overlayShown = false;
            rec.broughtFrame = null;
        }
        for (const rec of brought) {
            sending.push(rec);
            try {
                const win = rec.win;
                const planned = rec.overlaySlot ?? rec.lastTarget;
                const slot = planned ? {...planned} : null;
                if (rec.preHidden && !rec.appearing)
                    this._host.setOpacity?.(win, 255);
                rec.preHidden = false;
                if (!slot)
                    continue;
                const current = win.get_frame_rect();
                this._animator.cancel(win);
                win.move_resize_frame(false, slot.x, slot.y, slot.width, slot.height);
                ms = Math.max(ms, this._animator.disappear(rec, current, slot, 1.5));
            } catch (e) {
                this._host.logError(e);
            }
        }
        this._host.log(`janelas trazidas enviadas de volta ao slot (${brought.length})`);
        // O fullscreen volta à frente mesmo antes do fim, quando as janelas já estão transparentes.
        const finish = () => {
            try {
                const live = sending.filter(rec => this._records.get(rec.id) === rec);
                for (const rec of live) {
                    rec.sendingBack = false;
                    rec.sendBackUntil = this._now() + SEND_BACK_FOCUS_MS;
                }
                const focused = this._host.display?.focus_window;
                const active = this._host.workspaceManager.get_active_workspace() === workspace;
                const focusRec = live.find(rec => rec.win === focused) ?? (!focused ? live[0] : null);
                let cover = null;
                if (this._enabled && this._settings.tilingEnabled && active &&
                    focusRec?.win.get_workspace() === workspace) {
                    const monitor = focusRec.win.get_monitor();
                    const candidates = [...this._records.values()].map(rec => rec.win).filter(win =>
                        win.get_workspace() === workspace && win.get_monitor() === monitor &&
                        !win.minimized && isOverlay(win));
                    cover = (this._host.display?.sort_windows_by_stacking?.(candidates) ?? candidates).at(-1);
                }
                this._syncAbove();
                if (this._enabled && this._settings.tilingEnabled && active) {
                    for (const rec of live) {
                        const win = rec.win;
                        if (win.get_workspace() === workspace && this._overlaid(rec))
                            win.lower?.();
                    }
                    if (cover)
                        this._host.activate(cover, timestamp);
                }
            } catch (e) {
                this._host.logError(e);
            }
            this._notifyState();
        };
        if (ms > 0) {
            const id = this._host.addTimeout(Math.round(ms * 0.9), () => {
                this._sendBackTimers.delete(id);
                finish();
            });
            this._sendBackTimers.add(id);
        } else {
            finish();
        }
        this._notifyState();
    }

    /** Repõe a organização automática original do workspace activo. */
    restoreLayout() {
        if (this._grab || this._divider)
            return;
        const active = this._activeWorkspaceIndex();
        const restored = new Set();
        for (const rec of this._records.values()) {
            try {
                if (this._workspaceOf(rec) === active) {
                    rec.manual = null;
                    rec.manualSig = null;
                    if (!isHandsOff(rec.win) && !rec.win.minimized) {
                        rec.returnInsets = this._host.captureWindowInsets?.(rec.win);
                        restored.add(rec);
                    }
                }
            } catch (e) {
                this._host.logError(e);
            }
        }
        this._restoringLayout = restored;
        try {
            this.layoutNow();
        } finally {
            this._restoringLayout = null;
            for (const rec of restored)
                delete rec.returnInsets;
        }
        this._notifyState();
    }

    /** @returns {Function} Função que remove o listener. */
    onStateChanged(callback) {
        this._listeners.add(callback);
        return () => this._listeners.delete(callback);
    }

    // ---- Acções do utilizador -------------------------------------------

    toggleFloat() {
        const win = this._host.display.focus_window;
        if (!win)
            return;
        const rec = this._records.get(win.get_id()) ?? this._register(win);
        if (!rec || win.get_transient_for() || win.is_attached_dialog() || isFileChooser(win))
            return;

        const floating = this._floating.toggle(rec, this._settings.snapshot());
        if (this._settings.tilingEnabled) {
            if (floating)
                this._releaseOne(rec);
            else
                this._routeOverflow(rec);
        }
        this.layoutNow();
        this._scheduleLateLayouts();
    }

    /**
     * Auto-reparação (chamada de poucos em poucos segundos pela extensão): se alguma janela
     * em tiling não está onde o layout a pôs (a app mexeu-se sozinha, ex. Firefox no
     * arranque), ou de vez em quando mesmo sem desvio (janela fantasma que ocupa um
     * slot), volta a calcular o layout. Nunca mexe durante arrastos nem em fullscreen.
     */
    heal() {
        try {
            if (this._host.sleepPaused?.() || this._host.startupBusy?.())
                return; // a convergência por sinais continua; não acrescentar outra ronda pesada
            this._revealStuck();
            this._onDockChanged(); // rede de segurança: o dash pode mudar sem a Dash to Dock avisar
            if (!this._enabled || this._grab || this._divider || this._inLayout || !this._settings.tilingEnabled)
                return;
            this._healTicks = (this._healTicks ?? 0) + 1;
            const config = this._settings.snapshot();
            let drift = false;
            const overlays = this._overlayIndex();
            for (const rec of this._records.values()) {
                if (!rec.lastTarget || rec.win.minimized || isHandsOff(rec.win) || !this._laidOut(rec, config, overlays))
                    continue;
                const actual = rec.win.get_frame_rect();
                const t = rec.lastTarget;
                const bigger = actual.width > t.width + RESIZE_TOLERANCE || actual.height > t.height + RESIZE_TOLERANCE;
                if (!bigger && !sameRect(actual, t, 3)) {
                    drift = true;
                    break;
                }
            }
            if (drift || this._healTicks % 10 === 0) {
                if (drift)
                    this._host.log('auto-reparação: janela fora do sítio, a recalcular');
                this.layoutNow();
            }
        } catch (e) {
            this._host.logError(e);
        }
    }

    /** Janela focada e o seu grupo (só janelas realmente em tiling). */
    _focusedGroup() {
        const win = this._host.display.focus_window;
        const rec = win ? this._records.get(win.get_id()) : null;
        if (!rec || !this._settings.tilingEnabled)
            return {};
        const group = this._groupOf(rec, this._settings.snapshot());
        return group ? {rec, group} : {};
    }

    /** Troca a janela focada com a vizinha na direcção indicada (atalho de teclado). */
    swapDirection(dir) {
        try {
            const {rec, group} = this._focusedGroup();
            if (!rec || isHandsOff(rec.win))
                return;
            const mid = r => ({x: r.x + r.width / 2, y: r.y + r.height / 2});
            const from = rec.win.get_frame_rect();
            const c = mid(from);
            const horizontal = dir === 'left' || dir === 'right';
            const sign = dir === 'left' || dir === 'up' ? -1 : 1;
            let best = null;
            for (const other of group.records) {
                if (other === rec || isHandsOff(other.win))
                    continue;
                const f = other.win.get_frame_rect();
                const m = mid(f);
                const along = (horizontal ? m.x - c.x : m.y - c.y) * sign;
                if (along <= 0)
                    continue;
                const across = Math.abs(horizontal ? m.y - c.y : m.x - c.x);
                const overlaps = horizontal
                    ? f.y < from.y + from.height && from.y < f.y + f.height
                    : f.x < from.x + from.width && from.x < f.x + f.width;
                const score = (overlaps ? 0 : 1e6) + along + across * 2;
                if (!best || score < best.score)
                    best = {other, score};
            }
            if (!best)
                return;
            [rec.seq, best.other.seq] = [best.other.seq, rec.seq];
            [rec.manual, best.other.manual] = [best.other.manual, rec.manual];
            this._host.log(`troca por atalho (${dir}): ${rec.id} <-> ${best.other.id}`);
            this.layoutNow();
        } catch (e) {
            this._host.logError(e);
        }
    }

    /** Passa o foco para a janela seguinte do tiling (volta ao início no fim). */
    focusNext() {
        try {
            const {rec, group} = this._focusedGroup();
            const list = group ? group.records.filter(r => !r.win.minimized) : [];
            if (!rec || list.length < 2)
                return;
            const next = list[(list.indexOf(rec) + 1) % list.length];
            this._host.activate?.(next.win);
        } catch (e) {
            this._host.logError(e);
        }
    }

    /** One hidden tab on this workspace should switch within its own tile,
     * not perform a normal Dock unminimize from the icon. */
    selectTabFromDock(app, workspace) {
        if (!this._enabled || this._host.sleepPaused?.() || !this._settings.tilingEnabled || this._settings.windowTabsEnabled === false ||
            this._grab || this._divider || this._host.grabActive?.() || this._host.overviewVisible?.())
            return false;
        try {
            if (!sameDockWorkspace(workspace, this._host.workspaceManager.get_active_workspace()))
                return false;
            let selected = null;
            for (const win of new Set(app.get_windows())) {
                if (!isManageable(win, this._host.windowTypeNormal) || win.get_transient_for() ||
                    win.is_attached_dialog() || isFileChooser(win))
                    continue;
                const local = sameDockWorkspace(win.get_workspace(), workspace);
                if (!local && !win.is_on_all_workspaces?.())
                    continue;
                if (!win.minimized && this._isDisplayed(win))
                    return false; // the app already has a visible local window
                const rec = this._records.get(win.get_id());
                if (!local || !win.minimized || !rec?.tabHidden)
                    continue;
                const group = this._tabs.groupOf(rec);
                if (!group?.active || group.active === rec ||
                    (!this._tabs.isMinimized(rec) && !this._focusedTabRecord(group.active.id)))
                    continue;
                if (selected)
                    return false; // ambiguous: let the dock show its usual choices
                selected = {rec, front:group.active};
            }
            if (!selected)
                return false;
            if (this._tabs.isMinimized(selected.rec)) {
                if (!this._tabs.restoreMinimized(selected.rec))
                    return false;
                this.layoutNow();
                return true;
            }
            return this.tabAction('select', selected.rec.id, selected.front.id);
        } catch (error) {
            this._host.logError(error);
            return false;
        }
    }

    /** Shift+clique na dock: a mudança do utilizador tem prioridade sobre o limite automático. */
    moveFromDock(win, workspace, origin = null) {
        if (!this._enabled || !sameDockWorkspace(workspace, this._host.workspaceManager.get_active_workspace()))
            return false;
        const previousWorkspace = win.get_workspace();
        if (!previousWorkspace || sameDockWorkspace(previousWorkspace, workspace) ||
            win.is_fullscreen() || win.is_on_all_workspaces())
            return false;
        const rec = this._records.get(win.get_id()) ?? this._register(win, {existing: true});
        if (!rec)
            return false;
        const previousDockWorkspace = this._manualDockWorkspaces.get(win);
        this._manualDockWorkspaces.set(win, workspace);
        this._beginDockArrival(rec, workspace, origin);
        try {
            // Usa o objecto, não o número: os workspaces dinâmicos podem renumerar.
            win.change_workspace(workspace);
            if (sameDockWorkspace(win.get_workspace(), workspace)) {
                this.scheduleLayout();
                const arrival = this._dockArrivals.get(rec);
                if (arrival)
                    this._scheduleDockArrival(rec, arrival);
                return true;
            }
        } catch (e) {
            this._host.logError(e);
        }
        this._clearDockArrival(rec);
        if (previousDockWorkspace && sameDockWorkspace(previousDockWorkspace, win.get_workspace()))
            this._manualDockWorkspaces.set(win, previousDockWorkspace);
        else
            this._manualDockWorkspaces.delete(win);
        return false;
    }

    _beginDockArrival(rec, workspace, origin) {
        this._clearDockArrival(rec);
        try {
            const {win} = rec;
            // A minimized client already plays the native/Genie restore animation.
            if (win.minimized || isHandsOff(win) || !rec.opened || rec.openAwait ||
                rec.openHidden || rec.routeRelease || !this._settings.animationsEnabled ||
                !this._host.animationsAllowed?.() || !this._host.canStageDockArrival?.(win))
                return;
            this._animator.cancel(win);
            const release = this._host.holdHidden?.(win);
            if (!release)
                return;
            const arrival = {workspace, origin, release, timer: 0, until: this._now() + DOCK_ARRIVAL_MS,
                laidOut: false, attempts: 0};
            this._dockArrivals.set(rec, arrival);
        } catch (e) {
            this._clearDockArrival(rec);
            this._host.logError(e);
        }
    }

    _scheduleDockArrival(rec, arrival) {
        arrival.timer = this._host.addTimeout(DOCK_ARRIVAL_CHECK_MS, () => {
            arrival.timer = 0;
            if (this._dockArrivals.get(rec) !== arrival)
                return;
            try {
                const {win} = rec;
                if (!this._enabled || win.minimized || isHandsOff(win) ||
                    !this._settings.animationsEnabled || !this._host.animationsAllowed?.() ||
                    !this._host.canStageDockArrival?.(win) ||
                    !sameDockWorkspace(win.get_workspace(), arrival.workspace) ||
                    !sameDockWorkspace(this._host.workspaceManager.get_active_workspace(), arrival.workspace))
                    return this._clearDockArrival(rec);
                // A real layout pass gets first refusal. If the window actor
                // still has the old size/position, leave it almost transparent.
                const tiled = this._settings.tilingEnabled &&
                    this._laidOut(rec, this._settings.snapshot());
                const frame = win.get_frame_rect();
                const target = tiled ? rec.lastTarget : frame;
                if (arrival.laidOut && target && frame.width > 0 && frame.height > 0 &&
                    this._host.dockArrivalReady?.(win, target) &&
                    (!tiled || !this._openSlotOccupied(rec, false))) {
                    const area = this._monitors.workAreaOf(win);
                    const from = dockArrivalOrigin(frame, area, arrival.origin);
                    this._clearDockArrival(rec, false);
                    if (!this._animator.appear(rec, frame, 1, from))
                        this._host.setOpacity?.(win, 255);
                    else
                        rec.skipAnimationUntil = this._now() + Math.max(220, this._settings.animationDuration ?? 270);
                    return;
                }
                if (++arrival.attempts >= 10 || this._now() >= arrival.until)
                    return this._clearDockArrival(rec);
                this._scheduleDockArrival(rec, arrival);
            } catch (e) {
                this._clearDockArrival(rec);
                // Even an error after relinquishing the pre-arrival hold is safe.
                this._host.setOpacity?.(rec.win, 255);
                this._host.logError(e);
            }
        });
    }

    _clearDockArrival(rec, reveal = true) {
        const arrival = this._dockArrivals.get(rec);
        if (!arrival)
            return;
        this._dockArrivals.delete(rec);
        for (const clean of [
            () => arrival.timer && this._host.removeTimeout(arrival.timer),
            () => arrival.release(),
            () => reveal && this._host.setOpacity?.(rec.win, 255),
        ]) {
            try {
                clean();
            } catch (e) {
                this._host.logError(e); // the actor may have been destroyed
            }
        }
    }

    _heldInDockWorkspace(rec) {
        const workspace = this._manualDockWorkspaces.get(rec.win);
        if (!workspace)
            return false;
        if (sameDockWorkspace(workspace, rec.win.get_workspace()))
            return true;
        this._manualDockWorkspaces.delete(rec.win);
        return false;
    }

    /** Fixa/desafixa a janela focada em todos os workspaces (fica flutuante enquanto fixa). */
    togglePin() {
        try {
            const win = this._host.display.focus_window;
            const rec = win ? this._records.get(win.get_id()) : null;
            if (!rec)
                return;
            if (win.is_on_all_workspaces())
                win.unstick();
            else
                win.stick();
            rec.autoReason = undefined; // reavalia: fixa = flutuante
            this.layoutNow();
        } catch (e) {
            this._host.logError(e);
        }
    }

    toggleTiling() {
        this._settings.tilingEnabled = !this._settings.tilingEnabled;
    }

    _onSettingChanged(key) {
        // These are handled by their own components. In particular,
        // changing monitor units or border colors shouldn't move windows.
        if (key.startsWith('system-monitor-') || key.startsWith('focus-border-') ||
            key.startsWith('workspace-numbers') || key.startsWith('launcher-'))
            return;
        this._host.log(`definição alterada: ${key}`);
        if (this._divider)
            this._host.dividerInterrupted?.();
        if (key === 'float-wm-classes' || key === 'tile-video-players') {
            for (const rec of this._records.values())
                rec.autoReason = undefined; // reavalia as regras automáticas com a nova definição
        }
        if (key === 'tiling-enabled') {
            this._cancelLayoutRecovery();
            this._pendingLearn = null;
            if (this._settings.tilingEnabled) {
                // Older release retries must not overwrite newly tiled geometry.
                if (this._releaseVerifySource) {
                    this._host.removeTimeout(this._releaseVerifySource);
                    this._releaseVerifySource = 0;
                }
                for (const rec of this._records.values()) {
                    rec.releaseTarget = null;
                    rec.resizeAttempt = null;
                    rec.seen = null;
                    rec.layoutPressure = null;
                }
                this._scheduleLayoutRecovery();
            } else {
                for (const rec of this._records.values()) {
                    rec.overlayShown = false;
                    rec.broughtFrame = null;
                    rec.holdAbove = false;
                }
            }
            this.layoutNow();
        } else if (key === 'window-tabs-enabled') {
            this.layoutNow();
        } else {
            if (key.startsWith('dock-reserve')) {
                this._lastReserve = -1;
                this.layoutNow();
                // A dock anima ao mudar: mede outra vez já assentada.
                this._host.addTimeout(600, () => this._enabled && this._onDockChanged());
            } else {
                this.scheduleLayout();
            }
        }
        this._notifyState();
    }

    // ---- Registo de janelas ---------------------------------------------

    _onMap(actor) {
        const win = actor?.meta_window;
        if (!win)
            return;
        if (isLaunchHelper(win)) {
            this._unregister(win.get_id());
            return;
        }
        const rec = this._register(win);
        if (!rec) {
            this._host.log(`janela ${win.get_id()} (${win.get_wm_class()}): ignorada (tipo ${win.get_window_type()})`);
            return;
        }

        if (this._host.sleepPaused?.()) {
            rec.opened = true;
            return;
        }
        const isNew = !rec.opened;
        this._applyOpenPolicy(rec);
        if (isNew) {
            // Mesmo que o Mutter mantenha a janela maximizada, a barra deve voltar
            // a avaliá-la agora que já passou pela política de abertura.
            this._host.refreshFloatingPanel?.();
            rec.justOpened = true; // o Shell já anima a abertura; só a substituímos pela nossa (animateOpen)
            this._fullscreenLaunch.watch(win, actor, () => {
                if (!this._enabled || this._records.get(rec.id) !== rec)
                    return;
                if (!rec.waitingLaunch) {
                    this.scheduleLayout();
                    return;
                }
                rec.waitingLaunch = false;
                this._releaseLaunchHold(rec);
                rec.justOpened = true;
                this._finishMap(rec, true);
            });
            if (this._fullscreenLaunch.pending(win)) {
                rec.waitingLaunch = true;
                // Só a janela nova fica protegida durante o breve salto. Não
                // lhe calcular um slot nem a trazer à frente no workspace antigo.
                try {
                    rec.routeRelease = this._host.holdHidden?.(win) ?? null;
                } catch (e) {
                    this._host.logError(e);
                }
                return;
            }
        }
        this._finishMap(rec, isNew);
    }

    _releaseLaunchHold(rec) {
        const release = rec.routeRelease;
        rec.routeRelease = null;
        const preHidden = rec.preHidden;
        rec.preHidden = false;
        if (!release && !preHidden)
            return;
        try {
            release?.();
        } catch (e) {
            this._host.logError(e);
        } finally {
            try {
                this._host.setOpacity?.(rec.win, 255);
            } catch (e) {
                this._host.logError(e);
            }
        }
    }

    _finishMap(rec, isNew) {
        const {win} = rec;
        if (isNew) {
            if (!win.is_fullscreen() && !this._fullscreenLaunch.pending(win) && !this._isGameWindow(win))
                this._routeOverflow(rec);
            // Esconde JÁ, antes de qualquer layout: a janela nunca se vê no tamanho flutuante.
            rec.openHidden = this._openFadeWanted(win);
            if (rec.openHidden) {
                this._host.cancelShellEffects?.(win);
                this._host.setOpacity(win, HIDDEN_OPACITY);
            }
        }
        this.layoutNow();
        if (isNew && rec.overlaySlot && this._host.display?.focus_window === win)
            this._onFocusChanged(win); // the earlier focus signal may precede map or the slot plan
        if (isNew && !rec.overlayShown)
            this._animateOpen(rec);
    }

    /**
     * Abertura mais suave que a do Shell (150 ms): só desvanece (sem mexer nem crescer), já no lugar.
     * Primeiro tira as transições do próprio Shell, para não se cortarem umas às outras.
     */
    _openFadeWanted(win) {
        if (isLaunchHelper(win) || this._isGameWindow(win))
            return false;
        if (this._dockAutoUnmaximizePending(win))
            return true;
        return Boolean(!win.minimized && !isHandsOff(win) && !win.get_transient_for() && !isFileChooser(win) &&
            (this._host.wantsDockOpen?.(win) || (!this._host.startupBusy?.() && this._settings.hideUntilSized)));
    }

    /** Faixa inferior livre para a dock: a medida da Dash to Dock, ou o valor manual. */
    _dockReserve() {
        if (this._host.hasUnifiedTaskbar?.()) {
            this._lastReserve = 0;
            return 0;
        }
        let reserve = 0;
        if (this._settings.dockReserveEnabled) {
            const measured = this._settings.dockReserveAuto ? (this._host.dockHeight?.() ?? 0) : 0;
            reserve = measured > 0 ? measured + this._settings.dockReserveMargin : this._settings.dockReserve;
            if (measured > 0 && measured !== this._lastDockHeight) {
                this._lastDockHeight = measured;
                this._host.log(`dock detectada: ${measured}px reservados`);
            }
        }
        if (this._settings.debugLog && this._settings.dockReserveEnabled && this._settings.dockReserveAuto &&
            !(reserve > 0 && this._lastDockHeight > 0)) {
            const info = this._host.dockDiagnostic?.();
            if (info)
                this._logChanged('dock-diag', `dock: não medida (${info}); a usar o valor manual`);
        }
        this._lastReserve = reserve;
        return reserve;
    }

    /** A dock mudou de tamanho/posição: refaz o layout (sem esperar por uma janela mexer). */
    _onDockChanged() {
        if (!this._enabled || this._host.sleepPaused?.() || !this._settings.dockReserveEnabled)
            return;
        if (this._dockTimer)
            this._host.removeTimeout(this._dockTimer);
        // Pequena espera: a dock faz animações ao mudar e emite vários sinais seguidos.
        this._dockTimer = this._host.addTimeout(120, () => {
            this._dockTimer = 0;
            if (!this._enabled)
                return;
            const before = this._lastReserve;
            if (this._dockReserve() !== before)
                this.layoutNow();
        });
    }

    /** Nunca deixa uma janela invisível: opacidade 0 sem espera/animação nossa, passado o tempo de abertura. */
    _revealStuck() {
        if (!this._enabled)
            return;
        for (const rec of this._records.values()) {
            try {
                if (rec.openAwait || this._dockArrivals.has(rec) || rec.win.minimized || !rec.mappedAt || this._now() - rec.mappedAt < OPEN_AWAIT_MS + 1500)
                    continue;
                if (this._host.revealStuck?.(rec.win))
                    this._host.log(`janela ${rec.id} (${rec.win.get_wm_class()}): estava invisível, reposta`);
            } catch (e) {
                this._host.logError(e);
            }
        }
    }

    /** Regista só quando o texto muda (os layouts repetem-se e enchiam o journal). */
    _logChanged(key, text) {
        this._lastLogs ??= new Map();
        if (this._lastLogs.get(key) === text)
            return;
        this._lastLogs.set(key, text);
        this._host.log(text);
    }

    _awaitOpenSlot(rec, occupied, dock = false) {
        if (rec.openAwait)
            return;
        rec.openAwait = true;
        rec.openAwaitDock = dock;
        rec.openCapacityRetry = false;
        rec.openDeadline = this._now() + (occupied ? OPEN_OCCUPIED_MS : OPEN_AWAIT_MS);
        rec.openRelease = this._host.holdHidden?.(rec.win) ?? null;
        this._queueOpenCheck(rec);
    }

    _queueOpenCheck(rec) {
        rec.openTimer = this._host.addTimeout(OPEN_CHECK_MS, () => {
            rec.openTimer = 0;
            try {
                this._checkOpenSlot(rec);
            } catch (e) {
                this._endOpenAwait(rec, true);
                this._host.logError(e);
            }
            if (rec.openAwait)
                this._queueOpenCheck(rec);
        });
    }

    _endOpenAwait(rec, timedOut) {
        if (!rec.openAwait)
            return;
        rec.openAwait = false;
        rec.openAwaitDock = false;
        if (rec.openTimer) {
            this._host.removeTimeout(rec.openTimer);
            rec.openTimer = 0;
        }
        try {
            rec.openRelease?.();
        } catch (e) {
            this._host.logError(e);
        }
        rec.openRelease = null;
        if (timedOut) {
            rec.openHidden = false;
            rec.openVisualConsumed = true;
            this._host.setOpacity(rec.win, 255); // nunca fica invisível
        } else {
            this._animateOpen(rec);
        }
    }

    /** Depois de um layout: janelas que esperavam pelo seu lugar já o têm? */
    _openAwaiting() {
        for (const rec of this._records.values()) {
            if (!rec.openAwait)
                continue;
            try {
                this._checkOpenSlot(rec);
            } catch (e) {
                this._endOpenAwait(rec, true);
                this._host.logError(e);
            }
        }
    }

    _checkOpenSlot(rec) {
        const win = rec.win;
        const target = rec.overlayShown ? rec.broughtFrame : rec.lastTarget;
        if (!this._enabled || (!this._settings.tilingEnabled && !rec.openAwaitDock) || !this._openFadeWanted(win) ||
            win.minimized) {
            this._endOpenAwait(rec, true);
        } else if (this._now() >= rec.openDeadline) {
            if (!rec.openCapacityRetry && !rec.overlayShown && rec.lastTarget &&
                this._settings.tilingEnabled && !this._grab && !this._divider &&
                this._openSlotOccupied(rec, false) && this._stabilizeOpeningCapacity(rec)) {
                rec.openCapacityRetry = true;
                rec.openDeadline = this._now() + OPEN_CAPACITY_GRACE_MS;
                this.scheduleLayout();
            } else {
                // A real remaining collision is not a valid shared tile.
                // Keep the new app accessible normally instead of pretending
                // the undersized rectangle has become safe on the timer.
                if (rec.openCapacityRetry && this._openSlotOccupied(rec, false) && !this._tabs.groupOf(rec)) {
                    this._deferTileCapacity(rec);
                    this.scheduleLayout();
                }
                this._endOpenAwait(rec, true);
            }
        } else if ((isHandsOff(win) && this._dockAutoUnmaximizePending(win)) ||
            this._host.dockOpenBusy?.(win,target)) {
            return;
        } else if (isHandsOff(win)) {
            this._endOpenAwait(rec, true);
        } else if ((rec.lastTarget && !this._openSlotOccupied(rec)) || (rec.openAwaitDock &&
            (rec.overlayShown || !this._settings.tilingEnabled || !this._inTiling(rec,this._settings.snapshot())))) {
            this._endOpenAwait(rec, false);
        }
    }

    _openSlotOccupied(rec, includeVisual = true) {
        const target = rec.lastTarget;
        if (!target)
            return false;
        const win = rec.win;
        const ws = this._workspaceOf(rec);
        const monitor = win.get_monitor();
        const overlaps = (r, tile = target) => r &&
            Math.min(r.x + r.width, tile.x + tile.width) - Math.max(r.x, tile.x) > RESIZE_TOLERANCE &&
            Math.min(r.y + r.height, tile.y + tile.height) - Math.max(r.y, tile.y) > RESIZE_TOLERANCE;
        const live = win.get_frame_rect();
        const grown = sameRect(live, target, RESIZE_TOLERANCE) ? null :
            {...target, width:Math.max(target.width, live.width), height:Math.max(target.height, live.height)};
        for (const other of this._records.values()) {
            const neighbour = other.win;
            if (other === rec || other.openAwait || !other.lastTarget || neighbour.minimized || isHandsOff(neighbour) ||
                neighbour.get_monitor() !== monitor || this._workspaceOf(other) !== ws ||
                !this._isDisplayed(neighbour) || overlaps(other.lastTarget))
                continue;
            if (overlaps(neighbour.get_frame_rect()) || (includeVisual && overlaps(this._host.visualFrame?.(neighbour))) ||
                overlaps(grown, other.lastTarget))
                return true;
        }
        return false;
    }

    _animateOpen(rec) {
        if (rec.openVisualConsumed)
            return;
        const hidden = rec.openHidden;
        rec.openHidden = false;
        try {
            const win = rec.win;
            if (!hidden && !this._openFadeWanted(win))
                return;
            if (rec.overlaySlot && !rec.overlayShown) {
                // The slot is only a plan: the real window opens above the maximized one.
                if (hidden)
                    this._host.setOpacity(win, 255);
                return;
            }
            const target = rec.overlayShown ? rec.broughtFrame : rec.lastTarget;
            if ((isHandsOff(win) && this._dockAutoUnmaximizePending(win)) || this._host.dockOpenBusy?.(win,target)) {
                rec.openHidden = true;
                this._awaitOpenSlot(rec, false, true);
                return;
            }
            const occupied = hidden && !rec.overlayShown && this._openSlotOccupied(rec);
            if (occupied || (!target && hidden && this._inTiling(rec, this._settings.snapshot()))) {
                // Don't paint the new window over a neighbour that still owns
                // those pixels, even if the planned rectangles don't overlap.
                rec.openHidden = true;
                this._awaitOpenSlot(rec, occupied);
                return;
            }
            const to = target ? {...target} : win.get_frame_rect();
            if (!hidden) {
                this._host.cancelShellEffects?.(win);
                this._host.setOpacity(win, HIDDEN_OPACITY);
            }
            rec.openVisualConsumed = true;
            if (this._host.openFromDock?.(win)) {
                this._host.log(`abertura pela dock (${win.get_wm_class()})`);
                return;
            }
            const fade = this._settings.animateOpen && this._settings.animationsEnabled && this._host.animationsAllowed();
            if (!this._animator.appear(rec, to, 1.2, null, true, true, !fade))
                this._host.setOpacity(win, 255);
            else
                this._host.log(`animação de abertura (${win.get_wm_class()})`);
        } catch (e) {
            this._host.logError(e);
            this._host.setOpacity(rec.win, 255); // nunca fica invisível
        }
    }

    /**
     * ÚNICA excepção à regra "a extensão nunca altera a maximização": uma janela
     * nova que abre maximizada (o app lembrou-se de que a fechaste maximizada) é
     * desmaximizada para entrar em tiling. Só acontece durante a fase de abertura
     * (OPEN_GRACE_MS desde o `map`), porque muitas apps (Firefox, Telegram, Discord)
     * só repõem o estado maximizado alguns instantes DEPOIS de a janela aparecer.
     * Fora dessa fase, maximizar é decisão do utilizador e é sempre respeitada.
     * Fullscreen nunca é alterado (jogos, vídeo).
     */
    /** Uma linha por janela nova (meio segundo depois, quando o título e o pai já existem): serve para afinar as regras de flutuantes. */
    _logNewWindow(win) {
        const timer = this._host.addTimeout(700, () => {
            this._logTimers.delete(timer);
            try {
                const rec = this._records.get(win.get_id());
                if (!this._enabled || !rec)
                    return;
                const f = win.get_frame_rect();
                this._host.log(`janela nova: classe=${win.get_wm_class()} instancia=${win.get_wm_class_instance()} ` +
                    `app=${win.get_gtk_application_id()} titulo="${win.get_title?.() ?? ''}" pai=${win.get_transient_for() ? 'sim' : 'não'} ` +
                    `tamanho=${f.width}x${f.height} flutuante=${this._floating.isFloating(rec, this._settings.snapshot())}`);
            } catch {
                // a janela já foi destruída
            }
        });
        this._logTimers.add(timer);
    }

    _applyOpenPolicy(rec) {
        if (rec.opened)
            return;
        rec.opened = true;
        rec.mappedAt = this._now();
        rec.openUserTime = rec.win.get_user_time?.() ?? 0;
        this._unmaximizeIfOpening(rec);
    }

    _now() {
        return this._host.now?.() ?? Date.now();
    }

    /** Chamado quando uma janela fica maximizada: decide se é "estado lembrado" da abertura. */
    _onMaximizedWhileOpening(rec) {
        // A late request can be Firefox restoring session state just after
        // map, even during the global layout warm-up. Do not drop that event.
        // Only full maximization is considered here, not Super+Left/Right.
        // Mutter updates user time before delivering a button/key press to the
        // client. Don't undo a maximize requested after that interaction.
        if (rec.lateUnmaxPending || !this._isLateOpeningMaximized(rec))
            return;
        // Fora do handler do sinal: nunca se chama unmaximize() dentro de um tratamento de maximização.
        rec.lateUnmaxPending = this._host.addTimeout(LATE_UNMAX_DELAY_MS, () => {
            rec.lateUnmaxPending = 0;
            if (!this._enabled || this._records.get(rec.id) !== rec)
                return;
            if (this._isLateOpeningMaximized(rec))
                this._unmaximizeIfOpening(rec);
            this._host.refreshFloatingPanel?.();
        });
    }

    /** A barra não deve recolher enquanto esta maximização de abertura vai ser removida. */
    hasPendingOpeningUnmaximize(win) {
        const rec = this._records.get(win.get_id());
        return Boolean(rec?.win === win && (
            (!rec.opened && this._canUnmaximizeOnOpen(rec)) ||
            this._isLateOpeningMaximized(rec)
        ));
    }

    _canUnmaximizeOnOpen(rec) {
        const win = rec.win;
        return this._enabled && this._settings.unmaximizeOnOpen &&
            (rec.openUnmaxCount ?? 0) < MAX_OPEN_UNMAX &&
            !win.get_transient_for() && !isFileChooser(win) && !isLaunchHelper(win) &&
            !this._isGameWindow(win) && !win.is_fullscreen() && !win.minimized &&
            (win.maximized_horizontally || win.maximized_vertically);
    }

    _isOpeningMaximized(rec) {
        if (rec.openInteracted)
            return false;
        if (rec.mappedAt === undefined || this._now() - rec.mappedAt > OPEN_GRACE_MS)
            return false;
        const userTime = rec.win.get_user_time?.() ?? 0;
        if (rec.openUserTime !== undefined && userTime && userTime !== rec.openUserTime) {
            rec.openInteracted = true;
            return false;
        }
        return this._canUnmaximizeOnOpen(rec);
    }

    _isLateOpeningMaximized(rec) {
        return rec.win.maximized_horizontally && rec.win.maximized_vertically &&
            this._isOpeningMaximized(rec);
    }

    _unmaximizeIfOpening(rec) {
        if (!this._isOpeningMaximized(rec))
            return;
        rec.openUnmaxCount = (rec.openUnmaxCount ?? 0) + 1;
        try {
            if (this._host.wantsDockOpen?.(rec.win,true)) {
                rec.dockAutoUnmaxUntil = this._now()+300;
                rec.dockAutoUnmaxClaimed = false;
            }
            rec.win.unmaximize();
            this._host.log(`janela ${rec.id} (${rec.win.get_wm_class()}): abriu maximizada, desmaximizada`);
        } catch (e) {
            this._host.logError(e);
        }
    }

    _dockAutoUnmaximizePending(win) {
        const rec = this._records.get(win.get_id());
        return rec?.win === win && (rec.dockAutoUnmaxUntil ?? 0) > this._now() &&
            this._host.wantsDockOpen?.(win,true);
    }

    claimDockAutoUnmaximize(win) {
        const rec = this._records.get(win.get_id());
        if (!this._dockAutoUnmaximizePending(win) || rec.dockAutoUnmaxClaimed)
            return false;
        rec.dockAutoUnmaxClaimed = true;
        return true;
    }

    _register(win, {existing = false} = {}) {
        if (!this._enabled || !isManageable(win, this._host.windowTypeNormal))
            return this._records.get(win?.get_id?.()) ?? null;

        const id = win.get_id();
        const known = this._records.get(id);
        if (known)
            return known;

        const rec = {
            id,
            win,
            seq: ++this._seq,
            override: null,        // 'float' | 'tile' | null (escolha do utilizador)
            autoReason: undefined, // motivo de flutuação automática (avaliado uma vez)
            manual: null,          // célula ajustada à mão (fracções da área); null = layout automático
            manualSig: null,       // conjunto de janelas para que o ajuste vale
            original: null,        // geometria anterior ao tiling (guardada uma só vez)
            lastTarget: null,      // última geometria pedida pelo tiling
            minSize: null,         // tamanho mínimo revelado pela janela
            minSizeHints: null,    // limites anunciados quando foi observada a recusa
            seen: null,
            resizeAttempt: null,
            decision: null,        // última decisão registada no log
            opened: existing,      // política de abertura já aplicada (ou dispensada)
            routed: existing,      // limite por workspace já aplicado (ou dispensado)
            justOpened: false,
            noAnim: false,
            wasHandsOff: isHandsOff(win),
            wasOverlay: isOverlay(win),
        };
        this._records.set(id, rec);

        for (const name of WINDOW_SIGNALS) {
            this._signals.connect(win, name, () => {
                if (name === 'workspace-changed') {
                    this._heldInDockWorkspace(rec);
                    this._fullscreenLaunch.windowMoved(win);
                }
                const max = name.startsWith('notify::maximized');
                const fullscreen = name === 'notify::fullscreen';
                if (max || fullscreen) {
                    this._trackTilingState(rec);
                    this._clearDockArrival(rec);
                    rec.noAnim = true;
                    rec.skipAnimationUntil = this._now() + 320;
                    if (isHandsOff(win) && this._divider?.records.includes(rec))
                        this._host.dividerInterrupted?.();
                    if (isHandsOff(win) && !rec.openAwait && this._host.canCancelForStateChange?.(win))
                        this._animator.cancel(win);
                    if (fullscreen) {
                        this._quietUntil = Date.now() + QUIET_AFTER_FULLSCREEN_MS;
                        this._fullscreenLaunch.onFullscreen(win);
                    }
                    if (max)
                        this._onMaximizedWhileOpening(rec);
                    if (!isHandsOff(win) && this._settings.fastUnmaximize && !rec.directRestore)
                        this._scheduleRestore(rec);
                }
                this.scheduleLayout();
            }, id);
        }
        // Convergência: a app GNOME/GTK4 aplica o tamanho por defeito do Mutter (~90 %) DEPOIS do
        // nosso pedido. Em vez de esperar pelo relógio, cada size-changed de uma janela nova
        // compara com o alvo e repõe-no (adiado: nunca dentro do sinal do Mutter).
        const refreshDividerGeometry = () => {
            if (this._settings.resizePreview)
                this._host.dividersChanged?.();
        };
        this._signals.connect(win, 'size-changed', () => {
            // The final compositor size may be the first event that observes
            // the window with both maximize flags cleared.
            this._trackTilingState(rec);
            if (this._clearStaleLayoutPressure(rec) || rec.capacityDeferred)
                this.scheduleLayout();
            this._scheduleOccupiedCheck(rec);
            this._scheduleConverge(rec);
            refreshDividerGeometry();
        }, id);
        this._signals.connect(win, 'position-changed', () => {
            this._scheduleOccupiedCheck(rec);
            refreshDividerGeometry();
        }, id);
        this._signals.connect(win, 'notify::minimized', () => this._onMinimizedChanged(rec), id);
        // «Guardar como…»: o pai (transient-for) pode ser definido depois de a janela aparecer.
        this._signals.connect(win, 'notify::transient-for', () => this.scheduleLayout(), id);
        this._signals.connect(win, 'notify::title', () => {
            if (isFileChooser(win) || rec.wasChooser)
                this.scheduleLayout();
        }, id);
        this._signals.connect(win, 'unmanaging', () => this._unregister(id, true), id);
        return rec;
    }

    _trackTilingState(rec) {
        const handsOff = isHandsOff(rec.win);
        const overlay = isOverlay(rec.win);
        const returned = (rec.wasHandsOff && !handsOff) || (rec.wasOverlay && !overlay);
        rec.wasHandsOff = handsOff;
        rec.wasOverlay = overlay;
        if (!returned || !this._enabled || !this._settings.tilingEnabled)
            return;
        rec.seen = null;
        rec.resizeAttempt = null;
        rec.layoutPressure = null;
        // A temporary allows_resize=false during the native transition is
        // not a user choice. Re-read it when the state and geometry settle.
        if (rec.autoReason === 'fixed-size')
            rec.autoReason = undefined;
        this.scheduleLayout();
        this._scheduleLayoutRecovery();
    }

    /** Restore to a known grid slot without first showing the floating frame. */
    restoreTiled(win) {
        const rec = this._records.get(win.get_id());
        if (!this._enabled || !this._settings.tilingEnabled || this._grab || this._divider ||
            this._host.grabActive?.() || !rec || (!rec.lastTarget && !rec.monitorRetile) || rec.openAwait || rec.openHidden ||
            rec.capacityDeferred || rec.capacityBlocked || rec.tabHidden || rec.overlayShown ||
            win.minimized || isHandsOff(win) || this._overlaid(rec) ||
            this._workspaceOf(rec) !== this._activeWorkspaceIndex() ||
            this._monitors.monitorOf(win) < 0 || !this._inTiling(rec, this._settings.snapshot()))
            return false;
        this._stageTiledRestore(rec);
        return true;
    }

    _stageTiledRestore(rec) {
        rec.soloRestoredUntil = this._now() + 350;
        rec.directRestore = true;
        rec.noAnim = true;
        this._scheduleRestore(rec);
    }

    /** Legacy opt-in path: a sole tile without a known prior slot may also restore directly. */
    restoreSolo(win) {
        const rec = this._records.get(win.get_id());
        if (!this._enabled || !this._settings.tilingEnabled || this._grab || this._host.grabActive?.() ||
            !rec || rec.openAwait || win.minimized || isHandsOff(win) ||
            (!rec.lastTarget && (!rec.opened || (rec.mappedAt && this._now() - rec.mappedAt <= OPEN_GRACE_MS))) ||
            this._workspaceOf(rec) !== this._activeWorkspaceIndex())
            return false;
        const config = this._settings.snapshot();
        const monitor = this._monitors.monitorOf(win);
        if (monitor < 0 || !this._inTiling(rec, config))
            return false;
        const workspace = this._workspaceOf(rec);
        for (const other of this._records.values()) {
            if (other !== rec && this._workspaceOf(other) === workspace &&
                this._monitors.monitorOf(other.win) === monitor && this._inTiling(other, config))
                return false;
        }
        this._stageTiledRestore(rec);
        return true;
    }

    /** Não expõe o destino até a passagem de tiling ter terminado. */
    soloRestoreTarget(win) {
        const rec = this._records.get(win.get_id());
        if (!this._enabled || !this._settings.tilingEnabled || this._host.grabActive?.() ||
            !rec || rec.directRestore || win.minimized || isHandsOff(win) ||
            (rec.soloRestoredUntil ?? 0) < this._now())
            return null;
        return rec.lastTarget ?? null;
    }

    _scheduleRestore(rec) {
        (this._restoreRecords ??= new Set()).add(rec);
        if (this._restoreSource)
            return;
        // Nunca escreve geometria dentro do signal de tamanho nem numa callback BEFORE_REDRAW.
        this._restoreSource = this._host.addIdle(() => {
            this._restoreSource = 0;
            const pending = [...this._restoreRecords];
            this._restoreRecords.clear();
            for (const item of pending)
                item.directRestore = false;
            if (this._enabled && this._settings.tilingEnabled && !this._host.grabActive?.() &&
                pending.some(item => this._records.get(item.id) === item && !isHandsOff(item.win))) {
                // A passagem rápida substitui o debounce para não repetir o mesmo layout.
                if (this._source) {
                    this._host.removeTimeout(this._source);
                    this._source = 0;
                }
                this.layoutNow();
            }
        });
    }

    _scheduleConverge(rec) {
        if (rec.convSource || !this._enabled || this._grab || this._divider || !rec.mappedAt ||
            this._now() - rec.mappedAt > CONVERGE_MS || (rec.convTries ?? 0) >= CONVERGE_TRIES)
            return;
        rec.convSource = this._host.addTimeout(CONVERGE_DELAY_MS, () => {
            rec.convSource = 0;
            try {
                if (!this._enabled || this._grab || this._divider || this._inLayout || !this._records.has(rec.id) ||
                    this._host.nativeSizeBusy?.() || !this._settings.tilingEnabled || !rec.lastTarget || rec.win.minimized ||
                    isHandsOff(rec.win) || !this._laidOut(rec, this._settings.snapshot()))
                    return;
                const a = rec.win.get_frame_rect();
                const t = rec.lastTarget;
                const off = a.width < t.width - RESIZE_TOLERANCE || a.height < t.height - RESIZE_TOLERANCE ||
                    Math.abs(a.x - t.x) > RESIZE_TOLERANCE || Math.abs(a.y - t.y) > RESIZE_TOLERANCE;
                if (!off)
                    return;
                rec.convTries = (rec.convTries ?? 0) + 1;
                this._host.log(`convergência: ${rec.win.get_wm_class()} em ${a.width}x${a.height}+${a.x}+${a.y}, ` +
                    `repõe ${t.width}x${t.height}+${t.x}+${t.y} (${rec.convTries})`);
                // Do 4.º pedido em diante, como pedido do utilizador: as apps que ignoram o normal cedem.
                rec.win.move_resize_frame(rec.convTries > 3, t.x, t.y, t.width, t.height);
            } catch (e) {
                this._host.logError(e);
            }
        });
    }

    _unregister(id, closed = false) {
        const rec = this._records.get(id);
        if (!rec)
            return;
        if (rec.lateUnmaxPending)
            this._host.removeTimeout(rec.lateUnmaxPending);
        this._cancelOccupiedCheck(rec);
        if (rec.convSource) {
            this._host.removeTimeout(rec.convSource);
            rec.convSource = 0;
        }
        if (rec.openAwait)
            this._endOpenAwait(rec, true);
        this._releaseLaunchHold(rec);
        this._clearDockArrival(rec);
        if (this._divider?.records.includes(rec))
            this._host.dividerInterrupted?.();
        this._tabs.forget(rec, closed);
        this._fullscreenLaunch.forget(rec.win, closed);
        this._animator.cancel(rec.win); // fechar durante uma animação: nada fica a meio
        this._setAbove(rec, false);
        this._records.delete(id);
        this._signals.disconnectGroup(id);
        if (this._grab?.id === id) {
            this._signals.disconnectGroup('grab');
            this._grab = null;
        }
        if (this._pendingLearn?.id === id)
            this._pendingLearn = null;
        this.scheduleLayout();
    }

    _onMinimizedChanged(rec) {
        if (rec.win.minimized) {
            this._cancelOccupiedCheck(rec);
            rec.layoutPressure = null;
            this._clearDockArrival(rec);
        }
        rec.noAnim = false;
        if (this._tabs.busy)
            return;
        if (!rec.win.minimized && this._settings.tilingEnabled && !this._tabs.groupOf(rec))
            this._routeOverflow(rec); // restaurar não pode furar o limite
        this.scheduleLayout();
    }

    // ---- Limite de janelas por workspace --------------------------------

    /**
     * Se o workspace da janela já tem o máximo de janelas em tiling (sem contar
     * minimizadas, excluídas do tiling nem outros workspaces), envia-a para o
     * primeiro workspace seguinte com espaço, reutilizando os existentes.
     */
    _routeOverflow(rec) {
        if (this._host.sleepPaused?.())
            return;
        try {
            const win = rec.win;
            const config = this._settings.snapshot();
            if (!this._settings.tilingEnabled || win.minimized || this._heldInDockWorkspace(rec) ||
                this._floating.isFloating(rec, config) !== false)
                return;
            const workspace = win.get_workspace();
            if (!workspace)
                return;

            const count = this._host.workspaceManager.n_workspaces;
            const counts = [];
            for (let i = 0; i < count; i++)
                counts.push(this._tileCount(i, rec.id, config));
            const start = workspace.index();
            const target = pickWorkspace(counts, start, this._settings.maxWindows);
            if (target === start)
                return;

            this._host.moveWindowToWorkspace(win, target);
            this._host.log(`janela ${rec.id} (${win.get_wm_class()}): workspace ${start + 1} cheio, enviada para ${target + 1}`);
        } catch (e) {
            this._host.logError(e);
        }
    }

    /**
     * Garante o limite em CADA layout, não só quando uma janela abre: cobre janelas
     * que abriram maximizadas, que já existiam ao arrancar, que foram restauradas ou
     * movidas à mão. O excesso (as janelas mais recentes) vai para o workspace
     * seguinte com espaço. Maximizadas/fullscreen contam, mas nunca são movidas.
     * @returns {object[]} Os participantes que ficam neste layout.
     */
    _enforceLimit(participants) {
        const max = this._settings.maxWindows;
        const byWorkspace = [];
        const manualByWorkspace = [];
        for (const rec of participants) {
            if (rec.capacityDeferred)
                continue;
            const index = this._workspaceOf(rec);
            if (index < 0)
                continue;
            if (this._heldInDockWorkspace(rec))
                manualByWorkspace[index] = (manualByWorkspace[index] ?? 0) + 1;
            else
                (byWorkspace[index] ??= []).push(rec);
        }
        const counts = [];
        const total = this._host.workspaceManager.n_workspaces;
        for (let i = 0; i < Math.max(total, byWorkspace.length, manualByWorkspace.length); i++)
            counts.push(byWorkspace[i]?.length ?? 0);
        const targets = counts.map((n, i) => n + (manualByWorkspace[i] ?? 0));

        const moved = new Set();
        for (let index = 0; index < counts.length; index++) {
            while (counts[index] > max) {
                const candidate = (byWorkspace[index] ?? [])
                    .filter(rec => !moved.has(rec) && !isHandsOff(rec.win))
                    .sort((a, b) => b.seq - a.seq)[0];
                if (!candidate)
                    break;
                const target = pickWorkspace(targets, index + 1, max);
                try {
                    this._host.moveWindowToWorkspace(candidate.win, target);
                } catch (e) {
                    this._host.logError(e);
                    break;
                }
                this._host.log(`janela ${candidate.id} (${candidate.win.get_wm_class()}): ` +
                    `workspace ${index + 1} acima do limite (${max}), enviada para ${target + 1}`);
                moved.add(candidate);
                counts[index]--;
                counts[target] = (counts[target] ?? 0) + 1;
                targets[index] = counts[index] + (manualByWorkspace[index] ?? 0);
                targets[target] = counts[target] + (manualByWorkspace[target] ?? 0);
                (byWorkspace[target] ??= []).push(candidate);
            }
        }
        return participants.filter(rec => !moved.has(rec));
    }

    _tileCount(workspaceIndex, exceptId, config) {
        let n = 0;
        for (const rec of this._records.values()) {
            if (rec.id === exceptId)
                continue;
            try {
                if (this._workspaceOf(rec) === workspaceIndex && !rec.capacityDeferred && this._inTiling(rec, config))
                    n++;
            } catch (e) {
                this._host.logError(e);
            }
        }
        return n;
    }

    _workspaceOf(rec) {
        return rec.win.get_workspace()?.index() ?? -1;
    }

    _activeWorkspaceIndex() {
        return this._host.workspaceManager.get_active_workspace().index();
    }

    // ---- Arrasto / redimensionamento manual -----------------------------

    _dividerGroups(config) {
        const active = this._activeWorkspaceIndex();
        if (this._host.overviewVisible?.())
            return new Map();
        const overlays = this._overlayIndex();
        const records = [...this._records.values()].filter(rec =>
            this._workspaceOf(rec) === active && !isHandsOff(rec.win) &&
            this._laidOut(rec, config, overlays) && rec.lastTarget);
        return buildGroups(records, this._settings.openSide === 'left');
    }

    dividerHandles() {
        if (!this._enabled || !this._settings.tilingEnabled || !this._settings.resizePreview || this._grab || this._host.grabActive?.())
            return [];
        const config = this._settings.snapshot();
        const handles = [];
        for (const group of this._dividerGroups(config).values()) {
            const area = this._monitors.workAreaOf(group.records[0].win);
            if (!area || group.records.length < 2)
                continue;
            const {gap} = this._engine._frame(area, config, group.records.length);
            if (gap <= 0)
                continue;
            const frames = new Map(group.records.map(rec => [rec.id, rec.win.get_frame_rect()]));
            const blockers = [...frames.values(),
                ...(this._host.dividerBlockers?.(group.records.map(r => r.win)) ?? [])];
            const entries = this._dividerEntries(group.records)
                .map(entry => ({...entry, frame:frames.get(entry.id)}));
            for (const edge of findDividers(entries, gap)) {
                for (const part of exposedDividers(edge, blockers))
                    handles.push({...part, key: group.key + ':' + part.key, group: group.key});
            }
        }
        return handles;
    }

    _dividerEntries(records) {
        // lastTarget is the layout actually sent to Mutter. A fresh plan
        // can jump ahead of the windows while their minimum size is learned.
        return records.map(rec => ({id:rec.id, rect:{...rec.lastTarget}}));
    }

    beginDivider(edge, point) {
        if (this._divider || this._grab || this._inLayout || this._host.grabActive?.())
            return false;
        const current = this.dividerHandles().find(h => h.key === edge.key);
        const r = current?.rect;
        if (!r || !(point.x >= r.x && point.x < r.x + r.width &&
            point.y >= r.y && point.y < r.y + r.height))
            return false;
        edge = current;
        const config = this._settings.snapshot();
        const group = this._dividerGroups(config).get(edge.group);
        if (!group)
            return false;
        const area = this._monitors.workAreaOf(group.records[0].win);
        if (!area)
            return false;
        const records = group.records;
        for (const rec of records)
            this._animator.cancel(rec.win);
        const bounds = records.map(rec => ({
            id:rec.id, minSize:this._dividerMinimum(rec, edge.axis),
        }));
        this._divider = {edge, point, records, bounds,
            entries: this._dividerEntries(records),
            frame: this._engine._frame(area, config, records.length), plan: null};
        return true;
    }

    _dividerMinimum(rec, axis) {
        const size = axis === 'x' ? 'width' : 'height';
        const min = this._slotMinimum(rec);
        // Keep shared tab slots stable: a hidden member cannot be tested
        // without changing the selected tab.
        if (this._tabs.groupOf(rec)?.members.length > 1)
            return min;
        // A manual drag can test whether a previous observed refusal was
        // temporary. The application's current protocol hint still wins.
        return {...min, [size]: hintedFrameMinimum(rec.win)?.[size] ?? 0};
    }

    _allowDividerRetry(rec, size, requested) {
        if (this._tabs.groupOf(rec)?.members.length > 1)
            return;
        if ((rec.minSize?.[size] ?? 0) > requested + RESIZE_TOLERANCE) {
            rec.minSize = {...rec.minSize, [size]:0};
            rec.minSizeHints = {...rec.minSizeHints, [size]:0};
        }
        const pressure = rec.layoutPressure;
        if ((pressure?.[size] ?? 0) > requested + RESIZE_TOLERANCE) {
            const next = {...pressure, [size]:0};
            rec.layoutPressure = next.width || next.height ? next : null;
        }
    }

    updateDivider(point) {
        const drag = this._divider;
        if (!drag)
            return;
        const axis = drag.edge.axis;
        drag.plan = planDivider(drag.entries, drag.bounds, drag.frame,
            drag.edge.id, axis, point[axis] - drag.point[axis]);
        const entries = (drag.plan ?? []).filter(e => !sameRect(e.from, e.to, 0)).map(e => ({
            ...e,
            win: this._records.get(e.id)?.win,
        })).filter(e => e.win);
        this._host.previewDivider?.(entries);
        // Use the same clamped boundary as the preview, not the pointer.
        const leader = drag.plan?.find(e => e.id === drag.edge.id);
        const size = axis === 'x' ? 'width' : 'height';
        return leader ? leader.to[axis] + leader.to[size] - leader.from[axis] - leader.from[size] : 0;
    }

    endDivider(commit) {
        const drag = this._divider;
        if (!drag)
            return;
        this._divider = null;
        let release = [];
        if (commit && this._enabled && this._settings.tilingEnabled && this._settings.resizePreview && drag.plan) {
            const group = this._dividerGroups(this._settings.snapshot()).get(drag.edge.group);
            if (group && group.records.length === drag.records.length &&
                group.records.every(rec => drag.records.includes(rec))) {
                const sig = this._engine._signature(drag.records);
                const size = drag.edge.axis === 'x' ? 'width' : 'height';
                for (const e of drag.plan) {
                    const rec = this._records.get(e.id);
                    if (e.to[size] < e.from[size])
                        this._allowDividerRetry(rec, size, e.to[size]);
                    rec.manual = e.fractions;
                    rec.manualSig = sig;
                    if (!sameRect(e.from, e.to, 0)) {
                        rec.noAnim = true;
                        rec.skipAnimationUntil = this._now() + 500;
                        release.push({...e, win:rec.win});
                    }
                }
            }
        }
        this._host.releaseDivider?.(release, drag.edge.axis);
        this.scheduleLayout();
    }

    _onGrabBegin(win, op) {
        const rec = win ? this._records.get(win.get_id()) : null;
        if (!rec || this._host.sleepPaused?.())
            return;
        // Com o tiling desligado (ou numa janela temporariamente flutuante) o
        // utilizador manda: a extensão não acompanha nem reorganiza nada.
        if (!this._settings.tilingEnabled || !this._laidOut(rec, this._settings.snapshot()))
            return;
        this._animator.cancel(win);
        const frame = win.get_frame_rect();
        const sides = this._host.resizeSides?.(op) ?? '';
        const move = this._host.isMoveGrab?.(op) === true;
        const resize = !!sides || this._host.isResizeGrab?.(op) === true;
        this._pendingLearn = null;
        this._grab = {id: rec.id, width: frame.width, height: frame.height, x: frame.x, y: frame.y,
            sides, kind: move ? 'move' : resize ? 'resize' : null, moved: false};
        // Só durante o arrasto do utilizador: as vizinhas acompanham ao vivo.
        this._signals.connect(win, 'size-changed', () => this._onGrabbedResized(), 'grab');
        // Janela sozinha + pegar numa aresta/canto: não há com quem repartir o espaço, por isso não se
        // deixa redimensionar (cancela-se logo no início, antes de se ver o wallpaper).
        // Janela sozinha: também não se deixa mover (não há com quem trocar e ficaria fora do lugar).
        if (this._host.isMoveGrab?.(op)) {
            const group = this._groupOf(rec, this._settings.snapshot());
            if (group && group.records.length === 1) {
                this._cancelGrab(rec, 'está sozinha, não se deixa mover');
                return;
            }
        }
        if (this._host.isResizeGrab?.(op)) {
            const config = this._settings.snapshot();
            const group = this._groupOf(rec, config);
            if (group && group.records.length === 1) {
                this._cancelGrab(rec, 'está sozinha, não se deixa redimensionar');
                return;
            }
            // Aresta exterior (sem vizinha do outro lado): esticá-la só deixaria o wallpaper à vista.
            const sides = this._host.resizeSides?.(op) ?? '';
            const area = group ? this._monitors.workAreaOf(rec.win) : null;
            if (sides && area && this._outerSide(rec, group, area, config, sides)) {
                this._cancelGrab(rec, `aresta exterior (${sides}) sem vizinha, não se deixa redimensionar`);
                return;
            }
            for (const member of group?.records ?? [])
                member.layoutPressure = null;
        }
        // Marca onde a janela vai ficar se for largada agora (troca ao arrastar).
        this._signals.connect(win, 'position-changed', () => {
            const grab = this._grab;
            if (grab?.kind === 'move') {
                const f = win.get_frame_rect();
                grab.moved ||= Math.abs(f.x - grab.x) >= MOVE_THRESHOLD ||
                    Math.abs(f.y - grab.y) >= MOVE_THRESHOLD;
            }
            this._scheduleHint();
        }, 'grab');
    }

    /** Termina já o arrasto (uma só vez) e deixa o layout repor a janela sem animar. */
    _cancelGrab(rec, why) {
        if (!this._grab || this._grab.ended)
            return;
        this._grab.ended = true;
        this._quietUntil = Date.now() + QUIET_AFTER_FULLSCREEN_MS;
        this._host.log(`redimensionar: janela ${rec.id} ${why}`);
        this._host.addTimeout(1, () => {
            this._host.endGrab?.();
            return false;
        });
    }

    /** Alguma das arestas pegadas (n/s/e/w) não tem nenhuma vizinha do outro lado? */
    _outerSide(rec, group, area, config, sides) {
        const entries = this._engine.plan(group.records, area, config);
        const me = entries.find(e => e.id === rec.id)?.rect;
        if (!me)
            return false;
        const others = entries.filter(e => e.id !== rec.id).map(e => e.rect);
        const tol = RESIZE_TOLERANCE;
        const overlapY = o => Math.min(me.y + me.height, o.y + o.height) - Math.max(me.y, o.y) > tol;
        const overlapX = o => Math.min(me.x + me.width, o.x + o.width) - Math.max(me.x, o.x) > tol;
        const has = {
            e: others.some(o => overlapY(o) && o.x >= me.x + me.width - tol),
            w: others.some(o => overlapY(o) && o.x + o.width <= me.x + tol),
            s: others.some(o => overlapX(o) && o.y >= me.y + me.height - tol),
            n: others.some(o => overlapX(o) && o.y + o.height <= me.y + tol),
        };
        return [...sides.toLowerCase()].some(side => has[side] === false);
    }

    _scheduleHint() {
        if (this._hintSource || !this._grab || !this._settings.swapOnDrag)
            return;
        this._hintSource = this._host.addTimeout(LIVE_MS, () => {
            this._hintSource = 0;
            this._updateHint();
        });
    }

    _updateHint() {
        if (!this._grab || !this._host.showDropHint)
            return;
        try {
            const rec = this._records.get(this._grab.id);
            const other = rec ? this._swapTarget(this._grab, rec) : null;
            if (other) {
                this._host.showDropHint({...other.lastTarget});
                this._hintShown = true;
            } else {
                this._hideHint();
            }
        } catch (e) {
            this._host.logError(e);
        }
    }

    _hideHint() {
        if (this._hintShown || this._hintSource) {
            try {
                this._host.hideDropHint?.();
            } catch (e) {
                this._host.logError(e);
            }
        }
        this._hintShown = false;
        if (this._hintSource) {
            this._host.removeTimeout(this._hintSource);
            this._hintSource = 0;
        }
    }

    _onGrabbedResized() {
        if (!this._grab)
            return;
        if (this._grab.clamping)
            return; // é o eco do nosso próprio corte
        this._grab.followUps = 0;
        // Com o esticar (só visual, barato) acompanha-se NO MESMO INSTANTE cada tamanho da janela
        // agarrada: com um temporizador, arrastar depressa deixava a vizinha para trás (espaço a
        // variar, até sobrepor).
        if (this._settings.resizePreview && this._host.previewRect) {
            if (this._liveSource) {
                this._host.removeTimeout(this._liveSource);
                this._liveSource = 0;
            }
            this._liveLayout();
            return;
        }
        this._scheduleLive(LIVE_MS);
    }

    _scheduleLive(ms) {
        if (!this._grab || this._liveSource)
            return;
        this._liveSource = this._host.addTimeout(ms, () => {
            this._liveSource = 0;
            this._liveLayout();
        });
    }

    /** Uma passagem ao vivo: aprende a nova proporção e ajusta as vizinhas, sem animar. */
    _liveLayout() {
        const grab = this._grab;
        const rec = grab ? this._records.get(grab.id) : null;
        if (!rec || this._inLayout)
            return;

        this._inLayout = true;
        try {
            const frame = rec.win.get_frame_rect();
            if (Math.abs(frame.width - grab.width) <= RESIZE_TOLERANCE &&
                Math.abs(frame.height - grab.height) <= RESIZE_TOLERANCE)
                return; // é só um movimento, não um redimensionamento

            const config = this._settings.snapshot();
            const group = this._groupOf(rec, config);
            const area = group ? this._monitors.workAreaOf(rec.win) : null;
            if (!group || !area)
                return;

            if (group.records.length === 1) {
                if (grab.ended)
                    return; // já pedido uma vez para este arrasto
                grab.ended = true;
                // Janela sozinha: não há vizinhas com quem repartir o espaço, redimensionar só deixaria
                // o wallpaper à vista até largar. Termina o arrasto já; o layout repõe-na logo, sem animar.
                this._quietUntil = Date.now() + QUIET_AFTER_FULLSCREEN_MS;
                this._host.log(`redimensionar: janela ${rec.id} está sozinha, arrasto terminado`);
                this._host.endGrab?.();
                return;
            }
            const preview = Boolean(this._settings.resizePreview && this._host.previewRect);
            this._engine.learnFromResize(group.records, area, config, rec, {ignoreActual: preview});
            this._engine.normalize(group.records, area, config);
            if (preview)
                this._previewNeighbours(rec, group, area, config);
            else
                this._engine.layoutGroup(group.records, area, config, {skipId: rec.id});
            this._clampGrabbed(rec, group, area, config, preview);
            this._notifyState();
            // As vizinhas só mostram o seu tamanho mínimo depois de o Mutter lhes responder: mais duas
            // passagens (sem novo evento do utilizador) para a janela esticada não ficar por cima.
            if ((grab.followUps ?? 0) < 2) {
                grab.followUps = (grab.followUps ?? 0) + 1;
                this._scheduleLive(LIVE_MS * 4);
            }
        } catch (e) {
            this._host.logError(e);
        } finally {
            this._inLayout = false;
        }
    }

    /**
     * A vizinha já não pode encolher mais (tamanho mínimo): a janela que o utilizador está a esticar
     * não pode continuar a crescer por cima dela. Prende-a ao lugar que o layout lhe dá.
     */
    /** Estica (só visualmente) as vizinhas para o tamanho que terão ao largar; o real aplica-se no fim. */
    _previewNeighbours(rec, group, area, config) {
        const entries = this._engine.plan(group.records, area, config);
        const me = entries.find(e => e.id === rec.id)?.rect;
        const f = rec.win.get_frame_rect();
        const sides = (this._grab?.sides ?? '').toLowerCase();
        const {gap} = this._engine._frame(area, config, group.records.length);
        const tol = RESIZE_TOLERANCE;
        const MIN = 120;
        for (const e of entries) {
            const other = group.records.find(r => r.id === e.id);
            if (!other || other === rec || other.win.minimized || isHandsOff(other.win))
                continue;
            let rect = {...e.rect};
            if (me && sides) {
                // A aresta da vizinha que está de frente para a janela agarrada fica sempre a `gap` da
                // moldura REAL dela (e não da grelha): o espaço entre as duas é constante por construção.
                const rows = Math.min(me.y + me.height, e.rect.y + e.rect.height) - Math.max(me.y, e.rect.y) > tol;
                const cols = Math.min(me.x + me.width, e.rect.x + e.rect.width) - Math.max(me.x, e.rect.x) > tol;
                const next = {...rect};
                if (sides.includes('w') && rows && e.rect.x + e.rect.width <= me.x + tol)
                    next.width = f.x - gap - e.rect.x;
                if (sides.includes('e') && rows && e.rect.x >= me.x + me.width - tol) {
                    next.x = f.x + f.width + gap;
                    next.width = e.rect.x + e.rect.width - next.x;
                }
                if (sides.includes('n') && cols && e.rect.y + e.rect.height <= me.y + tol)
                    next.height = f.y - gap - e.rect.y;
                if (sides.includes('s') && cols && e.rect.y >= me.y + me.height - tol) {
                    next.y = f.y + f.height + gap;
                    next.height = e.rect.y + e.rect.height - next.y;
                }
                if (next.width >= MIN && next.height >= MIN)
                    rect = next;
            }
            if (this._settings.debugLog) {
                const real = other.win.get_frame_rect();
                this._host.log(`diag esticar ${other.id}: agarrada ${f.x},${f.y} ${f.width}x${f.height} ` +
                    `plano ${e.rect.x},${e.rect.y} ${e.rect.width}x${e.rect.height} ` +
                    `alvo ${rect.x},${rect.y} ${rect.width}x${rect.height} ` +
                    `real ${real.x},${real.y} ${real.width}x${real.height}`);
            }
            this._host.previewRect(other.win, rect);
            this._previewed.add(other.win);
        }
    }

    _clearPreviews() {
        for (const win of this._previewed) {
            try {
                this._host.clearPreview?.(win);
            } catch (e) {
                this._host.logError(e);
            }
        }
        this._previewed.clear();
    }

    _clampGrabbed(rec, group, area, config, usePlan = false) {
        // Só se mexe nas arestas que o utilizador está a arrastar; a aresta oposta fica onde está.
        const sides = this._grab?.sides ?? '';
        if (!sides || this._grab.clamping)
            return;
        const {gap} = this._engine._frame(area, config, group.records.length);
        const entries = this._engine.plan(group.records, area, config);
        const me = entries.find(e => e.id === rec.id)?.rect;
        if (!me)
            return;
        const tol = RESIZE_TOLERANCE;
        const cur = rec.win.get_frame_rect();
        const f = {x: cur.x, y: cur.y, width: cur.width, height: cur.height};
        // Vizinhas: o lado em que ficam vem do plano; os limites vêm do tamanho REAL delas.
        const near = entries.filter(e => e.id !== rec.id).map(e => ({
            plan: e.rect,
            real: usePlan ? e.rect : group.records.find(r => r.id === e.id)?.win.get_frame_rect(),
        })).filter(n => n.real);
        const sharesRows = n => Math.min(me.y + me.height, n.plan.y + n.plan.height) - Math.max(me.y, n.plan.y) > tol;
        const sharesCols = n => Math.min(me.x + me.width, n.plan.x + n.plan.width) - Math.max(me.x, n.plan.x) > tol;
        for (const side of sides.toLowerCase()) {
            if (side === 'w') {
                const limit = Math.max(area.x, ...near.filter(n => sharesRows(n) && n.plan.x + n.plan.width <= me.x + tol)
                    .map(n => n.real.x + n.real.width + gap));
                if (f.x < limit) {
                    f.width -= limit - f.x;
                    f.x = limit;
                }
            } else if (side === 'e') {
                const limit = Math.min(area.x + area.width, ...near.filter(n => sharesRows(n) && n.plan.x >= me.x + me.width - tol)
                    .map(n => n.real.x - gap));
                if (f.x + f.width > limit)
                    f.width = limit - f.x;
            } else if (side === 'n') {
                const limit = Math.max(area.y, ...near.filter(n => sharesCols(n) && n.plan.y + n.plan.height <= me.y + tol)
                    .map(n => n.real.y + n.real.height + gap));
                if (f.y < limit) {
                    f.height -= limit - f.y;
                    f.y = limit;
                }
            } else if (side === 's') {
                const limit = Math.min(area.y + area.height, ...near.filter(n => sharesCols(n) && n.plan.y >= me.y + me.height - tol)
                    .map(n => n.real.y - gap));
                if (f.y + f.height > limit)
                    f.height = limit - f.y;
            }
        }
        const changed = Math.abs(f.x - cur.x) > tol || Math.abs(f.y - cur.y) > tol ||
            Math.abs(f.width - cur.width) > tol || Math.abs(f.height - cur.height) > tol;
        if (!changed || f.width < 100 || f.height < 100)
            return;
        this._host.log(`redimensionar: janela ${rec.id} presa ao limite da vizinha`);
        // Sem reacção em cadeia: o size-changed que isto provoca não volta a disparar o corte.
        this._grab.clamping = true;
        try {
            rec.win.move_resize_frame(false, f.x, f.y, f.width, f.height);
        } finally {
            this._grab.clamping = false;
        }
    }

    _onGrabEnd() {
        if (this._host.sleepPaused?.())
            return;
        const grab = this._grab;
        this._endGrab();
        if (this._previewed.size > 0)
            this._quietUntil = Date.now() + QUIET_AFTER_FULLSCREEN_MS; // do esticado ao real, sem animar
        if (grab && !grab.ended) {
            const swapped = this._trySwap(grab);
            // Mutter may change a frame's size during a move. Do not turn a
            // rejected drop into a new, persistent manual grid division.
            if (!swapped && grab.kind !== 'move')
                this._pendingLearn = grab;
            if (!swapped && grab.kind === 'move' && grab.moved)
                this._host.log(`troca: janela ${grab.id} sem destino válido, repor na grelha`);
        }
        this.scheduleLayout();
    }

    _endGrab() {
        this._hideHint();
        this._grab = null;
        this._signals.disconnectGroup('grab');
        if (this._liveSource) {
            this._host.removeTimeout(this._liveSource);
            this._liveSource = 0;
        }
    }

    /**
     * Arrastar uma janela em tiling para cima de outra troca as duas de lugar
     * (e as proporções ficam com o lugar, não com a janela). Largar fora de
     * qualquer janela faz a janela voltar ao seu sítio.
     * @returns {boolean} Se houve troca.
     */
    /** A janela arrastada está por cima de qual outra (do mesmo grupo)? null se nenhuma. */
    _swapTarget(grab, rec) {
        if (!this._settings.swapOnDrag || !rec.lastTarget || rec.win.minimized || isHandsOff(rec.win))
            return null;

        const frame = rec.win.get_frame_rect();
        if (grab.kind === 'resize' || (grab.kind !== 'move' &&
            (Math.abs(frame.width - grab.width) > RESIZE_TOLERANCE ||
             Math.abs(frame.height - grab.height) > RESIZE_TOLERANCE)))
            return null;
        if (!grab.moved && Math.abs(frame.x - grab.x) < MOVE_THRESHOLD &&
            Math.abs(frame.y - grab.y) < MOVE_THRESHOLD)
            return null; // clique ou movimento mínimo

        const group = this._groupOf(rec, this._settings.snapshot());
        if (!group)
            return null;

        const point = this._host.pointer?.() ??
            {x: frame.x + frame.width / 2, y: frame.y + frame.height / 2};
        const inside = (r, p) => p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
        return group.records.find(r => r !== rec && r.lastTarget && !isHandsOff(r.win) &&
            inside(r.lastTarget, point)) ?? null;
    }

    _trySwap(grab) {
        try {
            const rec = this._records.get(grab.id);
            const other = rec ? this._swapTarget(grab, rec) : null;
            if (!rec || !other)
                return false;

            // Changing the order can make a previously valid three-/four-tile
            // split infeasible. Reject the drop before capacity handling can
            // eject a window from tiling or move it to another workspace.
            const config = this._settings.snapshot();
            const group = this._groupOf(rec, config);
            const area = this._monitors.workAreaOf(rec.win);
            if (!group || !area || !group.records.includes(other))
                return false;
            const candidate = group.records.map(r => r === rec ? other : r === other ? rec : r);
            const inherited = this._engine.inheritedSwap(group.records, area, config, rec.id, other.id);
            if (inherited === false || (inherited === null && !this._engine.canFit(candidate, area, config)))
                return false;

            [rec.seq, other.seq] = [other.seq, rec.seq];
            if (inherited) {
                const sig = this._engine._signature(group.records);
                for (const member of group.records) {
                    member.manual = inherited.get(member.id);
                    member.manualSig = sig;
                }
            } else {
                [rec.manual, other.manual] = [other.manual, rec.manual];
                [rec.manualSig, other.manualSig] = [other.manualSig, rec.manualSig];
            }
            this._host.log(`troca: janela ${rec.id} (${rec.win.get_wm_class()}) <-> ` +
                `${other.id} (${other.win.get_wm_class()})`);
            return true;
        } catch (e) {
            this._host.logError(e);
            return false;
        }
    }

    // ---- Layout ---------------------------------------------------------

    get monitorSettling() {
        return this._now() < (this._monitorUntil ?? 0);
    }

    _invalidateMonitorTargets(rec) {
        // Keep layout order, tab membership, saved split fractions and the
        // original floating position. Only absolute/pending targets expire.
        rec.monitorRetile = Boolean(rec.lastTarget || rec.monitorRetile);
        rec.lastTarget = rec.overlaySlot = rec.broughtFrame = rec.releaseTarget = null;
        rec.resizeAttempt = rec.seen = rec.layoutPressure = null;
        rec.directRestore = false;
        rec.soloRestoredUntil = 0;
        this._restoreRecords?.delete(rec);
        this._clearDockArrival(rec);
    }

    _monitorChanged(kind, win) {
        if (!this._enabled) return;
        if (kind === 'topology') {
            // Same monitor indices can refer to completely different bounds
            // after a hotplug. Cancel snapshots before the first new layout.
            this._monitorUntil = this._now() + MONITOR_SETTLE_MS;
            this._host.dividerInterrupted?.();
            this.endDivider(false);
            const grab = this._host.grabActive?.() ? this._grab : null;
            this._endGrab();
            if (grab) {
                // Mutter still owns the pointer. Wait for grab-op-end, but
                // don't learn a split or swap using the vanished monitor.
                grab.ended = true;
                this._grab = grab;
            }
            this._pendingLearn = null;
            this._clearPreviews();
            this._host.monitorVisualsChanged?.();
            this._host.cancelAllAnimations?.();
            for (const key of ['_verifySource', '_releaseVerifySource', '_underSource', '_restoreSource']) {
                if (this[key]) this._host.removeTimeout(this[key]);
                this[key] = 0;
            }
            for (const rec of this._records.values())
                this._invalidateMonitorTargets(rec);
            this._lastReserve = -1;
            this._scheduleLayoutRecovery();
        } else if (kind === 'window') {
            const rec = win && this._records.get(win.get_id());
            if (rec) {
                this._invalidateMonitorTargets(rec);
                this._animator.cancel(win);
                if (this._grab?.id === rec.id)
                    this._hideHint();
            }
        }
        this.scheduleLayout();
    }

    _cancelLayoutRecovery() {
        if (this._layoutRecoverySource) {
            this._host.removeTimeout(this._layoutRecoverySource);
            this._layoutRecoverySource = 0;
        }
    }

    _scheduleLayoutRecovery() {
        this._cancelLayoutRecovery();
        const schedule = index => {
            this._layoutRecoverySource = this._host.addTimeout(LAYOUT_RECOVERY_MS[index], () => {
                this._layoutRecoverySource = 0;
                if (!this._enabled || !this._settings.tilingEnabled || this._host.sleepPaused?.())
                    return;
                if (index + 1 < LAYOUT_RECOVERY_MS.length)
                    schedule(index + 1);
                if (this._host.grabActive?.() || this._divider)
                    return; // the regular grab-end path handles the user's resize
                this._layoutRecoveryPass = true;
                try {
                    // A client can become resizable after the native resize
                    // signal. Never change explicit floating overrides.
                    for (const rec of this._records.values())
                        if (rec.autoReason === 'fixed-size' && !isHandsOff(rec.win))
                            rec.autoReason = undefined;
                    this.layoutNow();
                } finally {
                    this._layoutRecoveryPass = false;
                }
            });
        };
        schedule(0);
    }

    scheduleLayout() {
        if (!this._enabled || this._host.sleepPaused?.() || this._host.nativeSizeBusy?.() || this._source)
            return;
        this._source = this._host.addTimeout(DEBOUNCE_MS, () => {
            this._source = 0;
            this.layoutNow();
        });
    }

    layoutNow() {
        if (this._host.sleepPaused?.() || this._host.nativeSizeBusy?.())
            return;
        // Rede de segurança: um "grab" que ficou preso (sem grab-op-end) pararia o tiling para sempre.
        if (this._grab && this._host.grabActive && !this._host.grabActive())
            this._endGrab();
        if (!this._enabled || this._grab || this._divider)
            return;
        if (this._inLayout) {
            this.scheduleLayout();
            return;
        }

        this._inLayout = true;
        try {
            this._sweepStale();
            this._restoreSessionLayout();
            if (this._settings.tilingEnabled && this._settings.windowTabsEnabled !== false)
                this._tabs.reconcile();
            else
                this._tabs.clear();
            const config = this._settings.snapshot();
            if (this._settings.tilingEnabled) {
                const moves = this._monitors.duringLayout(() => this._layoutAll(config));
                for (const arrival of this._dockArrivals.values())
                    arrival.laidOut = true;
                this._playAnimations(moves);
                for (const rec of this._records.values())
                    rec.noAnim = false;
                if (moves.length > 0) {
                    this._scheduleVerify();
                    this._retryUndersized(1);
                }
            } else {
                // A janela permanece visível ao voltar à geometria flutuante.
                const moves = this._monitors.duringLayout(() => this._releasePending());
                for (const arrival of this._dockArrivals.values())
                    arrival.laidOut = true;
                this._playAnimations(moves);
                if (moves.length > 0)
                    this._scheduleReleaseVerify();
            }
        } catch (e) {
            this._host.logError(e);
        } finally {
            this._inLayout = false;
            this._clearPreviews();
            this._syncAbove();
            this._openAwaiting();
            this._host.tabsChanged?.();
            this._notifyState();
            this._host.dividersChanged?.();
        }
    }

    // ---- Janelas flutuantes sempre à frente -----------------------------

    /** Põe/retira a janela da camada "sempre à frente" — só se foi a extensão a pô-la. */
    _setAbove(rec, above) {
        try {
            if (above && !rec.aboveByUs) {
                if (rec.win.is_above?.())
                    return; // já estava assim por escolha do utilizador/app: não é nossa
                rec.win.make_above();
                rec.aboveByUs = true;
            } else if (!above && rec.aboveByUs) {
                rec.aboveByUs = false;
                rec.win.unmake_above();
            }
        } catch (e) {
            this._host.logError(e); // janela a ser destruída
        }
    }

    _syncAbove() {
        try {
            const config = this._settings.snapshot();
            const active = this._enabled && this._settings.tilingEnabled && this._settings.floatingOnTop &&
                !this.hasFullscreen();
            for (const rec of this._records.values()) {
                // As trazidas por cima de um fullscreen ficam à frente MESMO que o fullscreen volte a
                // ganhar o foco (senão desapareciam atrás dele e reapareciam só no regresso).
                const wants = rec.holdAbove ||
                    (rec.sendingBack && this._enabled && this._settings.tilingEnabled && this._overlaid(rec)) ||
                    (!rec.win.minimized && rec.overlayShown && this._enabled && this._settings.tilingEnabled) ||
                    (active && !rec.win.minimized && this._decide(rec, config).startsWith('flutuante'));
                this._setAbove(rec, wants);
            }
        } catch (e) {
            this._host.logError(e);
        }
    }

    _dropAllAbove() {
        for (const rec of this._records.values())
            this._setAbove(rec, false);
    }

    _isCapacityNewcomer(rec) {
        return rec.openAwait || ((rec.justOpened || rec.mappedAt) &&
            this._now() - (rec.mappedAt ?? 0) < 1100);
    }

    _routeNewForCapacity(rec, area, config) {
        const win = rec.win;
        const workspace = win.get_workspace();
        const wm = this._host.workspaceManager;
        // The numerical cap and whether the physical rectangles fit
        // are independent. An unlimited count cannot create screen space.
        if (!workspace || !Number.isInteger(wm.n_workspaces) || this._settings.routeWhenNoFit === false ||
            rec.capacityRouted || this._heldInDockWorkspace(rec) || this._tabs.groupOf(rec) ||
            !this._host.canRouteLaunch?.(win) || !this._host.moveWindowToWorkspace ||
            !this._engine.canFit([rec], area, config, {observed:false}))
            return false;
        const source = workspace.index();
        const occupied = new Set([...this._records.values()].map(item => item.win.get_workspace()));
        let target = wm.n_workspaces;
        for (let i = source + 1; i < wm.n_workspaces; i++) {
            const candidate = wm.get_workspace_by_index?.(i);
            if (candidate && !occupied.has(candidate) &&
                !candidate.list_windows?.().some(w => !w.is_on_all_workspaces?.())) {
                target = i;
                break;
            }
        }
        rec.capacityRouted = true; // one attempt, never chase the window between workspaces
        try {
            this._host.moveWindowToWorkspace(win, target);
            if (win.get_workspace() === workspace)
                return false;
            rec.capacityDeferred = false;
            rec.capacityBlocked = false;
            rec.lastTarget = null;
            rec.monitorRetile = false;
            rec.resizeAttempt = null;
            this._host.log(`layout: janela ${rec.id} precisa de mais espaço, enviada para workspace ${target + 1}`);
            this.scheduleLayout();
            return true;
        } catch (error) {
            this._host.logError(error);
            return false;
        }
    }

    _deferTileCapacity(rec) {
        if (!rec.capacityDeferred)
            this._host.log(`layout: janela ${rec.id} sem espaço no monitor, fora do tiling por agora`);
        rec.capacityDeferred = true;
        rec.capacityBlocked = false;
        rec.lastTarget = null;
        rec.monitorRetile = false;
        rec.resizeAttempt = null;
        rec.seen = null;
        if (rec.openAwait)
            this._endOpenAwait(rec, true);
        else if (rec.openHidden) {
            rec.openHidden = false;
            rec.openVisualConsumed = true;
            this._host.setOpacity?.(rec.win, 255);
        }
    }

    _fitTileGroup(records, area, config) {
        const feasible = group => this._engine.canFit(group, area, config);
        const candidates = [...records];
        while (candidates.length && !feasible(candidates)) {
            const possible = candidates.filter(rec => !isHandsOff(rec.win) && !rec.win.minimized &&
                !this._tabs.groupOf(rec) && (this._isCapacityNewcomer(rec) || rec.capacityDeferred))
                .sort((a,b) => b.seq - a.seq);
            // Do not move or resize arbitrary old windows if the display
            // changed and no non-overlapping plan fits their real limits.
            const newcomer = possible.find(rec => feasible(candidates.filter(r => r !== rec))) ?? possible[0] ??
                candidates.find(rec => !isHandsOff(rec.win) && !rec.win.minimized && !this._tabs.groupOf(rec) &&
                    rec.layoutPressure?.confirmed && feasible(candidates.filter(r => r !== rec)));
            if (!newcomer) {
                for (const rec of candidates)
                    rec.capacityBlocked = true;
                return [];
            }
            const essential = !this._engine.canFit(candidates, area, config, {observed:false});
            const without = candidates.filter(rec => rec !== newcomer);
            // Some clients only declare or demonstrate their minimum after
            // mapping. Allow that fresh launch to overflow too, but never
            // use temporary painted occupancy alone to send it away.
            const freshLaunch = newcomer.justOpened || this._isCapacityNewcomer(newcomer);
            if (!(essential && freshLaunch && feasible(without) && this._routeNewForCapacity(newcomer, area, config))) {
                // User opted out of workspace overflow (or only a still
                // oversized client is blocking). Keep this new app visible
                // as a normal window; reconsider it automatically when room opens.
                this._deferTileCapacity(newcomer);
            }
            candidates.splice(candidates.indexOf(newcomer), 1);
        }
        for (const rec of candidates) {
            rec.capacityDeferred = false;
            rec.capacityBlocked = false;
        }
        return candidates;
    }

    _layoutAll(config) {
        // `counted`: janelas em tiling (contam para o limite); `participants`: as que
        // são realmente colocadas (as sobrepostas por uma maximizada/fullscreen não).
        const counted = [];
        const overlays = this._overlayIndex();
        for (const rec of this._records.values()) {
            rec.overlaySlot = null;
            try {
                if (this._participates(rec, config, overlays))
                    counted.push(rec);
            } catch (e) {
                // Janela a meio de ser destruída: ignora-a nesta passagem.
                this._host.logError(e);
            }
        }

        const kept = this._enforceLimit(counted);
        // Limit enforcement only moves normal windows, never an overlay.
        const covered = new Set(kept.filter(rec => this._overlaid(rec, overlays)));
        const participants = kept.filter(rec => !covered.has(rec));
        if (covered.size) {
            for (const {records} of buildGroups(kept, this._settings.openSide === 'left').values()) {
                if (!records.some(rec => covered.has(rec)))
                    continue;
                try {
                    const area = this._monitors.workAreaOf(records[0].win);
                    if (!area)
                        continue;
                    const plan = new Map(this._engine.plan(records, area, config).map(({id, rect}) => [id, rect]));
                    for (const rec of records) {
                        if (covered.has(rec))
                            rec.overlaySlot = plan.get(rec.id) ?? null;
                    }
                } catch (e) {
                    this._host.logError(e);
                }
            }
        }
        for (const rec of participants) {
            if (rec.overlayShown) {
                rec.returning = true;
                rec.returnInsets = this._host.captureWindowInsets?.(rec.win);
            }
            rec.overlayShown = false; // voltou ao layout: um novo episódio poderá redimensioná-la
        }
        const groups = buildGroups(participants, this._settings.openSide === 'left');
        for (const group of groups.values()) {
            try {
                const area = this._monitors.workAreaOf(group.records[0].win);
                if (area && !group.records.some(rec => isHandsOff(rec.win))) {
                    group.records = this._fitTileGroup(group.records, area, config);
                }
            } catch (e) {
                this._host.logError(e);
            }
        }
        this._learnPending(groups, config);
        this._logChanged('resumo', `layout: ${this._records.size} janelas registadas, ${kept.length} em tiling ` +
            `(${participants.length} colocadas), ${groups.size} grupo(s), limite ${this._settings.maxWindows}`);
        if (participants.length >= 2 && participants.length <= 4) {
            // Diagnóstico do arranque: quem está a ocupar slots (uma janela fantasma deixa metade do ecrã vazia).
            const describe = rec => {
                const f = rec.win.get_frame_rect();
                return `${rec.id}:${rec.win.get_wm_class()}:"${String(rec.win.get_title?.() ?? '').slice(0, 24)}":` +
                    `${f.width}x${f.height}${this._isDisplayed(rec.win) ? '' : ':oculta'}`;
            };
            try {
                this._logChanged('participantes', `layout: participantes ${participants.map(describe).join(' | ')}`);
            } catch {
                // janela a ser destruída: o diagnóstico não é importante
            }
        }

        // Um grupo com problemas não impede os restantes de serem organizados.
        const moves = [];
        for (const group of groups.values()) {
            try {
                const area = group.records.length && this._monitors.workAreaOf(group.records[0].win);
                if (area)
                    moves.push(...this._engine.layoutGroup(group.records, area, config));
            } catch (e) {
                this._host.logError(e);
            }
        }
        return moves;
    }

    /** Com o tiling desligado, devolve cada janela à geometria anterior (ou ao recurso 16:9). */
    _releasePending() {
        const moves = [];
        // Janelas sem geometria original credível espalham-se pelo ecrã (índice/total).
        const cascade = {n: 0, total: 0, sizePercent: this._settings.normalWindowSize};
        for (const rec of this._records.values()) {
            if (!rec.original && !rec.lastTarget && !rec.monitorRetile)
                continue;
            const area = this._monitors.workAreaOf(rec.win);
            if (area && needsCascade(rec.original, area))
                cascade.total++;
        }
        for (const rec of this._records.values()) {
            if (!rec.original && !rec.lastTarget && !rec.monitorRetile)
                continue;
            try {
                const move = this._releaseRecord(rec, cascade);
                if (move)
                    moves.push(move);
            } catch (e) {
                this._host.logError(e);
            }
        }
        return moves;
    }

    _releaseOne(rec) {
        try {
            this._playAnimations([this._releaseRecord(rec)].filter(Boolean));
        } catch (e) {
            this._host.logError(e);
        }
    }

    _releaseRecord(rec, cascade) {
        const area = this._monitors.workAreaOf(rec.win);
        return area ? this._engine.release(rec, area, cascade) : null;
    }

    _playAnimations(moves) {
        if (!moves.length)
            return;
        const visible = moves.filter(m => !this._dockArrivals.has(m.rec));
        const returning = visible.filter(m => m.rec.returning);
        const now = this._now();
        const eligible = visible.filter(m => !m.rec.returning && !m.rec.noAnim && !m.rec.justOpened && !m.rec.openAwait &&
            (this._restoringLayout?.has(m.rec) || now >= (m.rec.skipAnimationUntil ?? 0)));
        const restored = eligible.filter(m => this._restoringLayout?.has(m.rec));
        const animated = eligible.filter(m => !this._restoringLayout?.has(m.rec));
        for (const {rec} of moves) {
            rec.noAnim = false;
            rec.justOpened = false;
            rec.returning = false;
        }
        const quiet = this.monitorSettling || this._resumePass || this._layoutRecoveryPass ||
            Date.now() < (this._quietUntil ?? 0);
        if (!quiet) {
            this._animator.play(animated);
            if (restored.length) {
                for (const {rec} of restored)
                    rec.skipAnimationUntil = now + 400;
                this._animator.play(restored, {keepVisible:true, noFade:true, soft:true});
            }
        }
        if (!quiet && returning.length > 0) {
            for (const {rec} of returning)
                rec.skipAnimationUntil = now + 400;
            this._host.log(`animação de regresso ao slot (${returning.length} janela(s) trazidas)`);
            this._animator.play(returning, {durationScale: 1.25, soft:true, noFade:true, wait:true, keepVisible:true});
            // Enquanto regressam ao slot continuam à frente da janela que saiu do fullscreen/
            // maximizada (que ganha o foco/ficaria por cima delas).
            for (const {rec} of returning) {
                rec.holdAbove = true;
                this._setAbove(rec, true);
            }
            this._host.addTimeout(HOLD_ABOVE_MS, () => {
                for (const {rec} of returning)
                    rec.holdAbove = false;
                if (this._enabled)
                    this._syncAbove();
            });
        }
        for (const {rec} of returning)
            delete rec.returnInsets;
    }

    // ---- Decisões sobre cada janela -------------------------------------

    /** A janela tem lugar no layout (maximizadas/fullscreen incluídas: o lugar fica reservado). */
    _participates(rec, config, overlays) {
        const decision = this._decide(rec, config);
        const label = decision.startsWith('tiling') && this._overlaid(rec, overlays)
            ? 'tiling (flutuante temporária: há uma janela maximizada/fullscreen)'
            : decision;
        if (label !== rec.decision) {
            rec.decision = label;
            this._host.log(`janela ${rec.id} (${rec.win.get_wm_class()}): ${label}`);
        }
        return decision.startsWith('tiling');
    }

    _inTiling(rec, config) {
        return this._decide(rec, config).startsWith('tiling');
    }

    /**
     * Há uma janela maximizada/fullscreen no mesmo workspace e monitor? Então esta
     * fica temporariamente flutuante: não é movida nem "presa" ao seu slot.
     */
    _overlayIndex() {
        const placements = new Map();
        for (const rec of this._records.values()) {
            try {
                if (rec.win.minimized || !isOverlay(rec.win)) continue;
                const workspace = this._workspaceOf(rec);
                if (!placements.has(workspace)) placements.set(workspace, new Set());
                placements.get(workspace).add(this._monitors.monitorOf(rec.win));
            } catch { /* a closing window isn't covering new tiles */ }
        }
        return placements;
    }

    _overlaid(rec, overlays) {
        const win = rec.win;
        if (overlays?.size === 0 || isOverlay(win) || win.minimized)
            return false;
        const workspace = this._workspaceOf(rec);
        const monitor = this._monitors.monitorOf(win);
        if (overlays)
            return overlays.get(workspace)?.has(monitor) ?? false;
        for (const other of this._records.values()) {
            if (other === rec || other.win.minimized || !isOverlay(other.win))
                continue;
            if (this._workspaceOf(other) === workspace && this._monitors.monitorOf(other.win) === monitor)
                return true;
        }
        return false;
    }

    /** Em tiling E realmente colocada pelo layout (não sobreposta). */
    _laidOut(rec, config, overlays) {
        return !rec.capacityDeferred && !rec.capacityBlocked && this._inTiling(rec, config) && !this._overlaid(rec, overlays);
    }

    _isGameWindow(win) {
        if (!this._settings.launchFullscreenWorkspace)
            return false;
        try {
            return isGameLaunch(win, this._host.applicationInfo?.(win));
        } catch {
            return isGameLaunch(win);
        }
    }

    _decide(rec, config) {
        const win = rec.win;
        if (win.minimized)
            return 'minimizada';
        if (this._fullscreenLaunch.pending(win))
            return this._fullscreenLaunch.redirecting(win) ? 'a abrir noutro workspace' : 'a abrir em ecrã inteiro';
        if (isLaunchHelper(win))
            return 'janela auxiliar do jogo';
        if (this._settings.launchFullscreenWorkspace && (this._fullscreenLaunch.isolated(win) || this._isGameWindow(win)))
            return 'janela em workspace dedicado';
        // Janela que existe mas não se vê (escondida pela app, minúscula): não ocupa um slot.
        // Reavaliado a cada layout, nunca é uma decisão permanente.
        // Janela que acabou de aparecer: o Shell ainda pode não a dar como "visível"
        // no `map`; sem isto ela só seria colocada mais tarde (abria no centro e saltava).
        const fresh = rec.mappedAt && this._now() - rec.mappedAt < FRESH_MS;
        if (!this._isDisplayed(win, fresh))
            return 'oculta';
        rec.wasChooser = isFileChooser(win);
        if (win.get_transient_for() || win.is_attached_dialog() || rec.wasChooser)
            return 'flutuante (diálogo)';
        const floating = this._floating.isFloating(rec, config);
        if (floating === null) {
            // A regular window can already be maximized at login, before the
            // floating policy has cached its class. Reserve it provisionally
            // without changing its state or caching rules while maximized.
            if (isOverlay(win) && autoFloatReason(win, config) === null)
                return 'tiling (maximizada ou fullscreen: lugar reservado, janela não tocada)';
            return 'indeterminada';
        }
        if (floating)
            return `flutuante (${rec.override === 'float' ? 'escolha do utilizador' : rec.autoReason})`;
        if (isHandsOff(win))
            return 'tiling (maximizada ou fullscreen: lugar reservado, janela não tocada)';
        return 'tiling';
    }

    _isDisplayed(win, fresh = false) {
        try {
            if (!fresh && typeof win.showing_on_its_workspace === 'function' && !win.showing_on_its_workspace())
                return false;
            const frame = win.get_frame_rect();
            return frame.width >= MIN_VISIBLE_PX && frame.height >= MIN_VISIBLE_PX;
        } catch {
            return true;
        }
    }

    /** Remove registos de janelas que já não existem mas de que não chegámos a receber o 'unmanaging'. */
    _sweepStale() {
        for (const [id, rec] of [...this._records]) {
            try {
                if (typeof rec.win.get_compositor_private === 'function' && !rec.win.get_compositor_private()) {
                    this._host.log(`janela ${id}: já não existe, registo removido`);
                    this._unregister(id);
                }
            } catch (e) {
                this._host.logError(e);
            }
        }
    }

    /** Reavaliações tardias depois de abrir uma janela: curam estados transitórios (arranque, janelas fantasma). */
    _scheduleLateLayouts() {
        if (this._lateSource)
            return;
        // Apps lentas (Firefox no arranque) repõem o seu próprio tamanho/posição segundos
        // depois de abrir: várias reavaliações espaçadas voltam a pô-las no sítio.
        const delays = LATE_LAYOUT_MS;
        const step = i => {
            this._lateSource = this._host.addTimeout(delays[i], () => {
                this._lateSource = 0;
                if (!this._enabled)
                    return;
                if (i + 1 < delays.length)
                    step(i + 1);
                // No arranque ficam duas reavaliações em vez de seis; o debounce
                // absorve-as se o Mutter já tiver pedido layout nesse instante.
                if (!this._host.startupBusy?.() || i === 1 || i === delays.length - 1)
                    this.scheduleLayout();
            });
        };
        step(0);
    }

    _groupOf(rec, config) {
        const participants = [];
        const overlays = this._overlayIndex();
        for (const r of this._records.values()) {
            try {
                if (this._laidOut(r, config, overlays))
                    participants.push(r);
            } catch (e) {
                this._host.logError(e);
            }
        }
        for (const group of buildGroups(participants, this._settings.openSide === 'left').values()) {
            if (group.records.includes(rec))
                return group;
        }
        return null;
    }

    /** Converte o último redimensionamento manual em proporções preservadas. */
    _learnPending(groups, config) {
        const pending = this._pendingLearn;
        this._pendingLearn = null;
        const rec = pending ? this._records.get(pending.id) : null;
        if (!rec)
            return;

        const frame = rec.win.get_frame_rect();
        const resized = Math.abs(frame.width - pending.width) > RESIZE_TOLERANCE ||
            Math.abs(frame.height - pending.height) > RESIZE_TOLERANCE;
        if (!resized)
            return;

        for (const group of groups.values()) {
            if (!group.records.includes(rec))
                continue;
            const area = this._monitors.workAreaOf(rec.win);
            if (area) {
                this._engine.learnFromResize(group.records, area, config, rec);
                this._engine.normalize(group.records, area, config);
            }
            return;
        }
    }

    // ---- Tamanhos mínimos revelados pelas janelas -----------------------

    /**
     * Depois de libertar as janelas, confirma que chegaram ao destino; se algum
     * cliente ignorou o primeiro pedido, repete-o (duas vezes, no máximo).
     */
    // ---- Janela trazida para a frente durante fullscreen/maximizada ------

    /**
     * Janela de tiling trazida por cima de um fullscreen: o Shell mostra-a logo no sítio
     * antigo, a 100 %, antes de a animação de aparecer arrancar (era o "corte" do início).
     * Fica transparente já, de forma síncrona; a animação (ou o fim do tratamento) repõe-na.
     */
    _preHide() {
        try {
            if (!this._enabled || this._grab || !this._settings.tilingEnabled || !this._settings.focusResizeEnabled ||
                !this._settings.animationsEnabled)
                return;
            const win = this._host.display.focus_window;
            const rec = win ? this._records.get(win.get_id()) : null;
            if (!rec || rec.overlayShown || rec.preHidden || this._suppressBroughtFocus(rec) ||
                win.minimized || isHandsOff(win))
                return;
            if (!this._inTiling(rec, this._settings.snapshot()) || !this._overlaid(rec))
                return;
            rec.preHidden = true;
            this._host.setOpacity?.(win, 0);
        } catch (e) {
            this._host.logError(e);
        }
    }

    _unHide() {
        for (const rec of this._records.values()) {
            if (!rec.preHidden)
                continue;
            rec.preHidden = false;
            if (!rec.appearing)
                this._host.setOpacity?.(rec.win, 255); // não houve animação: nunca fica invisível
            rec.appearing = false;
        }
    }

    _scheduleFocus() {
        if (this._host.sleepPaused?.())
            return;
        this._preHide();
        if (this._focusSource || !this._enabled) {
            if (!this._focusSource)
                this._unHide();
            return;
        }
        this._focusSource = this._host.addTimeout(1, () => {
            this._focusSource = 0;
            try {
                this._onFocusChanged();
            } finally {
                this._unHide();
            }
        });
    }

    _suppressBroughtFocus(rec) {
        return rec.sendingBack || (rec.sendBackUntil ?? 0) > this._now();
    }

    /**
     * Com outra janela em fullscreen/maximizada, trazer uma janela que estava em
     * tiling (por exemplo, pela barra de tarefas) mostra-a flutuante num tamanho
     * normal 16:9 em vez de ficar presa no seu slot. Só dentro do intervalo de
     * número de janelas escolhido nas preferências. Acontece uma vez por episódio.
     */
    _onFocusChanged(newWin = null) {
        if (!this._enabled || this._grab || !this._settings.tilingEnabled || !this._settings.focusResizeEnabled)
            return;
        try {
            const win = this._host.display.focus_window;
            const rec = win ? this._records.get(win.get_id()) : null;
            if (!rec || rec.overlayShown || this._suppressBroughtFocus(rec) || win.minimized || isHandsOff(win))
                return;
            const config = this._settings.snapshot();
            if (!this._inTiling(rec, config) || !this._overlaid(rec))
                return;

            const workspace = this._workspaceOf(rec);
            const monitor = this._monitors.monitorOf(win);
            let count = 0;
            for (const other of this._records.values()) {
                if (this._workspaceOf(other) === workspace && this._monitors.monitorOf(other.win) === monitor &&
                    this._participates(other, config))
                    count++;
            }
            const {focusResizeMin: min, focusResizeMax: max} = this._settings;
            if (count < min || count > max) {
                this._host.log(`janela ${rec.id}: trazida com overlay mas ${count} janela(s) fora do intervalo ${min}-${max}`);
                return;
            }
            const area = this._monitors.workAreaOf(win);
            if (!area)
                return;
            // Posição normal da janela (a que tinha antes do tiling); sem ela, 16:9 centrada.
            const wanted = restoreFrame(rec.original, area, undefined, this._settings.normalWindowSize);
            const minimum = minimumFrameSize(rec);
            const width = Math.min(area.width, Math.max(wanted.width, minimum?.width ?? 0));
            const height = Math.min(area.height, Math.max(wanted.height, minimum?.height ?? 0));
            const sized = clampToArea({width, height, x:wanted.x - Math.round((width-wanted.width)/2),
                y:wanted.y - Math.round((height-wanted.height)/2)}, area);
            const frame = this._avoidBrought(rec, sized, area, workspace, monitor);
            // Parte do slot de tiling (último sítio planeado); a geometria actual pode já ser outra.
            const slot = rec.overlaySlot ?? rec.lastTarget;
            const current = slot ? {...slot} : win.get_frame_rect();
            this._animator.cancel(win);
            rec.overlayShown = true;
            rec.broughtFrame = frame;
            this._setAbove(rec, true);
            this._notifyState();
            win.move_resize_frame(false, frame.x, frame.y, frame.width, frame.height);
            this._host.log(`janela ${rec.id}: animação de aparecer (minimizada=${win.minimized}, ${this._now()} ms)`);
            if (this._dockArrivals.has(rec)) {
                rec.appearing = true; // the explicit dock move owns the visual handoff
            } else if (win === newWin && !rec.openVisualConsumed && this._host.wantsDockOpen?.(win)) {
                this._animateOpen(rec);
                rec.appearing = rec.openAwait || rec.openVisualConsumed;
            } else {
                rec.appearing = this._animator.appear(rec, frame, 1.5, current);
            }
            if (rec.openHidden && !rec.appearing)
                this._host.setOpacity?.(win, 255);
            if (!rec.openAwait)
                rec.openHidden = false;
            this._host.log(`janela ${rec.id} (${win.get_wm_class()}): trazida durante fullscreen/maximizada -> ` +
                `${frame.width}x${frame.height}+${frame.x}+${frame.y} (${count} janelas; original ` +
                `${rec.original ? `${rec.original.width}x${rec.original.height}+${rec.original.x}+${rec.original.y}` : 'desconhecida'})`);
            this._verifyBrought(rec, frame, 1);
        } catch (e) {
            this._host.logError(e);
        }
    }

    /**
     * Uma segunda (terceira…) janela trazida durante o mesmo fullscreen não pode ficar
     * em cima das que já foram trazidas: procura uma posição livre e, na falta dela,
     * desloca-a em cascata.
     */
    _avoidBrought(rec, wanted, area, workspace, monitor) {
        const shown = [];
        for (const other of this._records.values()) {
            if (other !== rec && other.overlayShown && !other.win.minimized &&
                this._workspaceOf(other) === workspace && this._monitors.monitorOf(other.win) === monitor)
                shown.push(other.win.get_frame_rect());
        }
        const covered = (a, b) => {
            const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
            const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
            return w > 0 && h > 0 ? (w * h) / (a.width * a.height) : 0;
        };
        const free = candidate => !shown.some(f => covered(candidate, f) > 0.35);
        if (free(wanted))
            return wanted;
        for (let i = 0; i < 6; i++) {
            const spot = spreadSlot(i, 6, area, this._settings.normalWindowSize);
            const slot = clampToArea({...spot, width:wanted.width, height:wanted.height}, area);
            if (free(slot))
                return slot;
        }
        return centredFrame(wanted, area, shown.length);
    }

    /** Confirma que a janela trazida ficou onde se pediu (e dentro do ecrã); repete até 2 vezes. */
    _verifyBrought(rec, frame, attempt) {
        this._host.addTimeout(VERIFY_MS, () => {
            try {
                if (!this._enabled || !this._settings.tilingEnabled || !rec.overlayShown ||
                    rec.broughtFrame !== frame || this._records.get(rec.id) !== rec ||
                    !this._overlaid(rec) || this._grab || rec.win.minimized || isHandsOff(rec.win))
                    return;
                const actual = rec.win.get_frame_rect();
                const area = this._monitors.workAreaOf(rec.win);
                const outside = area && (actual.x < area.x - 2 || actual.y < area.y - 2 ||
                    actual.x + actual.width > area.x + area.width + 2 ||
                    actual.y + actual.height > area.y + area.height + 2);
                if (!outside && sameRect(actual, frame, RESIZE_TOLERANCE))
                    return;
                this._host.log(`janela ${rec.id}: trazida (tentativa ${attempt}) pedido ` +
                    `${frame.width}x${frame.height}+${frame.x}+${frame.y}, obtido ` +
                    `${actual.width}x${actual.height}+${actual.x}+${actual.y}`);
                if (attempt < 3) {
                    rec.win.move_resize_frame(false, frame.x, frame.y, frame.width, frame.height);
                    this._verifyBrought(rec, frame, attempt + 1);
                }
            } catch (e) {
                this._host.logError(e);
            }
        });
    }

    _scheduleReleaseVerify() {
        if (this._releaseVerifySource)
            return;
        let attempt = 0;
        const run = () => {
            this._releaseVerifySource = 0;
            if (!this._enabled || this._settings.tilingEnabled || this._grab)
                return;
            attempt++;
            let again = false;
            for (const rec of this._records.values()) {
                const target = rec.releaseTarget;
                if (!target)
                    continue;
                try {
                    if (rec.win.minimized || isHandsOff(rec.win)) {
                        rec.releaseTarget = null;
                        continue;
                    }
                    const actual = rec.win.get_frame_rect();
                    if (sameRect(actual, target, RESIZE_TOLERANCE)) {
                        rec.releaseTarget = null;
                        continue;
                    }
                    this._host.log(`libertar (tentativa ${attempt}): janela ${rec.id} pedido ` +
                        `${target.width}x${target.height}+${target.x}+${target.y}, obtido ` +
                        `${actual.width}x${actual.height}+${actual.x}+${actual.y}`);
                    if (attempt < 3) {
                        rec.win.move_resize_frame(false, target.x, target.y, target.width, target.height);
                        again = true;
                    } else {
                        rec.releaseTarget = null; // desiste: o utilizador manda
                    }
                } catch (e) {
                    this._host.logError(e);
                    rec.releaseTarget = null;
                }
            }
            if (again)
                this._releaseVerifySource = this._host.addTimeout(VERIFY_SETTLE_MS, run);
        };
        this._releaseVerifySource = this._host.addTimeout(VERIFY_MS, run);
    }

    _scheduleVerify() {
        if (this._verifySource)
            return;
        this._verifySource = this._host.addTimeout(VERIFY_MS, () => {
            this._verifySource = 0;
            this._verifyStep(1);
        });
    }

    _cancelOccupiedCheck(rec) {
        if (rec.occupiedSource) {
            this._host.removeTimeout(rec.occupiedSource);
            rec.occupiedSource = 0;
        }
    }

    _canCheckOccupancy(rec) {
        return this._enabled && this._settings.tilingEnabled && !this._host.sleepPaused?.() &&
            !this._host.nativeSizeBusy?.() && !this._inLayout && !this._grab && !this._divider && !this._host.grabActive?.() &&
            this._records.get(rec.id) === rec && rec.lastTarget && !rec.capacityDeferred &&
            !rec.capacityBlocked && !rec.tabHidden && !rec.overlayShown &&
            !rec.win.minimized && !isHandsOff(rec.win) &&
            !this._host.overviewVisible?.() && this._workspaceOf(rec) === this._activeWorkspaceIndex();
    }

    // A tile can grow long after map (e.g. Electron raises its content
    // minimum). Check two matching painted geometry samples, not only the
    // resize timer for freshly opened apps. No sample becomes a learned minimum.
    _scheduleOccupiedCheck(rec) {
        try {
            if (rec.occupiedSource || !this._canCheckOccupancy(rec))
                return;
            const actual = rec.win.get_frame_rect(), target = rec.lastTarget;
            if (actual.width <= target.width + RESIZE_TOLERANCE && actual.height <= target.height + RESIZE_TOLERANCE)
                return;
        } catch (error) {
            this._host.logError(error);
            return;
        }
        let prior = null, tries = 0;
        const schedule = () => {
            rec.occupiedSource = this._host.addTimeout(OCCUPANCY_CHECK_MS, check);
        };
        const check = () => {
            rec.occupiedSource = 0;
            try {
                if (!this._canCheckOccupancy(rec))
                    return;
                const observation = this._tileIntrusion(rec);
                if (observation?.waiting) {
                    prior = null;
                } else if (!observation) {
                    return;
                } else if (prior && sameRect(prior, observation.actual, 1)) {
                    if (this._reservePaintedIntrusion(rec, observation))
                        this.scheduleLayout();
                    return;
                } else {
                    prior = observation.actual;
                }
                if (++tries < OCCUPANCY_CHECK_LIMIT)
                    schedule();
            } catch (error) {
                this._host.logError(error);
            }
        };
        schedule();
    }

    _tileIntrusion(rec) {
        const {win, lastTarget:target} = rec;
        const workspace = win.get_workspace();
        const monitor = win.get_monitor();
        if (!target || !workspace || monitor < 0 || win.minimized || isHandsOff(win))
            return null;
        const actual = win.get_frame_rect();
        const width = actual.width > target.width + RESIZE_TOLERANCE;
        const height = actual.height > target.height + RESIZE_TOLERANCE;
        if (!width && !height)
            return null;
        const others = [...this._records.values()].filter(other => other !== rec && other.lastTarget &&
            !other.win.minimized && !isHandsOff(other.win) && !other.capacityBlocked &&
            !other.capacityDeferred && !other.tabHidden && !other.overlayShown &&
            other.win.get_monitor() === monitor && other.win.get_workspace() === workspace);
        const overlaps = (a,b) =>
            Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x) > RESIZE_TOLERANCE &&
            Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y) > RESIZE_TOLERANCE;
        if (!others.length)
            return null;
        const area = this._monitors.workAreaOf(win);
        const outOfBounds = area && ((width && (actual.x < area.x - 2 || actual.x+actual.width > area.x+area.width+2)) ||
            (height && (actual.y < area.y - 2 || actual.y+actual.height > area.y+area.height+2)));
        if (!outOfBounds && !others.some(other => overlaps(actual, other.lastTarget) && !overlaps(target, other.lastTarget)))
            return null;
        // Mutter distinguishes the frame from the attached buffer. Ignore
        // a proposed target still drawn at the prior allocation/position.
        const actor = win.get_compositor_private?.();
        const buffer = win.get_buffer_rect?.();
        if (!actor?.mapped || !buffer || !['x','y','width','height'].every(k => Math.abs(actor[k]-buffer[k]) <= 3) ||
            Math.abs(actual.width-buffer.width) > 192 || Math.abs(actual.height-buffer.height) > 192 ||
            Math.abs(actual.x-buffer.x) > 192 || Math.abs(actual.y-buffer.y) > 192)
            return {waiting:true};
        const client = win.frame_rect_to_client_rect?.(actual);
        if (client && !sameRect(client, buffer, 8))
            return {waiting:true};
        return {actual:{...actual}, width, height, monitor, workspace};
    }

    _reservePaintedIntrusion(rec, observation) {
        const {actual, width, height, workspace, monitor} = observation;
        const hint = hintedFrameMinimum(rec.win);
        const previous = rec.layoutPressure;
        const next = {
            width:width ? actual.width : (previous?.width ?? 0),
            height:height ? actual.height : (previous?.height ?? 0),
            workspace, monitor, confirmed:true, hints:{width:hint?.width ?? 0,height:hint?.height ?? 0},
        };
        if (previous?.confirmed && previous.workspace === workspace && previous.monitor === monitor &&
            previous.width === next.width && previous.height === next.height)
            return false;
        rec.layoutPressure = next;
        const fmt = r => `${r.width}x${r.height}`;
        this._host.log(`layout: janela ${rec.id} ocupação confirmada ${fmt(next)} (pedido ${fmt(rec.lastTarget)}; real ${fmt(actual)})`);
        return true;
    }

    _stabilizeOpeningCapacity(newcomer) {
        const workspace = newcomer.win.get_workspace();
        const monitor = newcomer.win.get_monitor();
        let confirmed = false;
        for (const rec of this._records.values()) {
            if (!rec.lastTarget || rec.capacityDeferred || rec.capacityBlocked ||
                rec.win.get_workspace() !== workspace || rec.win.get_monitor() !== monitor)
                continue;
            const observation = this._tileIntrusion(rec);
            if (observation && !observation.waiting) {
                // A 1060×968 window refusing width 896 has not refused
                // height 480 if only width was requested. Reserving its
                // whole footprint here prevents the alternate orientation
                // from being tried. The retry still checks the real buffers.
                this._reservePaintedIntrusion(rec, observation);
                confirmed = true;
            }
        }
        return confirmed;
    }

    _rememberOccupiedSpace(rec, actual, target, from, hint, min) {
        // This is NOT a learned minimum. A missed configure can leave a
        // full-size old surface covering a newly opened window. Reserve its
        // currently occupied axis for this layout, but never relocate old
        // windows or use this as evidence for automatic workspace overflow.
        if (!from)
            return false;
        const {win} = rec;
        const workspace = win.get_workspace();
        const monitor = win.get_monitor();
        const collides = [...this._records.values()].some(other => {
            const t = other.lastTarget;
            return other !== rec && t && !other.capacityDeferred &&
                (this._isCapacityNewcomer(rec) || this._isCapacityNewcomer(other)) &&
                !other.win.minimized && other.win.get_monitor() === monitor && other.win.get_workspace() === workspace &&
                Math.min(actual.x + actual.width, t.x + t.width) - Math.max(actual.x,t.x) > RESIZE_TOLERANCE &&
                Math.min(actual.y + actual.height,t.y + t.height) - Math.max(actual.y,t.y) > RESIZE_TOLERANCE;
        });
        if (!collides)
            return false;
        const observed = {...rec.layoutPressure, workspace, monitor,
            hints:{width:hint?.width ?? 0,height:hint?.height ?? 0}};
        let changed = false;
        for (const axis of ['width','height']) {
            const stable = Math.abs(rec.seen[axis] - actual[axis]) <= 1;
            const oversized = actual[axis] > Math.max(hint?.[axis] ?? 0,min[axis],target[axis]) + RESIZE_TOLERANCE;
            const bound = stable && oversized ? actual[axis] : (observed[axis] ?? 0);
            changed ||= bound !== (rec.layoutPressure?.[axis] ?? 0);
            observed[axis] = bound;
        }
        if (changed)
            rec.layoutPressure = observed;
        return changed;
    }

    _verifyStep(step) {
        if (this._host.nativeSizeBusy?.() || !this._enabled || this._grab || this._divider || !this._settings.tilingEnabled)
            return;

        const config = this._settings.snapshot();
        let suspicious = false;
        let learned = false;
        let recheck = false;
        let under = false;
        for (const rec of this._records.values()) {
            try {
                if (!rec.lastTarget || rec.win.minimized || isHandsOff(rec.win) || !this._laidOut(rec, config)) {
                    rec.seen = null;
                    continue;
                }
                const actual = rec.win.get_frame_rect();
                const target = rec.lastTarget;
                if (step === 2 && (!rec.seen || !sameRect(rec.seen.target, target, 0))) {
                    recheck ||= !!rec.seen && !!rec.resizeAttempt && !sameRect(actual, target, RESIZE_TOLERANCE);
                    rec.seen = null;
                    continue;
                }
                if (step === 1 && !sameRect(actual, target, RESIZE_TOLERANCE)) {
                    this._host.log(`verificação: janela ${rec.id} (${rec.win.get_wm_class()}) pedido ` +
                        `${target.width}x${target.height}+${target.x}+${target.y}, obtido ` +
                        `${actual.width}x${actual.height}+${actual.x}+${actual.y}`);
                }
                if (step === 1 && (actual.width < target.width - RESIZE_TOLERANCE ||
                    actual.height < target.height - RESIZE_TOLERANCE))
                    under = true;
                const overW = actual.width > target.width + RESIZE_TOLERANCE;
                const overH = actual.height > target.height + RESIZE_TOLERANCE;
                if (!overW && !overH) {
                    // A client that now accepts a smaller size disproves an old observation.
                    const min = rec.minSize;
                    if (min) {
                        if (actual.width + RESIZE_TOLERANCE < min.width)
                            min.width = 0;
                        if (actual.height + RESIZE_TOLERANCE < min.height)
                            min.height = 0;
                    }
                    rec.seen = null;
                    rec.resizeAttempt = null;
                    continue;
                }
                suspicious = true;
                if (step === 1) {
                    rec.seen = {width: actual.width, height: actual.height, target: {...target}};
                    // Antes de concluir que a janela "não encolhe", pede-se outra vez: uma app
                    // ocupada (ao acordar da suspensão) pode simplesmente ter ignorado o pedido.
                    rec.win.move_resize_frame(false, target.x, target.y, target.width, target.height);
                    continue;
                }
                const attempt = rec.resizeAttempt;
                const from = attempt && sameRect(attempt.target, target, 0) ? attempt.from : null;
                const hint = hintedFrameMinimum(rec.win);
                const min = rec.minSize ?? {width: 0, height: 0};
                const next = {...min};
                const oldHints = rec.minSizeHints ?? {width:0, height:0};
                const nextHints = {...oldHints};
                for (const axis of ['width', 'height']) {
                    if (actual[axis] + RESIZE_TOLERANCE < min[axis])
                        next[axis] = 0;
                    // Two equal readings are not enough: a busy Wayland client can still
                    // be showing its old buffer. Only learn a fallback if it demonstrably
                    // shrank part of the way, but stopped above the requested size.
                    const advertised = hint?.[axis] ?? 0;
                    if (from && actual[axis] > Math.max(advertised, target[axis]) + RESIZE_TOLERANCE &&
                        actual[axis] < from[axis] - RESIZE_TOLERANCE &&
                        Math.abs(rec.seen[axis] - actual[axis]) <= 1) {
                        next[axis] = actual[axis];
                        nextHints[axis] = advertised;
                    }
                }
                if (next.width !== min.width || next.height !== min.height ||
                    nextHints.width !== oldHints.width || nextHints.height !== oldHints.height) {
                    rec.minSize = next;
                    rec.minSizeHints = nextHints;
                    learned = true;
                }
                if ((overW && hint?.width > target.width + RESIZE_TOLERANCE) ||
                    (overH && hint?.height > target.height + RESIZE_TOLERANCE))
                    learned = true;
                // A stubborn app may not emit size-changed at all on a
                // rejected configure, including the alternate layout.
                // Recheck the actually attached buffer on this second sample.
                const intrusion = this._tileIntrusion(rec);
                if (intrusion && !intrusion.waiting && rec.seen.width === actual.width &&
                    rec.seen.height === actual.height)
                    learned = this._reservePaintedIntrusion(rec, intrusion) || learned;
                else
                    learned = this._rememberOccupiedSpace(rec, actual, target, from, hint, next) || learned;
                rec.seen = null;
            } catch (e) {
                this._host.logError(e);
            }
        }

        if (step === 1 && under)
            this._retryUndersized(1);
        if (step === 1 && suspicious) {
            this._verifySource = this._host.addTimeout(VERIFY_SETTLE_MS, () => {
                this._verifySource = 0;
                this._verifyStep(2);
            });
            return;
        }
        if (learned)
            this.scheduleLayout();
        if (recheck)
            this._scheduleVerify();
    }

    /**
     * O Firefox a arrancar ignora o primeiro pedido de tamanho e fica a meio ecrã até ao
     * relayout tardio. Aqui o pedido repete-se a cada 300 ms (no máximo 12 vezes) enquanto a
     * janela estiver mais pequena do que o planeado.
     */
    _retryUndersized(attempt) {
        if (this._underSource)
            return;
        const cold = this._host.startupBusy?.();
        this._underSource = this._host.addTimeout(cold ? 650 : UNDER_RETRY_MS, () => {
            this._underSource = 0;
            if (this._host.nativeSizeBusy?.() || !this._enabled || this._grab || this._divider || !this._settings.tilingEnabled)
                return;
            const config = this._settings.snapshot();
            let again = false;
            for (const rec of this._records.values()) {
                try {
                    if (!rec.lastTarget || rec.win.minimized || isHandsOff(rec.win) || !this._laidOut(rec, config))
                        continue;
                    const actual = rec.win.get_frame_rect();
                    const t = rec.lastTarget;
                    const recent = rec.mappedAt && this._now() - rec.mappedAt < RECENT_MS;
                    if (recent && !cold)
                        again = true; // a app ainda pode mexer-se sozinha: continua a vigiar
                    if (recent && this._settings.debugLog) {
                        this._host.log(`diag ${rec.id} ${rec.win.get_wm_class()}: ` +
                            `alvo ${t.width}x${t.height}+${t.x}+${t.y} frame ${actual.width}x${actual.height}+${actual.x}+${actual.y} ` +
                            `${this._host.actorInfo?.(rec.win) ?? ''}`);
                    }
                    // Actor ficou com escala/deslocamento de uma animação que já acabou (ex.: a do Shell
                    // interrompida): a janela parece encolhida mesmo com o tamanho certo. Repõe.
                    const stuck = recent ? this._host.stuckTransform?.(rec.win) : null;
                    if (stuck) {
                        this._host.log(`vigia: transformação presa em ${rec.win.get_wm_class()} ` +
                            `(escala ${stuck.sx.toFixed(2)}x${stuck.sy.toFixed(2)}), reposta`);
                        this._host.resetTransform?.(rec.win);
                    }
                    const small = actual.width < t.width - RESIZE_TOLERANCE || actual.height < t.height - RESIZE_TOLERANCE;
                    const displaced = Math.abs(actual.x - t.x) > RESIZE_TOLERANCE || Math.abs(actual.y - t.y) > RESIZE_TOLERANCE;
                    if (small || (recent && displaced)) {
                        this._host.log(`vigia: janela ${rec.id} (${rec.win.get_wm_class()}) em ` +
                            `${actual.width}x${actual.height}+${actual.x}+${actual.y}, repete pedido ` +
                            `${t.width}x${t.height}+${t.x}+${t.y}`);
                        rec.win.move_resize_frame(false, t.x, t.y, t.width, t.height);
                        again = true;
                    }
                } catch (e) {
                    this._host.logError(e);
                }
            }
            if (again && attempt < (cold ? 5 : UNDER_RETRIES))
                this._retryUndersized(attempt + 1);
        });
    }

    // ---- Estado para a UI -----------------------------------------------

    _notifyState() {
        if (!this._enabled || this._listeners.size === 0)
            return;
        let manualChanges = false;
        let fullscreen = false;
        let brought = false;
        try {
            manualChanges = this.hasManualChanges();
            fullscreen = this.hasFullscreen();
            brought = this.broughtRecords().length > 0;
        } catch (e) {
            this._host.logError(e);
        }
        if (this._lastState?.manualChanges === manualChanges && this._lastState?.fullscreen === fullscreen &&
            this._lastState?.brought === brought)
            return;
        this._lastState = {manualChanges, fullscreen, brought};
        for (const callback of [...this._listeners]) {
            try {
                callback(this._lastState);
            } catch (e) {
                this._host.logError(e);
            }
        }
    }
}
