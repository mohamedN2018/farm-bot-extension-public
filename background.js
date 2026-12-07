// Farm Bot - background service worker
// Talks to the in-game engine (agent-main.js), keeps the game tab alive, and serves the popup.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getStore() {
  const { settings = {} } = await chrome.storage.local.get("settings");
  return { settings };
}

function stopAll() {
  chrome.tabs.query({}).then((tabs) => {
    for (const tab of tabs.filter((t) => isGameUrl(t.url))) chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true }, world: "MAIN", func: () => window.__farmBot?.stop()
    }).catch(() => {});
  });
  getStore().then(({ settings }) => chrome.storage.local.set({
    settings: (settings.mode || "agent") === "agent" ? { ...settings, paused: true } : { ...settings, botOn: false }
  }));
}

// ---------- game scanner ----------

// Runs inside every frame (MAIN world). Must be self-contained.
function inspectFrame() {
  const clean = (s) =>
    String(s).replace(/((?:access_)?token|sig(?:nature)?|signed|fb_dtsg|lsd|session(?:_key)?|auth\w*|ticket|code|key)=([^&#"\s]+)/gi, "$1=***");
  const safe = (f) => { try { return f(); } catch { return undefined; } };
  const g = window;

  const checks = {
    cocos: () => g.cc && (g.cc.ENGINE_VERSION || "yes"),
    laya: () => g.Laya && (g.Laya.version || "yes"),
    egret: () => g.egret && (g.egret.Capabilities?.engineVersion || "yes"),
    pixi: () => g.PIXI && (g.PIXI.VERSION || "yes"),
    phaser: () => g.Phaser && (g.Phaser.VERSION || "yes"),
    createjs: () => g.createjs && "yes",
    three: () => g.THREE && g.THREE.REVISION,
    babylon: () => g.BABYLON && (g.BABYLON.Engine?.Version || "yes"),
    unity: () => (g.createUnityInstance || g.UnityLoader || g.unityInstance || g.gameInstance) && "yes",
    construct: () => (g.C3 || g.cr_getC2Runtime) && "yes",
    playcanvas: () => g.pc && g.pc.version,
    fbinstant: () => g.FBInstant && (safe(() => g.FBInstant.getSDKVersion()) || "yes")
  };
  const engine = {};
  for (const [k, f] of Object.entries(checks)) {
    const v = safe(f);
    if (v) engine[k] = String(v);
  }

  const canvases = [...document.querySelectorAll("canvas")].map((c) => `${c.width}x${c.height}`);
  const iframes = [...document.querySelectorAll("iframe")].map((f) => clean(f.src).slice(0, 200));

  const hosts = {}, files = [];
  for (const r of safe(() => performance.getEntriesByType("resource")) || []) {
    const u = safe(() => new URL(r.name));
    if (!u) continue;
    hosts[u.host] = (hosts[u.host] || 0) + 1;
    if (/\.(js|wasm|json|data|unityweb|bin|proto|pb|atlas|plist|xml|txt)$/i.test(u.pathname) && files.length < 150)
      files.push(u.host + u.pathname);
  }

  const base = g.__fmBaseline;
  const globals = Object.keys(g)
    .filter((k) => (base ? !base.has(k) : !/^(on|webkit)/.test(k)) && !k.startsWith("__fm"))
    .slice(0, 300);

  const walk = (n, depth, kids, name) => ({
    name: name(n),
    children: depth ? kids(n).slice(0, 40).map((c) => walk(c, depth - 1, kids, name)) : kids(n).length
  });
  const scene =
    safe(() => g.cc?.director?.getScene && walk(g.cc.director.getScene(), 3, (n) => n.children || [], (n) => n.name)) ||
    safe(() => g.Laya?.stage && walk(g.Laya.stage, 3,
      (n) => Array.from({ length: n.numChildren || 0 }, (_, i) => n.getChildAt(i)),
      (n) => n.name || n.constructor?.name)) ||
    safe(() => g.egret?.MainContext?.instance?.stage && walk(g.egret.MainContext.instance.stage, 3,
      (n) => Array.from({ length: n.numChildren || 0 }, (_, i) => n.getChildAt(i)),
      (n) => n.name || n.constructor?.name));

  return {
    url: clean(location.href).slice(0, 300),
    title: document.title,
    engine, canvases, iframes, hosts, files, globals, scene,
    hooked: !!g.__fmProbeLog,
    net: safe(() => g.__fmProbeLog?.())
  };
}

async function scan(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: "MAIN",
    func: inspectFrame
  });
  const frames = results
    .filter((r) => r.result)
    .map((r) => ({ frameId: r.frameId, ...r.result }))
    // keep frames that look like part of the game
    .filter((f) => f.frameId === 0 || f.canvases.length || Object.keys(f.engine).length ||
      f.net?.sockets.length || f.net?.http.length);
  for (const f of frames) if (f.frameId === 0) { f.globals = f.globals.length; f.files = f.files.length; }
  return { scannedAt: new Date().toISOString(), ua: navigator.userAgent, frames };
}

// ---------- deep scan (Egret scene + data managers) ----------

// Runs inside every frame (MAIN world); only the Egret game frame returns data.
function deepScanFrame() {
  const g = window, eg = g.egret;
  const stage = eg?.MainContext?.instance?.stage;
  if (!stage) return null;
  const safe = (f) => { try { return f(); } catch { return undefined; } };
  const cls = (o) => safe(() => eg.getQualifiedClassName(o)) || o?.constructor?.name || typeof o;
  const EVENTS = ["touchTap", "touchBegin", "touchEnd", "click"];

  // primitive own fields (game data) + class names of object fields (links to models)
  const describe = (o, maxP = 25, maxR = 15) => {
    const p = {}, r = {};
    let np = 0, nr = 0;
    for (const k of Object.keys(o)) {
      if (k[0] === "$" || k === "hashCode") continue;
      const v = safe(() => o[k]);
      const t = typeof v;
      if ((t === "number" || t === "string" || t === "boolean") && np < maxP) {
        p[k] = t === "string" ? v.slice(0, 80) : v; np++;
      } else if (v && t === "object" && nr < maxR) {
        r[k] = Array.isArray(v) ? `Array(${v.length})` : cls(v); nr++;
      }
    }
    return { p, r };
  };

  const counts = {}, nodes = [];
  const MAX_NODES = 3000;
  const walk = (o, depth) => {
    if (nodes.length >= MAX_NODES || !o) return;
    const c = cls(o);
    counts[c] = (counts[c] || 0) + 1;
    const pt = safe(() => o.localToGlobal(0, 0)) || { x: 0, y: 0 };
    const { p, r } = describe(o);
    const n = o.numChildren || 0;
    nodes.push({
      d: depth, c, n: o.name || "",
      x: Math.round(pt.x), y: Math.round(pt.y),
      w: Math.round(safe(() => o.width) || 0), h: Math.round(safe(() => o.height) || 0),
      vis: o.visible, te: o.touchEnabled,
      ev: EVENTS.filter((e) => safe(() => o.hasEventListener(e))),
      k: n, p, r
    });
    if (depth < 12) for (let i = 0; i < n; i++) walk(safe(() => o.getChildAt(i)), depth + 1);
  };
  walk(stage, 0);

  // game classes on window (skip UI skins) and their singletons (data managers)
  const base = g.__fmBaseline;
  const globals = Object.keys(g).filter((k) =>
    (!base || !base.has(k)) && !/Skin$/.test(k) && !k.startsWith("__fm") && typeof g[k] === "function");
  const singletons = {};
  for (const k of globals) {
    for (const f of ["instance", "_instance", "ins", "_ins", "inst"]) {
      const inst = safe(() => g[k][f]);
      if (inst && typeof inst === "object") { singletons[`${k}.${f}`] = { c: cls(inst), ...describe(inst, 40, 40) }; break; }
    }
    if (!singletons[k] && typeof safe(() => g[k].getInstance) === "function") {
      const inst = safe(() => g[k].getInstance());
      if (inst && typeof inst === "object") singletons[`${k}.getInstance()`] = { c: cls(inst), ...describe(inst, 40, 40) };
    }
  }

  return {
    url: location.href.split("?")[0],
    stage: { w: stage.stageWidth, h: stage.stageHeight, scaleMode: stage.scaleMode },
    canvas: safe(() => { const cv = document.querySelector("canvas"); const b = cv.getBoundingClientRect(); return { w: cv.width, h: cv.height, cssW: b.width, cssH: b.height }; }),
    classCounts: Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1])),
    globals,
    singletons,
    nodes
  };
}

