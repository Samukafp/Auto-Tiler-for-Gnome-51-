// Animação visual de janelas (parte "Shell" da política de lib/animator.js).
//
// A geometria real da janela já mudou para o valor final. Aqui o actor da janela
// parte do aspecto antigo (translação + escala) e converge para o normal, por
// isso a animação nunca altera nem compete com a geometria real.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import {motionEnabled, transformedFrame} from '../lib/motion.js';
import {redrawDuringScreencast} from './recording-redraw.js';

const WAIT_OPEN_MS = 500; // aberturas: apps lentas (Nautilus) demoram a assumir o tamanho do tiling
const WAIT_BROUGHT_MS = 96; // escolher uma janela já aberta não espera o timeout de uma app nova
const SETTLE_MS = 64; // poucos frames estáveis, sem uma pausa visível na abertura
// aberturas: terminais e outras apps ajustam-se a uma grelha (não chegam ao pixel exacto do slot)
const OPEN_TOLERANCE_PX = 24;
const WAIT_MS = 120;
const FADE_OUT_WAIT_MS = 48;
const WAIT_RESIZE_MS = 250; // mudança de tamanho: espera que a app redesenhe (apps GTK4/Firefox demoram)

const OWNED_TRANSFORMS = ['translation-x', 'translation-y', 'scale-x', 'scale-y'];
const LAYOUT_MESH = 'auto-tiler-layout-spring';
const LayoutMesh = GObject.registerClass(class AutoTilerLayoutMesh extends Clutter.DeformEffect {
    _init(dx,dy) {
        super._init();
        this.dx = dx;
        this.dy = dy;
        this.phase = 0;
        this.set_n_tiles(12,12);
    }

    vfunc_modify_paint_volume() { return false; }

    vfunc_deform_vertex(w,h,v) {
        if (w <= 0 || h <= 0 || this.phase <= 0 || this.phase >= 1)
            return;
        const x = v.x/w, y = v.y/h, p = this.phase;
        const wave = Math.sin(2*Math.PI*p) * (1-p) ** 1.4;
        v.x += this.dx * (0.2 + 0.8*Math.sin(Math.PI*y)) * (2*x-1) * wave;
        v.y += this.dy * (0.2 + 0.8*Math.sin(Math.PI*x)) * (2*y-1) * wave;
    }
});

export class WindowAnimator {
    constructor(layoutWobble = () => false) {
        this._running = new Map(); // Meta.Window -> {actor, destroyId}
        this._layoutWobble = layoutWobble;
    }

    /** Respeita a definição de animações do GNOME. */
    allowed() {
        try {
            return motionEnabled(null, St.Settings.get(), St.ReducedMotion?.REDUCE);
        } catch {
            return false;
        }
    }

