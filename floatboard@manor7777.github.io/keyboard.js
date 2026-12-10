// Floatboard: the floating keyboard itself (UI + key injection).

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const REPEAT_DELAY = 450;
const REPEAT_INTERVAL = 40;
const DOUBLE_TAP = 400;

// A key is either a character pair [base, shifted] or an object.
// Objects: {key, label, w, mod, fn: {key, label}, special, repeat}
const ch = (base, shifted, fn) => ({char: base, shifted, fn});

const ROWS = [
    [
        ch('`', '~', {key: 'Escape', label: 'Esc'}),
        ch('1', '!', {key: 'F1', label: 'F1'}), ch('2', '@', {key: 'F2', label: 'F2'}),
        ch('3', '#', {key: 'F3', label: 'F3'}), ch('4', '$', {key: 'F4', label: 'F4'}),
        ch('5', '%', {key: 'F5', label: 'F5'}), ch('6', '^', {key: 'F6', label: 'F6'}),
        ch('7', '&', {key: 'F7', label: 'F7'}), ch('8', '*', {key: 'F8', label: 'F8'}),
        ch('9', '(', {key: 'F9', label: 'F9'}), ch('0', ')', {key: 'F10', label: 'F10'}),
        ch('-', '_', {key: 'F11', label: 'F11'}), ch('=', '+', {key: 'F12', label: 'F12'}),
        {key: 'BackSpace', label: '⌫', big: true, w: 2, special: true, repeat: true,
            fn: {key: 'Delete', label: 'Del'}},
    ],
    [
        {key: 'Tab', label: 'Tab', w: 1.5, special: true},
        ...'qwertyuiop'.split('').map(c => ch(c, c.toUpperCase())),
        ch('[', '{'), ch(']', '}'),
        {char: '\\', shifted: '|', w: 1.5},
    ],
    [
        {key: 'Caps_Lock', label: '⇪ Caps', w: 1.75, special: true, caps: true},
        ...'asdfghjkl'.split('').map(c => ch(c, c.toUpperCase())),
        ch(';', ':'), ch('\'', '"'),
        {key: 'Return', label: '⏎', big: true, w: 2.25, special: true, repeat: true},
    ],
    [
        {mod: 'shift', label: '⇧ Shift', w: 2, special: true},
        ...'zxcvbnm'.split('').map(c => ch(c, c.toUpperCase())),
        ch(',', '<'), ch('.', '>'), ch('/', '?'),
        {key: 'Up', icon: 'go-up-symbolic', special: true, repeat: true, fn: {key: 'Page_Up', label: 'PgUp'}},
        {mod: 'shift', label: '⇧', big: true, w: 2, special: true},
    ],
    [
        {mod: 'fn', label: 'Fn', special: true},
        {mod: 'ctrl', label: 'Ctrl', w: 1.25, special: true},
        {mod: 'super', label: 'Super', special: true},
        {mod: 'alt', label: 'Alt', w: 1.25, special: true},
        {key: 'space', label: '', w: 5.5, repeat: true},
        {key: 'Escape', label: 'Esc', special: true},
        {key: 'Left', icon: 'go-previous-symbolic', special: true, repeat: true, fn: {key: 'Home', label: 'Home'}},
        {key: 'Down', icon: 'go-down-symbolic', special: true, repeat: true, fn: {key: 'Page_Down', label: 'PgDn'}},
        {key: 'Right', icon: 'go-next-symbolic', special: true, repeat: true, fn: {key: 'End', label: 'End'}},
        {key: 'Delete', label: 'Del', special: true, repeat: true},
    ],
];

const MOD_KEYVALS = {
    ctrl: Clutter.KEY_Control_L,
    alt: Clutter.KEY_Alt_L,
    super: Clutter.KEY_Super_L,
    shift: Clutter.KEY_Shift_L,
};

const isLetter = c => c && c.length === 1 && c.toLowerCase() !== c.toUpperCase();

