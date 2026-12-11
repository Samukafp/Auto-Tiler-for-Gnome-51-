import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {METRIC_IDS, MetricsPoller, parseCpu, cpuUsage, readMemoryUsage, parseNetwork,
    networkRates, parseTemperature, monitorValue, parseSwap, linuxNumber, chooseGpu,
    parseNvidia, gpuSample, cpuFrequency} from '../lib/system-metrics.js';

const METRICS = {
    cpu: ['CPU', 'CPU', 'power-profile-performance-symbolic'],
    'cpu-frequency': ['Frequência média do CPU', 'CPU', 'power-profile-performance-symbolic'],
    memory: ['Memória RAM', 'RAM', 'drive-harddisk-solidstate-symbolic'],
    swap: ['Memória swap', 'Swap', 'object-flip-vertical-symbolic'],
    temperature: ['Temperatura do CPU', 'CPU', 'weather-clear-symbolic'],
    gpu: ['Utilização da GPU', 'GPU', 'video-display-symbolic'],
    'gpu-temperature': ['Temperatura da GPU', 'GPU', 'weather-clear-symbolic'],
    vram: ['Memória da gráfica', 'VRAM', 'drive-harddisk-solidstate-symbolic'],
    storage: ['Disco do sistema (/)', 'Disco', 'drive-harddisk-symbolic'],
    network: ['Rede: receber / enviar', 'Rede', 'network-transmit-receive-symbolic'],
    uptime: ['Tempo desde o arranque', 'Ligado', 'preferences-system-time-symbolic'],
};
const decoder = new TextDecoder();

function readText(path, cancel) {
    return new Promise(resolve => {
        Gio.File.new_for_path(path).load_contents_async(cancel, (file, result) => {
            try {
                const [ok, bytes] = file.load_contents_finish(result);
                resolve(ok ? decoder.decode(bytes) : null);
            } catch { resolve(null); }
        });
    });
}

function readStorage(cancel) {
    return new Promise(resolve => {
        Gio.File.new_for_path('/').query_filesystem_info_async('filesystem::free,filesystem::size',
            GLib.PRIORITY_LOW, cancel, (file, result) => {
                try {
                    const info = file.query_filesystem_info_finish(result);
                    resolve(info.has_attribute('filesystem::free') ?
                        {free:info.get_attribute_uint64('filesystem::free'),total:info.get_attribute_uint64('filesystem::size')} : null);
                } catch { resolve(null); }
            });
    });
}

async function findCpuSensor(cancel) {
    const dirs = Array.from({length: 16}, (_, i) => `/sys/class/hwmon/hwmon${i}`);
    const names = await Promise.all(dirs.map(dir => readText(`${dir}/name`, cancel)));
    const index = names.findIndex(name => /^(coretemp|k10temp|zenpower|x86_pkg_temp)$/.test(name?.trim() ?? ''));
    if (cancel.is_cancelled() || index < 0) return null;
    const dir = dirs[index];
    const labels = await Promise.all(Array.from({length: 8}, (_, i) => readText(`${dir}/temp${i+1}_label`, cancel)));
    const preferred = labels.findIndex(label => /^(Package id 0|Tdie)$/i.test(label?.trim() ?? ''));
    return `${dir}/temp${preferred === -1 ? 1 : preferred+1}_input`;
}

function listNames(path, cancel) {
    return new Promise(resolve => {
        Gio.File.new_for_path(path).enumerate_children_async('standard::name', Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_LOW, cancel, (file, result) => {
                let enumerator;
                try { enumerator = file.enumerate_children_finish(result); } catch { resolve([]); return; }
                enumerator.next_files_async(128, GLib.PRIORITY_LOW, cancel, (source, res) => {
                    let names = [];
                    try { names = source.next_files_finish(res).map(info=>info.get_name()); } catch { /* removed */ }
                    source.close_async(GLib.PRIORITY_LOW, null, (f,r) => {try { f.close_finish(r); } catch { /* closed */ }});
                    resolve(names);
                });
            });
    });
}