// Runs inside every frame (MAIN world): game functions related to farming + sample object data.
function apiScanFrame() {
  const g = window, eg = g.egret;
  const stage = eg?.MainContext?.instance?.stage;
  if (!stage) return null;
  const safe = (f) => { try { return f(); } catch { return undefined; } };
  const cls = (o) => safe(() => eg.getQualifiedClassName(o)) || o?.constructor?.name;
  const KEY = /harvest|collect|plow|plant|seed|click|tap|touch|ripe|feed|refill|ready|action|process|state|grow|water|fertil|select|tool|cursor|batch|send|request/i;

  const methods = (proto) => {
    const out = [];
    for (let p = proto, lvl = 0; p && p !== Object.prototype && lvl < 6; p = Object.getPrototypeOf(p), lvl++) {
      const names = Object.getOwnPropertyNames(p).filter((k) => k !== "constructor" && typeof safe(() => Object.getOwnPropertyDescriptor(p, k).value) === "function");
      const src = {};
      for (const k of names) {
        if (!KEY.test(k)) continue;
        const s = safe(() => String(p[k]));
        if (s) src[k] = s.length > 900 ? s.slice(0, 900) + " …" : s;
      }
      out.push({ level: lvl, cls: safe(() => p.__class__) || safe(() => p.constructor.name), methods: names, src });
      if (/^egret\./.test(safe(() => p.__class__) || "")) break;
    }
    return out;
  };

  const json = (v, max = 2500) => {
    const seen = new WeakSet();
    const s = safe(() => JSON.stringify(v, (k, x) => {
      if (x && typeof x === "object") {
        if (seen.has(x)) return "[circular]";
        seen.add(x);
        if (x instanceof eg.DisplayObject) return `[${cls(x)}]`;
      }
      return x;
    }));
    return s && s.length > max ? s.slice(0, max) + " …" : s;
  };

  // find live farm objects
  const samples = {};
  const want = new Set(["Plant", "Soil", "Tree", "Animal", "Machine", "DryHouse", "Greenhouse"]);
  const walk = (o, d) => {
    if (!o || d > 9) return;
    const c = cls(o);
    if (want.has(c)) {
      const s = (samples[c] = samples[c] || { count: 0, data: [] });
      s.count++;
      if (s.data.length < 3) s.data.push(json(safe(() => o._data)));
    }
    for (let i = 0; i < (o.numChildren || 0); i++) walk(safe(() => o.getChildAt(i)), d + 1);
  };
  walk(stage, 0);

  const classes = {};
  for (const name of ["Plant", "Soil", "Tree", "Animal", "Machine", "MapObject1", "CollectObject", "GameView",
    "GameController", "GameModel", "UserActionManager", "AutoPlowManager", "TouchEventHook", "BaseGameController"]) {
    const C = g[name];
    if (typeof C === "function") classes[name] = methods(C.prototype);
  }

  // live controller / model behind the farm view
  let view = null;
  const findView = (o, d) => {
    if (!o || view || d > 6) return;
    if (cls(o) === "GameView") { view = o; return; }
    for (let i = 0; i < (o.numChildren || 0); i++) findView(safe(() => o.getChildAt(i)), d + 1);
  };
  findView(stage, 0);
  const live = view && {
    controller: safe(() => view._controller && { cls: cls(view._controller), methods: methods(Object.getPrototypeOf(view._controller)) }),
    model: safe(() => view.gameModel && { cls: cls(view.gameModel), keys: Object.keys(view.gameModel).slice(0, 120) })
  };

  const autoPlow = safe(() => g.AutoPlowManager?.ins && json(g.AutoPlowManager.ins, 1500));
  const userAction = safe(() => g.UserActionManager?._instance && json(g.UserActionManager._instance, 1500));

  return { samples, classes, live, autoPlow, userAction };
}

