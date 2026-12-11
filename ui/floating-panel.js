// Barra superior flutuante, como a barra de tarefas flutuante do KDE Plasma: afastada das
// margens do ecrã e com os cantos arredondados. Sempre que há uma janela maximizada ou em
// fullscreen no monitor da barra (no workspace activo) volta a ficar colada ao topo (sem margens
// nem arredondamento); quando deixa de haver, flutua de novo.
//
// Só muda o estilo do Main.panel e o padding do panelBox (nunca janelas) e repõe tudo ao ser destruída.
// As alterações vão para um idle, nunca dentro do sinal de fullscreen do Mutter.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {isOverlay} from '../lib/policy.js';
import {PanelIslands} from './panel-islands.js';

const MARGIN_SIDE = 10;
const DOCK_DELAY_MS = 45;
const MORPH_MAX_MS = 160;
const MORPH_PROPERTIES = ['translation-x', 'translation-y', 'scale-x'];
const TOUCH_TOLERANCE = 2; // px: uma janela com o topo a esta distância da barra "encosta" nela

const BMS_UUID = 'blur-my-shell@aunetx';
const BMS_SCHEMA = 'org.gnome.shell.extensions.blur-my-shell.panel';

/** Definições do painel do Blur my Shell (ele desenha o fundo da barra), ou null se não existirem. */
function openBlurSettings() {
    const ext = Main.extensionManager?.lookup(BMS_UUID);
    if (!ext || ext.state !== 1) // ExtensionState.ENABLED
        return null;
    const source = Gio.SettingsSchemaSource.new_from_directory(`${ext.path}/schemas`,
        Gio.SettingsSchemaSource.get_default(), false);
    const schema = source.lookup(BMS_SCHEMA, true);
    if (!schema || !schema.has_key('corner-radius') || !schema.has_key('rounded-corners'))
        return null;
    return new Gio.Settings({settings_schema: schema});
}

