export const METRIC_IDS = ['cpu', 'cpu-frequency', 'memory', 'swap', 'temperature', 'gpu', 'gpu-temperature', 'vram', 'storage', 'network', 'uptime'];
const count = value => Number.isSafeInteger(value) && value >= 0;

export function parseCpu(text) {
    const row = (text ?? '').match(/^cpu\s+([^\n]+)/m);
    if (!row) return null;
    const fields = row[1].trim().split(/\s+/).slice(0, 8).map(Number);
    if (fields.length < 4 || !fields.every(count)) return null;
    return {total: fields.reduce((a,b) => a+b, 0), idle: fields[3] + (fields[4] ?? 0)};
}
export function cpuUsage(now, old) {
    if (!now || !old) return null;
    const total = now.total - old.total, idle = now.idle - old.idle;
    if (total <= 0 || idle < 0 || idle > total) return null;
    return Math.round(100 * (1 - idle / total));
}
export function readMemoryUsage(text) {
    const get = key => Number((text ?? '').match(new RegExp('^'+key+':\\s+(\\d+)\\s+kB', 'm'))?.[1]);
    const total = get('MemTotal'), available = get('MemAvailable');
    if (!(total > 0 && available >= 0 && available <= total)) return null;
    return {percent:Math.round(100*(total-available)/total), usedBytes:(total-available)*1024, totalBytes:total*1024};
}
export function parseSwap(text) {
    const row = key => linuxNumber(text?.match(new RegExp('^'+key+':\\s+(\\d+)\\s+kB', 'm'))?.[1]);
    const total = row('SwapTotal'), free = row('SwapFree');
    return total > 0 && free != null && free <= total
        ? byteUsage((total-free)*1024, total*1024) : null;
}

export function linuxNumber(text) {
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!/^(?:\d+)(?:\.\d+)?$/.test(clean)) return null;
    const value = Number(clean);
    return Number.isFinite(value) && value >= 0 ? value : null;
}

function byteUsage(used, total) {
    return used != null && total > 0 && used <= total
        ? {usedBytes:used, totalBytes:total, percent:Math.round(used/total*100)} : null;
}

export function gpuSample(usage, temperature, used, total, name = '') {
    return {
        load:usage != null && usage <= 100 ? Math.round(usage) : null,
        temperature:temperature != null && temperature >= -20 && temperature <= 125 ? Math.round(temperature) : null,
        memory:byteUsage(used,total),
        name,
    };
}

export function parseNvidia(text) {
    for (const line of (text ?? '').trim().split('\n')) {
        const fields = line.trim().split(',').map(s=>s.trim());
        if (fields.length < 5) continue;
        const [usage,temp,used,total] = fields.slice(-4).map(linuxNumber);
        const scale = n => n == null ? null : n*1048576;
        return gpuSample(usage,temp,scale(used),scale(total),fields.slice(0,-4).join(', '));
    }
    return null;
}

export function chooseGpu(cards, preference = 0) {
    const vendors = ['', '0x10de', '0x1002', '0x8086'];
    const wanted = vendors[preference] ?? '';
    return cards.find(c => (!wanted || c.vendor === wanted) && c.primary) ??
        cards.find(c => !wanted || c.vendor === wanted) ?? null;
}

export function cpuFrequency(text) {
    const rows = [...(text ?? '').matchAll(/^cpu MHz\s*:\s*([\d.]+)/gm)]
        .map(row=>linuxNumber(row[1])).filter(n=>n>0);
    return rows.length ? rows.reduce((a,b)=>a+b,0)/rows.length : null;
}

export function parseMemory(text) {
    return readMemoryUsage(text)?.percent ?? null;
}
export function parseNetwork(text) {
    const rows = new Map();
    for (const line of (text ?? '').split('\n')) {
        const match = line.match(/^\s*((?:en|eth|wl|ww|usb)[^\s:]*):\s*(.+)$/);
        if (!match) continue; // omit loopback, VPNs and software bridges to avoid double counting
        const parts = match[2].trim().split(/\s+/);
        const rx = Number(parts[0]), tx = Number(parts[8]);
        if (count(rx) && count(tx)) rows.set(match[1], {rx,tx});
    }
    return rows;
}
export function networkRates(now, old, seconds) {
    if (!old || !(seconds >= 0.1 && seconds <= 45) || now.size === 0) return null;
    const net = {rx:0, tx:0};
    for (const [id, current] of now) {
        const previous = old.get(id);
        if (!previous || current.rx < previous.rx || current.tx < previous.tx) continue;
        net.rx += (current.rx - previous.rx) / seconds;
        net.tx += (current.tx - previous.tx) / seconds;
    }
    return net;
}
export function parseTemperature(text) {
    const value = typeof text === 'string' && /^-?\d+$/.test(text.trim()) ? Number(text) / 1000 : NaN;
    return Number.isFinite(value) && value >= -20 && value <= 125 ? Math.round(value) : null;
}
export function formatSize(bytes, rate = false, binary = false) {
    const units = binary ? ['B','KiB','MiB','GiB','TiB'] : ['B','kB','MB','GB','TB'];
    const base = binary ? 1024 : 1000;
    let index = 0;
    while (bytes >= base && index < units.length - 1) {bytes /= base; index++;}
    let frac = index > 0 && bytes < 10 ? 1 : 0;
    if (Number(bytes.toFixed(frac)) >= base && index < units.length - 1) {
        bytes /= base;
        index++;
        frac = 1;
    }
    return `${bytes.toFixed(frac)} ${units[index]}${rate ? '/s' : ''}`;
}