// ---------- watchdog: keeps the game open while the bot is on (inside working hours) ----------
const GAME_URL = "https://www.facebook.com/gaming/play/363893212342994/";
const isGameUrl = (u) => /facebook\.com\/gaming\/play\/363893212342994/.test(u || "");

function inWorkingHours(settings) {
  if (settings.restOn === false) return true;
  const m = (hhmm) => { const [h, mi] = String(hhmm).split(":").map(Number); return (h || 0) * 60 + (mi || 0); };
  const now = new Date(), cur = now.getHours() * 60 + now.getMinutes();
  const from = m(settings.restFrom || "08:00"), to = m(settings.restTo || "23:00");
  return from <= to ? cur >= from && cur < to : cur >= from || cur < to;
}

const botEnabled = (settings) =>
  (settings.mode || "agent") === "agent" ? !settings.paused : !!settings.botOn;

// Reload the game page. Never more than once every 3 minutes, so a slow load can't turn into a reload loop.
async function reloadGame(tabId, why) {
  const { lastReload } = await chrome.storage.local.get("lastReload");
  if (lastReload && Date.now() - (lastReload.at || 0) < 3 * 60000) return false;
  tabId = await gameTabId(tabId);
  if (tabId == null) return false;
  await chrome.storage.local.set({ lastReload: { at: Date.now(), why } });
  await chrome.tabs.reload(tabId);
  return true;
}

// A reload the bot asks for because the game stopped (out of sync, opened somewhere else, saves refused).
// The first one goes through. When the game stops again soon after, every next reload waits longer: 9 minutes
// after the last one, then 27, then 81, then 2 hours (counted over the last 6 hours). The reason: the game allows
// one session per account, so two browsers playing it (this PC and the server) throw each other out on every
// load, and with the plain 3-minute limit they would reload against each other all day long. The wait is written
// to the activity log once, so the player sees why the bot stands still.
async function stuckReload(tabId, why) {
  const { stuckReloads = [], stuckHeldAt = 0 } = await chrome.storage.local.get(["stuckReloads", "stuckHeldAt"]);
  const recent = (Array.isArray(stuckReloads) ? stuckReloads : []).filter((t) => Date.now() - t < 6 * 3600000);
  const last = recent[recent.length - 1] || 0, gap = Math.min(120, 3 * 3 ** recent.length) * 60000;
  if (last && Date.now() - last < gap) {
    if (stuckHeldAt < last) {
      const mins = Math.max(1, Math.ceil((last + gap - Date.now()) / 60000));
      const { activityLog = [] } = await chrome.storage.local.get("activityLog");
      const text = `🔌 اللعبة فصلت تاني بعد إعادة التحميل (${String(why).slice(0, 60)}) — لو الحساب مفتوح في مكان تاني (السيرفر والجهاز مع بعض) كل واحد بيطلّع التاني. هستنى ${mins} دقيقة قبل ما أحمّلها تاني؛ شغّل الوكيل في مكان واحد بس`;
      await chrome.storage.local.set({ stuckHeldAt: Date.now(), activityLog: [...activityLog, { t: Date.now(), scene: "", text }].slice(-1500) });
    }
    return false;
  }
  if (!(await reloadGame(tabId, why))) return false;
  await chrome.storage.local.set({ stuckReloads: [...recent, Date.now()].slice(-10) });
  return true;
}

// today's daily-gift reload time (default 08:00): the game only hands out the login gift on a fresh load
function dailyReloadAt(settings) {
  const [h, mi] = String(settings.dailyReload || "08:00").split(":").map(Number);
  const d = new Date();
  d.setHours(h || 0, mi || 0, 0, 0);
  return d.getTime();
}

// Once a day at 08:00 (or the first check after it, if the PC was asleep): reload a game page that was
// loaded before that time, so the game shows the daily login gift / sign-in rewards. Runs even while
// the bot is paused; a failed reload is tried again on the next check (every 5 min) until it happens.
async function dailyReload() {
  const { settings = {}, botStatus, lastDailyReload = 0 } = await chrome.storage.local.get(["settings", "botStatus", "lastDailyReload"]);
  if (settings.dailyReloadOn === false) return false;
  const at = dailyReloadAt(settings);
  if (Date.now() < at || lastDailyReload >= at) return false;
  const tabs = (await chrome.tabs.query({})).filter((t) => isGameUrl(t.url));
  if (!tabs.length) return false; // the watchdog opens the game, that fresh load shows the gift by itself
  if (botStatus && botStatus.pageAt >= at) { // already loaded after 08:00
    await chrome.storage.local.set({ lastDailyReload: Date.now() });
    return false;
  }
  await chrome.storage.local.remove("lastReload"); // the daily reload is never held back by the rate limit
  if (!(await reloadGame(tabs[0].id, "daily gift").catch(() => false))) return false;
  await chrome.storage.local.set({ lastDailyReload: Date.now() });
  return true;
}

