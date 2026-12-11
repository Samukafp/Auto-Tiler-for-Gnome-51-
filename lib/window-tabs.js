// Explicit window groups. Mutter owns visibility; never hide a window actor or
// unminimize a window that was already minimized when the group was created.
const transitions = new WeakMap();

export function consumeTabVisibilityTransition(win, restoring) {
    const entry = win && transitions.get(win);
    if (!entry || entry.restoring !== restoring)
        return false;
    transitions.delete(win);
    return entry.until > Date.now();
}

function changeVisibility(win, restoring) {
    transitions.set(win, {restoring, until: Date.now() + 240});
    if (restoring)
        win.unminimize();
    else
        win.minimize();
}

export class WindowTabs {
    constructor({samePlace, canGroup, canRetain = canGroup, activate, transferSlot, prepareSwitch, logError}) {
        this._groups = new Map();
        this._samePlace = samePlace;
        this._canGroup = canGroup;
        this._canRetain = canRetain;
        this._activate = activate;
        this._transferSlot = transferSlot;
        this._prepareSwitch = prepareSwitch;
        this._logError = logError;
        this._busy = false;
    }

    get busy() { return this._busy; }

    groupOf(rec) { return this._groups.get(rec) ?? null; }

    isMinimized(rec) {
        const front = this.groupOf(rec)?.active;
        return Boolean(front?.win.minimized);
    }

    exportGroups() {
        return [...new Set(this._groups.values())].filter(group => !group.departed).map(group => ({
            front: group.active.win, order: group.members.map(rec => rec.win),
            minimized: this.isMinimized(group.active),
        }));
    }

    restoreGroups(saved, findRecord) {
        this._run(() => {
            for (const {front, order, minimized = false} of saved ?? []) {
                const active = findRecord(front);
                if (!active || this.groupOf(active) || (active.win.minimized && !minimized) || !this._canRetain(active))
                    continue;
                const group = {active, members: []};
                for (const win of order) {
                    if (win === front) {
                        group.members.push(active);
                        continue;
                    }
                    try {
                        const rec = findRecord(win);
                        if (!rec || rec === active || this.groupOf(rec) || !this._canGroup(rec) ||
                            !this._samePlace(active, rec))
                            continue;
                        if (minimized && rec.win.minimized) {
                            // This saved member was hidden by a group that was
                            // itself minimized. Reclaim it without showing it.
                            rec.tabHidden = true;
                            group.members.push(rec);
                        } else if (this._hide(rec)) {
                            group.members.push(rec);
                        }
                    } catch (error) {
                        this._logError(error);
                    }
                }
                if (group.members.length > 1)
                    for (const rec of group.members)
                        this._groups.set(rec, group);
            }
        });
    }

    mayAdd(active, other) {
        return active && other && active !== other && this._canGroup(active) &&
            this._canGroup(other) && !active.win.minimized && !other.win.minimized &&
            !this.groupOf(other) && this._samePlace(active, other);
    }

    _run(fn) {
        if (this._busy)
            return false;
        this._busy = true;
        try {
            return fn();
        } catch (error) {
            this._logError(error);
            return false;
        } finally {
            this._busy = false;
        }
    }

    _hide(rec) {
        if (rec.win.minimized)
            return false;
        rec.tabHidden = true; // notify may run inside minimize()
        try {
            changeVisibility(rec.win, false);
            return rec.win.minimized;
        } finally {
            if (!rec.win.minimized)
                rec.tabHidden = false;
        }
    }

    _show(rec) {
        if (!rec.tabHidden)
            return !rec.win.minimized;
        if (rec.win.minimized)
            changeVisibility(rec.win, true);
        if (!rec.win.minimized)
            rec.tabHidden = false;
        return !rec.tabHidden;
    }

    add(active, other) {
        return this._run(() => {
            if (!this.mayAdd(active, other) || !this._hide(other))
                return false;
            const group = this.groupOf(active) ?? {active, members: [active]};
            group.members.push(other);
            this._groups.set(active, group);
            this._groups.set(other, group);
            return true;
        });
    }

    _switch(group, next) {
        const prev = group.active;
        if (prev === next || !this._canGroup(next) || !this._canGroup(prev) || !this._samePlace(prev, next))
            return false;
        if (!this._hide(prev)) {
            return false;
        }
        try {
            this._show(next);
            if (next.win.minimized) {
                this._show(prev);
                return false;
            }
        } catch (error) {
            this._show(prev);
            throw error;
        }
        this._transferSlot(prev, next);
        group.active = next;
        return true;
    }

