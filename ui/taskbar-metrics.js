// Treat sizes as GNOME logical pixels. Keep the centre column centred even
// when the clock/indicators occupy more space than the launcher.
export function wantedWidth(count, button, spacing, favoritesDivider) {
    return Math.max(0, count * button + Math.max(0, count - 1) * spacing +
        (favoritesDivider ? 7 + spacing : 0));
}

export function taskbarMetrics(monitorWidth, mode, maximized, sizes, itemCount, dividers, trayNatural, leftNatural = 0) {
    const {icon, height, spacing, side, bottom} = sizes;
    const compact = mode === 'compact';
    const floating = compact || mode === 'floating' || (mode !== 'full' && !maximized);
    const button = icon + 10;
    const barHeight = Math.max(height, icon + 20);
    const outer = floating ? Math.min(side, Math.floor(monitorWidth / 8)) : 0;
    const usable = Math.max(0, monitorWidth - 2 * outer - 12);
    const wantedApps = wantedWidth(itemCount, button, spacing, dividers.favorites);
    const launcher = button + (dividers.launcher ? 12 : 0) + leftNatural;
    // Yield symmetry before losing the only available slot on small screens.
    const tray = Math.min(Math.ceil(trayNatural), Math.max(0, usable - launcher - button - 12));
    const flank = Math.max(tray, launcher);
    const symmetric = !compact && usable >= 2 * flank + Math.min(wantedApps, button) + 12;
    const left = symmetric ? flank : Math.min(launcher, usable);
    const right = symmetric ? flank : tray;
    const availableApps = Math.max(0, usable - left - right - 12);
    const apps = compact ? Math.min(wantedApps, availableApps) : availableApps;
    const inner = compact ? Math.max(0, Math.floor((usable - left - apps - right - 12) / 2)) : 0;
    return {floating, compact, button, barHeight, left, right, apps, tray,
        side: outer + inner, inner, bottom: floating ? bottom : 0};
}