// an exact alarm for the daily reload (the 5-minute watchdog is the fallback)
async function scheduleDailyReload() {
  const { settings = {} } = await chrome.storage.local.get("settings");
  let when = dailyReloadAt(settings);
  if (when <= Date.now()) when += 24 * 3600000;
  await chrome.alarms.create("daily-reload", { when });
}

async function watchdog() {
  const { settings = {}, botStatus } = await chrome.storage.local.get(["settings", "botStatus"]);
  if (await dailyReload().catch(() => false)) return;
  if (!botEnabled(settings)) return;
  const tabs = (await chrome.tabs.query({})).filter((t) => isGameUrl(t.url));
  if (settings.watchdog === false || !inWorkingHours(settings)) return;
  for (const t of tabs) if (t.autoDiscardable !== false) chrome.tabs.update(t.id, { autoDiscardable: false }).catch(() => {});
  if (!tabs.length) {
    // game closed: open it again in its own window (a normal visit, same Facebook session)
    await chrome.windows.create({ url: GAME_URL, focused: false, state: "normal", width: 1280, height: 800 });
    return;
  }
  // game open but the bot stopped reporting (crash / disconnect / frozen): reload once
  const quiet = !botStatus || Date.now() - (botStatus.updated || 0) > 15 * 60000;
  if (quiet && !tabs[0].discarded) reloadGame(tabs[0].id, "quiet").catch(() => {});
  else if (tabs[0].discarded) chrome.tabs.reload(tabs[0].id).catch(() => {});
}

// The service worker wakes up many times a day. Creating an alarm again on every wake-up would restart
// its countdown (so it might never fire), and an API call made while Chrome is still registering an
// updated worker rejects with "No SW". So: create only when missing, and never leave a promise unhandled.
function ensureAlarm(name, info) {
  Promise.resolve()
    .then(() => chrome.alarms.get(name))
    .then((a) => { if (!a) return chrome.alarms.create(name, info); })
    .catch(() => setTimeout(() => ensureAlarm(name, info), 2000));
}
ensureAlarm("watchdog", { periodInMinutes: 5 });
Promise.resolve().then(() => chrome.alarms.get("daily-reload")).then((a) => { if (!a) return scheduleDailyReload(); }).catch(() => {});
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "watchdog") watchdog().catch(() => {});
  if (a.name === "daily-reload") dailyReload().catch(() => {}).then(() => scheduleDailyReload()).catch(() => {});
});
chrome.storage.onChanged.addListener((ch, area) => {
  const o = ch.settings && ch.settings.oldValue, n = ch.settings && ch.settings.newValue;
  if (area === "local" && n && (!o || o.dailyReload !== n.dailyReload)) scheduleDailyReload().catch(() => {});
});

// ---------- farm bot (engine lives in agent-main.js inside the game frame) ----------

// (Re)attach the bot to a tab: the bridge must be fresh after every extension reload,
// the in-game engine is only injected if it isn't already running there.
async function attachBot(tabId) {
  chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {}); // Memory Saver must not unload the game
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: "MAIN", files: ["agent-main.js"] }).catch(() => {});
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["agent-bridge.js"] }).catch(() => {});
}

async function attachAllGameTabs() {
  const tabs = await chrome.tabs.query({ url: ["https://www.facebook.com/*", "https://web.facebook.com/*"] });
  for (const t of tabs) attachBot(t.id);
}
// builds can add defaults.json (the server image sets the game frame rate); the player's own choices win
async function applyDefaults() {
  const r = await fetch(chrome.runtime.getURL("defaults.json")).catch(() => null);
  if (!r || !r.ok) return;
  const d = await r.json().catch(() => null);
  if (!d || typeof d !== "object") return;
  const { settings = {} } = await chrome.storage.local.get("settings");
  if (Object.keys(d).some((k) => !(k in settings))) await chrome.storage.local.set({ settings: { ...d, ...settings } });
}
chrome.runtime.onInstalled.addListener(() => applyDefaults().catch(() => {}).then(() => attachAllGameTabs()).catch(() => {}));
chrome.runtime.onStartup.addListener(() => applyDefaults().catch(() => {}).then(() => attachAllGameTabs()).catch(() => {}));

async function gameTabId(preferred) {
  const tabs = (await chrome.tabs.query({})).filter((t) => isGameUrl(t.url));
  if (!tabs.length) return null;
  return (tabs.find((t) => t.id === preferred) || tabs[0]).id;
}

async function farm(preferredTab, action) {
  const tabId = await gameTabId(preferredTab);
  if (!tabId) throw new Error("اللعبة مش مفتوحة — افتح مزرعتنا السعيدة على فيسبوك");
  const call = () => chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: "MAIN",
    func: async (a) => {
      if (!/^apps-\d+\.apps\.fbsbx\.com$/i.test(location.hostname)) return null; // not the game frame
      if (!window.__farmBot) return { error: "__nobot" };
      try { return (await window.__farmBot.run(a)) || { error: "اللعبة لسه بتحمّل — استنى شوية" }; }
      catch (e) { return { error: "خطأ في البوت: " + (e && e.message) }; }
    },
    args: [action]
  });
  let hit = (await call()).find((r) => r.result);
  if (!hit || hit.result.error === "__nobot") {
    await attachBot(tabId);
    await sleep(1000);
    hit = (await call()).find((r) => r.result);
  }
  if (!hit) throw new Error("فريم اللعبة لسه ماتحمّلش — استنى لحد ما المزرعة تظهر على الشاشة");
  if (hit.result.error === "__nobot") throw new Error("البوت ماتحمّلش جوه اللعبة — اعمل F5 للعبة مرة واحدة");
  if (hit.result.error) throw new Error(hit.result.error);
  return hit.result;
}

