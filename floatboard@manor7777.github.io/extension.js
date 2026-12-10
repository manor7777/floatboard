// Floatboard: a Windows-style floating on-screen keyboard for GNOME Shell.
//
// - Takes over the Accessibility "Screen Keyboard" switch: GNOME's docked
//   keyboard is kept off, and this one pops up when a text field gets focus.
// - Focus is detected with AT-SPI (works for Chrome, Firefox, GTK, Qt,
//   Electron) and with the shell's own key focus (overview search, dialogs).
// - Keys are typed through a virtual keyboard device, so every app sees a
//   real key press, whatever toolkit or input method it uses.

import Atspi from 'gi://Atspi';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {FloatingKeyboard} from './keyboard.js';

const A11Y_SCHEMA = 'org.gnome.desktop.a11y.applications';
const A11Y_KEY = 'screen-keyboard-enabled';
const FOCUS_EVENT = 'object:state-changed:focused';
const HIDE_DELAY = 400;

const DBUS_PATH = '/org/gnome/Shell/Extensions/Floatboard';
const DBUS_IFACE = `
<node>
  <interface name="org.gnome.Shell.Extensions.Floatboard">
    <method name="Toggle"/>
    <method name="Show"/>
    <method name="Hide"/>
  </interface>
</node>`;

const SHELL_PID = new Gio.Credentials().get_unix_pid();
const EDITABLE_ROLES = new Set([Atspi.Role.TERMINAL]);

const Indicator = GObject.registerClass(
class FloatboardIndicator extends PanelMenu.Button {
    _init(ext) {
        super._init(0.5, 'Floatboard', true);
        this._ext = ext;
        this._icon = new St.Icon({
            icon_name: 'input-keyboard-symbolic',
            style_class: 'system-status-icon',
        });
        this.add_child(this._icon);

        // Left-click: show/hide the keyboard. Right-click: turn the
        // Screen Keyboard (automatic popup) on or off.
        const left = new Clutter.ClickGesture({required_button: Clutter.BUTTON_PRIMARY});
        left.set_recognize_on_press(true);
        left.connect('recognize', () => ext.toggle());
        this.add_action(left);

        const right = new Clutter.ClickGesture({required_button: Clutter.BUTTON_SECONDARY});
        right.set_recognize_on_press(true);
        right.connect('recognize', () => ext.toggleScreenKeyboard());
        this.add_action(right);
    }

    // Dimmed icon = Screen Keyboard off (no automatic popup).
    sync() {
        this._icon.opacity = this._ext.a11y.get_boolean(A11Y_KEY) ? 255 : 90;
    }

    setActive(active) {
        if (active)
            this.add_style_pseudo_class('checked');
        else
            this.remove_style_pseudo_class('checked');
    }
});

