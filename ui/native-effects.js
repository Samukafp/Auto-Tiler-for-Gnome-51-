// GNOME 51 chama _prepareAnimationInfo só para mudanças de tamanho que vai animar.
// Filtrar aqui (não em _shouldAnimateActor) deixa os restantes efeitos do Shell intactos.
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {SoloRestore} from './solo-restore.js';

export class NativeEffects {
    constructor(settings, restoreSolo, restoreTarget, startupBusy = () => false,
        requestSizeWobble = () => false, claimDockAutoUnmaximize = () => false) {
        this._wm = Main.wm;
        const original = this._wm?._prepareAnimationInfo;
        if (typeof original !== 'function' || original.length !== 4 || !Meta.SizeChange)
            return;
        this._original = original;
        this._solo = new SoloRestore(restoreTarget);
        // Pós-sinal: o Shell já criou as transições. Mantém os seus snapshots,
        // callbacks e cleanup, mas mostra-os menos tempo. Não reinicia o timeline.
        const pending = new WeakMap();
        const shellWm = global.window_manager;
        this._shellWm = shellWm;
        this._killId = shellWm.connect_after?.('kill-window-effects',
            (_shellwm, actor) => this._solo.cancel(actor)) ?? 0;
        try {
            this._sizeChangedId = shellWm.connect_after('size-changed', (_shellwm, actor) => {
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
            let skip = false;
            let solo = false;
            let cold = false;
            let maxSize = false;
            let restoring = false;
            let liveSpring = false;
            try {
                if (owner._patched)
                    owner._solo.cancel();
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
                        solo = settings.tilingEnabled && restoring &&
                            restoreSolo(actor.meta_window);
                        maxSize = [MAXIMIZE, UNMAXIMIZE].some(kind => kind !== undefined && kind === change);
                        cold = maxSize && startupBusy();
                        const skipConfigured = settings.tilingEnabled && settings.skipSizeChangeEffect;
                        skip = (settings.tilingEnabled && cold) || solo || (known && skipConfigured);
                        const system = St.Settings.get();
                        if ((maxSize || enteringFullscreen || leavingFullscreen) && !skipConfigured &&
                            !Main.layoutManager?._startingUp && !Main.overview?.visible &&
                            settings.animationsEnabled && system.enable_animations &&
                            (!St.ReducedMotion || system.reducedMotion !== St.ReducedMotion.REDUCE)) {
                            liveSpring = settings.wobblySize &&
                                requestSizeWobble(actor, rect, restoring || leavingFullscreen,
                                    enteringFullscreen, leavingFullscreen);
                            if (liveSpring)
                                skip = false; // keep a native transition to which the springs can bind
                            else if (maxSize && !cold) {
                                const duration = Math.min(320, Math.max(150, settings.animationDuration ?? 250));
                                const covered = owner._solo.begin(actor, rect,
                                    {followFrame: !solo, duration,
                                        earliestMs: restoring && settings.tilingEnabled ? 32 : 0});
                                skip ||= Boolean(covered);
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

    destroy() {
        this._solo?.cancel();
        if (this._sizeChangedId)
            this._shellWm.disconnect(this._sizeChangedId);
        if (this._killId)
            this._shellWm.disconnect(this._killId);
        this._sizeChangedId = 0;
        if (this._patched && this._wm._prepareAnimationInfo === this._patched)
            this._wm._prepareAnimationInfo = this._original;
        this._patched = null;
    }
}