async function findGpu(cancel, source) {
    const names = (await listNames('/sys/class/drm',cancel)).filter(n=>/^card\d+$/.test(n)).sort(
        (a,b)=>Number(a.slice(4))-Number(b.slice(4)));
    const candidates = await Promise.all(names.map(async name => {
        const path = `/sys/class/drm/${name}/device`;
        const [vendor,boot,uevent] = await Promise.all([readText(path+'/vendor',cancel),readText(path+'/boot_vga',cancel),
            readText(path+'/uevent',cancel)]);
        const bus = uevent?.match(/^PCI_SLOT_NAME=([0-9a-f]{4,8}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7])$/im)?.[1];
        return {path,bus,vendor:vendor?.trim(),primary:boot?.trim()==='1'};
    }));
    const card = chooseGpu(candidates.filter(c=>c.vendor),source);
    if (!card) return source===1 ? {vendor:'0x10de'} : null;
    const sensors = (await listNames(card.path+'/hwmon',cancel)).filter(n=>/^hwmon\d+$/.test(n));
    return {...card, sensors:sensors.map(h=>card.path+'/hwmon/'+h+'/temp1_input')};
}

function queryNvidia(cancel, bus) {
    const exe = GLib.find_program_in_path('nvidia-smi');
    if (!exe || cancel.is_cancelled()) return Promise.resolve(null);
    return new Promise(resolve => {
        let proc, timer = 0;
        try {
            proc = Gio.Subprocess.new([exe,'--query-gpu=name,utilization.gpu,temperature.gpu,memory.used,memory.total',
                '--format=csv,noheader,nounits', ...(bus ? ['--id='+bus] : [])], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            timer = GLib.timeout_add(GLib.PRIORITY_LOW,1300,()=>{
                timer = 0;
                proc.force_exit();
                return GLib.SOURCE_REMOVE;
            });
            proc.communicate_utf8_async(null,cancel,(p,res)=>{
                if (timer) GLib.Source.remove(timer);
                if (cancel.is_cancelled()) p.force_exit();
                try {
                    const [ok,stdout] = p.communicate_utf8_finish(res);
                    resolve(ok && p.get_successful() ? parseNvidia(stdout) : null);
                } catch { resolve(null); }
            });
        } catch {
            if (timer) GLib.Source.remove(timer);
            proc?.force_exit();
            resolve(null);
        }
    });
}

const GPU_METRICS = ['gpu','gpu-temperature','vram'];

export class SystemMonitor {
    constructor(settings, iconDir) {
        this._settings = settings;
        this._iconDir = iconDir;
        this._selected = [];
        this._poller = new MetricsPoller({
            read: () => this._sample(),
            schedule: (ms, task) => GLib.timeout_add(GLib.PRIORITY_LOW, ms, () => {
                void task();
                return GLib.SOURCE_REMOVE;
            }),
            cancel: id => GLib.Source.remove(id),
            publish: data => this._render(data),
            period: () => settings.get_int('system-monitor-interval') * 1000,
        });
        this._settingId = settings.connect('changed', (_s, key) => {
            if (!key.startsWith('system-monitor-')) return;
            if (key === 'system-monitor-gpu-source') this._gpu = undefined;
            if (key === 'system-monitor-enabled' || key === 'system-monitor-interval' || key === 'system-monitor-gpu-source' ||
                METRIC_IDS.some(id => key === `system-monitor-${id}`)) {
                this._sync();
            } else if (this._button) {
                this._applyAppearance();
                this._render(this._data);
            }
        });
        // Gio.Settings delivers changed only for keys read after a handler was
        // connected. Prime even hidden options before their first use.
        for (const key of settings.settings_schema.list_keys()) {
            if (key.startsWith('system-monitor-'))
                settings.get_value(key);
        }
        this._sync();
    }

    _sync() {
        this._selected = this._settings.get_boolean('system-monitor-enabled') ?
            METRIC_IDS.filter(id => this._settings.get_boolean(`system-monitor-${id}`)) : [];
        if (this._selected.length === 0) {
            this._unmount();
            return;
        }
        if (!this._button && !this._mount()) return;
        for (const [id, widgets] of this._items) {
            const enabled = this._selected.includes(id);
            widgets.cell.visible = widgets.row.visible = enabled;
        }
        this._applyAppearance();
        this._render(this._data);
        this._restart();
    }

    _applyAppearance() {
        const mode = this._settings.get_int('system-monitor-display');
        const size = this._settings.get_int('system-monitor-icon-size');
        const scheme = this._settings.get_int('system-monitor-icon-style');
        this._box.style = `spacing: ${this._settings.get_int('system-monitor-spacing')}px;`;
        for (const [id, {glyph, text, fileIcon, themeIcon}] of this._items) {
            const nextIcon = scheme === 0 && fileIcon ? fileIcon : themeIcon;
            if (glyph.gicon !== nextIcon)
                glyph.gicon = nextIcon;
            // The rate labels already include their directional arrows.
            glyph.visible = mode === 2 || (mode === 0 && id !== 'network');
            glyph.icon_size = size;
            text.visible = mode !== 2;
        }
    }

    _mount() {
        const button = new PanelMenu.Button(0.5, 'Monitor do sistema');
        const box = new St.BoxLayout({style_class:'super-tiler-system-monitor-box', y_align:Clutter.ActorAlign.CENTER});
        button.add_child(box);
        this._button = button;
        this._box = box;
        this._items = new Map();
        for (const [id, [title, , icon]] of Object.entries(METRICS)) {
            const cell = new St.BoxLayout({style_class:'super-tiler-system-monitor-metric', y_align:Clutter.ActorAlign.CENTER});
            const fileIcon = this._iconDir ? new Gio.FileIcon({file:this._iconDir.get_child(`${id}-symbolic.svg`)}) : null;
            const themeIcon = Gio.ThemedIcon.new(icon);
            const glyph = new St.Icon({
                style_class:'super-tiler-system-monitor-icon',
                gicon:fileIcon ?? themeIcon,
                fallback_icon_name:icon,
                y_align:Clutter.ActorAlign.CENTER,
            });
            cell.add_child(glyph);
            const text = new St.Label({text:'…', y_align:Clutter.ActorAlign.CENTER});
            cell.add_child(text);
            box.add_child(cell);
            const row = new PopupMenu.PopupMenuItem(`${title}: …`, {reactive:false});
            button.menu.addMenuItem(row);
            this._items.set(id,{text,cell,row,glyph,fileIcon,themeIcon});
        }
        try {
            Main.panel.addToStatusArea('super-tiler-system-monitor', button, 5, 'left');
        } catch (error) {
            console.error('[auto-tiler] monitor do sistema:', error);
            this._unmount();
            return false;
        }
        this._mappedId = button.connect('notify::mapped', () => this._restart());
        return true;
    }

    _restart() {
        this._stop();
        if (!this._button?.mapped || !this._selected.length) return;
        this._cancel = new Gio.Cancellable();
        void this._poller.start();
    }

    _stop() {
        this._poller.stop();
        this._cancel?.cancel();
        this._cancel = null;
        this._previous = null;
    }

    async _sampleGpu(cancel, enabled) {
        const now = GLib.get_monotonic_time()/1e6;
        if (this._gpu === undefined || now >= (this._gpuRefreshAt ?? 0)) {
            const card = await findGpu(cancel,this._settings.get_int('system-monitor-gpu-source'));
            if (cancel.is_cancelled()) return null;
            this._gpu = card;
            this._gpuRefreshAt = now + (card ? 60 : 15);
        }
        const card = this._gpu;
        if (!card) return null;
        if (card.vendor==='0x10de') {
            const sample = await queryNvidia(cancel,card.bus);
            if (sample || cancel.is_cancelled()) return sample;
        }
        if (!card.path) return null;
        const read = name => readText(`${card.path}/${name}`,cancel).then(linuxNumber);
        const [busy,temps,used,total] = await Promise.all([
            enabled('gpu') ? read('gpu_busy_percent') : null,
            enabled('gpu-temperature') ? Promise.all(card.sensors.map(p=>readText(p,cancel).then(parseTemperature))) : [],
            enabled('vram') ? read('mem_info_vram_used') : null,
            enabled('vram') ? read('mem_info_vram_total') : null,
        ]);
        return gpuSample(busy,temps.find(t=>t != null) ?? null,used,total,
            ({'0x10de':'NVIDIA','0x1002':'AMD','0x8086':'Intel'})[card.vendor] ?? '');
    }

    async _sample() {
        const cancel = this._cancel;
        if (!cancel) return null;
        const enabled = id => this._selected.includes(id);
        const temp = async () => {
            if (this._sensor === undefined) {
                const sensor = await findCpuSensor(cancel);
                if (cancel.is_cancelled()) return null;
                this._sensor = sensor;
            }
            return this._sensor ? readText(this._sensor, cancel) : null;
        };
        const [rawCpu, rawMem, rawTemp, free, rawNet, rawFreq, rawUptime, gpu] = await Promise.all([
            enabled('cpu') ? readText('/proc/stat', cancel) : null,
            (enabled('memory') || enabled('swap')) ? readText('/proc/meminfo', cancel) : null,
            enabled('temperature') ? temp() : null,
            enabled('storage') ? readStorage(cancel) : null,
            enabled('network') ? readText('/proc/net/dev', cancel) : null,
            enabled('cpu-frequency') ? readText('/proc/cpuinfo',cancel) : null,
            enabled('uptime') ? readText('/proc/uptime', cancel) : null,
            GPU_METRICS.some(enabled) ? this._sampleGpu(cancel,enabled) : null,
        ]);
        if (cancel.is_cancelled() || cancel !== this._cancel) return null;
        const cpu = parseCpu(rawCpu), network = parseNetwork(rawNet), now = GLib.get_monotonic_time()/1e6;
        const old = this._previous;
        this._previous = {cpu,network,now};
        return {cpu:cpuUsage(cpu,old?.cpu), memory:readMemoryUsage(rawMem), temperature:parseTemperature(rawTemp),
            storage:free, network:networkRates(network,old?.network,now-(old?.now ?? now)),
            gpu, swap:parseSwap(rawMem), frequency:cpuFrequency(rawFreq), uptime:linuxNumber(rawUptime?.split(/\s+/)[0])};
    }

    _render(data) {
        this._data = data;
        let hasVisible = false;
        const showLabels = this._settings.get_int('system-monitor-display') === 3 ||
            this._settings.get_boolean('system-monitor-labels');
        const options = {
            memoryUnits:this._settings.get_int('system-monitor-memory-units'),
            vramUnits:this._settings.get_int('system-monitor-vram-units'),
            diskUnits:this._settings.get_int('system-monitor-disk-units'),
            directions:this._settings.get_int('system-monitor-network-directions'),
            bits:this._settings.get_int('system-monitor-network-units') === 1,
            binary:this._settings.get_int('system-monitor-data-units') === 1,
        };
        const detail = {...options, detail:true};
        for (const id of this._selected) {
            const {text, row, cell} = this._items.get(id);
            const [title, shortName] = METRICS[id];
            const value = monitorValue(id, data, options);
            const metric = showLabels ? `${shortName} ${value}` : value;
            const tag = GPU_METRICS.includes(id) && data?.gpu?.name ? ` (${data.gpu.name})` : '';
            const popup = `${title}${tag}: ${monitorValue(id, data, detail)}`;
            cell.visible = !(data && value === '—' && this._settings.get_boolean('system-monitor-hide-unavailable'));
            hasVisible ||= cell.visible;
            if (text.text !== metric) text.text = metric;
            if (row.label.text !== popup) row.label.text = popup;
        }
        // Keep a way to open the menu if every selected reading is unavailable.
        if (!hasVisible && this._selected.length)
            this._items.get(this._selected[0]).cell.visible = true;
    }

    _unmount() {
        this._stop();
        if (this._mappedId) this._button.disconnect(this._mappedId);
        this._mappedId = 0;
        this._button?.destroy();
        this._button = null;
        this._box = null;
        this._items = null;
        this._data = null;
    }

    destroy() {
        this._settings.disconnect(this._settingId);
        this._unmount();
    }
}