export class FloatingKeyboard {
    constructor(settings, {onClose}) {
        this._settings = settings;
        this._onClose = onClose;
        this._keys = [];
        this._mods = {shift: 0, ctrl: 0, alt: 0, super: 0, fn: 0}; // 0 off, 1 latched, 2 locked
        this._modTapTime = {};
        this._repeatId = 0;
        this._repeatDelayId = 0;
        this._pressedKey = null;
        this._drag = null;
        this._lastInteraction = 0;

        const seat = global.stage.context.get_backend().get_default_seat();
        this._device = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        this._keymap = seat.get_keymap();
        this._keymapId = this._keymap.connect('state-changed', () => this._updateLabels());

        this.actor = new St.BoxLayout({
            style_class: 'floatboard',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            visible: false,
            opacity: 0,
        });
        this.actor._floatboard = true;
        this.destroyed = false;
        this.actor.connect('destroy', () => (this.destroyed = true));

        this._buildBar();
        this._grid = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
        this.actor.add_child(this._grid);
        this._buildKeys();

        Main.layoutManager.addTopChrome(this.actor);

        this._monitorsId = Main.layoutManager.connect('monitors-changed',
            () => this._placeWithinMonitor());
        this._sizeId = this._settings.connect('changed::key-size', () => {
            this._buildKeys();
            this._placeWithinMonitor();
        });
    }

    // True while the user is dragging or has just used the keyboard; focus
    // changes in that window are side effects, not the user leaving a field.
    get busy() {
        return !!this._drag || GLib.get_monotonic_time() - this._lastInteraction < 700000;
    }

    _touch() {
        this._lastInteraction = GLib.get_monotonic_time();
    }

    get visible() {
        return this.actor.visible && !this._hiding;
    }

    // ---------- top bar (drag handle, size, close) ----------