// Runs inside every frame (MAIN world): how the game sells from the barn, switches farms (scenes)
// and expands — names + short sources of the relevant functions, and numeric player resources only.
function econScanFrame() {
  const g = window, eg = g.egret;
  if (!eg?.MainContext?.instance?.stage) return null;
  const safe = (f) => { try { return f(); } catch { return undefined; } };
  const KEY = /sell|expand|scene|warehouse|barn|storage|truck|order|ship|market|trade|coin|gold|C2S/i;
  let srcBudget = 220;
  const proto = (P, depth = 3) => {
    const out = [];
    for (let p = P, lvl = 0; p && p !== Object.prototype && lvl < depth; p = Object.getPrototypeOf(p), lvl++) {
      const cls = safe(() => p.__class__) || safe(() => p.constructor.name);
      if (/^egret\.|^eui\./.test(cls || "")) break;
      const names = Object.getOwnPropertyNames(p).filter((k) => k !== "constructor" && typeof safe(() => Object.getOwnPropertyDescriptor(p, k).value) === "function");
      const src = {};
      for (const k of names) {
        if (!KEY.test(k) || srcBudget <= 0) continue;
        const s = safe(() => String(p[k]));
        if (s) { src[k] = s.length > 700 ? s.slice(0, 700) + " …" : s; srcBudget--; }
      }
      out.push({ cls, methods: names, src });
    }
    return out;
  };
  const numbers = (o) => {
    const out = {};
    for (const k of Object.keys(o || {})) {
      const v = safe(() => o[k]);
      if (typeof v === "number" || typeof v === "boolean") out[k] = v;
    }
    return out;
  };
  const constKeys = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => KEY.test(k)).slice(0, 200));

  const lm = safe(() => g.GF.loginModel);
  const globals = Object.keys(g).filter((k) =>
    KEY.test(k) && !/Skin\d*$|Item\d*$|Render$|Btn\d*$|Icon\d*$|Tab\d*$/.test(k) && typeof safe(() => g[k]) === "function");

  // the live controller behind the farm view
  let view = null;
  const find = (o, d) => {
    if (!o || view || d > 6) return;
    if (safe(() => eg.getQualifiedClassName(o)) === "GameView") { view = o; return; }
    for (let i = 0; i < (o.numChildren || 0); i++) find(safe(() => o.getChildAt(i)), d + 1);
  };
  find(eg.MainContext.instance.stage, 0);

  return {
    loginModel: lm && { methods: proto(Object.getPrototypeOf(lm)), numbers: numbers(lm), appData: numbers(safe(() => lm.AppData)) },
    gameView: view && proto(Object.getPrototypeOf(view), 1),
    controller: view && proto(Object.getPrototypeOf(view._controller), 1),
    sceneManager: safe(() => g.SceneManager._instance) && { methods: proto(Object.getPrototypeOf(g.SceneManager._instance)), numbers: numbers(g.SceneManager._instance) },
    consts: { LoginConst: constKeys(g.LoginConst), GameConst: constKeys(g.GameConst), ControllerConst: constKeys(g.ControllerConst) },
    classes: Object.fromEntries(globals.slice(0, 260).map((k) => [k, proto(safe(() => g[k].prototype), 2)]))
  };
}