export function formatNetworkRate(bytes, bits = false, binary = false) {
    if (!bits) return formatSize(bytes, true, binary);
    const units = ['bit/s', 'kbit/s', 'Mbit/s', 'Gbit/s', 'Tbit/s'];
    let value = bytes * 8, index = 0;
    while (value >= 1000 && index < units.length - 1) {value /= 1000; index++;}
    return `${value.toFixed(index > 0 && value < 10 ? 1 : 0)} ${units[index]}`;
}

function usageValue(data, mode, detail, binary) {
    if (!data) return '—';
    const used = formatSize(data.usedBytes, false, binary), percent = `${data.percent}%`;
    if (detail) return `${used} de ${formatSize(data.totalBytes, false, binary)} (${percent})`;
    return mode===1 ? used : mode===2 ? `${percent} · ${used}` : percent;
}

export function monitorValue(id, data, {memoryUnits=0, vramUnits=0, diskUnits=3,
    directions=0, bits=false, detail=false, binary=false} = {}) {
    const temp = t => t == null ? '—' : `${t} °C`;
    const percent = n => n == null ? '—' : `${n}%`;
    switch (id) {
    case 'cpu': return percent(data?.cpu);
    case 'cpu-frequency': return data?.frequency == null ? '—' : `${(data.frequency/1000).toFixed(2)} GHz`;
    case 'memory': return usageValue(data?.memory,memoryUnits,detail,binary);
    case 'swap': return usageValue(data?.swap,memoryUnits,detail,binary);
    case 'temperature': return temp(data?.temperature);
    case 'gpu': return percent(data?.gpu?.load);
    case 'gpu-temperature': return temp(data?.gpu?.temperature);
    case 'vram': return usageValue(data?.gpu?.memory,vramUnits,detail,binary);
    case 'storage': {
        const s = data?.storage;
        const legacyFree = typeof s === 'number';
        const freeBytes = legacyFree ? s : s?.free;
        if (!Number.isFinite(freeBytes) || freeBytes < 0) return '—';
        const free = formatSize(freeBytes, false, binary);
        if (!Number.isFinite(s?.total) || s.total <= 0 || freeBytes > s.total)
            return diskUnits === 0 || diskUnits === 2 || detail ? free : '—';
        const usedBytes = s.total - freeBytes;
        const used = formatSize(usedBytes, false, binary);
        const ratio = percent(Math.round(100 * usedBytes / s.total));
        if (detail) return `${used} ocupados de ${formatSize(s.total, false, binary)} (${ratio}) · ${free} livres`;
        switch (diskUnits) {
        case 0: return free;
        case 1: return ratio;
        case 2: return `${free} · ${ratio}`;
        case 4: return `${used} · ${ratio}`;
        default: return used;
        }
    }
    case 'network': {
        if (!data?.network) return '—';
        const down = `↓ ${formatNetworkRate(data.network.rx, bits, binary)}`;
        const up = `↑ ${formatNetworkRate(data.network.tx, bits, binary)}`;
        return !detail && directions === 1 ? down : !detail && directions === 2 ? up : `${down} ${up}`;
    }
    case 'uptime': {
        if (data?.uptime == null) return '—';
        const minutes = Math.floor(data.uptime/60);
        const days = Math.floor(minutes/1440), hours = Math.floor(minutes/60)%24;
        return days ? `${days} d ${hours} h` : hours ? `${hours} h ${minutes%60} min` : `${minutes} min`;
    }
    default: return '—';
    }
}

// Never overlap polls. Stop invalidates in-flight results before an actor is torn down.
export class MetricsPoller {
    constructor({read, schedule, cancel, publish, period}) {
        Object.assign(this, {read, schedule, cancel, publish, period});
        this.token = 0;
        this.timer = 0;
    }
    start() {
        this.stop();
        const token = this.token;
        const tick = async () => {
            this.timer = 0;
            let sample;
            try { sample = await this.read(); } catch { /* inaccessible metric */ }
            if (token !== this.token) return;
            try {
                if (sample) this.publish(sample);
            } finally {
                if (token === this.token) this.timer = this.schedule(this.period(), tick);
            }
        };
        return tick();
    }
    stop() {
        this.token++;
        if (this.timer) this.cancel(this.timer);
        this.timer = 0;
    }
}
