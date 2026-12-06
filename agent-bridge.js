// Farm bot bridge — runs in the game frame (isolated world).
// Passes settings from chrome.storage to agent-main.js and saves the bot's live status for the popup.
// Each bridge gets a random channel; the engine only talks to the newest one, so a bridge
// orphaned by an extension reload never receives messages (and never hits a dead context).
(() => {
  if (!/^apps-\d+\.apps\.fbsbx\.com$/i.test(location.hostname)) return;
  if (window.__fmBridge) return;
  window.__fmBridge = true;

  const channel = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const alive = () => {
    try { return !!chrome.runtime?.id; } catch { return false; }
  };

  let memorySent = false;
  const push = async () => {
    if (!alive()) return shutdown();
    const { settings = {}, botStatus, farmMemory, lastReload } = await chrome.storage.local.get(["settings", "botStatus", "farmMemory", "lastReload"]);
    // the game went out of sync in the last 6 hours: no turbo for now
    const desynced = lastReload && Date.now() - (lastReload.at || 0) < 6 * 3600000 && !/^(daily gift|quiet|first load)$/.test(lastReload.why || "");
    const speed = settings.botSpeed || "turbo";
    // careful mode (on unless the player turns it off): the pace of a player's own taps, and only what the
    // game's own buttons do. The parts where the extension fills in a request itself (floral crafting, the
    // event sign-in) and the daily request to every neighbor stay off.
    const careful = settings.careful !== false;
    // memory from before a reload / update: coin history, decisions, totals (max 1 day old)
    let memory = null;
    if (!memorySent && botStatus && Date.now() - (botStatus.updated || 0) < 24 * 3600000) {
      memory = { coinHistory: botStatus.coinHistory, decisions: botStatus.decisions, totals: botStatus.totals };
    }
    if (!memorySent && farmMemory) memory = { ...(memory || {}), farm: farmMemory };
    memorySent = true;
    // full agent (default): always on unless paused, every job enabled, it decides everything
    const agent = (settings.mode || "agent") === "agent";
    const ALL = { doHarvest: true, doAnimals: true, doMachines: true, doPlant: true, harvestPlants: true, harvestTrees: true,
      animalCollect: true, animalFeed: true, machineCollect: true, machineRefill: true, gamePick: true };
    window.postMessage({
      channel,
      memory,
      __fmCfg: {
        agent,
        botOn: agent ? !settings.paused : !!settings.botOn,
        interval: settings.botInterval || 5,
        speed: careful ? "normal" : speed === "turbo" && desynced ? "fast" : speed,
        // what the agent leans to: balanced (default) / crops (stock campaign) / production
        focus: agent && ["crops", "production"].includes(settings.focus) ? settings.focus : "balanced",
        focusAuto: settings.focusAuto !== false, // the agent may start / end a crops campaign by itself
        focusLowPct: Number(settings.focusLowPct) || 20, // ...when an eaten crop falls under this share of its target
        focusPause: !!settings.focusPause, // during a campaign: collect only, don't feed animals / refill machines
        seedMode: agent ? "agent" : settings.seedMode || "smart",
        stock: { target: Number(settings.stockTarget) || 5000, share: settings.stockShare ?? 0.3, max: Number(settings.stockMax) || 10000,
          campaign: Number(settings.campaignTarget) || 6000 }, // what a crops campaign brings every crop to
        sell: {
          on: agent || settings.sellOn !== false,
          keepMin: agent ? (Number(settings.stockTarget) || 5000) : settings.sellKeepMin ?? 30,
          surplus: agent || settings.sellSurplus !== false,
          maxEach: agent ? (Number(settings.stockSurplus) || 5000) : settings.sellMaxEach || 500,
          reserve: settings.sellReserve ?? 0,
          cashFloor: Number(settings.sellCashFloor ?? 2000000) || 0,
          barnTrigger: Number(settings.sellBarnTrigger ?? 10000000) || 0
        },
        scenes: { on: agent || settings.scenesOn !== false, minMin: Number(settings.sceneMinMin) || 3, maxMin: Number(settings.sceneMaxMin) || 20 },
        rest: {
          on: settings.restOn !== false,
          from: settings.restFrom || "08:00",
          to: settings.restTo || "23:00",
          workMin: 40, workMax: 90, restMin: 8, restMax: 20
        },
        seedId: settings.seedId || "",
        goalCoins: Number(settings.goalCoins) || 100000000,
        // the staged plan (rescue -> build -> produce -> grow -> bank): on unless turned off, and the two goal shares
        plan: { on: settings.planOn !== false, growPct: Number(settings.planGrowPct) || 10, bankPct: Number(settings.planBankPct) || 50 },
        // water farm: grow for greenery and trade it until the next expansion is covered (0 = the number the game asks for)
        water: { green: settings.waterGreen !== false, greenGoal: Number(settings.greenGoal) || 0 },
        askMin: Number(settings.askMin ?? 100) || 0, // neighbors are asked for every free gift held under this many
        gameFps: Number(settings.gameFps) || 0,
        orderMinRatio: Number(settings.orderMinRatio) || 1,
        features: {
          orders: settings.fOrders !== false,
          shipOrders: settings.fShipOrders !== false,
          fertilize: settings.fFertilize !== false,
          dryer: settings.fDryer !== false,
          giftCoins: settings.fGiftCoins !== false,
          social: settings.fSocial !== false,
          // (the player may allow the daily neighbor requests alone while the rest of careful mode stays on)
          askNeighbors: settings.fSocial !== false && settings.fAskNeighbors !== false && (!careful || settings.askInCareful === true),
          crafts: settings.fCrafts !== false && !careful,
          events: settings.fEvents !== false,
          eventSignIn: settings.fEvents !== false && !careful,
          machineSwitch: settings.fMachineSwitch !== false
        },
        farm: agent ? ALL : settings.farm || {}
      }
    }, location.origin);
  };

  const onStorage = (changes, area) => {
    if (area === "local" && changes.settings) push().catch(() => {});
  };

  // ---- what gets written to storage, and how often ----
  // The engine reports about once a second while it works. Timers in a hidden tab are slowed down by
  // Chrome, so nothing here waits on one: every write is decided when a message arrives.
  // status: at most every 2 s, or right away when the bot turns on / off or moves to another job
  let statusAt = 0, statusKey = "";
  const saveStatus = async (st) => {
    const key = `${st.on}|${st.phase}`;
    if (Date.now() - statusAt < 2000 && key === statusKey) return;
    statusAt = Date.now(); statusKey = key;
    await chrome.storage.local.set({ botStatus: st });
  };

  // activity log: every decision the bot took, with its time and farm (the popup shows and downloads it)
  const LOG_MAX = 1500;
  let logBuf = [], logAt = Date.now();
  const flushLog = async () => {
    if (!logBuf.length || (logBuf.length < 10 && Date.now() - logAt < 5000)) return;
    const add = logBuf; logBuf = []; logAt = Date.now();
    const { activityLog = [] } = await chrome.storage.local.get("activityLog");
    await chrome.storage.local.set({ activityLog: [...activityLog, ...add].slice(-LOG_MAX) });
  };

  // per-day numbers: coins at the start and end of the day and what the bot did (the last 14 days).
  // The engine's totals only go up while a page lives; a drop means a new page, which starts a new baseline.
  const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  let lastTotals = null, dayDelta = {}, dayAt = Date.now(), dayCoins = 0;
  const trackDay = async (st) => {
    const t = st.totals || {};
    if (lastTotals) for (const k of Object.keys(t)) {
      const d = (Number(t[k]) || 0) - (Number(lastTotals[k]) || 0);
      if (d > 0) dayDelta[k] = (dayDelta[k] || 0) + d;
    }
    lastTotals = { ...t };
    if (Number(st.coins) > 0) dayCoins = Number(st.coins);
    if (Date.now() - dayAt < 60000) return;
    dayAt = Date.now();
    const add = dayDelta; dayDelta = {};
    const { dayStats = {} } = await chrome.storage.local.get("dayStats");
    const key = dayKey(Date.now());
    const rec = dayStats[key] || { coinsStart: dayCoins || null, coinsEnd: dayCoins || null };
    for (const [k, v] of Object.entries(add)) rec[k] = (rec[k] || 0) + v;
    if (dayCoins) { rec.coinsEnd = dayCoins; if (!rec.coinsStart) rec.coinsStart = dayCoins; }
    dayStats[key] = rec;
    for (const k of Object.keys(dayStats).sort().slice(0, -14)) delete dayStats[k];
    await chrome.storage.local.set({ dayStats });
  };

  const onMessage = async (e) => {
    if (e.source !== window || !e.data) return;
    const d = e.data;
    if (!alive()) return shutdown();
    try {
      if (d.__fmHello) return await push();
      if (d.__fmc !== channel) return;
      if (d.kind === "status") { await saveStatus(d.status); await trackDay(d.status); }
      if (d.kind === "log" && d.entry) logBuf.push(d.entry);
      await flushLog();
      if (d.kind === "reload") await chrome.runtime.sendMessage({ type: "reload-game", reason: d.reason }).catch(() => {});
      // the game was open before the extension was installed: reload it once (at most every 6 hours, so a page
      // where the keep-alive script can't load at all never ends up in a reload loop)
      if (d.kind === "needProbe") {
        const { probeReloadAt = 0 } = await chrome.storage.local.get("probeReloadAt");
        if (Date.now() - probeReloadAt > 6 * 3600000) {
          await chrome.storage.local.set({ probeReloadAt: Date.now() });
          await chrome.runtime.sendMessage({ type: "reload-game", reason: "first load" }).catch(() => {});
        }
      }
      if (d.kind === "farmMemory" && d.memory) await chrome.storage.local.set({ farmMemory: d.memory });
      // the agent starts a crops campaign (stock ran low) or ends one (every crop reached its target):
      // the focus in the settings changes, so the popup shows it, and "focusHome" remembers where to go back to
      if (d.kind === "focusSwitch") {
        const { settings = {} } = await chrome.storage.local.get("settings");
        const cur = ["crops", "production"].includes(settings.focus) ? settings.focus : "balanced";
        if (settings.focusAuto !== false && (settings.mode || "agent") === "agent") {
          if (d.to === "crops" && cur !== "crops") await chrome.storage.local.set({ settings: { ...settings, focus: "crops", focusHome: cur, focusAutoAt: Date.now() } });
          if (d.to === "home" && cur === "crops") await chrome.storage.local.set({ settings: { ...settings, focus: settings.focusHome === "production" ? "production" : "balanced", focusAutoAt: Date.now() } });
        }
      }
      if (d.kind === "pick" || d.kind === "planted") {
        const id = String(d.kind === "pick" ? d.seed.id : d.seedId);
        const { settings = {}, seedUsage = {} } = await chrome.storage.local.get(["settings", "seedUsage"]);
        seedUsage[id] = (seedUsage[id] || 0) + 1;
        const patch = { seedUsage };
        if (d.kind === "pick") patch.settings = { ...settings, seedId: id };
        await chrome.storage.local.set(patch);
      }
      if (d.kind === "toggle") {
        const { settings = {} } = await chrome.storage.local.get("settings");
        const agent = (settings.mode || "agent") === "agent";
        await chrome.storage.local.set({
          settings: agent ? { ...settings, paused: !settings.paused } : { ...settings, botOn: !settings.botOn }
        });
      }
    } catch {
      shutdown();
    }
  };

  function shutdown() {
    window.removeEventListener("message", onMessage);
    try { chrome.storage.onChanged.removeListener(onStorage); } catch {}
  }

  window.addEventListener("message", onMessage);
  chrome.storage.onChanged.addListener(onStorage);
  push().catch(() => {});
})();
