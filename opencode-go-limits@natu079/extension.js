import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Cairo from 'gi://cairo';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const LOG_PREFIX = 'opencode-go-limits';
const USAGE_PATH = '/api/experimental/usage/limits';
const CONSOLE_URL = 'https://opencode.ai/console/go';
const REFRESH_THROTTLE_US = 15_000_000;
const PROC_TIMEOUT_SECONDS = 30;

const WINDOWS = [
    {key: 'rolling', short: '5h', name: '5時間'},
    {key: 'weekly', short: '7d', name: '週間'},
    {key: 'monthly', short: '30d', name: '月間'},
];

const INTERVAL_CHOICES = [
    {seconds: 60, label: '1分'},
    {seconds: 300, label: '5分'},
    {seconds: 600, label: '10分'},
    {seconds: 1800, label: '30分'},
];

const PANEL_MODES = [
    {value: 'all', label: 'すべて'},
    {value: 'highest', label: '最大値のみ'},
];

const STATE_COLORS = {
    ok: null,
    warn: '#e5a50a',
    hot: '#e01b24',
};

const STATE_RGB = {
    ok: [0.208, 0.518, 0.894],
    warn: [0.96, 0.76, 0.07],
    hot: [0.88, 0.11, 0.14],
};

function findOpencode() {
    const fromPath = GLib.find_program_in_path('opencode');
    if (fromPath)
        return fromPath;

    const fallback = GLib.build_filenamev([
        GLib.get_home_dir(), '.opencode', 'bin', 'opencode',
    ]);
    if (GLib.file_test(fallback, GLib.FileTest.IS_EXECUTABLE))
        return fallback;

    return null;
}

function stateFor(percent, limited) {
    if (limited || percent >= 90)
        return 'hot';
    if (percent >= 70)
        return 'warn';
    return 'ok';
}

function formatReset(ms) {
    if (!ms)
        return '不明';

    const date = GLib.DateTime.new_from_unix_local(Math.floor(ms / 1000));
    return date ? date.format('%m/%d %H:%M') : '不明';
}

function isAllowedOpencodeUrl(url) {
    if (!url)
        return false;

    try {
        const parsed = GLib.Uri.parse(url, GLib.UriFlags.NONE);
        const scheme = parsed.get_scheme()?.toLowerCase();
        const host = parsed.get_host()?.toLowerCase();
        return scheme === 'https' &&
            (host === 'opencode.ai' || host === 'www.opencode.ai');
    } catch {
        return false;
    }
}

function intervalLabel(seconds) {
    const choice = INTERVAL_CHOICES.find(item => item.seconds === seconds);
    return choice ? choice.label : `${Math.round(seconds / 60)}分`;
}

function roundedRect(cr, x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height / 2);

    cr.newSubPath();
    cr.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
    cr.arc(x + width - r, y + r, r, 1.5 * Math.PI, 2 * Math.PI);
    cr.arc(x + width - r, y + height - r, r, 0, 0.5 * Math.PI);
    cr.arc(x + r, y + height - r, r, 0.5 * Math.PI, Math.PI);
    cr.closePath();
}

