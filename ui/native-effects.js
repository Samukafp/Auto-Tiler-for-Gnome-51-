// GNOME 51 chama _prepareAnimationInfo só para mudanças de tamanho que vai animar.
// Filtrar aqui (não em _shouldAnimateActor) deixa os restantes efeitos do Shell intactos.
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {isLaunchHelper} from '../lib/policy.js';
import {SoloRestore} from './solo-restore.js';
import {NativeSizeGuard} from './native-size-guard.js';

export class NativeEffects {
    constructor(settings, restoreSolo, restoreTarget, startupBusy = () => false,
        requestSizeWobble = () => false, claimDockAutoUnmaximize = () => false,
        nativeSizeSettled = null, restoreTiled = () => false, decorateSizeSnapshot = null, attachSnapshotCorners = null,
        monitorSettling = () => false) {
        this._wm = Main.wm;
        const original = this._wm?._prepareAnimationInfo;
        if (typeof original !== 'function' || original.length !== 4 || !Meta.SizeChange)
            return;
        this._original = original;
        this._presented = new WeakMap();
        this._presentationIdle = 0;
        this._sizeGuard = nativeSizeSettled ? new NativeSizeGuard(nativeSizeSettled) : null;
        this._solo = new SoloRestore(restoreTarget, () => {
            if (this._patched)
                nativeSizeSettled?.();
        });
        // Pós-sinal: o Shell já criou as transições. Mantém os seus snapshots,
        // callbacks e cleanup, mas mostra-os menos tempo. Não reinicia o timeline.
        const pending = new WeakMap();
        const shellWm = global.window_manager;
        this._shellWm = shellWm;
        this._killId = shellWm.connect_after?.('kill-window-effects',
            (_shellwm, actor) => {
                // Mutter sends kill-window-effects synchronously before every
                // size-change. Remember only the visible bounds for this turn
                // of the event loop; always release the old snapshot now.
                try {
                    const shown = this._solo.visualFrame(actor);
                    if (shown) {
                        this._presented.set(actor, shown);
                        this._presentationIdle ||= GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                            this._presentationIdle = 0;
                            this._presented = new WeakMap();
                            return GLib.SOURCE_REMOVE;
                        });
                    }
                } catch {
                    // A disappearing actor may already be disposed.
                } finally {
                    this._solo.cancel(actor);
                    this._sizeGuard?.end(actor);
                }
            }) ?? 0;
        try {
            this._sizeChangedId = shellWm.connect_after('size-changed', (_shellwm, actor) => {
                this._sizeGuard?.sizeChanged(actor);
                const effect = pending.get(actor);
                pending.delete(actor);
                const info = effect?.info;
                if (!info || actor.__animationInfo !== info || !settings.animationsEnabled ||
                    (St.ReducedMotion && St.Settings.get().reducedMotion === St.ReducedMotion.REDUCE))
                    return;
                try {
                    const transitions = [];
                    for (const [part, props] of [[actor, ['scale-x', 'scale-y', 'translation-x', 'translation-y']],
                        [info.clone, ['x', 'y', 'scale-x', 'scale-y', 'opacity']]]) {
                        for (const prop of props) {
                            const transition = part?.get_transition(prop);
                            if (transition)
                                transitions.push(transition);
                        }
                    }
                    for (const transition of transitions) {
                        const duration = transition.get_duration();
                        if (duration > 80 && transition.get_elapsed_time() === 0)
                            transition.set_duration(effect.duration ?? Math.round(duration * effect.factor));
                    }
                } catch (e) {
                    console.error('[auto-tiler] duração de ecrã inteiro:', e);
                }
            });
        } catch {
            // Noutra implementação, mantém a duração nativa.
        }
        const owner = this;
        this._patched = function (shellwm, actor, rect, change) {
            if (isLaunchHelper(actor?.meta_window))
                return original.call(this, shellwm, actor, rect, change);
            let skip = false;
            let restoring = false;
            let liveSpring = false;
            try {
                const {MAXIMIZE, UNMAXIMIZE} = Meta.SizeChange;
                const maximizeChange = [MAXIMIZE, UNMAXIMIZE]
                    .some(kind => kind !== undefined && kind === change);
                const presented = maximizeChange && actor
                    ? owner._solo.visualFrame(actor) ?? owner._presented.get(actor)
                    : null;
                if (owner._patched && actor) {
                    owner._presented.delete(actor);
                    owner._solo.cancel(actor);
                }
                if (monitorSettling())
                    return original.call(this, shellwm, actor, rect, change);
                if (owner._patched && actor?.meta_window &&
                    !actor.__animationInfo && typeof shellwm?.completed_size_change === 'function') {
                    const {MAXIMIZE, UNMAXIMIZE, FULLSCREEN, UNFULLSCREEN} = Meta.SizeChange;
                    const known = [MAXIMIZE, UNMAXIMIZE, FULLSCREEN, UNFULLSCREEN]
                        .some(kind => kind !== undefined && kind === change);
                    // Na janela única, o tamanho correcto é o do slot. O crossfade nativo
                    // para o tamanho intermédio só introduz um segundo movimento.
                    restoring = UNMAXIMIZE !== undefined && change === UNMAXIMIZE;
                    const enteringFullscreen = FULLSCREEN !== undefined && change === FULLSCREEN;
                    const leavingFullscreen = UNFULLSCREEN !== undefined && change === UNFULLSCREEN;
                    if (restoring && claimDockAutoUnmaximize(actor.meta_window)) {
                        skip = true;
                    } else {
                        const skipConfigured = settings.tilingEnabled && settings.skipSizeChangeEffect;
                        skip = known && skipConfigured;
                        const system = St.Settings.get();
                        if (known && !skipConfigured &&
                            !Main.layoutManager?._startingUp && !Main.overview?.visible &&
                            settings.animationsEnabled && system.enable_animations &&
                            (!St.ReducedMotion || system.reducedMotion !== St.ReducedMotion.REDUCE)) {
                            if (enteringFullscreen || leavingFullscreen) {
                                liveSpring = settings.wobblySize &&
                                    requestSizeWobble(actor, rect, leavingFullscreen,
                                        enteringFullscreen, leavingFullscreen);
                                if (liveSpring)
                                    skip = false;
                            } else if (maximizeChange && !startupBusy()) {
                                // Restore the 2.5.1 single-tile path first. Its
                                // decision is independent of fast-unmaximize.
                                // Multiple tiles can still use their known slot
                                // rather than expose the intermediate float.
                                const tiled = restoring && settings.tilingEnabled &&
                                    (restoreSolo(actor.meta_window) || restoreTiled(actor.meta_window));
                                const preferCover = !settings.wobblySize || decorateSizeSnapshot;
                                if (preferCover || tiled) {
                                    const duration = settings.wobblySize
                                        ? Math.min(355, Math.max(200, settings.wobblySizeDuration ?? 270))
                                        : Math.min(320, Math.max(150, settings.animationDuration ?? 250));
                                    skip = Boolean(owner._solo.begin(actor, rect, {
                                        followFrame: !tiled, duration, presented,
                                        springStrength: settings.wobblySize ? settings.wobblySizeStrength : 0,
                                        decorate: settings.wobblySize ? decorateSizeSnapshot : null,
                                        corners: attachSnapshotCorners && ((snapshot) =>
                                            attachSnapshotCorners(actor, snapshot, restoring)),
                                        earliestMs: restoring && settings.tilingEnabled ? 48 : 0,
                                    }));
                                } else {
                                    liveSpring = settings.wobblySize &&
                                        requestSizeWobble(actor, rect, restoring, false, false);
                                }
                            }
                        }
                    }
                }
            } catch (e) {
                console.error('[auto-tiler] efeito de tamanho:', e);
            }
            if (!skip) {
                const result = original.call(this, shellwm, actor, rect, change);
                const {MAXIMIZE, UNMAXIMIZE, FULLSCREEN, UNFULLSCREEN} = Meta.SizeChange;
                const matches = (...kinds) => kinds.some(kind => kind !== undefined && kind === change);
                const factor = !liveSpring && matches(FULLSCREEN, UNFULLSCREEN) ? 0.72 : null;
                const duration = liveSpring ? (settings.wobblySizeDuration ?? 310) : null;
                if (matches(MAXIMIZE, UNMAXIMIZE) && actor?.__animationInfo)
                    owner._sizeGuard?.begin(actor, actor.__animationInfo);
                if (owner._sizeChangedId && (factor || duration) && actor?.__animationInfo?.clone)
                    pending.set(actor, {info:actor.__animationInfo, factor,duration});
                return result;
            }
            // Mesmo caminho do Shell 51 quando a animação é desactivada. Sem freeze, clones
            // ou completar a operação duas vezes.
            return shellwm.completed_size_change(actor);
        };
        this._wm._prepareAnimationInfo = this._patched;
    }

    ownsSizeCover(actor) {
        return this._solo?.covers(actor) ?? false;
    }

    nativeSizeBusy(monitor = null, includeCover = false) {
        return (this._sizeGuard?.busy(monitor) ?? false) ||
            (includeCover && (this._solo?.workAreaBusy(monitor) ?? false));
    }

    _clearPresentation() {
        if (this._presentationIdle)
            GLib.Source.remove(this._presentationIdle);
        this._presentationIdle = 0;
        this._presented = new WeakMap();
    }

    interrupt() {
        this._clearPresentation();
        this._sizeGuard?.clear(true);
        this._solo?.cancel();
    }

    destroy() {
        this._clearPresentation();
        this._sizeGuard?.clear();
        if (this._sizeChangedId)
            this._shellWm.disconnect(this._sizeChangedId);
        if (this._killId)
            this._shellWm.disconnect(this._killId);
        this._sizeChangedId = 0;
        if (this._patched && this._wm._prepareAnimationInfo === this._patched)
            this._wm._prepareAnimationInfo = this._original;
        this._patched = null;
        this._solo?.cancel();
    }
}
