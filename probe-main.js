// Farm Macro - network probe (runs in the page's MAIN world, every frame, at document_start)
// Logs what the game sends/receives (WebSocket, fetch, XHR, postMessage) so we can
// learn its data format. Read back by background.js via window.__fmProbeLog().
(() => {
  if (window.__fmProbe) return;
  // Only the game's own frame — never facebook.com itself (it carries personal data).
  if (!/^apps-\d+\.apps\.fbsbx\.com$|centurygames?\./i.test(location.hostname)) return;

  window.__fmBaseline = new Set(Object.keys(window));
  window.__fmProbe = true;

  // ---- keep running in the background ----
  // Egret (egret.web.WebLifeCycleHandler) pauses the whole game on window "blur" and when the page is hidden
  // (minimized, other tab, other app in front), and Chrome stops requestAnimationFrame in hidden pages and
  // slows timers to once a minute. The game's tap queue runs on those frames, so the bot stalls.
  // 1) the game never hears blur / hidden: those listeners are not registered and document.hidden reads false
  // 2) a Web Worker ticks ~30x/s (worker timers aren't throttled): any animation frame Chrome didn't deliver
  //    within 40 ms is run from the worker tick; window.__fmTimer gives the bot unthrottled timers too
  try {
    const PAUSE_EVENTS = new Set(["blur", "visibilitychange", "webkitvisibilitychange", "mozvisibilitychange", "msvisibilitychange", "pagehide", "freeze"]);
    for (const T of [window.EventTarget && EventTarget.prototype]) {
      if (!T) continue;
      const add = T.addEventListener;
      T.addEventListener = function (type, fn, opts) {
        if ((this === window || this === document) && PAUSE_EVENTS.has(String(type))) return; // the game must not pause
        return add.call(this, type, fn, opts);
      };
    }
    const hid = Object.getOwnPropertyDescriptor(Document.prototype, "hidden");
    const vis = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");
    const realHidden = () => !!(hid && hid.get && hid.get.call(document));
    window.__fmRealHidden = realHidden;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    Object.defineProperty(document, "webkitHidden", { configurable: true, get: () => false });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    if (vis) Object.defineProperty(document, "webkitVisibilityState", { configurable: true, get: () => "visible" });
    if (document.hasFocus) document.hasFocus = () => true;

    // worker clock
    const timers = new Map();
    let tid = 0, worker = null;
    try {
      const src = "setInterval(function(){postMessage(0)},33)";
      worker = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
    } catch (e) { worker = null; }
    window.__fmBgRunner = { worker: !!worker, since: Date.now(), ticks: 0, rescued: 0, errors: 0, errorLog: [] };
    // An error inside one of the game's frames is the game's own. reportError() hands it to the page the way
    // the browser would have (the game's file and line); throwing it again from here would blame this script.
    const gameError = typeof window.reportError === "function" ? window.reportError.bind(window) : (e) => setTimeout(() => { throw e; });
    // the last few uncaught errors of this frame (text and where), for the bot's status
    window.addEventListener("error", (ev) => {
      try {
        const r = window.__fmBgRunner, text = String(ev.message || "").slice(0, 200);
        r.errors++;
        const old = r.errorLog.find((x) => x.text === text);
        if (old) { old.n++; old.at = Date.now(); return; }
        const stack = String((ev.error && ev.error.stack) || "").split("\n").slice(1, 7);
        const where = (stack.length ? stack : [`${ev.filename}:${ev.lineno}`])
          .map((l) => l.trim().replace(/[a-z-]+:\/\/[^\s)]*\//g, "")).join(" < ").slice(0, 700);
        r.errorLog.push({ text, where, n: 1, at: Date.now() });
        if (r.errorLog.length > 4) r.errorLog.shift();
      } catch (e) {}
    });
    const nativeRAF = window.requestAnimationFrame && window.requestAnimationFrame.bind(window);
    const nativeCAF = window.cancelAnimationFrame && window.cancelAnimationFrame.bind(window);
    const frames = new Map();
    let fid = 0;
    if (nativeRAF && worker) {
      window.requestAnimationFrame = function (cb) {
        const id = ++fid;
        const nid = nativeRAF((t) => { if (frames.delete(id)) cb(t); });
        frames.set(id, { cb, nid, at: performance.now() });
        return id;
      };
      window.webkitRequestAnimationFrame = window.requestAnimationFrame;
      window.cancelAnimationFrame = function (id) {
        const f = frames.get(id);
        if (f) { frames.delete(id); nativeCAF && nativeCAF(f.nid); }
      };
    }
    if (worker) {
      worker.onmessage = () => {
        const now = performance.now();
        window.__fmBgRunner.ticks++;
        // animation frames Chrome is holding back (hidden / minimized / occluded window)
        if (frames.size) {
          const late = [];
          for (const [id, f] of frames) if (now - f.at > 40) late.push([id, f]);
          for (const [id, f] of late) {
            frames.delete(id); nativeCAF && nativeCAF(f.nid);
            window.__fmBgRunner.rescued++;
            try { f.cb(now); } catch (e) { gameError(e); }
          }
        }
        // unthrottled timers for the bot
        if (timers.size) for (const [id, t] of [...timers]) if (now >= t.due) { timers.delete(id); try { t.fn(); } catch (e) {} }
      };
      window.__fmTimer = {
        setTimeout(fn, ms) { const id = ++tid; timers.set(id, { fn, due: performance.now() + Math.max(0, ms || 0) }); return id; },
        clearTimeout(id) { timers.delete(id); },
        sleep(ms) { return new Promise((r) => window.__fmTimer.setTimeout(r, ms)); }
      };
    }
  } catch (e) {
    window.__fmBgRunner = { error: String((e && e.message) || e) };
  }

  // The game can report a lost / out-of-sync session with alert(), which freezes this whole frame (bot
  // included) until someone clicks OK. Keep the text for the bot (it asks for a reload) instead.
  try {
    const STUCK = /جهاز\s*(?:آخر|اخر|تاني|ثاني|جديد)|(?:مكان|متصفح)\s*(?:آخر|اخر)|(?:logged|signed)\s*in\s*(?:from|on|at|elsewhere)|another\s*(?:device|location|browser|session)|غير\s*مت[زن]ا[مز]ن|يرج[ىي]\s*(?:إ|ا)عادة|(?:إ|ا)عادة\s*(?:ال)?(?:تحديث|تحميل|الدخول|تسجيل)|تحديث\s*الصفحة|(?:انقطع|فقد|فقدان|ضعف|مشكلة\s*في)\s*(?:ال)?(?:اتصال|شبكة)|خطأ\s*في\s*(?:ال)?(?:اتصال|شبكة|الخادم|السيرفر)|انتهت\s*(?:ال)?جلسة|out of sync|refresh the page|reload the page|connection (?:lost|error|failed)|network error|session (?:expired|timeout)|disconnected/i;
    const nativeAlert = window.alert && window.alert.bind(window);
    window.alert = function (msg) {
      const text = String(msg ?? "");
      if (STUCK.test(text)) { window.__fmAlert = { text, at: Date.now() }; return; }
      return nativeAlert && nativeAlert(msg);
    };
    const nativeConfirm = window.confirm && window.confirm.bind(window);
    window.confirm = function (msg) {
      const text = String(msg ?? "");
      if (STUCK.test(text)) { window.__fmAlert = { text, at: Date.now() }; return true; }
      return nativeConfirm ? nativeConfirm(msg) : false;
    };
  } catch (e) {}

})();