const MeterBar = GObject.registerClass(
class MeterBar extends St.DrawingArea {
    constructor() {
        super({
            style_class: 'oc-meter-bar',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._value = 0;
        this._rgb = STATE_RGB.ok;
        this.connect('repaint', () => this._draw());
    }

    setValue(value, rgb) {
        this._value = Math.max(0, Math.min(100, value));
        this._rgb = rgb;
        this.queue_repaint();
    }

    vfunc_get_preferred_height(_forWidth) {
        return [6, 6];
    }

    _draw() {
        const cr = this.get_context();
        if (!cr)
            return;

        try {
            const [width, height] = this.get_surface_size();
            if (width <= 0 || height <= 0)
                return;

            const fg = this.get_theme_node().get_color('color');
            const radius = height / 2;

            cr.setSourceRGBA(fg.red / 255, fg.green / 255, fg.blue / 255, 0.18);
            roundedRect(cr, 0, 0, width, height, radius);
            cr.fill();

            if (this._value > 0) {
                const fillWidth = Math.max(height, width * this._value / 100);
                cr.setSourceRGBA(this._rgb[0], this._rgb[1], this._rgb[2], 1);
                roundedRect(cr, 0, 0, Math.min(width, fillWidth), height, radius);
                cr.fill();
            }
        } finally {
            cr.$dispose();
        }
    }
});

const MeterItem = GObject.registerClass(
class MeterItem extends PopupMenu.PopupBaseMenuItem {
    constructor(win) {
        super({
            reactive: false,
            can_focus: false,
            style_class: 'oc-meter-item',
        });

        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'oc-meter',
        });
        this.add_child(box);

        const top = new St.BoxLayout({x_expand: true});
        const name = new St.Label({
            text: win.name,
            style_class: 'oc-meter-name',
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
        });
        this._percent = new St.Label({
            text: '--',
            style_class: 'oc-meter-percent',
            x_align: Clutter.ActorAlign.END,
        });
        top.add_child(name);
        top.add_child(this._percent);
        box.add_child(top);

        this._bar = new MeterBar();
        box.add_child(this._bar);

        this._detail = new St.Label({
            text: '取得中…',
            style_class: 'oc-meter-detail',
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
        });
        box.add_child(this._detail);
    }

    update(meter) {
        if (!meter) {
            this._percent.text = '--';
            this._percent.set_style('');
            this._bar.setValue(0, STATE_RGB.ok);
            this._detail.text = '取得できません';
            return;
        }

        const percent = Math.round(Number(meter.percent) || 0);
        const limited = Boolean(meter.limited);
        const state = stateFor(percent, limited);

        this._percent.text = `${percent}%`;
        this._percent.set_style(STATE_COLORS[state]
            ? `color: ${STATE_COLORS[state]};`
            : '');
        this._bar.setValue(percent, STATE_RGB[state]);

        const reset = formatReset(meter.resetsAt);
        this._detail.text = limited
            ? `上限 · ${reset} リセット`
            : `残り ${Math.max(0, 100 - percent)}% · ${reset} リセット`;
    }
});

class LimitsIndicator extends PanelMenu.Button {
    static {
        GObject.registerClass(this);
    }

    constructor(extension, settings) {
        super(0.5, 'OpenCode Go Limits', false);

        this._extension = extension;
        this._settings = settings;
        this._cancellable = new Gio.Cancellable();
        this._destroyed = false;
        this._pending = false;
        this._timerId = 0;
        this._proc = null;
        this._procTimeoutId = 0;
        this._usageURL = CONSOLE_URL;
        this._meters = null;
        this._lastUpdated = null;
        this._lastError = null;
        this._lastRequestUs = 0;

        this._panelGroups = new Map();
        this._panelSeps = [];
        this._panelValues = {};
        this._meterItems = {};
        this._intervalItems = new Map();
        this._displayItems = new Map();

        this._buildPanel();
        this._buildMenu();
        this._syncSettingsMenu();
        this._restartTimer();

        this._settings.connectObject(
            'changed::refresh-interval', () => this._onRefreshIntervalChanged(),
            'changed::panel-display', () => this._onPanelDisplayChanged(),
            this);

        this.refresh(true);
    }

    _createLogoIcon(size) {
        const path = GLib.build_filenamev([
            this._extension.path, 'icons', 'opencode-symbolic.svg',
        ]);

        if (!GLib.file_test(path, GLib.FileTest.EXISTS)) {
            return new St.Label({
                text: 'OC',
                style_class: 'oc-logo-text',
                y_align: Clutter.ActorAlign.CENTER,
            });
        }

        const uri = Gio.File.new_for_path(path).get_uri();
        return new St.Icon({
            gicon: Gio.icon_new_for_string(uri),
            icon_size: size,
            style_class: 'oc-logo',
            y_align: Clutter.ActorAlign.CENTER,
        });
    }