export class FloatingPanel {
    /** @param {{openBlur?: () => object|null}} [options] (os testes injectam as definições do Blur my Shell) */
    constructor(settings, {openBlur = openBlurSettings, startupBusy = () => false,
        pendingOpeningUnmaximize = () => false, nativeSizeBusy = () => false} = {}) {
        this._settings = settings;
        this._openBlur = openBlur;
        this._startupBusy = startupBusy;
        this._pendingOpeningUnmaximize = pendingOpeningUnmaximize;
        this._nativeSizeBusy = nativeSizeBusy;
        this._panel = Main.panel;
        this._saved = null; // estado original do painel, guardado ao flutuar pela primeira vez
        this._floating = false;
        this._idle = 0;
        this._probe = 0;
        this._delayTimer = 0;
        this._dockReady = false;
        this._destroyed = false;
        this._initialized = false; // a 1.ª aplicação (ao ligar) não anima
        this._changedIds = ['changed::floating-panel', 'changed::floating-panel-radius', 'changed::tiling-enabled',
            'changed::floating-panel-top', 'changed::floating-panel-bottom', 'changed::animations-enabled',
            'changed::floating-panel-islands', 'changed::unmaximize-on-open', 'changed::panel-animations-enabled']
            .map(name => settings.gsettings.connect(name, () => this._updateLater()));
        this._fullscreenId = global.display.connect('in-fullscreen-changed', () => this._updateLater());
        this._visibilityId = Main.layoutManager.panelBox?.connect('notify::visible', () => this._updateLater());
        this._systemAnimations = St.Settings.get();
        const watchMotion = ['notify::enable-animations'];
        if (St.ReducedMotion)
            watchMotion.push('notify::reduced-motion');
        this._systemAnimationsIds = watchMotion.map(signal =>
            this._systemAnimations.connect(signal, () => this._updateLater()));
        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => this.wakeRefresh());
        // Janelas maximizadas/fullscreen: ouve cada janela (as existentes e as novas) e o workspace activo.
        this._watched = new Map();
        for (const actor of global.get_window_actors?.() ?? [])
            this._watch(actor.meta_window);
        this._createdId = global.display.connect('window-created', (_d, win) => {
            this._watch(win);
            this._updateLater();
        });
        // Mover/redimensionar à mão acaba aqui: é quando uma janela pode ter encostado à barra
        // (nunca a meio do arrasto, para não mudar a área de trabalho enquanto o Mutter o gere).
        this._grabEndId = global.display.connect('grab-op-end', () => this._updateLater());
        this._workspaceId = global.workspace_manager.connect('active-workspace-changed', () => this._updateLater());
        // O fundo do Blur my Shell fica dentro do panelBox (e portanto dentro do padding): recolocá-lo.
        this._addedId = Main.layoutManager.panelBox?.connect('child-added', () => this._alignBlurGroups());
        this._update();
    }

    _watch(win) {
        if (!win || this._watched.has(win))
            return;
        const ids = ['notify::fullscreen', 'notify::maximized-horizontally', 'notify::maximized-vertically',
            'notify::minimized', 'workspace-changed', 'unmanaged']
            .map(name => win.connect(name, () => {
                if (name === 'unmanaged')
                    this._unwatch(win);
                this._updateLater();
            }));
        this._watched.set(win, ids);
    }

    _unwatch(win) {
        const ids = this._watched.get(win);
        if (!ids)
            return;
        for (const id of ids)
            win.disconnect(id);
        this._watched.delete(win);
    }

    setSuppressed(suppressed) {
        if (this._destroyed || Boolean(this._suppressed) === suppressed)
            return;
        this._suppressed = suppressed;
        if (!suppressed) {
            this._updateLater();
            return;
        }
        this._clearDockDelay();
        this._resetMotion();
        this._dock();
    }

    /** Há uma janela maximizada (os 2 eixos) ou em fullscreen no monitor da barra, no workspace activo? */
    _covered() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (monitor?.inFullscreen)
            return true;
        const workspace = global.workspace_manager.get_active_workspace();
        for (const actor of global.get_window_actors?.() ?? []) {
            const win = actor.meta_window;
            if (!win || win.minimized || win.get_monitor() !== monitor?.index)
                continue;
            if (win.get_workspace?.() !== workspace && !win.is_on_all_workspaces?.())
                continue;
            if (isOverlay(win) && !this._pendingOpeningUnmaximize(win))
                return true;
            // Com o tiling desligado as janelas vão para onde o utilizador as pôr: se uma encostar à
            // barra (o topo dela a chegar ao fundo da barra flutuante), a barra recolhe. A distância
            // é medida à barra FLUTUANTE, não à actual, para não oscilar entre as duas posições.
            if (!this._settings.tilingEnabled && win.get_frame_rect().y <= monitor.y + this._settings.floatingPanelTop + this._panelHeight() + this._settings.floatingPanelBottom + TOUCH_TOLERANCE)
                return true;
        }
        return false;
    }

    /**
     * Px que a barra ocuparia a mais (topo + espaço abaixo) se estivesse flutuante, quando está colada:
     * o tiling usa sempre a área «com a barra flutuante», para não reorganizar as janelas (uma segunda
     * animação) cada vez que a barra cola ou descola.
     */
    dockedInset(monitor, area) {
        const primary = Main.layoutManager.primaryMonitor;
        if (this._destroyed || this._suppressed || !this._settings.floatingPanel || !area || monitor !== primary?.index)
            return 0;
        // Usa a área *publicada* pelo Mutter, não o estado visual da barra. A
        // strut do painel pode demorar um frame a chegar e não deve contar duas vezes.
        const extra = this._settings.floatingPanelTop + this._settings.floatingPanelBottom;
        return Math.min(extra, Math.max(0, primary.y + this._panelHeight() + extra - area.y));
    }

    _panelHeight() {
        return this._panel?.get_height?.() ?? 32;
    }

    /** O Blur my Shell desenha o fundo dentro do panelBox, que tem padding: deslocá-lo de volta. */
    _alignBlurGroups(reset = false) {
        if (this._suppressed && !reset)
            return;
        const box = Main.layoutManager.panelBox;
        if (!box)
            return;
        for (const child of box.get_children?.() ?? []) {
            if (child.get_name?.() !== 'bms-panel-backgroundgroup' && child.name !== 'bms-panel-backgroundgroup')
                continue;
            child.translation_x = reset || !this._floating ? 0 : -MARGIN_SIDE;
            child.translation_y = reset || !this._floating ? 0 : -this._settings.floatingPanelTop;
        }
    }

    interrupt() {
        if (this._idle)
            GLib.Source.remove(this._idle);
        this._idle = 0;
        this._clearDockDelay();
        this._resetMotion();
    }

    wakeRefresh() {
        this.interrupt();
        this._floatKey = null;
        this._initialized = false;
        this._updateLater();
    }

    refresh() {
        this._updateLater();
    }

    _updateLater() {
        if (this._idle || this._destroyed || this._suppressed)
            return;
        this._idle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._idle = 0;
            this._update();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearDockDelay() {
        if (this._delayTimer)
            GLib.Source.remove(this._delayTimer);
        this._delayTimer = 0;
    }

    _motionAllowed() {
        return !this._startupBusy() && this._settings.animationsEnabled &&
            this._settings.panelAnimationsEnabled !== false && this._systemAnimations.enable_animations &&
            (!St.ReducedMotion || this._systemAnimations.reducedMotion !== St.ReducedMotion.REDUCE);
    }

    _update() {
        if (this._destroyed || this._suppressed)
            return;
        const monitor = Main.layoutManager.primaryMonitor;
        const box = Main.layoutManager.panelBox;
        const fullscreen = Boolean(monitor?.inFullscreen);
        const enabled = this._settings.floatingPanel;
        const nativeBusy = enabled && !fullscreen && Boolean(this._nativeSizeBusy?.(monitor?.index));
        if (this._deferredBoxStyle && !nativeBusy && !this._morphing)
            this._commitDeferredBoxStyle();
        const want = enabled && !this._covered();
        const was = this._floating;
        const motion = this._motionAllowed();
        // Ecrã inteiro: o próprio Shell esconde a barra. Não animar um actor escondido.
        if (!fullscreen && enabled && this._initialized && motion && was && !want && !this._dockReady && !nativeBusy) {
            this._delayTimer ||= GLib.timeout_add(GLib.PRIORITY_DEFAULT, DOCK_DELAY_MS, () => {
                this._delayTimer = 0;
                this._dockReady = true;
                try {
                    this._update();
                } finally {
                    this._dockReady = false;
                }
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        this._clearDockDelay();

        const top = this._settings.floatingPanelTop;
        const bottom = this._settings.floatingPanelBottom;
        const radius = this._settings.floatingPanelRadius;
        const key = `${radius}|${top}|${bottom}|${this._settings.floatingPanelIslands}`;
        const newConfig = want && key !== this._floatKey;
        const animate = enabled && this._initialized && was !== want && motion && box?.visible &&
            !fullscreen && monitor?.width > 2 * MARGIN_SIDE;
        if (nativeBusy && was !== want && !animate)
            return;
        if (was !== want || newConfig) {
            const panel = this._panel;
            const dockStyle = this._saved ? this._saved.style : panel?.get_style?.() ?? null;
            // Guarda o estado visual actual, incluindo uma transição invertida a meio.
            const beginX = was ? MARGIN_SIDE : 0;
            const beginY = was ? this._floatTop : 0;
            const physical = this._deferredBoxStyle ?? {x: beginX, y: beginY};
            const old = animate && panel ? {
                x: physical.x + panel.translation_x,
                y: physical.y + panel.translation_y,
                width: (monitor.width - 2 * physical.x) * panel.scale_x,
                radius: this._paintedRadius ?? 0,
            } : null;
            this._resetMotion();

            // Animate the visible panel immediately. Keep its published work
            // area stable until Shell finishes the native window animation.
            const deferred = old && nativeBusy ? {x: beginX, y: beginY, style: undefined} : null;
            this._captureBoxStyle = deferred;
            try {
                if (want) {
                    this._floatKey = key;
                    this._floatTop = top;
                    this._float(radius, old?.radius ?? radius);
                } else {
                    this._dock();
                }
            } finally {
                this._captureBoxStyle = null;
            }
            if (old && panel) {
                this._deferredBoxStyle = deferred;
                const endX = want ? MARGIN_SIDE : 0;
                const endY = want ? top : 0;
                const endW = monitor.width - 2 * endX;
                const layoutX = deferred?.x ?? endX;
                const layoutY = deferred?.y ?? endY;
                const layoutW = monitor.width - 2 * layoutX;
                const toScale = endW / layoutW;
                const toY = endY - layoutY;
                this._motionPivot = panel.get_pivot_point();
                panel.set_pivot_point(0, 0);
                panel.translation_x = old.x - layoutX;
                panel.translation_y = old.y - layoutY;
                panel.scale_x = old.width / layoutW;
                this._morphing = true;
                const morph = this._shapeMorph = {
                    start: old.radius, end: want ? radius : 0,
                    scale: panel.scale_x, y: panel.translation_y, toScale, toY, dockStyle, signal: 0,
                };
                const prop = Math.abs(morph.scale - toScale) > 1e-6 ? 'scale-x' : 'translation-y';
                morph.signal = panel.connect?.(`notify::${prop}`, () => this._stepShape(morph)) ?? 0;
                this._paintShape(old.radius, morph);
                panel.ease({
                    translation_x: endX - layoutX, translation_y: toY, scale_x: toScale,
                    duration: Math.min(this._settings.animationDuration, MORPH_MAX_MS),
                    mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
                    onStopped: finished => {
                        if (!this._morphing || this._shapeMorph !== morph)
                            return;
                        if (finished === false)
                            this._resetMotion();
                        else
                            this._finishMotion();
                    },
                });
            }
        } else if (fullscreen || !box?.visible || !motion) {
            this._resetMotion();
        }
        this._initialized = true;
    }

    _setBoxStyle(style) {
        if (this._captureBoxStyle)
            this._captureBoxStyle.style = style;
        else
            Main.layoutManager.panelBox?.set_style(style);
    }

    _commitDeferredBoxStyle() {
        const deferred = this._deferredBoxStyle;
        if (!deferred)
            return;
        this._deferredBoxStyle = null;
        if (deferred.style !== undefined)
            Main.layoutManager.panelBox?.set_style(deferred.style);
        this._panel.set({translation_x: 0, translation_y: 0, scale_x: 1});
        if (this._motionPivot)
            this._panel.set_pivot_point(...this._motionPivot);
        this._motionPivot = null;
        this._alignBlurGroups();
    }

    _resetMotion() {
        const panel = this._panel;
        if (!panel)
            return;
        if (!this._morphing) {
            this._commitDeferredBoxStyle();
            return;
        }
        this._morphing = false;
        this._stopShapeWatch();
        for (const name of MORPH_PROPERTIES)
            panel.remove_transition(name);
        panel.set({translation_x: 0, translation_y: 0, scale_x: 1});
        this._commitDeferredBoxStyle();
        this._finishMotion();
    }

    _finishMotion() {
        this._morphing = false;
        const morph = this._shapeMorph;
        this._stopShapeWatch();
        this._shapeMorph = null;
        if (morph)
            this._paintShape(morph.end, morph);
        if (this._deferredBoxStyle) {
            if (!this._nativeSizeBusy?.(Main.layoutManager.primaryMonitor?.index))
                this._commitDeferredBoxStyle();
            this._islands?.settled();
            return;
        }
        if (this._motionPivot)
            this._panel.set_pivot_point(...this._motionPivot);
        this._motionPivot = null;
        this._islands?.settled();
    }

    _stopShapeWatch() {
        const morph = this._shapeMorph;
        if (morph?.signal) {
            this._panel.disconnect(morph.signal);
            morph.signal = 0;
        }
    }

    _stepShape(morph) {
        if (morph !== this._shapeMorph || !this._morphing)
            return;
        const dx = morph.scale - (morph.toScale ?? 1);
        const dy = morph.y - (morph.toY ?? 0);
        const remaining = Math.abs(dx) > 1e-6 ? (this._panel.scale_x - (morph.toScale ?? 1)) / dx :
            Math.abs(dy) > 1e-6 ? (this._panel.translation_y - (morph.toY ?? 0)) / dy : 0;
        const t = 1 - Math.max(0, Math.min(1, remaining));
        this._paintShape(Math.round((morph.start + (morph.end - morph.start) * t) * 2) / 2, morph);
    }

    _paintShape(radius, morph) {
        this._paintedRadius = radius;
        if (this._islands) {
            this._islands.setRadius(radius);
        } else if (this._panel) {
            const base = morph.dockStyle;
            const style = !this._floating && radius === 0 ? base : `${base ?? ''} border-radius: ${radius}px;`;
            if (this._panel.get_style() !== style)
                this._panel.set_style(style);
        }
    }

    _float(radius, paintedRadius = radius) {
        const panel = this._panel;
        const box = Main.layoutManager.panelBox;
        if (!panel)
            return;
        if (!this._saved) {
            this._saved = {
                style: panel.get_style?.() ?? null,
                boxStyle: box?.get_style?.() ?? null,
                corners: [panel._leftCorner, panel._rightCorner].map(c => c?.visible),
            };
        }
        // As margens do actor são ignoradas pelo painel no GNOME 51 (confirmado no journal); o
        // `padding` do contentor (panelBox) é respeitado pelo St e conta para a área de trabalho.
        this._setBoxStyle(`${this._saved.boxStyle ?? ''} padding: ${this._settings.floatingPanelTop}px ${MARGIN_SIDE}px ${this._settings.floatingPanelBottom}px ${MARGIN_SIDE}px;`);
        const islands = this._settings.floatingPanelIslands && PanelIslands.supported(panel);
        if (islands) {
            this._blurRestore();
            this._islands ??= new PanelIslands(panel, box);
            this._islands.apply(paintedRadius, this._saved.style);
        } else {
            this._destroyIslands();
            panel.set_style(`${this._saved.style ?? ''} border-radius: ${paintedRadius}px;`);
        }
        // Os cantos escuros do painel (se existirem) ficariam soltos à volta da barra flutuante.
        for (const corner of [panel._leftCorner, panel._rightCorner])
            corner?.hide();
        this._floating = true;
        this._paintedRadius = paintedRadius;
        this._alignBlurGroups();
        if (!islands)
            this._blurRound(radius);
        if (this._settings.debugLog)
            this._scheduleProbe(radius);
    }

    /**
     * O Blur my Shell desenha o fundo da barra (um rectângulo por baixo do painel) e tem o seu próprio
     * arredondamento: enquanto a barra flutua, o raio dele passa a ser o nosso e arredonda os 4 cantos
     * (rounded-corners: 0 = todos). Os valores originais guardam-se (também nas nossas definições,
     * para o caso de a sessão terminar a meio) e repõem-se ao deixar de flutuar.
     */
    _blurRound(radius) {
        let blur = null;
        try {
            blur = this._blur ?? this._openBlur();
        } catch (e) {
            console.error('[auto-tiler]', e);
        }
        if (!blur)
            return;
        this._blur = blur;
        if (!this._blurSaved) {
            const stale = this._settings.gsettings.get_string('floating-panel-bms-backup');
            const [r, c] = stale ? stale.split(',').map(Number) : [blur.get_int('corner-radius'), blur.get_int('rounded-corners')];
            this._blurSaved = {radius: r, corners: c};
            this._settings.gsettings.set_string('floating-panel-bms-backup', `${r},${c}`);
        }
        blur.set_int('corner-radius', radius);
        blur.set_int('rounded-corners', 0);
    }

    _blurRestore() {
        if (!this._blur || !this._blurSaved)
            return;
        try {
            this._blur.set_int('corner-radius', this._blurSaved.radius);
            this._blur.set_int('rounded-corners', this._blurSaved.corners);
            this._settings.gsettings.set_string('floating-panel-bms-backup', '');
        } catch (e) {
            console.error('[auto-tiler]', e);
        }
        this._blurSaved = null;
    }


    /** Diagnóstico (uma linha no journal): o que o painel fez de facto com as margens e o estilo. */
    _scheduleProbe(radius) {
        if (this._probe)
            GLib.Source.remove(this._probe);
        this._probe = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            this._probe = 0;
            try {
                const p = this._panel;
                const box = a => {
                    const b = a?.get_allocation_box?.();
                    return b ? `${Math.round(b.x1)},${Math.round(b.y1)}..${Math.round(b.x2)},${Math.round(b.y2)}` : '?';
                };
                const monitor = Main.layoutManager.primaryMonitor;
                console.log(`[auto-tiler] barra flutuante: raio=${radius} caixa-estilo="${Main.layoutManager.panelBox?.get_style?.()}" ` +
                    `painel=${box(p)} pai=${p.get_parent?.()?.name}:${box(p.get_parent?.())} ` +
                    `monitor=${monitor?.x},${monitor?.y} ${monitor?.width}x${monitor?.height} ` +
                    `bms=${this._blur ? `${this._blur.get_int('corner-radius')}/${this._blur.get_int('rounded-corners')}` : '-'} ` +
                    `filhos=[${(Main.layoutManager.panelBox?.get_children?.() ?? []).map(c => `${c.get_name?.() ?? c.name}@${Math.round(c.x)},${Math.round(c.y)}+${Math.round(c.translation_x ?? 0)},${Math.round(c.translation_y ?? 0)}`).join(' ')}] ` +
                    `estilo="${p.get_style?.()}" classes="${p.get_style_class_name?.()}" visivel=${p.visible}`);
            } catch (e) {
                console.error('[auto-tiler]', e);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _dock() {
        this._floating = false;
        this._paintedRadius = 0;
        this._alignBlurGroups(true);
        this._restore();
    }

    _destroyIslands() {
        this._islands?.destroy();
        this._islands = null;
    }

    _restore() {
        this._destroyIslands();
        const panel = this._panel;
        const saved = this._saved;
        if (!panel || !saved)
            return;
        this._blurRestore();
        panel.set_style(saved.style);
        this._setBoxStyle(saved.boxStyle);
        [panel._leftCorner, panel._rightCorner].forEach((corner, i) => {
            if (corner && saved.corners[i])
                corner.show();
        });
        this._saved = null;
    }

    destroy() {
        this._destroyed = true;
        if (this._idle)
            GLib.Source.remove(this._idle);
        this._idle = 0;
        if (this._probe)
            GLib.Source.remove(this._probe);
        this._probe = 0;
        if (this._delayTimer)
            GLib.Source.remove(this._delayTimer);
        this._delayTimer = 0;
        for (const id of this._changedIds)
            this._settings.gsettings.disconnect(id);
        global.display.disconnect(this._fullscreenId);
        if (this._visibilityId)
            Main.layoutManager.panelBox.disconnect(this._visibilityId);
        for (const id of this._systemAnimationsIds)
            this._systemAnimations.disconnect(id);
        global.display.disconnect(this._createdId);
        global.display.disconnect(this._grabEndId);
        global.workspace_manager.disconnect(this._workspaceId);
        if (this._addedId)
            Main.layoutManager.panelBox.disconnect(this._addedId);
        for (const win of [...this._watched.keys()])
            this._unwatch(win);
        Main.layoutManager.disconnect(this._monitorsId);
        this._floating = false;
        this._resetMotion();
        this._alignBlurGroups(true);
        this._restore();
    }
}
