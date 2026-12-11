import GLib from 'gi://GLib';

// Nothing is animated here. Keep our work-area and tiling changes out of a
// native maximize transition, until Shell has stopped using its old frame.
const FAILSAFE_MS = 400;
const disconnect = (actor, id) => {
    try { if (id) actor.disconnect(id); } catch { /* compositor actor disposed */ }
};

export class NativeSizeGuard {
    constructor(settled) {
        this._entries = new Map();
        this._settled = settled;
    }

    begin(actor, info) {
        if (!info || typeof actor.connect_after !== 'function')
            return;
        this.end(actor, false);
        const entry = {info, transitionId: 0, destroyId: 0, timeout: 0};
        this._entries.set(actor, entry);
        try {
            entry.transitionId = actor.connect_after('transitions-completed', () => {
                if (this._entries.get(actor) === entry && actor.__animationInfo !== info)
                    this.end(actor);
            });
            entry.destroyId = actor.connect('destroy', () => this.end(actor));
            entry.timeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FAILSAFE_MS, () => {
                entry.timeout = 0;
                if (this._entries.get(actor) === entry)
                    this.end(actor);
                return GLib.SOURCE_REMOVE;
            });
        } catch {
            this.end(actor, false);
        }
    }

    sizeChanged(actor) {
        const entry = this._entries.get(actor);
        if (entry && actor.__animationInfo !== entry.info)
            this.end(actor);
    }

    busy(monitor = null) {
        for (const actor of this._entries.keys()) {
            if (monitor === null || actor.meta_window?.get_monitor?.() === monitor)
                return true;
        }
        return false;
    }

    end(actor, notify = true) {
        const entry = this._entries.get(actor);
        if (!entry)
            return;
        this._entries.delete(actor);
        disconnect(actor, entry.transitionId);
        disconnect(actor, entry.destroyId);
        if (entry.timeout)
            GLib.Source.remove(entry.timeout);
        if (notify)
            this._settled();
    }

    clear(notify = false) {
        if (!this._entries.size)
            return;
        for (const actor of this._entries.keys())
            this.end(actor, false);
        if (notify)
            this._settled();
    }
}
