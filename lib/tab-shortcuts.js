// Human-readable AltGr alias for the Mutter/XKB real modifier Mod5.
export const OPEN_TABS_KEY = 'open-window-tabs';

export function normalizeOpenTabsShortcut(text) {
    return text.trim().replace(/<(?:AltGr|Mod5)>/gi, '<Mod5>');
}

export function displayOpenTabsShortcut(text) {
    return text.replace(/<Mod5>/gi, '<AltGr>');
}

export function validateOpenTabsShortcut(text, gtkParse) {
    const chord = normalizeOpenTabsShortcut(text);
    // GTK does not expose Mod5 in its modern accelerator UI. Validate the
    // remainder with GTK and leave the valid Mod5 token intact for Mutter.
    return gtkParse(chord.replace(/<Mod5>/g, ''))[0] === true;
}

export function formatOpenTabsShortcuts(chords) {
    return chords.map(displayOpenTabsShortcut).join(', ');
}

export function parseOpenTabsShortcuts(text, gtkParse) {
    if (!text.trim())
        return [];
    const chords = [...new Set(text.split(',').map(normalizeOpenTabsShortcut))];
    return chords.every(chord => validateOpenTabsShortcut(chord, gtkParse)) ? chords : null;
}