    /**
     * @param {boolean} wait só arranca quando o actor já está no sítio novo (regressos ao slot):
     *   antes disso o actor ainda mostra a janela no sítio ANTIGO e a transformação aparecia
     *   deslocada para o lado oposto durante alguns frames (a janela "piscava" noutro canto).
     */
    animate(win, from, to, ms, fade = false, soft = false, wait = false, visible = null) {
        if (visible) {
            this._visibleReturn(win, from, to, ms, visible.insets);
            return;
        }
        const actor = win.get_compositor_private();
        if (!actor || to.width <= 0 || to.height <= 0)
            return;

        // Se já havia uma animação a meio, continua a partir de onde a janela VAI no
        // ecrã (em vez de saltar para o fim e recomeçar): é o que evita os "solavancos"
        // quando o layout muda várias vezes seguidas.
        const previous = this._running.get(win);
        if (previous && previous.actor === actor && previous.pending && previous.fade === 0 && fade !== 0) {
            // Janela a abrir (escondida à espera do tamanho final) e o layout pede-lhe um movimento:
            // não se anima (viu-se a janela a "viajar" desde o ecrã inteiro); só se actualiza o
            // destino, e o fade de abertura aparece já no sítio certo.
            previous.to = {...to};
            return;
        }
        if (previous && previous.actor === actor && previous.pending) {
            if (previous.visible) {
                this.cancel(win);
            } else {
                this._abortPending(previous);
                this._running.delete(win);
            }
            // Abertura interrompida a meio da espera: a janela estava escondida (opacidade 0);
            // se a nova animação não desvanece, ficaria invisível para sempre.
            if (previous.fade === 0 && fade === false)
                actor.opacity = 255;
        } else if (previous && previous.actor === actor) {
            if (!previous.visible)
                from = transformedFrame(previous.to, actor);
            const opacityNow = actor.opacity;
            this._running.delete(win);
            actor.disconnect(previous.destroyId);
            this._stopLayoutSpring(previous);
            this._stopOwned(previous);
            actor.set_pivot_point(...previous.pivot);
            // O fade da animação anterior NÃO se corta: continua a partir da opacidade que tem
            // (cortá-lo para 255 fazia a janela "estalar" a meio de aparecer).
            if (previous.fade !== false && fade === false && opacityNow < 255)
                fade = opacityNow;
        } else {
            this.cancel(win);
        }

        const tol = fade === 0 ? OPEN_TOLERANCE_PX : 2;
        const fadeInPlace = fade === 0 &&
            from.x === to.x && from.y === to.y && from.width === to.width && from.height === to.height;
        const brought = fade === 0 && !fadeInPlace;
        if (wait && (fadeInPlace || !this._ready(win, actor, to, tol))) {
            const entry = {actor, fade, to: {...to}, pending: true, ids: [], timeoutId: 0};
            entry.destroyId = actor.connect('destroy', () => {
                this._abortPending(entry);
                this._running.delete(win);
            });
            this._running.set(win, entry);
            if (fade === 0) {
                // Aberturas: a janela fica INVISÍVEL enquanto espera. A limpeza da animação do Shell
                // (cancelada por nós) repõe a opacidade a 255 e fazia a janela "piscar": vigia-se a
                // opacidade e volta a 0 sempre que alguém a mexa.
                const hold = () => {
                    if (actor.opacity !== 1) // 1 e não 0: com 0 a app deixa de receber frame callbacks
                        actor.opacity = 1;
                };
                hold();
                entry.ids.push(actor.connect('notify::opacity', hold));
            }
            const go = () => {
                if (this._running.get(win) !== entry)
                    return;
                this._abortPending(entry);
                this._running.delete(win);
                let destination = entry.to;
                if (fadeInPlace)
                    from = {...destination};
                else if ((brought || fade === 'out') && !this._ready(win, actor, destination, tol))
                    destination = this._liveFrame(win, actor) ?? destination;
                this._begin(win, actor, from, destination, ms, fade, soft);
            };
            const open = fadeInPlace;
            const settle = () => {
                if (this._running.get(win) !== entry)
                    return;
                entry.settleId = 0;
                if (this._ready(win, actor, entry.to, tol))
                    go();
            };
            for (const name of ['notify::x', 'notify::y', 'notify::width', 'notify::height'])
                entry.ids.push(actor.connect(name, () => {
                    if (!this._ready(win, actor, entry.to, tol))
                        return;
                    if (!open)
                        return go();
                    // Aberturas: só aparece depois de o tamanho ficar parado (apps que reajustam).
                    if (entry.settleId)
                        GLib.Source.remove(entry.settleId);
                    entry.settleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_MS, () => {
                        settle();
                        return GLib.SOURCE_REMOVE;
                    });
                }));
            if (open && this._ready(win, actor, entry.to, tol)) {
                // Já no tamanho final: mesmo assim espera que fique estável (as apps GNOME voltam a
                // ~90 % um instante depois do primeiro commit: era o "saltinho" visível).
                entry.settleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_MS, () => {
                    settle();
                    return GLib.SOURCE_REMOVE;
                });
            }
            const delay = open ? WAIT_OPEN_MS : brought ? WAIT_BROUGHT_MS :
                fade === 'out' ? FADE_OUT_WAIT_MS : (soft ? WAIT_MS : WAIT_RESIZE_MS);
            entry.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                entry.timeoutId = 0;
                if (fade === 0 || fade === 'out' || this._ready(win, actor, entry.to, tol))
                    go();
                else
                    this.cancel(win); // não reproduzir tarde uma animação de um tamanho já ultrapassado
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        this._begin(win, actor, from, to, ms, fade, soft);
    }

    _liveFrame(win, actor) {
        try {
            const frame = win.get_frame_rect();
            const buffer = win.get_buffer_rect();
            const x = actor.x + frame.x - buffer.x, y = actor.y + frame.y - buffer.y;
            const width = actor.width + frame.width - buffer.width;
            const height = actor.height + frame.height - buffer.height;
            if ([x,y,width,height].every(Number.isFinite) && width > 1 && height > 1)
                return {x,y,width,height};
        } catch {
            // The compositor may already have destroyed the buffer.
        }
        return null;
    }

    captureInsets(win, frame = win.get_frame_rect()) {
        const actor = win.get_compositor_private();
        if (!actor || !actor.mapped || actor.width <= 0 || actor.height <= 0)
            return null;
        return {x:frame.x - actor.x, y:frame.y - actor.y,
            width:actor.width - frame.width, height:actor.height - frame.height};
    }

    captureMotion(win, frame) {
        try {
            const actor = win.get_compositor_private();
            if (!actor?.mapped || actor.__animationInfo || actor.opacity !== 255 ||
                actor.get_transition?.('opacity'))
                return null;
            const pending = this._running.get(win);
            if (pending?.visible && pending.pending && pending.actor === actor)
                return {from:{...pending.source}, insets:pending.insets};
            const insets = this.captureInsets(win, frame);
            if (!insets || insets.width < -3 || insets.height < -3 ||
                insets.width > 64 || insets.height > 64)
                return null; // não inferir sombras a partir de um buffer ainda desfasado
            return {from:transformedFrame(frame, actor), insets};
        } catch {
            return null;
        }
    }

    _visibleReturn(win, from, to, ms, insets) {
        // A return must never inherit an opening fade or hide a client buffer.
        this.cancel(win);
        const actor = win.get_compositor_private();
        if (!actor?.mapped || actor.__animationInfo || actor.opacity !== 255 || win.minimized || win.is_fullscreen())
            return;

        const entry = {actor, to:{...to}, pending:true, ids:[], fade:false,
            visible:true, source:{...from}, insets, win, winIds:[], timeoutId:0, pivot:actor.get_pivot_point()};
        entry.destroyId = actor.connect('destroy', () => {
            this._abortPending(entry);
            this._running.delete(win);
        });
        this._running.set(win, entry);
        const hold = frame => {
            if (frame.width <= 0 || frame.height <= 0 || actor.width <= 0 || actor.height <= 0)
                return;
            actor.set_pivot_point((frame.x - actor.x) / actor.width, (frame.y - actor.y) / actor.height);
            actor.set({translation_x:from.x - frame.x, translation_y:from.y - frame.y,
                scale_x:from.width/frame.width,scale_y:from.height/frame.height});
        };
        const finishHolding = () => {
            if (this._running.get(win) !== entry)
                return;
            this._abortPending(entry);
            entry.pending = false;
            entry.destroyId = actor.connect('destroy', () => {
                this._stopLayoutSpring(entry,true);
                this._running.delete(win);
            });
            hold(win.get_frame_rect());
            actor.ease({translation_x:0,translation_y:0,scale_x:1,scale_y:1,
                mode:Clutter.AnimationMode.EASE_OUT_CUBIC,duration:ms,
                onStopped: () => {
                    if (this._running.get(win) === entry)
                        this._finish(win, entry);
                }});
            if (this._running.get(win) === entry)
                this._startLayoutSpring(entry,from,to);
        };
        const isReady = () => this._ready(win, actor, to, 3);
        const preview = () => {
            try {
                if (!actor.mapped || actor.__animationInfo || win.minimized || win.is_fullscreen()) {
                    this.cancel(win);
                } else if (isReady()) {
                    finishHolding();
                } else if (insets) {
                    hold({x:actor.x+insets.x,y:actor.y+insets.y,
                        width:actor.width-insets.width,height:actor.height-insets.height});
                }
            } catch (e) {
                this.cancel(win);
                console.error('[auto-tiler] regresso à grelha:', e);
            }
        };
        try {
            for (const name of ['notify::x','notify::y','notify::width','notify::height'])
                entry.ids.push(actor.connect(name, preview));
            if (win.connect) {
                for (const name of ['position-changed', 'size-changed'])
                    entry.winIds.push(win.connect(name, preview));
            }
            entry.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WAIT_RESIZE_MS, () => {
                entry.timeoutId = 0;
                // On a slow client, prefer the real visible geometry to a
                // second delayed move from an old position. The final check
                // covers an allocation that didn't emit a position signal.
                try {
                    if (isReady() && actor.mapped && !actor.__animationInfo && !win.minimized && !win.is_fullscreen())
                        finishHolding();
                    else
                        this.cancel(win);
                } catch {
                    this.cancel(win);
                }
                return GLib.SOURCE_REMOVE;
            });
            preview();
        } catch (e) {
            this.cancel(win);
            console.error('[auto-tiler] regresso à grelha:', e);
        }
    }

    /** O actor já mostra a geometria nova (frame e posição do buffer confirmados)? */
    _ready(win, actor, to, tol = 2) {
        try {
            const frame = win.get_frame_rect();
            const buffer = win.get_buffer_rect();
            return Math.abs(frame.x - to.x) <= tol && Math.abs(frame.y - to.y) <= tol &&
                Math.abs(frame.width - to.width) <= tol && Math.abs(frame.height - to.height) <= tol &&
                // O Mutter pode já dar como tamanho o PEDIDO; o buffer é o que a app realmente desenhou
                // (inclui sombras, nunca é menor que a janela): se não cobre o destino, a app ainda
                // não redimensionou e a janela veria-se pequena.
                buffer.width >= to.width - tol && buffer.height >= to.height - tol &&
                buffer.width <= frame.width + 64 && buffer.height <= frame.height + 64 &&
                Math.abs(actor.width - buffer.width) <= 3 && Math.abs(actor.height - buffer.height) <= 3 &&
                Math.abs(actor.x - buffer.x) <= 1 && Math.abs(actor.y - buffer.y) <= 1;
        } catch {
            return false;
        }
    }

    _abortPending(entry) {
        for (const id of entry.ids ?? []) {
            try {
                entry.actor.disconnect(id);
            } catch {
                // actor destruído
            }
        }
        entry.ids = [];
        for (const id of entry.winIds ?? []) {
            try {
                entry.win.disconnect(id);
            } catch {
                // janela já destruída
            }
        }
        entry.winIds = [];
        if (entry.timeoutId)
            GLib.Source.remove(entry.timeoutId);
        entry.timeoutId = 0;
        if (entry.settleId)
            GLib.Source.remove(entry.settleId);
        entry.settleId = 0;
        try {
            entry.actor.disconnect(entry.destroyId);
        } catch {
            // actor destruído
        }
    }

    _begin(win, actor, from, to, ms, fade, soft) {
        const entry = {actor,fade,to:{...to},pivot:actor.get_pivot_point()};
        entry.destroyId = actor.connect('destroy', () => {
            this._stopLayoutSpring(entry,true);
            this._running.delete(win);
        });
        this._running.set(win, entry);

        // O pivô fica no canto superior esquerdo do actor.
        actor.set_pivot_point((to.x - actor.x) / Math.max(1, actor.width),
            (to.y - actor.y) / Math.max(1, actor.height));
        actor.set({
            translation_x: from.x - to.x,
            translation_y: from.y - to.y,
            scale_x: from.width / to.width,
            scale_y: from.height / to.height,
        });
        // Aparecer a partir de um tom mais claro disfarça o corte quando a janela
        // muda muito de tamanho (o cliente só redesenha depois).
        const target = {
            translation_x: 0,
            translation_y: 0,
            scale_x: 1,
            scale_y: 1,
            duration: ms,
            // 'soft' (aparecer): arranca devagar e acaba devagar, para o desvanecer se ver bem;
            // o ease-out cubic dos movimentos faz quase tudo nos primeiros 150 ms.
            mode: soft ? Clutter.AnimationMode.EASE_IN_OUT_QUAD : Clutter.AnimationMode.EASE_OUT_CUBIC,
            onStopped: () => this._finish(win, entry),
        };
        if (fade === 'out') {
            // Inverso de aparecer: vai até ao slot enquanto desvanece.
            target.opacity = 0;
        } else if (fade !== false) {
            actor.opacity = fade === true ? 120 : fade;
            target.opacity = 255;
        }
        actor.ease(target);
        if (fade === false && this._running.get(win) === entry)
            this._startLayoutSpring(entry,from,to);
    }

    _startLayoutSpring(entry, from, to) {
        const {actor} = entry;
        if (!this._layoutWobble() || !this.allowed() || actor.opacity !== 255 ||
            actor.__animationInfo || actor.get_effects?.().some(fx => fx instanceof Clutter.DeformEffect) ||
            [...this._running.values()].filter(e => e.layoutEffect).length >= 2)
            return;
        const bend = (d,size) => {
            const delta = Math.abs(size) >= Math.abs(d) ? size : d;
            return Math.sign(delta)*Math.min(13,Math.abs(delta)*.09);
        };
        const dx=bend(to.x-from.x,to.width-from.width), dy=bend(to.y-from.y,to.height-from.height);
        if (Math.max(Math.abs(dx),Math.abs(dy)) < 1.4)
            return;
        const transition = OWNED_TRANSFORMS.map(name => actor.get_transition(name)).find(Boolean);
        if (!transition?.connect || transition.get_duration?.() < 110)
            return;
        try {
            const effect = new LayoutMesh(dx,dy);
            actor.add_effect_with_name(LAYOUT_MESH,effect);
            entry.layoutEffect = effect;
            entry.layoutTransition = transition;
            entry.layoutFrameId = transition.connect('new-frame',(_transition,elapsed) => {
                effect.phase = this._layoutWobble() ? elapsed/transition.get_duration() : 0;
                effect.invalidate();
                entry.layoutCaptureBounds = redrawDuringScreencast(actor, 32, 32,
                    entry.layoutCaptureBounds);
            });
        } catch {
            this._stopLayoutSpring(entry);
        }
    }

    _stopLayoutSpring(entry, actorGone = false) {
        const {layoutEffect,layoutTransition,layoutFrameId,actor} = entry;
        if (!layoutEffect)
            return;
        entry.layoutEffect = null;
        try {
            if (layoutFrameId)
                layoutTransition.disconnect(layoutFrameId);
        } catch {
            // The interrupted transition may already be disposed.
        }
        try {
            if (!actorGone && actor.get_effect(LAYOUT_MESH) === layoutEffect)
                actor.remove_effect(layoutEffect);
        } catch {
            // Do not interfere with restoring the actor's normal geometry.
        }
    }

    continuityFrame(win) {
        const entry = this._running.get(win);
        return entry?.visible && entry.pending ? entry.source : null;
    }

    visualFrame(win) {
        const entry = this._running.get(win);
        if (!entry || !entry.actor.mapped || entry.actor.opacity <= 1)
            return null;
        if (entry.pending)
            return entry.visible ? entry.source : null;
        return transformedFrame(entry.to, entry.actor);
    }

    /** Há alguma animação nossa a decorrer ou à espera de um buffer? */
    isBusy(win) {
        return this._running.has(win);
    }

    isRunning(win) {
        const entry = this._running.get(win);
        return !!entry && !entry.pending;
    }

    cancel(win) {
        const entry = this._running.get(win);
        if (!entry)
            return;
        this._running.delete(win);
        try {
            if (entry.pending) {
                this._abortPending(entry);
                if (entry.visible) {
                    this._reset(entry.actor, false);
                    entry.actor.set_pivot_point(...entry.pivot);
                }
                if (entry.fade !== false)
                    entry.actor.opacity = 255; // ficou escondida à espera de arrancar
                return;
            }
            entry.actor.disconnect(entry.destroyId);
            this._stopLayoutSpring(entry);
            this._stopOwned(entry);
            this._reset(entry.actor, entry.fade);
            entry.actor.set_pivot_point(...entry.pivot);
        } catch {
            // actor já destruído
        }
    }

    cancelAll() {
        for (const win of [...this._running.keys()])
            this.cancel(win);
    }

    _finish(win, entry) {
        if (this._running.get(win) !== entry)
            return;
        this._running.delete(win);
        try {
            entry.actor.disconnect(entry.destroyId);
            this._stopLayoutSpring(entry);
            this._reset(entry.actor, entry.fade);
            entry.actor.set_pivot_point(...entry.pivot);
        } catch {
            // actor já destruído
        }
    }

    _stopOwned(entry) {
        for (const prop of OWNED_TRANSFORMS)
            entry.actor.remove_transition(prop);
        if (entry.fade !== false)
            entry.actor.remove_transition('opacity');
    }

    _reset(actor, fade = false) {
        actor.set({translation_x: 0, translation_y: 0, scale_x: 1, scale_y: 1});
        if (fade !== false)
            actor.opacity = 255;
    }
}
