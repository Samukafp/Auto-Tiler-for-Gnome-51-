// Mutter's scoped position override keeps the actual surface and input in
// the same place, without detaching the modal or changing a global setting.
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';

let Constraint = null;
export function addDialogPositionConstraint(win, position, onError) {
    if (!Meta.ExternalConstraint || typeof win.add_external_constraint !== 'function' ||
        typeof win.remove_external_constraint !== 'function')
        return null;
    try {
        Constraint ??= GObject.registerClass({
            GTypeName: 'SuperTilerFileChooserPosition',
            Implements: [Meta.ExternalConstraint],
        }, class extends GObject.Object {
            vfunc_constrain(_win, info) {
                try {
                    const rect = info.new_rect;
                    const target = rect && this.position?.(rect);
                    if (target && (target.x !== rect.x || target.y !== rect.y))
                        info.set_rect(new Mtk.Rectangle({...target, width:rect.width, height:rect.height}));
                } catch (error) {
                    const report = this.onError;
                    this.onError = null;
                    this.position = null;
                    report?.(error);
                }
                return true;
            }
        });
        const constraint = new Constraint();
        constraint.position = position;
        constraint.onError = onError;
        win.add_external_constraint(constraint);
        return () => {
            constraint.position = constraint.onError = null;
            win.remove_external_constraint(constraint);
        };
    } catch (error) {
        onError?.(error);
        return null;
    }
}