// Runs inside every frame (MAIN world). Everything the agent still can't use on its own:
// orders (pay more than the barn), switching a machine's product, fertilizer / watering,
// buying from the shop, barn capacity, dry machine. Method names + short sources, numbers only.
function capsScanFrame() {
  const g = window, eg = g.egret;
  if (!eg?.MainContext?.instance?.stage) return null;
  const safe = (f) => { try { return f(); } catch { return undefined; } };
  let budget = 400;
  const src = (fn, max = 900) => { const s = safe(() => String(fn)); return s && s.length > max ? s.slice(0, max) + " …" : s; };
  const proto = (P, want, depth = 3) => {
    const out = [];
    for (let p = P, lvl = 0; p && p !== Object.prototype && lvl < depth; p = Object.getPrototypeOf(p), lvl++) {
      const cls = safe(() => p.__class__) || safe(() => p.constructor.name);
      if (/^egret\.|^eui\./.test(cls || "")) break;
      const names = safe(() => Object.getOwnPropertyNames(p)) || [];
      const methods = names.filter((k) => k !== "constructor" && typeof safe(() => Object.getOwnPropertyDescriptor(p, k).value) === "function");
      const sources = {};
      for (const k of methods) if ((!want || want.test(k)) && budget > 0) { const s = src(p[k]); if (s) { sources[k] = s; budget--; } }
      out.push({ cls, methods, sources });
    }
    return out;
  };
  const numbers = (o, max = 150) => {
    const out = {};
    let n = 0;
    for (const k of safe(() => Object.keys(o || {})) || []) {
      const v = safe(() => o[k]);
      if ((typeof v === "number" || typeof v === "boolean") && n++ < max) out[k] = v;
    }
    return out;
  };
  const plain = (o, max = 3000) => { const s = safe(() => JSON.stringify(o)); return s && s.length > max ? s.slice(0, max) + " …" : s; };
  const inst = (name) => {
    const C = g[name];
    if (typeof C !== "function") return null;
    for (const f of ["instance", "_instance", "ins", "_ins", "self"]) { const i = safe(() => C[f]); if (i && typeof i === "object") return i; }
    const seen = new Set();
    const look = (o, d) => {
      if (!o || typeof o !== "object" || seen.has(o) || d > 3 || seen.size > 40000) return null;
      seen.add(o);
      if (o instanceof C) return o;
      for (const k of safe(() => Object.keys(o)) || []) { const r = look(safe(() => o[k]), d + 1); if (r) return r; }
      return null;
    };
    return look(safe(() => g.App.ControllerManager), 0) || look(g.GF, 0);
  };
  const classInfo = (name, want) => {
    const C = g[name];
    if (typeof C !== "function") return null;
    const i = inst(name);
    return { proto: proto(C.prototype, want), instanceNumbers: i ? numbers(i) : null, instanceKeys: i ? (safe(() => Object.keys(i)) || []).slice(0, 80) : null };
  };
  const lm = safe(() => g.GF.loginModel);
  const ad = safe(() => lm.AppData) || {};

  // the farm view's controller: the exact functions behind fertilizer / water / shop / tools
  let view = null;
  const find = (o, d) => { if (!o || view || d > 6) return; if (safe(() => eg.getQualifiedClassName(o)) === "GameView") { view = o; return; } for (let i = 0; i < (o.numChildren || 0); i++) find(safe(() => o.getChildAt(i)), d + 1); };
  find(eg.MainContext.instance.stage, 0);
  const ctrl = view && view._controller;

  // one live machine: how products are chosen / switched
  let machine = null;
  const findM = (o, d) => { if (!o || machine || d > 10) return; if (safe(() => eg.getQualifiedClassName(o)) === "Machine") { machine = o; return; } for (let i = 0; i < (o.numChildren || 0); i++) findM(safe(() => o.getChildAt(i)), d + 1); };
  findM(eg.MainContext.instance.stage, 0);

  const ORDER = /order|ship|trade|reward|fetch|finish|complete|deliver|refresh|accept|item|get|can|list|data|init|update|open|claim|require/i;
  const out = {
    player: { level: ad.level, coins: ad.coins, size_x: ad.size_x, top_map_size: ad.top_map_size, storageKinds: Object.keys(ad.storage || {}).length,
      storageTotal: Object.values(ad.storage || {}).reduce((a, v) => a + (Number(v) || 0), 0),
      capacityLike: Object.fromEntries(Object.entries(ad).filter(([k]) => /capacity|limit|max|size|barn|storage|warehouse|slot/i.test(k) && typeof ad[k] !== "object")) },
    loginModelStorageMethods: lm && proto(Object.getPrototypeOf(lm), /storage|capacity|barn|warehouse|shopBuy|isMeetBuyCondition|getShopCostInfo|dry|limit/i, 1),
    controller: ctrl && proto(Object.getPrototypeOf(ctrl), /fertil|water|kettle|enhance|shop|createMapObject|_createMapObject|setADD_MO_Tool|toolExecute|onToolConfirm|moBy|checkSpareGrid|buy|switch|dry|irrigat|rain|automation|pollinat/i, 1),
    machine: machine && { numbers: numbers(machine), proto: proto(Object.getPrototypeOf(machine), /switch|product|raw|select|queue|auto|refill/i, 2),
      configProduct: plain(safe(() => machine.configData.product), 600), configRaw: plain(safe(() => machine.configData.raw_material), 600), serverData: plain(safe(() => machine.serverData), 800) },
    orders: {
      OrderCenterContoller: classInfo("OrderCenterContoller", ORDER), OrderCenterModel: classInfo("OrderCenterModel", ORDER),
      TradeOrderController: classInfo("TradeOrderController", ORDER), TradeOrderModel: classInfo("TradeOrderModel", ORDER),
      ShipOrderController: classInfo("ShipOrderController", ORDER), ShipOrderModel: classInfo("ShipOrderModel", ORDER),
      sampleData: { trade: plain(safe(() => ad.trade_order || ad.tradeOrder || ad.trade), 2500), ship: plain(safe(() => ad.ship_order || ad.shipOrder), 2500),
        orderKeys: Object.keys(ad).filter((k) => /order|trade|ship|truck|npc/i.test(k)) }
    },
    shop: { ShopController: classInfo("ShopController", /buy|item|open|tab|list|price|can|add|mo/i), ShopModel: classInfo("ShopModel", /buy|item|list|price|can|get/i),
      ShopConst: plain(g.ShopConst, 1500), Config_Store_Action: plain(g.Config_Store$Action, 1500), Config_Store_Type: plain(g.Config_Store$Type, 800) },
    fertilizer: { FertilizerObject: proto(safe(() => g.FertilizerObject.prototype), /fertil|water|double|can_be|getOP|harvest/i, 1),
      items: Object.entries(ad.storage || {}).filter(([id]) => /fertil|water|kettle|rain/i.test(safe(() => g.Config.Store_GetItemData(Number(id)).name) || safe(() => g.Config.Store_GetItemData(Number(id)).type) || ""))
        .map(([id, q]) => ({ id, q, name: safe(() => g.Config.Store_GetItemData(Number(id)).name), type: safe(() => g.Config.Store_GetItemData(Number(id)).type) })).slice(0, 30),
      opTreasure: { op: ad.op, gas: ad.gas } },
    dry: classInfo("DryMachineManager", /capacity|left|add|product|collect|trade|sell|list/i),
    automation: classInfo("AutomationManager", /./) || (ctrl && proto(Object.getPrototypeOf(ctrl), /automation/i, 1)),
    expand: { ExpandController: classInfo("ExpandController", /buy|expand|open|preview/i), nextItems: plain(safe(() => inst("ExpandModel").getExpandList().map((x) => ({ id: x.id, name: x.name, price: x.price, rp: x.rp_price, size: x.size, action: x.action }))), 1500) },
    consts: { ControllerConst: plain(g.ControllerConst, 4000), LoginConst: plain(g.LoginConst, 6000), GameConst: plain(g.GameConst, 6000), TradeOrderConst: plain(g.TradeOrderConst, 1500), ShipOrderConst: plain(g.ShipOrderConst, 1500), OrderCenterConst: plain(g.OrderCenterConst, 1500) }
  };
  return out;
}