    _buildPanel() {
        const box = new St.BoxLayout({
            style_class: 'panel-status-menu-box oc-panel',
            y_align: Clutter.ActorAlign.CENTER,
        });

        box.add_child(this._createLogoIcon(16));

        for (let i = 0; i < WINDOWS.length; i++) {
            const win = WINDOWS[i];

            if (i > 0) {
                const sep = new St.Label({
                    text: '·',
                    style_class: 'oc-sep',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                box.add_child(sep);
                this._panelSeps.push(sep);
            }

            const group = new St.BoxLayout({
                style_class: 'oc-pair',
                y_align: Clutter.ActorAlign.CENTER,
            });
            const period = new St.Label({
                text: win.short,
                style_class: 'oc-period',
                y_align: Clutter.ActorAlign.CENTER,
            });
            const value = new St.Label({
                text: '--',
                style_class: 'oc-value',
                y_align: Clutter.ActorAlign.CENTER,
            });

            group.add_child(period);
            group.add_child(value);
            box.add_child(group);

            this._panelGroups.set(win.key, group);
            this._panelValues[win.key] = value;
        }

        this.add_child(box);
    }

    _buildMenu() {
        const header = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'oc-header-item',
        });
        const headerBox = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'oc-header',
        });
        headerBox.add_child(this._createLogoIcon(24));

        const titles = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'oc-header-titles',
        });
        titles.add_child(new St.Label({
            text: 'OpenCode Go',
            style_class: 'oc-header-title',
        }));
        titles.add_child(new St.Label({
            text: '5時間 / 週間 / 月間の使用量',
            style_class: 'oc-header-sub',
        }));
        headerBox.add_child(titles);
        header.add_child(headerBox);
        this.menu.addMenuItem(header);

        for (const win of WINDOWS) {
            const item = new MeterItem(win);
            this._meterItems[win.key] = item;
            this.menu.addMenuItem(item);
        }

        this._statusItem = new PopupMenu.PopupMenuItem('読み込み中…', {
            reactive: false,
            can_focus: false,
            style_class: 'oc-status',
        });
        this.menu.addMenuItem(this._statusItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction('今すぐ更新', () => this.refresh(true));

        this._settingsMenu = new PopupMenu.PopupSubMenuMenuItem('設定');
        this.menu.addMenuItem(this._settingsMenu);

        this._settingsMenu.menu.addMenuItem(new PopupMenu.PopupMenuItem(
            '更新頻度', {reactive: false, can_focus: false, style_class: 'oc-section'}));
        for (const choice of INTERVAL_CHOICES) {
            const item = this._settingsMenu.menu.addAction(choice.label, () => {
                this._settings.set_uint('refresh-interval', choice.seconds);
            });
            this._intervalItems.set(choice.seconds, item);
        }

        this._settingsMenu.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._settingsMenu.menu.addMenuItem(new PopupMenu.PopupMenuItem(
            'パネル表示', {reactive: false, can_focus: false, style_class: 'oc-section'}));
        for (const mode of PANEL_MODES) {
            const item = this._settingsMenu.menu.addAction(mode.label, () => {
                this._settings.set_string('panel-display', mode.value);
            });
            this._displayItems.set(mode.value, item);
        }

        this._settingsMenu.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._settingsMenu.menu.addMenuItem(new PopupMenu.PopupMenuItem(
            'アカウント', {reactive: false, can_focus: false, style_class: 'oc-section'}));
        this._settingsMenu.menu.addAction(
            'コンソールを開く', () => this._openConsole());
        this._settingsMenu.menu.addAction(
            'ターミナルでログイン…', () => this._openLoginTerminal());

        this.menu.connect('open-state-changed', (_menu, open) => {
            if (!open)
                return;
            this._syncSettingsMenu();
            this.refresh();
        });
    }

    _syncSettingsMenu() {
        const interval = this._settings.get_uint('refresh-interval');
        for (const [seconds, item] of this._intervalItems) {
            item.setOrnament(seconds === interval
                ? PopupMenu.Ornament.DOT
                : PopupMenu.Ornament.NONE);
        }

        const mode = this._settings.get_string('panel-display');
        for (const [value, item] of this._displayItems) {
            item.setOrnament(value === mode
                ? PopupMenu.Ornament.DOT
                : PopupMenu.Ornament.NONE);
        }
    }

    _restartTimer() {
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }

        const seconds = this._settings.get_uint('refresh-interval');
        this._timerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, seconds, () => {
                this.refresh();
                return GLib.SOURCE_CONTINUE;
            });
    }

    _onRefreshIntervalChanged() {
        this._restartTimer();
        this._syncSettingsMenu();
        this._updateStatus();
        this.refresh(true);
    }

    _onPanelDisplayChanged() {
        this._syncSettingsMenu();
        this._updatePanelVisibility();
    }

    refresh(force = false) {
        if (this._destroyed || this._pending)
            return;

        const now = GLib.get_monotonic_time();
        if (!force && now - this._lastRequestUs < REFRESH_THROTTLE_US)
            return;

        this._lastRequestUs = now;

        const program = findOpencode();
        if (!program) {
            this._setError('opencode コマンドが見つかりません');
            return;
        }

        this._pending = true;

        let proc;
        try {
            // Fixed argv only: no shell and no interpolation of untrusted data.
            proc = Gio.Subprocess.new(
                [program, 'api', 'GET', USAGE_PATH],
                Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_PIPE);
        } catch (e) {
            this._pending = false;
            this._setError(e.message);
            return;
        }

        this._proc = proc;
        let timedOut = false;
        this._procTimeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, PROC_TIMEOUT_SECONDS, () => {
                this._procTimeoutId = 0;
                timedOut = true;
                try {
                    proc.force_exit();
                } catch {
                    // Already gone.
                }
                return GLib.SOURCE_REMOVE;
            });

        proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
            if (this._procTimeoutId) {
                GLib.source_remove(this._procTimeoutId);
                this._procTimeoutId = 0;
            }

            let stdout = '';
            let stderr = '';

            try {
                [, stdout, stderr] = p.communicate_utf8_finish(res);
            } catch (e) {
                this._pending = false;
                this._proc = null;
                if (!this._destroyed &&
                    !e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    console.error(`${LOG_PREFIX}: ${e.message}`);
                return;
            }

            this._pending = false;
            this._proc = null;
            if (this._destroyed)
                return;

            if (timedOut) {
                this._setError('opencode api がタイムアウトしました');
                return;
            }

            if (!p.get_successful()) {
                const detail = (stderr || '').trim().split('\n').at(-1);
                this._setError(detail ||
                    `opencode が終了コード ${p.get_exit_status()} で失敗しました`);
                return;
            }

            try {
                const text = stdout.trim();
                const start = text.indexOf('{');
                const end = text.lastIndexOf('}');
                if (start < 0 || end <= start)
                    throw new Error('JSON が見つかりません');
                this._apply(JSON.parse(text.slice(start, end + 1)));
            } catch (e) {
                this._setError(`応答を解析できません: ${e.message}`);
            }
        });
    }

    _apply(response) {
        const payload = response?.data ?? response;
        const go = payload?.go;
        if (!go)
            throw new Error('Go の利用情報が応答に含まれていません');

        this._usageURL = payload?.workspace?.usageURL ?? CONSOLE_URL;
        if (!isAllowedOpencodeUrl(this._usageURL)) {
            console.debug(`${LOG_PREFIX}: ignoring unexpected usage URL`);
            this._usageURL = CONSOLE_URL;
        }
        this._meters = {};

        for (const win of WINDOWS) {
            const meter = go[win.key] ?? null;
            this._meters[win.key] = meter;
            this._meterItems[win.key].update(meter);

            const label = this._panelValues[win.key];
            if (!meter) {
                label.text = '--';
                label.set_style('');
                continue;
            }

            const percent = Math.round(Number(meter.percent) || 0);
            const state = stateFor(percent, Boolean(meter.limited));
            label.text = `${percent}%${meter.limited ? '!' : ''}`;
            label.set_style(STATE_COLORS[state]
                ? `color: ${STATE_COLORS[state]};`
                : '');
        }

        this._lastError = null;
        this._lastUpdated = GLib.DateTime.new_now_local().format('%H:%M');
        this._updateStatus();
        this._updatePanelVisibility();
    }

    _updatePanelVisibility() {
        const mode = this._settings.get_string('panel-display');
        let visibleKey = null;

        if (mode === 'highest' && this._meters) {
            let best = -1;
            for (const win of WINDOWS) {
                const percent = Number(this._meters[win.key]?.percent ?? -1);
                if (percent >= best) {
                    best = percent;
                    visibleKey = win.key;
                }
            }
        }

        for (const [key, group] of this._panelGroups)
            group.visible = visibleKey === null || key === visibleKey;

        for (const sep of this._panelSeps)
            sep.visible = visibleKey === null;
    }

    _updateStatus() {
        if (this._lastError) {
            this._statusItem.label.text = `エラー: ${this._lastError}`.slice(0, 80);
            this._statusItem.label.set_style(`color: ${STATE_COLORS.hot};`);
            return;
        }

        const interval = intervalLabel(this._settings.get_uint('refresh-interval'));
        const updated = this._lastUpdated
            ? `最終更新 ${this._lastUpdated}`
            : '未取得';
        this._statusItem.label.text = `${updated} · ${interval}ごと`;
        this._statusItem.label.set_style('');
    }

    _setError(message) {
        console.error(`${LOG_PREFIX}: ${message}`);
        this._lastError = message;
        this._updateStatus();
    }

    _openConsole() {
        try {
            const url = isAllowedOpencodeUrl(this._usageURL)
                ? this._usageURL
                : CONSOLE_URL;
            Gio.AppInfo.launch_default_for_uri(url, null);
        } catch (e) {
            console.error(`${LOG_PREFIX}: ${e.message}`);
            this._setError('コンソールを開けませんでした');
        }
    }

    _openLoginTerminal() {
        const program = findOpencode();
        if (!program) {
            this._setError('opencode コマンドが見つかりません');
            return;
        }

        const terminals = [
            ['kgx', '--'],
            ['ptyxis', '--'],
            ['gnome-terminal', '--'],
            ['konsole', '-e'],
            ['x-terminal-emulator', '-e'],
            ['xterm', '-e'],
        ];

        for (const [name, ...separator] of terminals) {
            const path = GLib.find_program_in_path(name);
            if (!path)
                continue;

            try {
                // Fixed argv only: the terminal runs the user's opencode CLI.
                const proc = Gio.Subprocess.new(
                    [path, ...separator, program, 'auth', 'login'],
                    Gio.SubprocessFlags.NONE);
                proc.wait_async(null, (p, res) => {
                    try {
                        p.wait_finish(res);
                    } catch {
                        // The terminal was closed or failed to start.
                    }
                });
                return;
            } catch (e) {
                console.error(`${LOG_PREFIX}: failed to launch ${name}: ${e.message}`);
            }
        }

        Main.notify('OpenCode Go Limits',
            'ターミナルが見つかりませんでした。コンソールを開きます。');
        this._openConsole();
    }

    destroy() {
        this._destroyed = true;

        this._settings?.disconnectObject(this);

        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }

        if (this._procTimeoutId) {
            GLib.source_remove(this._procTimeoutId);
            this._procTimeoutId = 0;
        }

        if (this._proc) {
            try {
                this._proc.force_exit();
            } catch {
                // Already gone.
            }
            this._proc = null;
        }

        this._cancellable?.cancel();
        this._cancellable = null;

        super.destroy();
    }
}

export default class OpenCodeGoLimitsExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._indicator = new LimitsIndicator(this, this._settings);
        // Public API: place it in the left box, right after Activities.
        Main.panel.addToStatusArea(this.uuid, this._indicator, 1, 'left');
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
        this._settings = null;
    }
}
