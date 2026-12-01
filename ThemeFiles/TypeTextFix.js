// Skillable Studio theme: Virtualization Script (Theme > Advanced > Virtualization Script).
// Hyper-V Linux console "Type Text" fix, v0.3.1-theme. Same code as lod-console-keytype.user.js (Tampermonkey), minus
// its header. It must run before the console page initializes its consoles; it logs a warning if it was loaded too late.
//
// Why: for a Hyper-V VM without Enhanced Session Mode (a "basic" console, e.g. a Linux text console), the lab client's
// RemoteController.canSendText() is false, so Type Text never goes through the browser: it is POSTed to
// /VirtualizationClient/Paste/ and the lab host types it, which arrives garbled in Linux guests.
//
// What this does, in each frame that loads hyperv-spark.js (the console frame), before the console initializes:
//  1. Wraps svGlobal.Rdp2 to remember which Spark sessions are basic (no ";EnhancedMode=1" in the vmid).
//  2. Wraps window.RemoteController so a basic console reports canSendText() = true, and its text never goes through
//     the VM clipboard (basic consoles have none). Type Text, Enter, sendTextToEnvironment then use the Spark session.
//  3. Replaces sparkMouse.writeTypedText so text for a basic session goes as US-layout scancodes (Shift where needed).
// Enhanced-session consoles (e.g. Windows with ESM) are left exactly as they were.
//
// DevTools, console frame context:  lodKeyType.enabled = false  -> basic consoles go back to the lab host paste
//                                   lodKeyType.log = true        -> log each console, session and write
(function () {
    'use strict';
    const TAG = '[lod-keytype]';
    const w = window;
    const state = w.lodKeyType = w.lodKeyType || { enabled: true, log: false };
    state.loadedAt = w.document.readyState;
    const basicSession = new WeakMap(); // Spark Rdp2 instance -> true when it is a basic (non-ESM) console

    // ---- US layout set-1 scancodes -------------------------------------------------------------------------------
    const SC = {
        '1': 2, '2': 3, '3': 4, '4': 5, '5': 6, '6': 7, '7': 8, '8': 9, '9': 10, '0': 11, '-': 12, '=': 13,
        'q': 16, 'w': 17, 'e': 18, 'r': 19, 't': 20, 'y': 21, 'u': 22, 'i': 23, 'o': 24, 'p': 25, '[': 26, ']': 27,
        'a': 30, 's': 31, 'd': 32, 'f': 33, 'g': 34, 'h': 35, 'j': 36, 'k': 37, 'l': 38, ';': 39, "'": 40, '`': 41,
        '\\': 43, 'z': 44, 'x': 45, 'c': 46, 'v': 47, 'b': 48, 'n': 49, 'm': 50, ',': 51, '.': 52, '/': 53,
        ' ': 57, '\n': 28, '\t': 15
    };
    const SHIFTED = {
        '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
        '_': '-', '+': '=', '{': '[', '}': ']', ':': ';', '"': "'", '~': '`', '|': '\\', '<': ',', '>': '.', '?': '/'
    };
    const LSHIFT = 42;
    const has = function (o, k) { return Object.prototype.hasOwnProperty.call(o, k); };

    function keyOf(ch) {
        if (has(SC, ch)) return { code: SC[ch], shift: false };
        if (has(SHIFTED, ch)) return { code: SC[SHIFTED[ch]], shift: true };
        const lower = ch.toLowerCase();
        if (lower !== ch && has(SC, lower)) return { code: SC[lower], shift: true };
        return null;
    }

    // [{code, shift}], or null when a character has no US key.
    function toKeys(text) {
        const keys = [];
        for (const ch of String(text).replace(/\r\n?/g, '\n')) {
            const k = keyOf(ch);
            if (!k) return null;
            keys.push(k);
        }
        return keys;
    }

    // ---- 1. Spark sessions: remember which are basic consoles ----------------------------------------------------
    function wrapRdp2() {
        const sv = w.svGlobal;
        if (!sv || typeof sv.Rdp2 !== 'function' || sv.Rdp2.__lodKeyType) return !!(sv && sv.Rdp2 && sv.Rdp2.__lodKeyType);
        const Orig = sv.Rdp2;
        const P = new Proxy(Orig, {
            construct: function (target, args, newTarget) {
                const rdp = Reflect.construct(target, args, newTarget === P ? target : newTarget);
                try {
                    const cfg = args[0] || {};
                    const basic = !/EnhancedMode=1/i.test(String(cfg.vmid || ''));
                    basicSession.set(rdp, basic);
                    if (state.log) console.info(TAG, 'Spark session created,', basic ? 'basic console' : 'enhanced session');
                } catch (e) { console.warn(TAG, e); }
                return rdp;
            },
            get: function (target, prop, recv) { return prop === '__lodKeyType' ? true : Reflect.get(target, prop, recv); }
        });
        sv.Rdp2 = P;
        if (state.log) console.info(TAG, 'wrapped svGlobal.Rdp2');
        return true;
    }

    // ---- 2. RemoteController: let basic consoles type through the browser ------------------------------------
    function patchController(rc) {
        const origCan = rc.canSendText, origSend = rc.sendText, origType = rc.typeKeys;
        if (typeof origCan !== 'function') return;
        const isBasic = function () { try { return !origCan.call(rc); } catch (e) { return false; } };
        rc.canSendText = function () {
            if (state.enabled && isBasic()) return true;
            return origCan.apply(rc, arguments);
        };
        if (typeof origSend === 'function') {
            rc.sendText = function (text, canUseVmClipboard) {
                if (state.enabled && isBasic()) {
                    if (state.log) console.info(TAG, 'basic console sendText,', String(text).length, 'chars');
                    return origSend.call(rc, text, false); // no VM clipboard on a basic console
                }
                return origSend.apply(rc, arguments);
            };
        }
        if (typeof origType === 'function') {
            rc.typeKeys = function (text, options) {
                if (state.enabled && isBasic()) {
                    if (state.log) console.info(TAG, 'basic console typeKeys,', String(text).length, 'chars');
                    return origType.call(rc, text, Object.assign({}, options, { neverClipboard: true }));
                }
                return origType.apply(rc, arguments);
            };
        }
    }

    function wrapRemoteController() {
        const Orig = w.RemoteController;
        if (typeof Orig !== 'function') return false;
        if (Orig.__lodKeyType) return true;
        // Consoles already created keep the lab host paste; only ones created from here on are fixed.
        try {
            if (w.labConsole && typeof w.labConsole.getSelectedMachine === 'function' && w.labConsole.getSelectedMachine()) {
                console.warn(TAG, 'loaded after the consoles were created; Type Text on Linux basic consoles is not fixed in this page');
            }
        } catch (e) { /* ignore */ }
        const P = new Proxy(Orig, {
            construct: function (target, args, newTarget) {
                const rc = Reflect.construct(target, args, newTarget === P ? target : newTarget);
                try { patchController(rc); } catch (e) { console.warn(TAG, e); }
                if (state.log) console.info(TAG, 'patched RemoteController for machine', rc && rc.machineId);
                return rc;
            },
            get: function (target, prop, recv) { return prop === '__lodKeyType' ? true : Reflect.get(target, prop, recv); }
        });
        w.RemoteController = P;
        if (state.log) console.info(TAG, 'wrapped RemoteController in', w.location.pathname);
        return true;
    }

    // ---- 3. writeTypedText: scancodes for basic sessions ---------------------------------------------------------
    function patchWriteTypedText() {
        const sm = w.sparkMouse;
        if (!sm || typeof sm.writeTypedText !== 'function') return false;
        if (sm.__lodKeyType) return true;
        const original = sm.writeTypedText;
        const current = new WeakMap(); // session -> token of the write in progress

        sm.writeTypedText = function (session, text, msPerKey, done) {
            const args = arguments;
            const fallBack = function (why) {
                if (state.log) console.info(TAG, 'Spark text path:', why);
                return original.apply(sm, args);
            };
            let keys;
            try {
                if (!state.enabled) return fallBack('disabled');
                if (basicSession.get(session) !== true) return fallBack('not a basic console');
                if (typeof session.writeScancode !== 'function') return fallBack('no writeScancode');
                keys = toKeys(text);
                if (!keys) return fallBack('text has a character with no US key');
                if (keys.length === 0) return fallBack('empty text');
            } catch (e) {
                console.warn(TAG, e);
                return fallBack('error');
            }
            if (state.log) console.info(TAG, 'typing', keys.length, 'keys as scancodes, ms/key', msPerKey);

            const token = {};
            current.set(session, token);
            const pace = msPerKey > 0 ? msPerKey : 20;
            let i = 0;
            const next = function () {
                try {
                    if (current.get(session) !== token) return; // a newer write replaced this one
                    if (i === keys.length) { current.delete(session); if (typeof done === 'function') done(); return; }
                    const k = keys[i++];
                    if (k.shift) session.writeScancode(true, LSHIFT);
                    session.writeScancode(true, k.code);
                    session.writeScancode(false, k.code);
                    if (k.shift) session.writeScancode(false, LSHIFT);
                    w.setTimeout(next, pace);
                } catch (e) {
                    console.warn(TAG, 'stopped after', i, 'keys:', e);
                    current.delete(session);
                    if (typeof done === 'function') done();
                }
            };
            next();
        };
        sm.__lodKeyType = true;
        if (state.log) console.info(TAG, 'patched sparkMouse.writeTypedText');
        return true;
    }

    // ---- install: before the console initializes (jQuery ready runs after our DOMContentLoaded listener) ----------
    let done = { rdp: false, rc: false, sm: false };
    function install() {
        try { done.rdp = done.rdp || wrapRdp2(); } catch (e) { console.warn(TAG, e); }
        try { done.rc = done.rc || wrapRemoteController(); } catch (e) { console.warn(TAG, e); }
        try { done.sm = done.sm || patchWriteTypedText(); } catch (e) { console.warn(TAG, e); }
        return done.rdp && done.rc && done.sm;
    }
    install();
    w.document.addEventListener('DOMContentLoaded', install, true);
    const started = Date.now();
    const timer = w.setInterval(function () {
        if (install()) {
            w.clearInterval(timer);
            console.info(TAG, 'installed (script loaded while document was', state.loadedAt + ')');
        } else if (Date.now() - started > 30000) {
            w.clearInterval(timer);
            if (done.rdp || done.rc || done.sm) console.warn(TAG, 'only partly installed', JSON.stringify(done));
        }
    }, 25);
    state.installStatus = done;
})();
