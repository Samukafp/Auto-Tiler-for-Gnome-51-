// Pair the Shell's sleep events. A locked session never runs a recovery pass.
const WAKE_STEPS_MS = [180, 480, 800];

export class WakeRecovery {
    constructor({ready, addTimeout, removeTimeout, pause, recover, logError = () => {}}) {
        this._ready = ready;
        this._add = addTimeout;
        this._remove = removeTimeout;
        this._pause = pause;
        this._recover = recover;
        this._log = logError;
        this._sleeping = false;
        this._step = null;
        this._timer = 0;
        this._generation = 0;
        this._dead = false;
    }

    get blocked() { return this._sleeping || this._step === 0; }

    sleepChanged(sleeping) {
        if (this._dead || typeof sleeping !== 'boolean' || this._sleeping === sleeping)
            return;
        this._cancel();
        this._sleeping = sleeping;
        this._step = sleeping ? null : 0;
        if (sleeping) {
            try { this._pause(); } catch (error) { this._log(error); }
        } else {
            this.modeChanged();
        }
    }

    modeChanged() {
        if (this._dead || this._sleeping || this._step === null)
            return;
        if (!this._ready()) {
            this._cancel();
            return;
        }
        if (this._timer)
            return;
        const epoch = this._generation;
        this._timer = this._add(WAKE_STEPS_MS[this._step], () => {
            if (epoch !== this._generation || this._dead)
                return;
            this._timer = 0;
            if (!this._ready())
                return;
            const current = this._step;
            this._step = current + 1 < WAKE_STEPS_MS.length ? current + 1 : null;
            try { this._recover(current); } catch (error) { this._log(error); }
            this.modeChanged();
        });
    }

    _cancel() {
        this._generation++;
        if (this._timer)
            this._remove(this._timer);
        this._timer = 0;
    }

    destroy() {
        this._dead = true;
        this._cancel();
        this._step = null;
        this._sleeping = false;
    }
}