// Runs inside every frame (MAIN world). The social / events / land side of the game:
// neighbour help requests, gifts, active events, plowing new soil, moving objects, farms list.
function worldScanFrame() {
  const g = window, eg = g.egret;
  if (!eg?.MainContext?.instance?.stage) return null;
  const safe = (f) => { try { return f(); } catch { return undefined; } };
  let budget = 320;
  const src = (fn, max = 800) => { const s = safe(() => String(fn)); return s && s.length > max ? s.slice(0, max) + " …" : s; };
  const proto = (P, want, depth = 2) => {
    const out = [];
    for (let p = P, lvl = 0; p && p !== Object.prototype && lvl < depth; p = Object.getPrototypeOf(p), lvl++) {
      const cls = safe(() => p.__class__) || safe(() => p.constructor.name);
      if (/^egret\.|^eui\./.test(cls || "")) break;
      const names = safe(() => Object.getOwnPropertyNames(p)) || [];
      const methods = names.filter((k) => k !== "constructor" && typeof safe(() => Object.getOwnPropertyDescriptor(p, k).value) === "function");
      const sources = {};
      for (const k of methods) if ((!want || want.test(k)) && budget > 0) { const s = src(p[k]); if (s) { sources[k] = s; budget--; } }
      out.push({ cls, methods, sources });
    }
    return out;
  };
  const plain = (o, max = 2500) => { const s = safe(() => JSON.stringify(o)); return s && s.length > max ? s.slice(0, max) + " …" : s; };
  const numbers = (o, max = 80) => { const out = {}; let n = 0; for (const k of safe(() => Object.keys(o || {})) || []) { const v = safe(() => o[k]); if ((typeof v === "number" || typeof v === "boolean" || typeof v === "string" && v.length < 40) && n++ < max) out[k] = v; } return out; };
  const inst = (name) => {
    const C = g[name];
    if (typeof C !== "function") return null;
    for (const f of ["instance", "_instance", "ins", "self"]) { const i = safe(() => C[f]); if (i && typeof i === "object") return i; }
    const seen = new Set();
    const look = (o, d) => {
      if (!o || typeof o !== "object" || seen.has(o) || d > 3 || seen.size > 40000) return null;
      seen.add(o);
      if (o instanceof C) return o;
      for (const k of safe(() => Object.keys(o)) || []) { const r = look(safe(() => o[k]), d + 1); if (r) return r; }
      return null;
    };
    return look(safe(() => g.App.ControllerManager), 0) || look(g.GF, 0);
  };
  const classInfo = (name, want) => {
    const C = g[name];
    if (typeof C !== "function") return null;
    const i = inst(name);
    return { proto: proto(C.prototype, want), instance: i ? numbers(i) : null, instanceKeys: i ? (safe(() => Object.keys(i)) || []).slice(0, 80) : null };
  };
  const ad = safe(() => g.GF.loginModel.AppData) || {};
  const SOC = /help|request|wish|gift|friend|neighbor|neighbour|ask|send|accept|material|free|visit|list|data|get|can|need|open|collect|reward|claim/i;
  const friendsModel = safe(() => g.GF.friendsController.model);
  // the farm view controller: plow / move / sow tools
  let view = null;
  const find = (o, d) => { if (!o || view || d > 6) return; if (safe(() => eg.getQualifiedClassName(o)) === "GameView") { view = o; return; } for (let i = 0; i < (o.numChildren || 0); i++) find(safe(() => o.getChildAt(i)), d + 1); };
  find(eg.MainContext.instance.stage, 0);
  const ctrl = view && view._controller;
  const scenes = {};
  for (const k of safe(() => Object.keys(g.FarmScene || {})) || []) scenes[k] = g.FarmScene[k];
  return {
    farms: { FarmScene: scenes, scene_select: ad.scene_select, multi_scene_data: plain(ad.multi_scene_data, 1500), scene_data: plain(ad.scene_data, 800),
      allSceneMapSizes: Object.fromEntries(Object.entries(ad.allSceneMap || {}).map(([k, v]) => [k, (v || []).length])), water_level: ad.water_level },
    friends: { model: friendsModel && { numbers: numbers(friendsModel), keys: (safe(() => Object.keys(friendsModel)) || []).slice(0, 120), proto: proto(Object.getPrototypeOf(friendsModel), SOC, 2) },
      controller: safe(() => g.GF.friendsController) && proto(Object.getPrototypeOf(g.GF.friendsController), SOC, 1),
      helpKeys: Object.keys(ad).filter((k) => /help|request|wish|gift|friend|neighbor|invite|visit/i.test(k)),
      requests: plain(ad.requests || ad.help_requests || ad.helpRequests || ad.wish_list || ad.wishList, 2500), gifts: plain(ad.gifts, 1500) },
    giftBox: classInfo("GiftBoxController", SOC), wishGift: classInfo("WishGiftController", SOC), freeGifts: classInfo("FreeGiftsController", SOC), sendGifts: classInfo("SendGiftsController", SOC),
    guild: { controller: classInfo("GuildController", /help|request|material|donate|board|notice|list|get|can/i), helpList: plain(safe(() => g.GF.guildController.model.helpList), 2000) },
    events: { activityItems: classInfo("ActivityItemsController", /list|visible|open|update|get/i),
      visibleModels: (safe(() => Object.keys(g).filter((k) => /Model$/.test(k) && g[k] && typeof g[k] === "function" && g[k].prototype instanceof g.ActivityItemBaseModel)) || []).slice(0, 200) },
    land: { plow: ctrl && proto(Object.getPrototypeOf(ctrl), /plow|soil|sow|createSoils|usePlowTool|changePlowAreaSize|autoPlow|checkSpareGrid|useMoveTool|moveMapObject|_moveMapObject|setTool|toolExecute|isCanAdd|_addMapObject|addMapObject|createMapObject|_createMapObject|setADD_MO_Tool|onToolConfirm|toolCancel|dealHouse/i, 1),
      AutoPlowManager: classInfo("AutoPlowManager", /./), PlowTool: classInfo("PlowTool", /./), MoveTool: classInfo("MoveTool", /./), AddMoTool: classInfo("AddMoTool", /./) || classInfo("ADD_MO_Tool", /./),
      ToolName: plain(g.ToolName, 1500), GameCollision: safe(() => g.GameCollision) && proto(g.GameCollision, /spare|grid|add|remove|can|check/i, 1), GameCollisionStatics: safe(() => Object.getOwnPropertyNames(g.GameCollision)),
      soilConfig: plain(safe(() => { const S = g.Config.Store; const out = []; for (const k of Object.keys(S)) { const c = S[k]; if (c && /soil/i.test(c.type || "") || c && /^soil/i.test(c.kind || "")) out.push({ id: c.id, name: c.name, type: c.type, kind: c.kind, price: c.price, level: c.level, size_x: c.size_x, size_y: c.size_y }); } return out.slice(0, 20); }), 2500),
      size: { size_x: ad.size_x, size_y: ad.size_y, top_map_size: ad.top_map_size } },
    dry: { manager: classInfo("DryMachineManager", /./), controller: classInfo("DryMachineController", /./), model: classInfo("DryMachineModel", /./),
      consts: plain(g.DryMachineConst, 1500), data: plain(safe(() => g.DryMachineManager.instance.data), 1500), config: plain(safe(() => g.DryMachineManager.instance.config), 1500),
      mapData: plain(safe(() => g.DryMachineManager.instance.mapData), 800) },
    shopBuyFlow: ctrl && proto(Object.getPrototypeOf(ctrl), /^setTool$|^removeTool$|^toolExecute$|^onToolConfirm$|^_addMapObject$|^addMapObject$|^isCanAdd$|^dealHouse$/, 1),
    tools: { ToolName: plain(g.ToolName, 1500), classes: (safe(() => Object.keys(g).filter((k) => /Tool$/.test(k) && typeof g[k] === "function")) || []).slice(0, 80) }
  };
}

