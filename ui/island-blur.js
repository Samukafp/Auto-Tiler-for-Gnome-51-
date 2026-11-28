// Draw a separate Blur my Shell surface in each occupied panel section.
// Reuse the enabled extension's backend and its selected pipeline. Keep its
// original backdrop alive so BMS can still control proximity and overview.
const GROUP = 'bms-panel-backgroundgroup';
const SURFACE = 'auto-tiler-panel-island-blur';

function actorBounds(actor) {
    if (!actor.has_allocation?.() || !actor.get_transformed_position || !actor.get_transformed_size)
        return null;
    const [x, y] = actor.get_transformed_position();
    const [width, height] = actor.get_transformed_size();
    return [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0
        ? {x, y, width, height} : null;
}

function destroySurface(entry) {
    for (const item of [entry?.pipeline, entry?.manager, entry?.actor]) {
        try {
            item?.destroy();
        } catch {
            // Blur my Shell may already be removing its panel during disable.
        }
    }
}

export class IslandBlur {
    constructor(panel, box, changed) {
        this._panel = panel;
        this._box = box;
        this._changed = changed;
        this._entries = new Map();
        this._signals = [];
    }

    _watch(actor, signal, callback = this._changed) {
        if (actor?.connect)
            this._signals.push([actor, actor.connect(signal, callback)]);
    }

    _mute(target) {
        if (this._muted === target)
            return;
        this._unmute();
        if (target) {
            this._previousOpacity = target.opacity;
            this._muted = target;
            target.opacity = 0;
        }
    }

    _unmute() {
        try {
            if (this._muted?.opacity === 0)
                this._muted.opacity = this._previousOpacity;
        } catch {
            // Actor removed by the other extension.
        }
        this._muted = null;
    }

    _bind(group, data) {
        this.destroy();
        this._group = group;
        this._data = data;
        if (!group)
            return;
        // Clean up synchronously while BMS's effect manager is still alive.
        this._watch(group, 'destroy', () => this.destroy());
        this._watch(group, 'notify::allocation');
        this._watch(group, 'notify::translation-x');
        this._watch(group, 'notify::translation-y');
        this._watch(group, 'notify::visible');
        const source = data?.widgets?.background;
        this._watch(source, 'notify::visible');
        this._watch(source, 'notify::allocation');
        this._watch(global.blur_my_shell?._settings?.panel?.settings, 'changed');
    }

    removeIfCurrent(actor) {
        if (actor === this._group)
            this.destroy();
    }

    _create(source, container, radius) {
        const data = this._data;
        const pipeline = data.pipeline ?? data.bg_manager?._bms_pipeline;
        const entry = {radius, id: source.pipelineId ?? pipeline?.pipelineId ?? pipeline?.pipeline_id};
        try {
            if (data.static_blur && typeof source.setPipeline === 'function') {
                // Modern BMS shares its cached wallpaper when the pipeline permits it.
                entry.actor = new source.constructor({
                    name: SURFACE, monitorIndex: source.monitorIndex, pipelineId: source.pipelineId,
                    getRadius: () => entry.radius, getCorners: () => 0,
                });
                container.add_child(entry.actor);
            } else if (data.static_blur && pipeline?.create_background_with_effects) {
                const managers = [];
                entry.pipeline = new pipeline.constructor(pipeline.effects_manager,
                    pipeline.pipelines_manager, pipeline.pipeline_id);
                entry.actor = entry.pipeline.create_background_with_effects(data.monitor.index,
                    managers, container, SURFACE, false);
                entry.manager = managers[0];
            } else if (!data.static_blur && pipeline?.create_background_with_effect) {
                if (typeof pipeline.set_corner_radius === 'function') {
                    entry.pipeline = new pipeline.constructor(pipeline.effectsManager,
                        pipeline.pipelinesManager, pipeline.pipelineId,
                        {corner_radius: radius, get_corners: () => 0});
                } else if (pipeline.settings && pipeline.effects_manager) {
                    entry.pipeline = new pipeline.constructor(pipeline.effects_manager,
                        pipeline.settings, null, {corner_radius_getter: () => entry.radius});
                } else {
                    return null;
                }
                [entry.actor, entry.manager] =
                    entry.pipeline.create_background_with_effect(container, SURFACE);
            } else {
                return null;
            }
            return entry;
        } catch (e) {
            destroySurface(entry);
            throw e;
        }
    }

    _geometry(section, panelBounds) {
        const base = actorBounds(section);
        if (!base)
            return null;
        let left = base.x;
        let right = base.x + base.width;
        if (!section.clip_to_allocation) {
            // GNOME may give a crowded native section less than its natural
            // width. A visible indicator can still paint outside that box.
            for (const child of section.get_children?.() ?? []) {
                if (child.visible === false || child.mapped === false || child.opacity === 0)
                    continue;
                if (child.has_allocation?.() === false)
                    return null; // do not narrow the old surface using half-updated bounds
                const bounds = actorBounds(child);
                if (!bounds || bounds.y >= base.y + base.height || bounds.y + bounds.height <= base.y)
                    continue;
                left = Math.min(left, bounds.x);
                right = Math.max(right, bounds.x + bounds.width);
            }
        }
        const x = Math.max(Math.floor(left), panelBounds ? Math.ceil(panelBounds.x) : -Infinity);
        const end = Math.min(Math.ceil(right), panelBounds
            ? Math.floor(panelBounds.x + panelBounds.width) : Infinity);
        const y = Math.floor(base.y);
        const height = Math.ceil(base.y + base.height) - y;
        return end - x > 1 && height > 1 ? [x, y, end - x, height] : null;
    }

    _place(entry, [sx, sy, width, height], gx, gy) {
        const {monitor, static_blur: isStatic} = this._data;
        let changed = false;
        if (isStatic) {
            const [mx, my] = [monitor.x, monitor.y];
            const clip = [sx - mx, sy - my, width, height];
            const pos = [mx - gx, my - gy];
            if (pos.join(',') !== entry.position) {
                entry.actor.set_position(...pos);
                entry.position = pos.join(',');
                changed = true;
            }
            if (clip.join(',') !== entry.clip) {
                entry.actor.set_clip(...clip);
                entry.clip = clip.join(',');
                changed = true;
            }
        } else {
            const pos = [sx - gx, sy - gy];
            const size = [width, height];
            // Moving a small distance should not reallocate the blur texture.
            if (size.join(',') !== entry.size) {
                entry.actor.set_size(...size);
                entry.size = size.join(',');
                changed = true;
            }
            if (pos.join(',') !== entry.position) {
                // The dynamic actor starts at (0,0) in the BMS group. A
                // transform moves it without invalidating the panel layout.
                entry.actor.set_translation(...pos, 0);
                entry.position = pos.join(',');
                changed = true;
            }
        }
        return changed;
    }

    _repaint(entry) {
        // Modern BMS caches the captured backdrop. A moving or resized island
        // must explicitly refresh its input instead of showing a stale/empty texture.
        if (!this._data.static_blur && entry.pipeline?.repaint_effect)
            entry.pipeline.repaint_effect();
        else
            entry.actor.queue_redraw?.();
    }

    followPanel() {
        if (!this._group || !this._entries.size)
            return;
        try {
            const [gx, gy] = this._group.get_transformed_position();
            const panelBounds = actorBounds(this._panel);
            // Read every section before setting a blur actor's changed size,
            // which can invalidate allocations on the shared panel container.
            const positions = [];
            for (const [section, entry] of this._entries) {
                const rect = entry.actor.visible && this._geometry(section, panelBounds);
                if (rect)
                    positions.push([entry, rect]);
            }
            for (const [entry, rect] of positions) {
                if (this._place(entry, rect, gx, gy))
                    this._repaint(entry);
            }
        } catch (e) {
            this._fail(e);
            this._changed();
        }
    }

    _fail(error) {
        for (const entry of this._entries.values())
            destroySurface(entry);
        this._entries.clear();
        this._failed = true;
        console.warn(`[auto-tiler] blur nas ilhas indisponível: ${error.message}`);
    }

    sync(sections, radius) {
        this.needsGeometry = false;
        const children = this._box?.get_children?.() ?? [];
        const group = children.find(child => (child.get_name?.() ?? child.name) === GROUP);
        const data = global.blur_my_shell?._panel_blur?.actors_list?.find(x =>
            x.widgets?.panel === this._panel && x.widgets?.background_group === group);
        if (group !== this._group || data !== this._data)
            this._bind(group, data);
        const visibleBlur = new Set();
        if (!group)
            return visibleBlur;
        const source = data?.widgets?.background;
        if (!source || !group.get_transformed_position) {
            // An unrecognized BMS version must not paint the spaces between islands.
            this._mute(group);
            return visibleBlur;
        }

        // Never set the group's opacity: BMS animates it. Child surfaces
        // inherit that animation, while the continuous surface doesn't paint.
        this._mute(source);
        const sourcePipeline = data.pipeline ?? data.bg_manager?._bms_pipeline;
        const pipelineId = source.pipelineId ?? sourcePipeline?.pipelineId ?? sourcePipeline?.pipeline_id;
        const [gx, gy] = group.get_transformed_position();
        const geometry = new Map();
        const showBlur = source.visible !== false && group.visible !== false;
        if (showBlur && Number.isFinite(gx) && Number.isFinite(gy)) {
            const panelBounds = actorBounds(this._panel);
            for (const [section, hasContent] of sections) {
                if (hasContent)
                    geometry.set(section, this._geometry(section, panelBounds));
            }
        }
        for (const [section, hasContent] of sections) {
            const old = this._entries.get(section);
            if (!hasContent) {
                if (old)
                    destroySurface(old);
                this._entries.delete(section);
                continue;
            }
            if (!showBlur) {
                old?.actor.hide();
                continue;
            }
            const rect = geometry.get(section);
            if (!rect) {
                this.needsGeometry ||= !this._failed;
                // During GNOME's panel relayout the right box often has no
                // usable allocation for one pass. Do not hide the existing
                // blur or swap its CSS to opaque while waiting for allocation.
                if (old?.actor.visible && old.position !== undefined)
                    visibleBlur.add(section);
                continue;
            }
            try {
                if (this._failed)
                    continue;
                const entry = old ?? this._create(source, group, radius);
                if (!entry) {
                    this._failed = true;
                    continue;
                }
                this._entries.set(section, entry);
                const changedRadius = entry.radius !== radius;
                const changedPipeline = entry.id !== pipelineId;
                const wasHidden = entry.actor.visible === false;
                entry.radius = radius;
                if (changedPipeline) {
                    if (entry.actor.setPipeline)
                        entry.actor.setPipeline(pipelineId);
                    else if (pipelineId)
                        entry.pipeline?.change_pipeline_to?.(pipelineId);
                    entry.id = pipelineId;
                }
                if (changedRadius) {
                    entry.pipeline?.set_corner_radius?.(radius);
                    entry.pipeline?.update_effect?.();
                    entry.actor.updateCorners?.();
                }
                const moved = this._place(entry, rect, gx, gy);
                entry.actor.show();
                if (moved || wasHidden || changedPipeline || changedRadius)
                    this._repaint(entry);
                visibleBlur.add(section);
            } catch (e) {
                this._fail(e);
                visibleBlur.clear();
                break;
            }
        }
        return visibleBlur;
    }

    destroy() {
        for (const [actor,id] of this._signals) {
            try {
                actor.disconnect(id);
            } catch {
                // Actor or settings already disposed.
            }
        }
        this._signals = [];
        for (const item of this._entries.values())
            destroySurface(item);
        this._entries.clear();
        this._unmute();
        this._group = null;
        this._data = null;
        this._failed = false;
    }
}
