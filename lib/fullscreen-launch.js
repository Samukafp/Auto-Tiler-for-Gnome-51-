import {isFileChooser, isManageable} from './policy.js';

// Never move a remapped or established window just because it enters fullscreen.
const WATCH_MS = 1000;

export class FullscreenLaunch {
    constructor(host, enabled) {
        this._host = host;
        this._enabled = enabled;
        this._pending = new Map();
        this._isolated = new Map();
        this._returnIds = new Set();
        this._active = host.workspaceManager?.get_active_workspace?.() ?? null;
    }

    watch(win, actor, onRedirectSettled) {
        if (!this._enabled() || this._pending.has(win))
            return;
        try {
            const source = win.get_workspace();
            if (!source || !this._canRoute(win))
                return;
            const entry = {
                source, focus: this._host.display.focus_window,
                actor, frameId: 0, expiryId: 0, routeId: 0, kind: null,
            };
            this._pending.set(win, entry);
            if (win.is_fullscreen()) {
                this.onFullscreen(win);
                return;
            }
            if (this._hasFullscreen(source, win)) {
                this._queueRoute(win, entry, 'redirect', onRedirectSettled);
                return;
            }
            entry.frameId = actor.connect('first-frame', () => {
                if (!entry.routeId)
                    this.cancel(win);
            });
            // Safety for an actor without a paint: don't react to a later F11.
            entry.expiryId = this._host.addTimeout(WATCH_MS, () => {
                entry.expiryId = 0;
                if (!entry.routeId)
                    this.cancel(win);
            });
        } catch (e) {
            this.cancel(win);
            this._host.logError(e);
        }
    }

    onFullscreen(win) {
        const entry = this._pending.get(win);
        if (!entry || entry.routeId || !this._enabled() || !win.is_fullscreen())
            return;
        this._queueRoute(win, entry, 'fullscreen');
    }

    _canRoute(win) {
        return !win.minimized && !win.get_transient_for() && !win.is_on_all_workspaces() &&
            !win.is_attached_dialog() && !isFileChooser(win) &&
            (this._host.canRouteLaunch?.(win) ?? true);
    }

    _others(source, win) {
        return source.list_windows().filter(other => other !== win &&
            isManageable(other, this._host.windowTypeNormal) && !other.is_on_all_workspaces());
    }

    _hasFullscreen(source, win) {
        return this._others(source, win).some(other => !other.minimized && other.is_fullscreen() &&
            !other.get_transient_for() && (other.showing_on_its_workspace?.() ?? true));
    }

    _queueRoute(win, entry, kind, onRedirectSettled) {
        entry.kind = kind;
        // Do not change workspaces inside a Mutter map/fullscreen signal.
        entry.routeId = this._host.addIdle(() => {
            try {
                const {source} = entry;
                if (!this._enabled() || win.get_workspace() !== source || !this._canRoute(win) ||
                    this._host.grabActive?.())
                    return;
                const fullscreen = win.is_fullscreen();
                if (kind === 'fullscreen' && !fullscreen)
                    return;
                // If two windows map together, an incoming normal window already
                // queued to leave must not make its fullscreen neighbour move too.
                const needsMove = fullscreen
                    ? this._others(source, win).some(other => this._pending.get(other)?.kind !== 'redirect' ||
                        other.is_fullscreen())
                    : this._hasFullscreen(source, win);
                if (!needsMove)
                    return;
                const focus = this._host.display.focus_window;
                const follow = this._host.workspaceManager.get_active_workspace() === source &&
                    (focus === entry.focus || focus === win);
                if (this._host.isolateFullscreenLaunch(win, source, follow) && fullscreen) {
                    const target = win.get_workspace();
                    if (target && target !== source)
                        this._isolated.set(win, {target, source, previous:source});
                }
            } catch (e) {
                this._host.logError(e);
            } finally {
                entry.routeId = 0;
                this.cancel(win);
                if (kind === 'redirect')
                    onRedirectSettled?.();
                else
                    this._host.onFullscreenLaunchSettled?.();
            }
        });
    }

    pending(win) {
        return Boolean(this._pending.get(win)?.routeId);
    }

    redirecting(win) {
        return this.pending(win) && this._pending.get(win).kind === 'redirect';
    }

    workspaceActivated() {
        const previous = this._active;
        const current = this._host.workspaceManager.get_active_workspace();
        this._active = current;
        // GNOME also emits this signal on a reorder. Keep workspace objects,
        // not indices, and never record a workspace that we just closed.
        if (!previous || previous === current || previous === this._returningFrom)
            return;
        for (const entry of this._isolated.values()) {
            if (entry.target === current)
                entry.previous = previous;
        }
    }

    windowMoved(win) {
        const entry = this._isolated.get(win);
        if (entry && win.get_workspace() !== entry.target)
            this._isolated.delete(win);
    }

    forget(win, closed) {
        this.cancel(win);
        const entry = this._isolated.get(win);
        this._isolated.delete(win);
        if (!entry || !closed || !this._enabled())
            return;
        const {target, previous, source} = entry;
        const manager = this._host.workspaceManager;
        if (win.get_workspace() !== target || manager.get_active_workspace() !== target)
            return;

        // unmanaging still has the original workspace. The idle runs after
        // Mutter removes the window; a manual switch in between takes priority.
        const id = this._host.addIdle(() => {
            this._returnIds.delete(id);
            try {
                if (!this._enabled() || manager.get_active_workspace() !== target ||
                    target.list_windows().some(other => other !== win && !other.is_on_all_workspaces()))
                    return;
                const workspaces = manager.get_workspaces();
                const destination = [previous, source].find(ws => ws !== target && workspaces.includes(ws));
                if (!destination)
                    return;
                this._returningFrom = target;
                this._host.activateWorkspace(destination);
            } catch (e) {
                this._host.logError(e);
            } finally {
                this._returningFrom = null;
            }
        });
        this._returnIds.add(id);
    }

    exportIsolated() {
        return [...this._isolated];
    }

    restoreIsolated(entries, knownWindows) {
        for (const [win, entry] of entries) {
            if (knownWindows.has(win) && win.get_workspace() === entry.target)
                this._isolated.set(win, entry);
        }
    }

    cancel(win) {
        const entry = this._pending.get(win);
        if (!entry)
            return;
        this._pending.delete(win);
        for (const id of [entry.routeId, entry.expiryId]) {
            if (id)
                this._host.removeTimeout(id);
        }
        if (entry.frameId) {
            try {
                entry.actor.disconnect(entry.frameId);
            } catch {
                // Actor já destruído.
            }
        }
    }

    destroy() {
        for (const win of this._pending.keys())
            this.cancel(win);
        for (const id of this._returnIds)
            this._host.removeTimeout(id);
        this._returnIds.clear();
        this._isolated.clear();
    }
}

/** Preserve other workspaces and reuse GNOME's trailing blank only in dynamic mode. */
export function moveToLaunchWorkspace({manager, win, source, follow, dynamic, timestamp}) {
    const lastIndex = manager.get_n_workspaces() - 1;
    const last = dynamic && lastIndex >= 0 ? manager.get_workspace_by_index(lastIndex) : null;
    const empty = last && last !== source && last !== manager.get_active_workspace() &&
        last.list_windows().every(w => w.is_on_all_workspaces());
    const target = empty ? last : manager.append_new_workspace(false, timestamp);
    if (!target || target === source)
        return false;
    win.change_workspace(target);
    if (win.get_workspace() !== target)
        return false;
    if (follow)
        target.activate_with_focus(win, timestamp);
    return true;
}
