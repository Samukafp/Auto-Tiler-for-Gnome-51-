import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

const DBUS = 'org.freedesktop.DBus';
const DBUS_PATH = '/org/freedesktop/DBus';
const PROPERTIES = 'org.freedesktop.DBus.Properties';
const NAMESPACE = 'org.mpris.MediaPlayer2';
const PLAYER = NAMESPACE + '.Player';
const PLAYER_PATH = '/org/mpris/MediaPlayer2';
const REPLY_TYPES = {
    ListNames: new GLib.VariantType('(as)'),
    GetNameOwner: new GLib.VariantType('(s)'),
    GetAll: new GLib.VariantType('(a{sv})'),
    Pause: new GLib.VariantType('()'),
};
const KEYS = ['PlaybackStatus', 'Metadata', 'CanControl', 'CanPause'];

function unpack(value) {
    // Dictionaries of variants may still contain nested GLib.Variants.
    while (typeof value?.deepUnpack === 'function')
        value = value.deepUnpack();
    return value;
}

function safeText(value, limit) {
    const source = unpack(value);
    if (typeof source !== 'string')
        return '';
    const chars = Array.from(source.slice(0, 400)
        .replace(/[\x00-\x1f\x7f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
        .replace(/\s+/gu, ' ').trim());
    return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : chars.join('');
}

export class MusicPill {
    constructor() {
        this.actor = new St.BoxLayout({
            visible: false,
            style: 'spacing: 5px; padding: 3px 8px; border-radius: 999px; background-color: rgba(255,255,255,0.12);',
        });
        this._note = new St.Icon({icon_name: 'audio-x-generic-symbolic', icon_size: 14});
        this._label = new St.Label({text: 'A reproduzir', style: 'font-size: 0.9em;'});
        this._pause = new St.Button({
            visible: false,
            can_focus: true,
            reactive: true,
            accessible_name: 'Pausar reprodução',
            style_class: 'button',
            style: 'padding: 2px 4px; border-radius: 999px;',
            child: new St.Icon({icon_name: 'media-playback-pause-symbolic', icon_size: 14}),
        });
        this.actor.add_child(this._note);
        this.actor.add_child(this._label);
        this.actor.add_child(this._pause);
        this._pause.connect('clicked', () => this._pauseActive());

        this._cancellable = new Gio.Cancellable();
        this._players = new Map();
        this._order = 0;
        this._ownerSignal = 0;
        try {
            this._bus = Gio.DBus.session;
            this._ownerSignal = this._bus.signal_subscribe(
                DBUS, DBUS, 'NameOwnerChanged', DBUS_PATH, NAMESPACE,
                Gio.DBusSignalFlags.MATCH_ARG0_NAMESPACE,
                (_bus, _sender, _path, _interface, _member, args) => {
                    if (this._destroyed)
                        return;
                    const [name, , owner] = args.deepUnpack();
                    if (!name.startsWith(NAMESPACE + '.'))
                        return;
                    if (owner)
                        this._add(name, owner);
                    else
                        this._remove(name);
                });
            this._call(DBUS, DBUS_PATH, DBUS, 'ListNames', null, result => {
                for (const name of result?.[0] ?? []) {
                    if (name.startsWith(NAMESPACE + '.') && !this._players.has(name))
                        this._add(name);
                }
            });
        } catch {
            // Leave an invisible pill if the session bus is unavailable.
            this._releaseBus();
        }
    }

    _call(name, path, iface, member, parameters, done = null) {
        this._bus.call(name, path, iface, member, parameters, REPLY_TYPES[member],
            Gio.DBusCallFlags.NO_AUTO_START, 2500, this._cancellable, (bus, res) => {
                let value = null;
                try {
                    value = bus.call_finish(res).deepUnpack();
                } catch {
                    // Players may close during any request, and disable cancels pending calls.
                }
                if (this._bus && !this._destroyed)
                    done?.(value);
            });
    }

    _add(name, owner = null) {
        if (owner && this._players.get(name)?.owner === owner)
            return;
        this._remove(name);
        const player = {name, owner, signal: 0, order: 0, props: new Map(), request: null, retry: false};
        this._players.set(name, player);
        if (owner) {
            this._listen(player);
            return;
        }
        this._call(DBUS, DBUS_PATH, DBUS, 'GetNameOwner',
            new GLib.Variant('(s)', [name]), result => {
                if (this._players.get(name) !== player)
                    return;
                if (!result?.[0]?.startsWith(':')) {
                    this._remove(name);
                    return;
                }
                player.owner = result[0];
                this._listen(player);
            });
    }

    _listen(player) {
        player.signal = this._bus.signal_subscribe(
            player.owner, PROPERTIES, 'PropertiesChanged', PLAYER_PATH, PLAYER,
            Gio.DBusSignalFlags.NONE,
            (_bus, _sender, _path, _interface, _member, args) => {
                if (this._destroyed || this._players.get(player.name) !== player)
                    return;
                const [, changed, invalidated] = args.deepUnpack();
                if (!changed || typeof changed !== 'object' || !Array.isArray(invalidated))
                    return;
                const wasPlaying = unpack(player.props.get('PlaybackStatus')) === 'Playing';
                let refresh = false;
                for (const key of KEYS) {
                    if (Object.hasOwn(changed, key)) {
                        player.props.set(key, changed[key]);
                        player.request?.add(key);
                    } else if (invalidated.includes(key)) {
                        player.props.delete(key);
                        player.request?.add(key);
                        refresh = true;
                    }
                }
                this._updated(player, wasPlaying);
                if (refresh)
                    this._read(player);
            });
        this._read(player);
    }

    _read(player) {
        if (player.request) {
            player.retry = true;
            return;
        }
        const newer = new Set();
        player.request = newer;
        this._call(player.owner, PLAYER_PATH, PROPERTIES, 'GetAll',
            new GLib.Variant('(s)', [PLAYER]), result => {
                if (this._players.get(player.name) !== player)
                    return;
                player.request = null;
                const wasPlaying = unpack(player.props.get('PlaybackStatus')) === 'Playing';
                if (result?.[0]) {
                    for (const key of KEYS) {
                        if (newer.has(key))
                            continue;
                        if (Object.hasOwn(result[0], key))
                            player.props.set(key, result[0][key]);
                        else
                            player.props.delete(key);
                    }
                    this._updated(player, wasPlaying);
                }
                if (player.retry) {
                    player.retry = false;
                    this._read(player);
                }
            });
    }

    _updated(player, wasPlaying) {
        if (!wasPlaying && unpack(player.props.get('PlaybackStatus')) === 'Playing')
            player.order = ++this._order;
        this._render();
    }

    _remove(name) {
        const player = this._players.get(name);
        if (!player)
            return;
        this._players.delete(name);
        if (player.signal)
            this._bus.signal_unsubscribe(player.signal);
        this._render();
    }

    _canPause(player) {
        return unpack(player?.props.get('CanPause')) === true &&
            unpack(player?.props.get('CanControl')) === true;
    }

    _render() {
        let active = null;
        for (const player of this._players.values()) {
            if (unpack(player.props.get('PlaybackStatus')) === 'Playing' &&
                (!active || player.order > active.order))
                active = player;
        }
        this._active = active;
        if (!active) {
            this.actor.hide();
            return;
        }
        const metadata = unpack(active.props.get('Metadata'));
        const artists = unpack(metadata?.['xesam:artist']);
        const title = safeText(metadata?.['xesam:title'], 23);
        const artist = Array.isArray(artists) ? safeText(artists[0], 15) : '';
        this._label.text = [title, artist].filter(Boolean).join(' · ') || 'A reproduzir';
        this._pause.visible = this._canPause(active);
        this.actor.show();
    }

    _pauseActive() {
        const player = this._active;
        if (!this._destroyed && this._canPause(player))
            this._call(player.owner, PLAYER_PATH, PLAYER, 'Pause', null);
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._releaseBus();
        this.actor.destroy();
    }

    _releaseBus() {
        this._cancellable.cancel();
        if (this._ownerSignal)
            this._bus.signal_unsubscribe(this._ownerSignal);
        for (const player of this._players.values()) {
            if (player.signal)
                this._bus.signal_unsubscribe(player.signal);
        }
        this._players.clear();
        this._active = null;
        this._bus = null;
        this._ownerSignal = 0;
    }
}
