// A janela de separadores só existe enquanto o atalho está aberto.
// Não acrescenta indicadores nem controlos à barra superior.
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import St from 'gi://St';
import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';

export class WindowTabsMenu {
    constructor(manager, changed = () => {}) {
        this._manager = manager;
        this._changed = changed;
        this._dialog = null;
        this._destroyed = false;
    }

    get isOpen() { return this._dialog !== null; }

    open() {
        if (this._destroyed || this._dialog)
            return false;
        const state = this._manager.tabActions();
        if (!state)
            return false;

        const dialog = new ModalDialog.ModalDialog({shouldFadeOut: false});
        this._dialog = dialog;
        try {
            dialog.connect('destroy', () => {
                if (this._dialog === dialog) {
                    this._dialog = null;
                    this._changed();
                }
            });
            dialog.contentLayout.add_child(new St.Label({
                text: 'Agrupar janelas',
                style_class: 'modal-dialog-header',
                style: 'font-weight: bold; font-size: 1.15em; margin-bottom: 10px;',
            }));
            const target = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL,
                style: 'spacing: 4px; padding: 8px; border-radius: 9px; background-color: rgba(128,128,128,0.15);'});
            const source = this._manager.tabPreview?.(state.active);
            if (source?.mapped && source.width > 1 && source.height > 1) {
                const scale = Math.min(1, 228/source.width, 126/source.height);
                const preview = new Clutter.Clone({source, reactive:false, x_align:Clutter.ActorAlign.CENTER});
                preview.set_size(Math.round(source.width*scale), Math.round(source.height*scale));
                target.add_child(preview);
            }
            const title = new St.Label({
                text: 'Janela em foco: ' + state.activeTitle,
                style: 'font-weight: bold; max-width: 340px;',
            });
            title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            target.add_child(title);
            if (state.tabs.length)
                target.add_child(new St.Label({text: `${state.tabs.length} janelas no grupo · AltGr + ← / → para trocar`}));
            dialog.contentLayout.add_child(target);
            const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL,
                style: 'spacing: 5px; padding: 2px;'});
            const scroll = new St.ScrollView({
                hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
                style: 'max-height: 330px; max-width: 360px;',
            });
            const viewport = new St.Viewport({layout_manager: new Clutter.BinLayout(), clip_to_view: true});
            viewport.add_child(list);
            scroll.set_child(viewport);
            dialog.contentLayout.add_child(scroll);
            const buttons = [];
            const actions = new Map();
            const groupLabel = text => list.add_child(new St.Label({
                text, style: 'font-weight: bold; margin-top: 6px;',
            }));
            const add = (text, action, id) => {
                const label = new St.Label({text, x_align: Clutter.ActorAlign.START, x_expand: true});
                label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                const button = new St.Button({
                    child: label, accessible_name: text, x_expand: true, can_focus: true, reactive: true, track_hover: true,
                    style_class: 'button', style: 'padding: 6px 10px; text-align: left;',
                });
                const choose = () => {
                    if (this._dialog !== dialog || this._destroyed)
                        return;
                    // Drop the shell's keyboard grab before focusing a real window.
                    dialog.close();
                    this._manager.tabAction(action, id, state.active);
                };
                button.connect('clicked', choose);
                actions.set(button, choose);
                button.connect('key-focus-in', () => {
                    if (scroll.mapped && button.has_allocation())
                        ensureActorVisibleInScrollView(scroll, button);
                });
                list.add_child(button);
                buttons.push(button);
            };
            if (state.candidates.length) {
                groupLabel('Agrupar com…');
                for (const candidate of state.candidates)
                    add(candidate.title, 'add', candidate.id);
            }
            if (!state.candidates.length)
                groupLabel('Não há outras janelas em tiling para adicionar.');
            if (state.tabs.length)
                add('Desagrupar janelas', 'dissolve');
            const close = dialog.addButton({label: 'Fechar', key: Clutter.KEY_Escape, action: () => dialog.close()});
            if (close) {
                buttons.push(close);
                actions.set(close, () => dialog.close());
            }
            dialog.setInitialKeyFocus(buttons[0]);
            dialog.connect('key-press-event', (_actor, event) => {
                const key = event.get_key_symbol();
                const focused = dialog.get_stage()?.get_key_focus();
                if (key === Clutter.KEY_Return || key === Clutter.KEY_KP_Enter) {
                    const activate = actions.get(focused);
                    if (activate) {
                        activate();
                        return Clutter.EVENT_STOP;
                    }
                }
                if (key !== Clutter.KEY_Up && key !== Clutter.KEY_Down)
                    return Clutter.EVENT_PROPAGATE;
                const current = buttons.indexOf(focused);
                const index = Math.max(0, Math.min(buttons.length - 1, current + (key === Clutter.KEY_Down ? 1 : -1)));
                buttons[index].grab_key_focus();
                return Clutter.EVENT_STOP;
            });
            if (dialog.open())
                return true;
        } catch (error) {
            console.error('[auto-tiler] separadores:', error);
        }
        dialog.destroy();
        return false;
    }

    close() {
        this._dialog?.close();
    }

    destroy() {
        this._destroyed = true;
        const dialog = this._dialog;
        this._dialog = null;
        if (dialog) {
            dialog.close();
            // With shouldFadeOut=false, close() destroys an opened dialog.
            // Modal refusal or an already destroyed dialog never survives open().
        }
    }
}
