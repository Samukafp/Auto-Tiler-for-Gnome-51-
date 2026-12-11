import Cogl from 'gi://Cogl';
import {screencastActive, traceRecording} from './recording-redraw.js';

// Mutter 51.1 uses a different framebuffer path for the recorded stage.
// Share the correction without changing how either deformation is drawn.
export function clearRecordingDepth(effect, context, captureKind) {
    if (screencastActive()) {
        try {
            const fb = context.get_framebuffer();
            // Stage paint_view clears depth. Stage paint_to_framebuffer
            // in Mutter 51.1 doesn't, but DeformEffect depth-tests both.
            // Clear only depth in offscreen targets, never the image.
            if (Cogl.Offscreen && fb instanceof Cogl.Offscreen && Cogl.BufferBit?.DEPTH &&
                !effect.get_actor()?.peek_stage_views?.().some(view => view.get_framebuffer?.() === fb)) {
                fb.clear4f(Cogl.BufferBit.DEPTH, 0,0,0,0);
                if (!effect._capturePaintLogged) {
                    effect._capturePaintLogged = true;
                    traceRecording(captureKind, 'profundidade da captura limpa');
                }
            }
        } catch (e) {
            if (!effect._capturePaintFailed) {
                effect._capturePaintFailed = true;
                console.debug(`[auto-tiler] gravação: falha ao limpar profundidade: ${e.message}`);
            }
        }
    }
}

