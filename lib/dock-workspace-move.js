// Seleção da janela e ligações aos ícones da dock. Não altera protótipos.
import {isFileChooser, isManageable} from './policy.js';

/** Start near the icon, but keep the window's proportions and its own monitor. */
export function dockArrivalOrigin(frame, area, icon) {
    const box = area ?? frame;
    const validIcon = icon && [icon.x, icon.y, icon.width, icon.height].every(Number.isFinite) &&
        icon.width > 0 && icon.height > 0;
    const ratio = Math.min(0.32, 180 / frame.width, box.width / frame.width, box.height / frame.height);
    const width = frame.width * ratio;
    const height = frame.height * ratio;
    const targetX = validIcon ? icon.x + icon.width / 2 : frame.x + frame.width / 2;
    const targetY = validIcon ? icon.y + icon.height / 2 : frame.y + frame.height;
    const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
    return {x: clamp(targetX - width / 2, box.x, box.x + box.width - width),
        y: clamp(targetY - height / 2, box.y, box.y + box.height - height), width, height};
}

/** A Wayland request isn't a painted frame: wait for the actor and buffer too. */
export function dockArrivalFrameReady(frame, buffer, actor, target) {
    if (!actor?.mapped || !actor.visible || !frame || !buffer || !target)
        return false;
    const t = 6;
    return ['x', 'y', 'width', 'height'].every(k => Math.abs(frame[k] - target[k]) <= t) &&
        buffer.width >= frame.width - t && buffer.height >= frame.height - t &&
        buffer.width <= frame.width + 64 && buffer.height <= frame.height + 64 &&
        Math.abs(actor.width - buffer.width) <= 3 && Math.abs(actor.height - buffer.height) <= 3 &&
        Math.abs(actor.x - buffer.x) <= 1 && Math.abs(actor.y - buffer.y) <= 1;
}

export function sameDockWorkspace(first, other) {
    if (!first || !other)
        return false;
    // Dois MetaWorkspace wrappers nem sempre conservam identidade JS.
    return first === other || (typeof first.index === 'function' &&
        typeof other.index === 'function' && first.index() >= 0 && first.index() === other.index());
}

/** Escolhe uma janela normal remota. Shell.App devolve as janelas por relevância. */
export function findRemoteDockWindow(app, active, normalType) {
    if (!active || !app || typeof app.get_windows !== 'function')
        return null;
    for (const win of app.get_windows()) {
        try {
            if (!isManageable(win, normalType) || win.is_fullscreen() ||
                win.is_on_all_workspaces() || win.is_attached_dialog() ||
                win.get_transient_for() || isFileChooser(win))
                continue;
            const workspace = win.get_workspace();
            if (workspace && !sameDockWorkspace(workspace, active))
                return win;
        } catch {
            // Uma janela pode estar a fechar; não interfere com as restantes.
        }
    }
    return null;
}

function disconnect(obj, id) {
    if (!id)
        return;
    try {
        obj.disconnect(id);
    } catch {
        // O próprio actor pode ter acabado de ser destruído.
    }
}

/** Liga-se apenas às caixas nativas da Dash que o adaptador fornecer. */
export class DockActivation {
    constructor(host) {
        this._host = host;
        this._boxes = new Map();
        this._icons = new Map();
        this._seen = new WeakSet();
        this._enabled = true;
    }

    sync(boxes) {
        if (!this._enabled)
            return;
        const current = new Set(boxes.filter(box => box?.get_children && box?.connect));
        for (const box of this._boxes.keys()) {
            if (!current.has(box))
                this._unwatch(box);
        }
        for (const box of current) {
            if (this._boxes.has(box))
                continue;
            const ids = [
                box.connect('child-added', (_box, item) => this._addItem(box, item)),
                box.connect('child-removed', (_box, item) => this._removeItem(box, item)),
                box.connect('destroy', () => this._unwatch(box)),
            ];
            this._boxes.set(box, ids);
            for (const item of box.get_children())
                this._addItem(box, item);
        }
    }

    _unwatch(box) {
        const ids = this._boxes.get(box);
        if (!ids)
            return;
        this._boxes.delete(box);
        for (const id of ids)
            disconnect(box, id);
        for (const [icon, data] of this._icons) {
            if (data.box === box)
                this._unhook(icon, data);
        }
    }

    _addItem(box, item) {
        if (item?.animatingOut)
            return;
        const child = item?.child;
        const icon = typeof child?.activate === 'function' ? child : child?._delegate;
        if (!icon?.app?.get_windows || typeof icon.activate !== 'function' ||
            this._icons.has(icon) || this._seen.has(icon))
            return;
        const controller = this;
        const original = icon.activate;
        const descriptor = Object.getOwnPropertyDescriptor(icon, 'activate');
        const data = {box, item, descriptor, attached: true};
        data.wrapper = function (button, ...args) {
            if (controller._enabled && data.attached && this === icon && !item.animatingOut &&
                controller._activate(icon, button))
                return;
            return original.call(this, button, ...args);
        };
        try {
            if (descriptor && !Object.hasOwn(descriptor, 'value'))
                return;
            Object.defineProperty(icon, 'activate', descriptor
                ? {...descriptor, value: data.wrapper}
                : {configurable: true, writable: true, value: data.wrapper});
            this._icons.set(icon, data);
            data.destroyId = icon.connect('destroy', () => this._unhook(icon, data));
        } catch (e) {
            this._unhook(icon, data);
            this._host.logError?.(e);
        }
    }

    _removeItem(box, item) {
        for (const [icon, data] of this._icons) {
            if (data.box === box && data.item === item)
                this._unhook(icon, data);
        }
    }

    _unhook(icon, data) {
        this._icons.delete(icon);
        data.attached = false; // outro patch que chamou o nosso wrapper também fica inactivo
        disconnect(icon, data.destroyId);
        try {
            if (icon.activate !== data.wrapper) {
                this._seen.add(icon);
                return;
            }
            if (data.descriptor)
                Object.defineProperty(icon, 'activate', data.descriptor);
            else
                delete icon.activate;
        } catch (e) {
            this._host.logError?.(e);
        }
    }

    _activate(icon, button) {
        let moved = false;
        try {
            const click = this._host.primaryAction(button);
            if (!click)
                return false;
            const active = this._host.activeWorkspace();
            if (!click.shift)
                return this._host.selectTab?.(icon.app, active) === true;

            const win = findRemoteDockWindow(icon.app, active, this._host.normalType);
            if (!win)
                return false; // mantém a acção da dock (ex.: abrir uma app ainda fechada)
            let origin = null;
            try {
                origin = this._host.origin?.(icon) ?? null;
            } catch {
                // The icon can be clipped, disappearing, or no longer painted.
            }
            moved = this._host.move(win, active, origin) === true;
            if (!moved)
                return false;
            // Não activar numa workspace remota se o layout ou o utilizador a mudou entretanto.
            if (sameDockWorkspace(this._host.activeWorkspace(), active) &&
                sameDockWorkspace(win.get_workspace(), active))
                this._host.activate(win, click.event.get_time());
            return true;
        } catch (e) {
            this._host.logError?.(e);
            return moved;
        }
    }

    destroy() {
        this._enabled = false;
        for (const box of this._boxes.keys())
            this._unwatch(box);
    }
}