export default class FloatboardExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._a11y = new Gio.Settings({schema_id: A11Y_SCHEMA});
        this._autoShown = false;
        this._hideId = 0;

        this._keyboard = new FloatingKeyboard(this._settings, {
            onClose: () => this._hide(),
        });

        this._indicator = new Indicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);

        this._suppressBuiltinKeyboard();

        this._a11yId = this._a11y.connect(`changed::${A11Y_KEY}`, () => this._syncA11y());
        this._syncA11y();

        this._stageFocusId = global.stage.connect('notify::key-focus',
            () => this._onStageFocus());
        this._windowFocusId = global.display.connect('notify::focus-window', () => {
            if (this._a11y.get_boolean(A11Y_KEY))
                this._scheduleHide('window focus changed');
        });

        // Floatboard also runs on the lock screen (session mode
        // "unlock-dialog"); close it whenever we lock or unlock.
        this._sessionId = Main.sessionMode.connect('updated', () => this._hide());

        this._dbus = Gio.DBusExportedObject.wrapJSObject(DBUS_IFACE, {
            Toggle: () => this.toggle(),
            Show: () => this._show(false),
            Hide: () => this._hide(),
        });
        this._dbus.export(Gio.DBus.session, DBUS_PATH);
    }

    disable() {
        Main.sessionMode.disconnect(this._sessionId);
        this._dbus.unexport();
        this._dbus = null;

        this._stopFocusTracking();
        global.stage.disconnect(this._stageFocusId);
        global.display.disconnect(this._windowFocusId);
        this._a11y.disconnect(this._a11yId);
        this._a11y = null;
        this._cancelHide();

        this._restoreBuiltinKeyboard();

        this._indicator.destroy();
        this._indicator = null;
        this._keyboard.destroy();
        this._keyboard = null;
        this._settings = null;
    }

    // ---------- public actions ----------

    get a11y() {
        return this._a11y;
    }

    toggleScreenKeyboard() {
        const on = !this._a11y.get_boolean(A11Y_KEY);
        this._a11y.set_boolean(A11Y_KEY, on);
    }

    get keyboardVisible() {
        return this._keyboard?.visible ?? false;
    }

    toggle() {
        if (this._keyboard.visible)
            this._hide();
        else
            this._show(false);
    }

    _show(auto) {
        this._cancelHide();
        if (!this._keyboard.visible)
            this._autoShown = auto;
        else if (!auto)
            this._autoShown = false; // opened by hand: keep it open
        this._keyboard.show();
        this._indicator.setActive(true);
    }

    _hide() {
        this._cancelHide();
        this._autoShown = false;
        this._keyboard.hide();
        this._indicator.setActive(false);
    }

    // ---------- automatic popup on text focus ----------

    _syncA11y() {
        this._indicator?.sync();
        if (this._a11y.get_boolean(A11Y_KEY)) {
            this._startFocusTracking();
        } else {
            this._stopFocusTracking();
            if (this._autoShown)
                this._hide();
        }
    }

    _startFocusTracking() {
        if (this._atspiListener)
            return;
        const res = Atspi.init(); // 0 = initialised now, 1 = already initialised
        this._debug(`Atspi.init() -> ${res}`);
        Atspi.set_timeout(250, 250);
        this._shellApps = new WeakMap();
        this._atspiListener = Atspi.EventListener.new(event => this._onAtspiFocus(event));
        this._atspiListener.register(FOCUS_EVENT);
    }

    _stopFocusTracking() {
        if (!this._atspiListener)
            return;
        this._atspiListener.deregister(FOCUS_EVENT);
        this._atspiListener = null;
        this._shellApps = null;
    }

    _debug(msg) {
        if (this._settings?.get_boolean('debug'))
            console.log(`Floatboard: ${msg}`);
    }

    _onAtspiFocus(event) {
        // The listener is deregistered when the Screen Keyboard is turned
        // off, but events already queued may still arrive: drop them cheaply.
        if (!this._atspiListener)
            return;

        if (!event.detail1) {
            // Something lost focus; hide unless a text field takes it next.
            this._scheduleHide('focus lost');
            return;
        }

        // Every call below is a synchronous D-Bus round trip on the
        // compositor's main thread, so make as few as possible.
        const debug = this._settings.get_boolean('debug');
        let editable = false;
        let role = '?';
        try {
            const acc = event.source;
            // Focus inside the shell itself is handled by _onStageFocus;
            // querying our own accessibles over D-Bus would block the shell.
            if (this._isShellAccessible(event, acc))
                return;
            const states = acc.get_state_set();
            editable = states.contains(Atspi.StateType.EDITABLE) &&
                       !states.contains(Atspi.StateType.READ_ONLY);
            if (!editable)
                editable = EDITABLE_ROLES.has(acc.get_role());
            if (debug)
                role = acc.get_role_name();
        } catch (e) {
            this._debug(`AT-SPI lookup failed: ${e.message}`);
            return;
        }
        if (debug)
            this._debug(`app focus: role=${role} editable=${editable}`);
        this._onTextFocus(editable);
    }

    // Whether an event comes from the shell's own process. The pid lookup
    // asks the bus daemon (not us), but it is still a blocking call, so the
    // answer is remembered per application: event.sender is the application's
    // root accessible, which libatspi keeps as one object per bus connection.
    _isShellAccessible(event, acc) {
        const app = event.sender;
        if (!app)
            return acc.get_process_id() === SHELL_PID;
        let isShell = this._shellApps.get(app);
        if (isShell === undefined) {
            isShell = app.get_process_id() === SHELL_PID;
            this._shellApps.set(app, isShell);
        }
        return isShell;
    }

    _onStageFocus() {
        if (!this._a11y.get_boolean(A11Y_KEY))
            return;
        // Only react to the shell's own UI; app windows are handled via AT-SPI.
        const focus = global.stage.key_focus;
        if (!this._keyboard || this._keyboard.destroyed)
            return;
        if (focus instanceof Clutter.Text && focus.editable) {
            this._debug('shell text focus');
            this._onTextFocus(true);
        } else if (focus instanceof St.Widget && !this._keyboard.actor.contains(focus)) {
            this._onTextFocus(false);
        }
    }

    _onTextFocus(editable) {
        if (editable)
            this._show(true);
        else
            this._scheduleHide('non-text focus');
    }

    _scheduleHide(reason) {
        if (!this._autoShown || !this._settings.get_boolean('auto-hide'))
            return;
        if (this._keyboard.busy)
            return;
        this._cancelHide();
        this._hideId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HIDE_DELAY, () => {
            this._hideId = 0;
            if (this._autoShown && !this._keyboard.busy) {
                this._debug(`auto-hide (${reason})`);
                this._hide();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelHide() {
        if (this._hideId)
            GLib.source_remove(this._hideId);
        this._hideId = 0;
    }

    // ---------- keep GNOME's own keyboard out of the way ----------

    _suppressBuiltinKeyboard() {
        const kbm = Main.keyboard;
        this._origA11ySettings = kbm._a11yApplicationsSettings;
        // KeyboardManager._syncEnabled() reads this property every time the
        // setting changes; answer "off" so the docked keyboard never appears.
        kbm._a11yApplicationsSettings = {get_boolean: () => false};
        kbm._lastDeviceIsTouchscreen = () => false;

        // Let our keys work while a modal dialog (e.g. a password prompt) is up.
        this._origMaybeHandleEvent = kbm.maybeHandleEvent;
        kbm.maybeHandleEvent = event => {
            const actor = global.stage.get_event_actor(event);
            if (this._keyboard && actor && this._keyboard.actor.contains(actor)) {
                actor.event(event, true);
                actor.event(event, false);
                return true;
            }
            return this._origMaybeHandleEvent.call(kbm, event);
        };

        kbm._syncEnabled();
    }

    _restoreBuiltinKeyboard() {
        const kbm = Main.keyboard;
        kbm._a11yApplicationsSettings = this._origA11ySettings;
        delete kbm._lastDeviceIsTouchscreen;
        delete kbm.maybeHandleEvent;
        this._origA11ySettings = null;
        this._origMaybeHandleEvent = null;
        kbm._syncEnabled();
    }
}