async function worldScan(tabId) {
  const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: "MAIN", func: worldScanFrame });
  const hit = results.find((r) => r.result);
  if (!hit) throw new Error("مش لاقي محرك اللعبة — استنى لحد ما المزرعة تحمّل خالص");
  return { scannedAt: new Date().toISOString(), ...hit.result };
}

async function capsScan(tabId) {
  const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: "MAIN", func: capsScanFrame });
  const hit = results.find((r) => r.result);
  if (!hit) throw new Error("مش لاقي محرك اللعبة — استنى لحد ما المزرعة تحمّل خالص");
  return { scannedAt: new Date().toISOString(), ...hit.result };
}

async function econScan(tabId) {
  const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: "MAIN", func: econScanFrame });
  const hit = results.find((r) => r.result);
  if (!hit) throw new Error("مش لاقي محرك اللعبة — استنى لحد ما المزرعة تحمّل خالص");
  return { scannedAt: new Date().toISOString(), ...hit.result };
}

async function apiScan(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: "MAIN",
    func: apiScanFrame
  });
  const hit = results.find((r) => r.result);
  if (!hit) throw new Error("مش لاقي محرك اللعبة — استنى لحد ما المزرعة تحمّل خالص");
  return { scannedAt: new Date().toISOString(), ...hit.result };
}

async function deepScan(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: "MAIN",
    func: deepScanFrame
  });
  const hit = results.find((r) => r.result);
  if (!hit) throw new Error("مش لاقي محرك اللعبة — استنى لحد ما المزرعة تحمّل خالص");
  return { scannedAt: new Date().toISOString(), frameId: hit.frameId, ...hit.result };
}

// ---------- leftovers of the removed AI trainer ----------
// Older versions kept a model key, a playbook and training state in storage, and two alarms. Remove them once.
// (also the two switches of the careful mode, removed in 10.2.2)
const OLD_AI_SETTINGS = ["llmOn", "llmKey", "llmProvider", "llmModel", "llmUrl", "playbook", "learn", "careful", "askInCareful"];
async function dropOldTrainer() {
  await chrome.alarms.clear("strategist");
  await chrome.alarms.clear("trainer");
  await chrome.storage.local.remove(["llmError", "trainState", "coinLog"]);
  const { settings } = await chrome.storage.local.get("settings");
  if (!settings || !OLD_AI_SETTINGS.some((k) => k in settings)) return;
  const clean = { ...settings };
  for (const k of OLD_AI_SETTINGS) delete clean[k];
  await chrome.storage.local.set({ settings: clean });
}
Promise.resolve().then(dropOldTrainer).catch(() => {});


// ---------- messaging ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  let tabId = msg.tabId ?? sender.tab?.id;
  const run = async () => {
    if (/scan$/.test(msg.type)) tabId = (await gameTabId(tabId)) ?? tabId;
    switch (msg.type) {
      case "stop": return stopAll();
      case "scan": return scan(tabId);
      case "deep-scan": return deepScan(tabId);
      case "api-scan": return apiScan(tabId);
      case "econ-scan": return econScan(tabId);
      case "caps-scan": return capsScan(tabId);
      case "world-scan": return worldScan(tabId);
      case "farm": return farm(tabId, msg.action);
      // ("first load" is the one reload a page opened before the extension needs, "new day" the one the scout asks
      // for when the game's day began on an old page: neither is a game that stopped)
      case "reload-game": return msg.reason === "first load" || msg.reason === "new day" ? reloadGame(sender.tab?.id, msg.reason) : stuckReload(sender.tab?.id, msg.reason || "out of sync");
    }
  };
  run().then(
    (res) => sendResponse({ ok: true, res }),
    (e) => sendResponse({ ok: false, error: e.message })
  );
  return true;
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command === "stop-all") return stopAll();
  if (command === "farm-all") farm(null, "all").catch((e) => console.warn(e));
});
