import {isFileChooser, isLaunchHelper, isManageable} from './policy.js';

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

    watch(win, actor, onSettled) {
        if (!this._enabled() || this._pending.has(win))
            return;
        try {
            const source = win.get_workspace();
            if (!source || !this._canRoute(win))
                return;
            const entry = {
                source, onSettled, focus: this._host.display.focus_window,
                actor, frameId: 0, expiryId: 0, routeId: 0, kind: null,
            };
            this._pending.set(win, entry);
            if (win.is_fullscreen() || this._host.isGameWindow?.(win)) {
                this._queueRoute(win, entry, win.is_fullscreen() ? 'fullscreen' : 'game');
                return;
            }
            if (this._hasExclusive(source, win)) {
                this._queueRoute(win, entry, 'redirect');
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
        return !win.minimized && !isLaunchHelper(win) && !win.get_transient_for() && !win.is_on_all_workspaces() &&
            !win.is_attached_dialog() && !isFileChooser(win) &&
            (this._host.canRouteLaunch?.(win) ?? true);
    }

    _others(source, win) {
        return source.list_windows().filter(other => other !== win &&
            isManageable(other, this._host.windowTypeNormal) && !other.is_on_all_workspaces());
    }

    _hasExclusive(source, win) {
        return this._others(source, win).some(other =>
            (other.is_fullscreen() && !other.minimized && (other.showing_on_its_workspace?.() ?? true) ||
                this._host.isGameWindow?.(other) || this._isolated.get(other)?.target === source) &&
            !other.get_transient_for());
    }

    _queueRoute(win, entry, kind) {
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
                const exclusive = fullscreen || kind === 'game';
                if (kind === 'game' && !fullscreen && !this._host.isGameWindow?.(win))
                    return;
                if (!exclusive && !this._hasExclusive(source, win))
                    return;
                const focus = this._host.display.focus_window;
                // An auxiliary EA window can change focus during launch. For
                // the main game/fullscreen window, follow as long as the user
                // hasn't deliberately switched to a different workspace.
                const follow = this._host.workspaceManager.get_active_workspace() === source &&
                    (exclusive || focus === entry.focus || focus === win);
                if (this._host.isolateFullscreenLaunch(win, source, follow) && exclusive) {
                    const target = win.get_workspace();
                    if (target && target !== source)
                        this._isolated.set(win, {target, source, previous:source});
                }
            } catch (e) {
                this._host.logError(e);
            } finally {
                entry.routeId = 0;
                this.cancel(win);
                if (entry.onSettled)
                    entry.onSettled();
                else
                    this._host.onFullscreenLaunchSettled?.();
            }
        });
    }

    pending(win) {
        return Boolean(this._pending.get(win)?.routeId);
    }

    redirecting(win) {
        const kind = this._pending.get(win)?.kind;
        return this.pending(win) && (kind === 'redirect' || kind === 'game');
    }

    isolated(win) {
        const entry = this._isolated.get(win);
        return Boolean(entry && entry.target === win.get_workspace());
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
                    target.list_windows().some(other => other !== win && !isLaunchHelper(other) && !other.is_on_all_workspaces()))
                    return;
                const workspaces = listWorkspaces(manager);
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

function listWorkspaces(manager) {
    const count = manager.get_n_workspaces?.() ?? manager.n_workspaces ?? 0;
    return Array.from({length:count}, (_, index) => manager.get_workspace_by_index(index)).filter(Boolean);
}

/** Preserve other workspaces and reuse GNOME's trailing blank only in dynamic mode. */
export function moveToLaunchWorkspace({manager, win, source, follow, dynamic, timestamp}) {
    const lastIndex = (manager.get_n_workspaces?.() ?? manager.n_workspaces ?? 0) - 1;
    const last = dynamic && lastIndex >= 0 ? manager.get_workspace_by_index(lastIndex) : null;
    const empty = last && last !== source && last !== manager.get_active_workspace() &&
        last.list_windows().every(w => w.is_on_all_workspaces());
    const target = empty ? last : manager.append_new_workspace(false, timestamp);
    if (!target || target === source)
        return false;
    win.change_workspace(target);
    if (win.get_workspace() !== target)
        return false;
    if (follow) {
        if (typeof target.activate_with_focus === 'function')
            target.activate_with_focus(win, timestamp);
        else {
            target.activate?.(timestamp);
            win.activate?.(timestamp);
        }
    }
    return true;
}