    select(rec, next) {
        return this._run(() => {
            const group = this.groupOf(rec);
            if (!group || group.active === next || this.groupOf(next) !== group)
                return false;
            let motion, changed = false;
            try {
                motion = this._prepareSwitch?.(group.active, next);
            } catch (error) {
                this._logError(error); // animation is optional; a failed paint cannot block the switch
            }
            try {
                changed = this._switch(group, next);
                if (changed)
                    this._activate(next);
                return changed;
            } finally {
                try {
                    if (changed)
                        motion?.commit();
                    else
                        motion?.cancel();
                } catch (error) {
                    motion?.cancel();
                    this._logError(error);
                }
            }
        });
    }

    _restoreMinimized(group, next, request) {
        const prev = group.active;
        if (!this.isMinimized(prev) || !this._canRetain(prev) ||
            !this._canGroup(next) || !this._samePlace(prev, next))
            return false;
        if (next.win.minimized) {
            if (!request || (next !== prev && !next.tabHidden))
                return false;
            // Deliberately use the ordinary restore path, without the
            // silent tab-switch tag. This one window represents the group.
            next.win.unminimize();
            if (next.win.minimized)
                return false;
        }
        if (next !== prev) {
            prev.tabHidden = true;
            next.tabHidden = false;
            this._transferSlot(prev, next);
            group.active = next;
        }
        return true;
    }

    restoreMinimized(rec) {
        return this._run(() => {
            const group = this.groupOf(rec);
            if (!group || !this._restoreMinimized(group, rec, true))
                return false;
            this._activate(rec);
            return true;
        });
    }

    cycle(rec, direction = 1) {
        const group = this.groupOf(rec);
        if (!group)
            return false;
        const index = group.members.indexOf(group.active);
        const count = group.members.length;
        const step = direction < 0 ? -1 : 1;
        return count > 1 && this.select(rec, group.members[(index + count + step) % count]);
    }

    _dissolve(group, skip = null) {
        let error = null;
        const minimized = Boolean(group.active.win.minimized);
        for (const rec of group.members) {
            if (rec === skip)
                continue;
            try {
                if (minimized && rec.win.minimized)
                    rec.tabHidden = false; // leave a minimized group offscreen on disable/disband
                else if (!this._show(rec) && rec.tabHidden)
                    throw new Error('Não foi possível repor um separador minimizado');
                this._groups.delete(rec);
            } catch (e) {
                error = e;
            }
        }
        group.members = group.members.filter(rec => this._groups.get(rec) === group);
        if (error)
            this._logError(error);
    }

    dissolve(rec) {
        return this._run(() => {
            const group = this.groupOf(rec);
            if (!group)
                return false;
            this._dissolve(group);
            return true;
        });
    }

    clear() {
        return this._run(() => {
            for (const group of new Set(this._groups.values()))
                this._dissolve(group);
        });
    }

    forget(rec, closed) {
        const group = this.groupOf(rec);
        if (!group)
            return;
        const minimized = this.isMinimized(rec);
        this._groups.delete(rec);
        group.members = group.members.filter(member => member !== rec);
        // Window-manager signals may run while Mutter updates the stack.
        // Restore/promote the next member in the scheduled layout, not here.
        if (group.active === rec)
            group.departed = {rec, closed, minimized};

    }

    reconcile() {
        return this._run(() => {
            for (const group of new Set(this._groups.values())) {
                if (group.departed) {
                    const {rec, closed, minimized} = group.departed;
                    const next = group.members.find(member => this._canGroup(member));
                    delete group.departed;
                    if (!closed || !next) {
                        this._dissolve(group);
                        continue;
                    }
                    if (minimized && next.win.minimized) {
                        next.tabHidden = false; // closing an inactive group must not pop a tab open
                    } else {
                        this._show(next);
                        if (next.win.minimized) {
                            this._dissolve(group);
                            continue;
                        }
                    }
                    this._transferSlot(rec, next);
                    group.active = next;
                }
                const active = group.active;
                if (group.members.length < 2 || !this._canRetain(active) ||
                    group.members.some(rec => !this._canRetain(rec) || !this._samePlace(active, rec))) {
                    this._dissolve(group);
                    continue;
                }
                // Choosing a hidden tab from the normal GNOME dock/overview is a tab change too.
                const restored = group.members.find(rec => rec !== active && !rec.win.minimized);
                if (!restored)
                    continue;
                if (this.isMinimized(active)) {
                    this._restoreMinimized(group, restored, false);
                    continue;
                }
                if (!this._canGroup(active)) {
                    // A normal Dock/overview restore may arrive while the
                    // front has a native modal dialog or is fullscreen. Keep
                    // the front in place and do not dissolve its tabs.
                    for (const rec of group.members) {
                        if (rec !== active && rec.tabHidden && !rec.win.minimized && this._canGroup(rec))
                            this._hide(rec);
                    }
                    continue;
                }
                if (!this._canGroup(restored))
                    continue;
                if (!this._switch(group, restored))
                    this._dissolve(group);
            }
        });
    }
}