    _buildBar() {
        const bar = new St.Widget({
            style_class: 'floatboard-bar',
            reactive: true,
            x_expand: true,
            layout_manager: new Clutter.BinLayout(),
        });

        const left = new St.BoxLayout({
            x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.START, y_align: Clutter.ActorAlign.CENTER,
            style_class: 'floatboard-bar-group',
        });
        left.add_child(this._barButton('zoom-out-symbolic', 'Smaller', () => this._resize(-4)));
        left.add_child(this._barButton('zoom-in-symbolic', 'Bigger', () => this._resize(4)));

        const handle = new St.Widget({
            style_class: 'floatboard-handle',
            x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
        });

        const right = new St.BoxLayout({
            x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.CENTER,
            style_class: 'floatboard-bar-group',
        });
        const close = this._barButton('window-close-symbolic', 'Close', () => this._onClose());
        close.add_style_class_name('floatboard-close');
        right.add_child(close);

        bar.add_child(handle);
        bar.add_child(left);
        bar.add_child(right);

        bar.connect('button-press-event', (_a, event) => {
            if (event.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;
            this._startDrag(event);
            return Clutter.EVENT_STOP;
        });
        bar.connect('touch-event', (_a, event) => {
            if (event.type() === Clutter.EventType.TOUCH_BEGIN) {
                this._startDrag(event);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this.actor.add_child(bar);
    }

    _barButton(iconName, label, callback) {
        const button = new St.Widget({
            style_class: 'floatboard-bar-button',
            reactive: true,
            track_hover: true,
            accessible_name: label,
            layout_manager: new Clutter.BinLayout(),
        });
        button.add_child(new St.Icon({icon_name: iconName, style_class: 'floatboard-bar-icon'}));
        const activate = () => {
            callback();
            return Clutter.EVENT_STOP;
        };
        button.connect('button-release-event', (_a, e) =>
            e.get_button() === Clutter.BUTTON_PRIMARY ? activate() : Clutter.EVENT_PROPAGATE);
        button.connect('button-press-event', () => Clutter.EVENT_STOP);
        button.connect('touch-event', (_a, e) => {
            if (e.type() === Clutter.EventType.TOUCH_END)
                return activate();
            return Clutter.EVENT_STOP;
        });
        return button;
    }

    _resize(delta) {
        const size = Math.max(30, Math.min(90, this._settings.get_int('key-size') + delta));
        this._settings.set_int('key-size', size);
    }

    // ---------- dragging ----------

    _startDrag(event) {
        if (this._drag)
            return;
        this._touch();
        const [px, py] = event.get_coords();
        // Sequences are boxed values, so each get_event_sequence() call gives
        // a fresh JS wrapper; compare touch slots instead (null for a mouse).
        const sequence = event.get_event_sequence();
        this._drag = {
            dx: px - this.actor.x,
            dy: py - this.actor.y,
            slot: sequence ? sequence.get_slot() : null,
            grab: global.stage.grab(this.actor),
        };
        this.actor.add_style_pseudo_class('dragging');
        this._dragEventId = this.actor.connect('captured-event', (_a, e) => this._onDragEvent(e));
    }

    _onDragEvent(event) {
        const type = event.type();
        const isTouch = type === Clutter.EventType.TOUCH_BEGIN ||
            type === Clutter.EventType.TOUCH_UPDATE ||
            type === Clutter.EventType.TOUCH_END || type === Clutter.EventType.TOUCH_CANCEL;
        // Only the finger that started the drag may move or end it.
        if (isTouch) {
            const sequence = event.get_event_sequence();
            if (this._drag.slot === null || !sequence || sequence.get_slot() !== this._drag.slot)
                return Clutter.EVENT_PROPAGATE;
        }
        const isMotion = type === Clutter.EventType.MOTION ||
            type === Clutter.EventType.TOUCH_UPDATE;
        const isEnd = type === Clutter.EventType.BUTTON_RELEASE ||
            type === Clutter.EventType.TOUCH_END || type === Clutter.EventType.TOUCH_CANCEL;

        if (isMotion) {
            const [px, py] = event.get_coords();
            this.actor.set_position(Math.round(px - this._drag.dx), Math.round(py - this._drag.dy));
            return Clutter.EVENT_STOP;
        }
        if (isEnd) {
            this._endDrag();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _endDrag() {
        if (!this._drag)
            return;
        this.actor.disconnect(this._dragEventId);
        this._drag.grab.dismiss();
        this._drag = null;
        this._touch();
        this.actor.remove_style_pseudo_class('dragging');
        this._placeWithinMonitor();
        this._settings.set_int('pos-x', this.actor.x);
        this._settings.set_int('pos-y', this.actor.y);
    }

    // ---------- keys ----------

    _buildKeys() {
        // Don't leave _pressedKey pointing at a destroyed actor, or a
        // repeat timer typing for a key that no longer exists.
        this._releaseKey(this._pressedKey);
        this._stopRepeat();
        this._grid.destroy_all_children();
        this._keys = [];
        this._labelState = null;

        const unit = this._settings.get_int('key-size');
        const gap = Math.max(3, Math.round(unit * 0.11));
        const keyHeight = Math.round(unit * 0.92);
        this._grid.style = `spacing: ${gap}px;`;
        this.actor.style = `padding: 0 ${gap + 2}px ${gap + 2}px ${gap + 2}px;`;
        this._barHeight = Math.max(28, Math.round(unit * 0.72));
        this.actor.get_first_child().height = this._barHeight;

        for (const row of ROWS) {
            const rowBox = new St.BoxLayout({style: `spacing: ${gap}px;`});
            for (const def of row) {
                const w = def.w ?? 1;
                const key = this._makeKey(def, Math.round(w * unit + (w - 1) * gap), keyHeight, unit);
                rowBox.add_child(key.actor);
                this._keys.push(key);
            }
            this._grid.add_child(rowBox);
        }
        this._updateLabels();
    }

    _makeKey(def, width, height, unit) {
        const actor = new St.Widget({
            style_class: 'floatboard-key',
            reactive: true,
            track_hover: true,
            width,
            height,
            layout_manager: new Clutter.BinLayout(),
        });
        if (def.special)
            actor.add_style_class_name('floatboard-key-special');

        const label = new St.Label({
            style_class: 'floatboard-key-label',
            x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style: `font-size: ${Math.round(unit * (def.special && !def.big ? 0.3 : 0.4))}px;`,
        });
        actor.add_child(label);

        let icon = null;
        if (def.icon) {
            icon = new St.Icon({
                icon_name: def.icon,
                icon_size: Math.round(unit * 0.34),
                x_expand: true, y_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            actor.add_child(icon);
        }

        let hint = null;
        if (def.char && !isLetter(def.char)) {
            hint = new St.Label({
                style_class: 'floatboard-key-hint',
                x_expand: true, y_expand: true,
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.START,
                style: `font-size: ${Math.round(unit * 0.23)}px; margin: ${Math.round(unit * 0.06)}px ${Math.round(unit * 0.12)}px;`,
            });
            actor.add_child(hint);
        }

        const key = {def, actor, label, hint, icon};

        actor.connect('button-press-event', (_a, e) => {
            if (e.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_STOP;
            this._pressKey(key);
            return Clutter.EVENT_STOP;
        });
        actor.connect('button-release-event', () => {
            this._releaseKey(key);
            return Clutter.EVENT_STOP;
        });
        actor.connect('leave-event', () => {
            this._releaseKey(key);
            return Clutter.EVENT_PROPAGATE;
        });
        actor.connect('touch-event', (_a, e) => {
            const t = e.type();
            if (t === Clutter.EventType.TOUCH_BEGIN)
                this._pressKey(key);
            else if (t === Clutter.EventType.TOUCH_END || t === Clutter.EventType.TOUCH_CANCEL)
                this._releaseKey(key);
            return Clutter.EVENT_STOP;
        });
        return key;
    }

    _effective(def) {
        if (this._mods.fn && def.fn)
            return {...def, ...def.fn, char: undefined, icon: undefined};
        return def;
    }

    // Runs on every keymap 'state-changed', which fires for each modifier we
    // inject, so do nothing unless what the labels depend on has changed, and
    // then only touch the properties whose value differs.
    _updateLabels() {
        const caps = this._keymap.get_caps_lock_state();
        const shift = this._mods.shift > 0;
        const m = this._mods;
        const labelState = `${caps}|${m.shift}|${m.ctrl}|${m.alt}|${m.super}|${m.fn}`;
        if (labelState === this._labelState)
            return;
        this._labelState = labelState;

        for (const key of this._keys) {
            const {def, actor, label, hint, icon} = key;
            const eff = this._effective(def);
            let text, hintText = '', useIcon = false;
            if (eff.char) {
                const upper = isLetter(eff.char) ? shift !== caps : shift;
                text = upper ? eff.shifted : eff.char;
                hintText = shift ? eff.char : eff.shifted;
            } else {
                text = eff.label ?? '';
                useIcon = !!icon && eff.icon === def.icon && !(this._mods.fn && def.fn);
            }

            if (key.text !== text) {
                key.text = text;
                label.text = text;
            }
            if (hint && key.hintText !== hintText) {
                key.hintText = hintText;
                hint.text = hintText;
            }
            if (icon && key.useIcon !== useIcon) {
                key.useIcon = useIcon;
                icon.visible = useIcon;
                label.visible = !useIcon;
            }

            let state = 0;
            if (def.mod)
                state = this._mods[def.mod];
            else if (def.caps)
                state = caps ? 2 : 0;
            if (key.state !== state) {
                key.state = state;
                actor.remove_style_class_name('floatboard-latched');
                actor.remove_style_class_name('floatboard-locked');
                if (state === 1)
                    actor.add_style_class_name('floatboard-latched');
                else if (state === 2)
                    actor.add_style_class_name('floatboard-locked');
            }
        }
    }

    _pressKey(key) {
        this._touch();
        this._releaseKey(this._pressedKey);
        this._pressedKey = key;
        key.actor.add_style_pseudo_class('active');

        const {def} = key;
        if (def.mod) {
            this._tapModifier(def.mod);
            return;
        }

        const eff = this._effective(def);
        const stroke = this._buildStroke(eff);
        if (!stroke)
            return;

        this._sendStroke(stroke);
        this._clearLatched();

        if (eff.repeat || eff.char) {
            this._repeatDelayId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REPEAT_DELAY, () => {
                this._repeatDelayId = 0;
                this._repeatId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REPEAT_INTERVAL, () => {
                    this._sendStroke(stroke);
                    return GLib.SOURCE_CONTINUE;
                });
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _releaseKey(key) {
        if (!key || key !== this._pressedKey)
            return;
        key.actor.remove_style_pseudo_class('active');
        this._pressedKey = null;
        this._stopRepeat();
    }

    _stopRepeat() {
        if (this._repeatDelayId)
            GLib.source_remove(this._repeatDelayId);
        if (this._repeatId)
            GLib.source_remove(this._repeatId);
        this._repeatDelayId = this._repeatId = 0;
    }

    _tapModifier(mod) {
        const now = GLib.get_monotonic_time() / 1000;
        const state = this._mods[mod];
        const quick = now - (this._modTapTime[mod] ?? 0) < DOUBLE_TAP;
        this._modTapTime[mod] = now;

        if (mod === 'fn') {
            this._mods.fn = state ? 0 : 2;
        } else if (mod === 'super' && state === 1) {
            // Tapping Super twice sends Super on its own (opens Activities).
            this._mods.super = 0;
            this._sendStroke({keyval: Clutter.KEY_Super_L, mods: []});
        } else if (state === 0) {
            this._mods[mod] = 1;
        } else if (state === 1 && quick) {
            this._mods[mod] = 2;
        } else {
            this._mods[mod] = 0;
        }
        this._updateLabels();
    }

    _clearLatched() {
        let changed = false;
        for (const m of ['shift', 'ctrl', 'alt', 'super']) {
            if (this._mods[m] === 1) {
                this._mods[m] = 0;
                changed = true;
            }
        }
        if (changed)
            this._updateLabels();
    }

    _buildStroke(eff) {
        const shift = this._mods.shift > 0;
        const mods = ['ctrl', 'alt', 'super'].filter(m => this._mods[m] > 0);
        let keyval;

        if (eff.char) {
            // Send the character itself; mutter adds Shift when the layout needs it.
            const c = shift ? eff.shifted : eff.char;
            keyval = Clutter.unicode_to_keysym(c.codePointAt(0));
        } else {
            keyval = Clutter[`KEY_${eff.key}`];
            if (shift)
                mods.unshift('shift');
        }
        if (!keyval)
            return null;
        return {keyval, mods: mods.map(m => MOD_KEYVALS[m])};
    }

    _sendStroke({keyval, mods}) {
        const t = GLib.get_monotonic_time();
        for (const m of mods)
            this._device.notify_keyval(t, m, Clutter.KeyState.PRESSED);
        this._device.notify_keyval(t, keyval, Clutter.KeyState.PRESSED);
        this._device.notify_keyval(t + 1, keyval, Clutter.KeyState.RELEASED);
        for (const m of [...mods].reverse())
            this._device.notify_keyval(t + 1, m, Clutter.KeyState.RELEASED);
    }

    // ---------- show / hide / placement ----------

    show() {
        this._hiding = false;
        if (this.actor.visible && this.actor.opacity === 255)
            return;
        this.actor.remove_all_transitions();
        if (!this.actor.visible) {
            this.actor.opacity = 0;
            this.actor.show();
            this._placeInitial();
        }
        this.actor.ease({
            opacity: 255,
            duration: 140,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    hide() {
        if (!this.actor.visible || this._hiding)
            return;
        this._hiding = true;
        this._endDrag();
        this._releaseKey(this._pressedKey);
        this.actor.ease({
            opacity: 0,
            duration: 120,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => {
                if (this._hiding)
                    this.actor.hide();
                this._hiding = false;
            },
        });
    }

    _size() {
        const [, w] = this.actor.get_preferred_width(-1);
        const [, h] = this.actor.get_preferred_height(w);
        return [Math.round(w), Math.round(h)];
    }

    _placeInitial() {
        const x = this._settings.get_int('pos-x');
        const y = this._settings.get_int('pos-y');
        if (x < 0 || y < 0) {
            const mon = Main.layoutManager.primaryMonitor;
            const [w, h] = this._size();
            this.actor.set_position(
                Math.round(mon.x + (mon.width - w) / 2),
                Math.round(mon.y + mon.height - h - 48));
        } else {
            this.actor.set_position(x, y);
        }
        this._placeWithinMonitor();
    }

    _placeWithinMonitor() {
        const [w, h] = this._size();
        const cx = this.actor.x + w / 2;
        const cy = this.actor.y + Math.min(h, this._barHeight ?? 30) / 2;
        const monitors = Main.layoutManager.monitors;
        const mon = monitors.find(m =>
            cx >= m.x && cx < m.x + m.width && cy >= m.y && cy < m.y + m.height) ??
            Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        const x = Math.max(mon.x, Math.min(this.actor.x, mon.x + mon.width - w));
        const y = Math.max(mon.y, Math.min(this.actor.y, mon.y + mon.height - h));
        this.actor.set_position(Math.round(x), Math.round(y));
    }

    destroy() {
        this._endDrag();
        this._stopRepeat();
        this._keymap.disconnect(this._keymapId);
        this._settings.disconnect(this._sizeId);
        Main.layoutManager.disconnect(this._monitorsId);
        this.actor.destroy();
        this._device = null;
    }
}
