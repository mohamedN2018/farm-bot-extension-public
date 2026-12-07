const $ = (id) => document.getElementById(id);

let tab = null;
const GAME_RE = /facebook\.com\/gaming\/play\/363893212342994/;
const tabReady = chrome.tabs.query({}).then(async (all) => {
  tab = all.find((t) => GAME_RE.test(t.url || "")) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  return tab;
});
const isGameTab = () => GAME_RE.test(tab?.url || "");
const isAgent = (settings) => (settings.mode || "agent") === "agent";
const botEnabled = (settings) => (isAgent(settings) ? !settings.paused : !!settings.botOn);

const FARM_OPTS = ["doHarvest", "doAnimals", "doMachines", "doPlant", "harvestPlants", "harvestTrees",
  "animalCollect", "animalFeed", "machineCollect", "machineRefill", "gamePick"];

let seeds = [], playerLevel = 0, seedUsage = {}, currentSeedId = "";

// ---------- storage / messaging ----------

async function getAll() {
  const { settings = {}, botStatus = null, seedUsage = {}, seedsCache = null } =
    await chrome.storage.local.get(["settings", "botStatus", "seedUsage", "seedsCache"]);
  return { settings, botStatus, seedUsage, seedsCache };
}

async function saveSettings(patch) {
  const { settings } = await getAll();
  await chrome.storage.local.set({ settings: { ...settings, ...patch } });
}

async function send(msg) {
  const res = await chrome.runtime.sendMessage({ ...msg, tabId: tab?.id });
  if (res && !res.ok) { toast("⚠ " + res.error, true); return null; }
  return res?.res;
}

let toastTimer;
function toast(text, err = false) {
  const t = $("toast");
  t.textContent = text;
  t.className = "toast" + (err ? " err" : "");
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 4500);
}

// ---------- tabs ----------

for (const b of document.querySelectorAll(".tab")) {
  b.onclick = () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === b));
    document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === "p-" + b.dataset.tab));
    saveSettings({ lastTab: b.dataset.tab });
  };
}

// ---------- farm view ----------

const badge = (id, n) => ($(id).textContent = n > 0 ? n : "");

function renderList(el, list) {
  el.innerHTML = "";
  if (!list || !list.length) {
    el.innerHTML = '<li class="empty">مفيش</li>';
    return;
  }
  for (const x of list) {
    const li = document.createElement("li");
    const name = document.createElement("span");
    name.innerHTML = `<span class="name"></span> <span class="count">×${x.total}</span>`;
    name.querySelector(".name").textContent = x.name;
    const tags = document.createElement("span");
    if (x.ready) tags.innerHTML += `<span class="badge ready">جاهز ${x.ready}</span> `;
    if (x.hungry) tags.innerHTML += `<span class="badge hungry">مش مليان ${x.hungry}</span>`;
    li.append(name, tags);
    el.appendChild(li);
  }
}

function renderFarm(r) {
  const c = r.counts;
  if (!c) return;
  $("sReadyPlants").textContent = c.readyPlants;
  $("sPlants").textContent = `من ${c.plants}`;
  $("sReadyTrees").textContent = c.readyTrees;
  $("sTrees").textContent = `من ${c.trees}`;
  $("sSoils").textContent = c.soils;
  $("farmPlant").textContent = `🌱 ازرع الأرض الفاضية (${c.soils})`;
  renderList($("animalList"), r.animals);
  renderList($("machineList"), r.machines);
  badge("bHarvest", c.readyPlants + c.readyTrees);
  badge("bPlant", c.soils);
  badge("bAnimals", (r.animals || []).reduce((a, x) => a + x.ready, 0));
  badge("bMachines", (r.machines || []).reduce((a, x) => a + x.ready, 0));
}

// ---------- bot status ----------

function renderBot(st, on) {
  const fresh = st && Date.now() - (st.updated || 0) < 30000;
  const busy = fresh && st.phase && !["idle", "waiting", "rest"].includes(st.phase);
  $("dot").className = "dot" + (on ? (busy ? " busy" : " on") : busy ? " busy" : "");
  $("botStatus").textContent = on
    ? (fresh ? st.text || "🤖 شغال" : "🤖 مستني اللعبة تفتح...")
    : (busy ? st.text : document.body.classList.contains("agent-mode")
      ? "⏸ الوكيل متوقف مؤقتاً — شغّله من الزرار فوق" : "البوت واقف — شغّله من الزرار فوق");
  const t = (st && st.totals) || {};
  const chips = [
    ["🌾", t.harvested], ["🍌", t.trees], ["🧺", (t.collected || 0) + (t.mCollected || 0)],
    ["🍽", t.fed], ["📥", t.mRefilled], ["🌱", t.planted],
    ["📦", t.orders], ["🧪", t.fertilized], ["📬", t.social], ["💐", t.crafted], ["🎃", t.events],
    ["💰", t.earned ? (t.earned >= 1000 ? Math.round(t.earned / 1000) + "k" : t.earned) : 0]
  ].filter(([, n]) => n > 0);
  $("botTotals").innerHTML = (on || busy) ? chips.map(([e, n]) => `<span class="chip">${e} ${n}</span>`).join("") : "";
  $("botWarn").textContent = fresh ? (st.warnings || []).slice(-2).join(" • ") : "";
  if (st && st.counts) renderFarm(st);
  if (st) renderBrain(st);
  if (st && fresh) {
    $("coinsInfo").textContent = st.coins != null ? `🪙 ${Number(st.coins).toLocaleString()}` : "";
    $("sceneInfo").textContent = st.scene ? `📍 ${st.scene}` : "";
  }
}

function renderBrain(st) {
  const b = st && st.brain;
  if (st && st.coins != null) $("bCoins").textContent = Number(st.coins) >= 1e6
    ? (st.coins / 1e6).toFixed(2) + "M" : Number(st.coins).toLocaleString("en-US");
  if (!b) return;
  $("bRate").textContent = b.coinsPerHour == null ? "…" : (b.coinsPerHour >= 0 ? "+" : "") + Math.round(b.coinsPerHour).toLocaleString("en-US");
  const gr = b.goal;
  if (gr) {
    $("goalPct").textContent = gr.pct.toFixed(gr.pct < 10 ? 2 : 1) + "%";
    $("goalBar").style.width = Math.max(1, gr.pct) + "%";
    $("goalCoinsTxt").textContent = `${Number(gr.coins).toLocaleString("en-US")} / ${Number(gr.goal).toLocaleString("en-US")}`;
    $("goalEta").textContent = gr.etaDays == null ? "بيحسب السرعة…"
      : gr.etaDays > 3650 ? "بالسرعة دي: مش هيوصل — لازم استثمار"
      : gr.etaDays < 2 ? `باقي ~${Math.round(gr.etaDays * 24)} ساعة` : `باقي ~${Math.round(gr.etaDays)} يوم`;
    const inc = gr.income;
    $("incomeInfo").textContent = inc
      ? `≈ ${inc.total.toLocaleString("en-US")} 🪙/س — زرع ${inc.plants.toLocaleString("en-US")} • شجر ${inc.trees.toLocaleString("en-US")} • حيوانات ${inc.animals.toLocaleString("en-US")} • مكن ${inc.machines.toLocaleString("en-US")}` +
        (inc.soilsPotential ? ` • +${inc.soilsPotential.toLocaleString("en-US")} لو الأرض الفاضية اتزرعت` : "")
      : "—";
    const it = $("investTable");
    it.innerHTML = "";
    if (!gr.invest.length) it.innerHTML = '<tr><td colspan="4" class="empty">مفيش بيانات محل لسه</td></tr>';
    for (const x of gr.invest) {
      const tr = document.createElement("tr");
      const pb = x.paybackH < 48 ? Math.round(x.paybackH) + " س" : Math.round(x.paybackH / 24) + " يوم";
      for (const v of [x.name, x.price.toLocaleString("en-US"), Math.round(x.perHour).toLocaleString("en-US"), pb]) {
        const td = document.createElement("td"); td.textContent = v; tr.appendChild(td);
      }
      it.appendChild(tr);
    }
    const inv = gr.inventory || {};
    $("inventoryInfo").textContent = Object.keys(inv).length
      ? Object.entries(inv).map(([n, v]) => `${n}: زرع ${v.plants} • شجر ${v.trees} • حيوان ${v.animals} • مكن ${v.machines}`).join("\n")
      : "—";
    $("inventoryInfo").style.whiteSpace = "pre-line";
  }
  renderLedger(b.ledger || []);
  renderCampaign(b.focus === "crops" ? b.campaign : null);
  const scenes = st.scenes || [];
  const ago = (t) => !t ? "لسه ماشفتهاش" : `منذ ${Math.max(0, Math.round((Date.now() - t) / 60000))} د`;
  const inMin = (t) => t == null ? "—" : Math.max(0, Math.round((t * 1000 - Date.now()) / 60000)) + " د";
  $("scenesBoard").textContent = scenes.length
    ? scenes.map((x) => `${x.current ? "📍 " : ""}${x.name}: ${x.visitedAt ? `جاهز ${x.readyNow} • فاضي ${x.soils} • محتاج ${x.hungry} • الجاي بعد ${inMin(x.nextReadyAt)} • ≈${(x.income || 0).toLocaleString("en-US")} 🪙/س` : "لسه ماشفتهاش"} (${ago(x.visitedAt)})`).join("\n") +
      (st.sceneNote ? "\n⚠ " + st.sceneNote : "")
    : "—";
  $("scenesBoard").style.whiteSpace = "pre-line";
  const d = b.dry;
  $("dryInfo").textContent = d
    ? `السعة ${d.used}/${d.max} (فاضل ${d.left}) • الطاقة ${d.power}/${d.maxPower}` + (d.crops.length ? "\n" + d.crops.map((c) => `${c.name} ×${c.qty}`).join(" • ") : "")
    : "مفيش مجفف في المزرعة دي";
  $("dryInfo").style.whiteSpace = "pre-line";
  if (b.topWater && b.topWater.length) $("dryInfo").textContent += "\n🌊 أربح بذور مائية: " + b.topWater.map((x) => `${x.name} ${x.rate}/س`).join(" • ");
  const needs = b.needs || {};
  const cons = needs.construction || [];
  $("needsInfo").textContent = cons.length
    ? cons.map((c) => `${c.name}: ${c.missing.map((m) => `${m.name} ×${m.need}`).join("، ")}`).join("\n")
    : "✅ مفيش مبانٍ مستنية مواد";
  $("needsInfo").style.whiteSpace = "pre-line";
  // the plan (which stage the farm is in) and what the second agent, the scout, saw
  const n0 = (v) => Math.round(Number(v) || 0).toLocaleString("en-US");
  const pl = b.plan;
  $("planInfo").textContent = pl
    ? `${pl.name} — ${pl.what}\nتمن بذور اليوم: ${n0(pl.bill)} 🪙 • مخزون ${pl.hours} ساعة من كل خامة` + (pl.keep ? ` • بيسيب ${n0(pl.keep)} 🪙 في الجيب` : "") +
      `\nالخطة الجاية: ${pl.next.name} عند ${n0(pl.next.at)} 🪙 (فاضل ${n0(Math.max(0, pl.next.at - pl.coins))})`
    : "الخطط مقفولة — الوكيل ماشي بأرقامك زي ما هي";
  $("planInfo").style.whiteSpace = "pre-line";
  const sc = st.scout, lines = [];
  if (sc) {
    const mk = sc.market;
    const STATE = { ready: "✅ جاهز", kept: "🔒 عندك بس المكن محتاجاه", grow: "🌱 بيتزرع", making: "⚙️ بيتعمل عندك", cant: "❌ مفيش اللي يعمله" };
    if (mk) {
      lines.push(`🚚 السوق: ${mk.done}/${mk.crates} صندوق${mk.waiting ? " • مستني اللوحة الجاية" : mk.open ? "" : " • مقفول"}`);
      for (const r of mk.rows) lines.push(`   ${r.name} ×${r.need} (عندك ${n0(r.have)}) ← ${n0(r.coins)} 🪙 — ${STATE[r.state] || r.state}`);
    }
    if (sc.trade) lines.push(`📦 طلبات تجارية مفتوحة: ${sc.trade}`);
    const w = sc.water;
    if (w) lines.push(`🌿 الخضرة: ${n0(w.have)}` + (w.goal ? ` من ${n0(w.goal.greenery)} لـ «${w.goal.title}»` + (w.pick ? ` — بيزرع ${w.pick.name} (~${n0(w.pick.perDay)}/يوم${w.days != null ? `، فاضل ~${w.days} يوم` : ""})` : "") : " — مفيش توسيع مستني خضرة") + ` • مستوى المياه ${w.level}`);
    if (w && (w.shopsWaiting || []).length) lines.push(`   🏪 مستني لحد ما الخضرة تكمل: ${w.shopsWaiting.join("، ")} (محاصيله المائية بتتبدّل للخضرة بدل ما تتصنّع)`);
    for (const e of sc.events || []) lines.push(`${e.name}: ${e.note}`);
    const gf = sc.gifts;
    if (gf) {
      lines.push(`🙏 طلبات الجيران: ${gf.asking ? "شغالة" : "مقفولة (من الإعدادات)"} • ${gf.low} صنف تحت ${gf.min} في الهدايا` + (gf.lowest.length ? ` (${gf.lowest.map((x) => `${x.name} ${x.have}`).join("، ")})` : ""));
      // why today's round hasn't gone yet: the record of who was asked comes with the page's login
      const dayAt = new Date((Number(gf.dayStart) || 0) * 1000).toLocaleTimeString("ar-EG", { hour: "numeric", minute: "2-digit" });
      if (gf.asking && gf.wait === "reload") lines.push(`   ⏳ طلبات النهارده مستنية إعادة تحميل اللعبة (يوم اللعبة بيبدأ ${dayAt}، وسجل «مين اتطلب منه» بييجي مع التحميل)`);
      else if (gf.asking && gf.wait === "login") lines.push("   ⏳ مستني رد اللعبة بسجل طلبات النهارده");
      if (gf.last) lines.push(`   آخر مرة: ${gf.last.sent} جار — ${gf.last.items.map((x) => `${x.name} ×${x.n}`).join("، ")}`);
      // the next round as the farm stands now, in the order it will be sent: machines and habitats, warehouses, other buildings, gifts, the player's items
      const tag = (x) => (x.why === "need" ? ["🐄 مكن/حيوانات", "📦 مخازن", "🧱 مباني"][x.rank] || "🧱 مباني" : x.why === "fill" ? "🎁 هدايا" : "⭐ اليومي");
      if (gf.next && gf.next.items.length) {
        lines.push(`   الطلب الجاي${gf.next.tomorrow ? " (بكرة)" : ""} لـ ${gf.next.neighbors} جار، بالترتيب:`);
        for (const t of [...new Set(gf.next.items.map(tag))]) lines.push(`      ${t}: ${gf.next.items.filter((x) => tag(x) === t).map((x) => `${x.name} من ${x.n} جار`).join("، ")}`);
      }
    }
    const ask = (sc.build || []).filter((x) => x.askable);
    const forWhat = (r) => ask.filter((x) => (x.rank ?? 2) === r).map((x) => `${x.name} ×${x.missing}`).join("، ");
    if (forWhat(0)) lines.push(`🐄 ناقص للمكن والحيوانات (أول حاجة بتتطلب): ${forWhat(0)}`);
    if (forWhat(1)) lines.push(`📦 ناقص للمخازن (بعدها): ${forWhat(1)}`);
    if (forWhat(2)) lines.push(`🧱 ناقص لباقي المباني (بعدهم): ${forWhat(2)}`);
    if ((sc.todo || []).length) lines.push("👉 عليك إنت:", ...sc.todo.map((x) => "   " + x));
  }
  $("scoutInfo").textContent = lines.length ? lines.join("\n") : "لسه مالفّش — بيلف بعد كل دورة للمزارع";
  $("scoutInfo").style.whiteSpace = "pre-line";
  const tips = b.machineTips || [];
  $("machineTips").textContent = tips.length
    ? tips.map((t) => `${t.machine}: دلوقتي ${t.now} ← الأفضل ${t.best} (+${t.gain} 🪙 لكل وحدة)`).join("\n") + "\nالوكيل بيغيّرها لوحده لما خامة المنتج الأربح تبقى زيادة في المخزن."
    : "✅ كل المكن على أفضل منتج ممكن";
  $("machineTips").style.whiteSpace = "pre-line";
  const low = b.stock || [];
  $("stockInfo").textContent = low.length
    ? low.map((x) => `${x.name}: ${Number(x.qty).toLocaleString("en-US")} / ${Number(x.target).toLocaleString("en-US")}`).join(" • ")
    : `✅ كل حاجة فوق ${Number(b.stockTarget || 5000).toLocaleString("en-US")}`;
  const tb = $("econTable");
  tb.innerHTML = "";
  if (!b.top.length) tb.innerHTML = '<tr><td colspan="4" class="empty">مفيش بيانات بذور لسه</td></tr>';
  for (const x of b.top) {
    const tr = document.createElement("tr");
    const ready = x.hours < 1 ? Math.round(x.hours * 60) + " د" : x.hours + " س";
    const wait = x.realHours > x.hours + 0.2 ? ` ⏳${x.realHours}س` : "";
    for (const v of [x.name, x.profit.toLocaleString("en-US"), ready + wait, x.rate.toLocaleString("en-US")]) {
      const td = document.createElement("td");
      td.textContent = v;
      tr.appendChild(td);
    }
    tb.appendChild(tr);
  }
  const ul = $("decisions");
  const list = st.decisions || [];
  if (!list.length) return;
  ul.innerHTML = "";
  for (const d of list) {
    const li = document.createElement("li");
    li.innerHTML = '<span class="time"></span><span class="txt"></span>';
    li.querySelector(".time").textContent = d.time;
    li.querySelector(".txt").textContent = d.text;
    ul.appendChild(li);
  }
}

// ---------- focus: what the agent leans to ----------
const FOCUS_HELP = {
  balanced: "⚖️ الافتراضي: الزرع الجاهز الأول، وبعده المكن والحيوانات، والأرض الفاضية لخامات اللي بيكسب.",
  crops: "🌾 حملة زراعة: الزراعة أول حاجة، وكل محصول بيتزرع بالترتيب لحد ما يوصل حد الحملة، محتاجينه دلوقتي أو لأ. مفيش محصول بيتباع في الحملة.",
  production: "⚙️ المكن والحيوانات بيتخدموا قبل الحقول ومابيستنوش الحصاد، والأرض كلها لخاماتهم، وبيروح للمزرعة اللي مكنها خلّص."
};
function renderFocus(v) {
  v = FOCUS_HELP[v] ? v : "balanced";
  for (const b of $("focusSel").children) b.classList.toggle("on", b.dataset.v === v);
  $("focusHelp").textContent = FOCUS_HELP[v];
}
for (const b of $("focusSel").children) {
  b.onclick = async () => {
    renderFocus(b.dataset.v);
    // picking balanced / production also says where a campaign goes back to when it ends
    saveSettings(b.dataset.v === "crops" ? { focus: "crops" } : { focus: b.dataset.v, focusHome: b.dataset.v });
    toast("🎚 التركيز: " + b.textContent);
  };
}

// ---------- the numbers the agent goes by ----------
const lasts = (h) => (h == null ? "—" : h < 48 ? h + " س" : Math.round(h / 24) + " يوم");
function renderLedger(rows) {
  const tb = $("ledgerTable");
  tb.innerHTML = "";
  if (!rows.length) { tb.innerHTML = '<tr><td colspan="5" class="empty">الوكيل لسه بيجمّع الأرقام</td></tr>'; return; }
  for (const r of rows) {
    const tr = document.createElement("tr");
    // under a day of stock: about to stop a machine or an animal
    if (r.hours != null && r.hours < 24) tr.className = "low";
    if (r.full) tr.className = "full";
    for (const v of [r.name, n0(r.have), r.use || "—", r.make || "—", r.full ? "⏸ مليان" : lasts(r.hours)]) {
      const td = document.createElement("td"); td.textContent = v; tr.appendChild(td);
    }
    tb.appendChild(tr);
  }
}
function renderCampaign(c) {
  const el = $("campaignInfo");
  el.hidden = !c;
  if (!c) return;
  const here = c.here || { crops: 0, plots: 0, next: [] };
  const others = (c.farms || []).filter((f) => f.crops != null || !f.seen).map((f) => `${f.name}: ${f.seen ? f.crops + " محصول" : "لسه هيزورها"}`);
  el.textContent = here.crops
    ? `🌾 فاضل هنا ${here.crops} محصول (${n0(here.plots)} زرعة` + (here.days >= 1 ? `، حوالي ${n0(here.days)} يوم بأراضي المزرعة دي لوحدها` : "") + "): " + here.next.map((x) => `${x.name} ${n0(x.qty)}/${n0(x.target)}`).join(" • ") + (others.length ? "\n" + others.join(" • ") : "")
    : "🌾 المزرعة دي كملت" + (others.length ? " — " + others.join(" • ") : "");
  el.style.whiteSpace = "pre-line";
}

// ---------- day numbers and the full log ----------
const n0 = (x) => Math.round(Number(x) || 0).toLocaleString("en-US");
async function renderTrack() {
  const { dayStats = {}, activityLog = [] } = await chrome.storage.local.get(["dayStats", "activityLog"]);
  const tb = $("dayTable");
  tb.innerHTML = "";
  const days = Object.keys(dayStats).sort().reverse();
  if (!days.length) tb.innerHTML = '<tr><td colspan="5" class="empty">لسه مفيش يوم كامل اتسجّل</td></tr>';
  for (const day of days) {
    const r = dayStats[day];
    const diff = r.coinsStart && r.coinsEnd ? r.coinsEnd - r.coinsStart : null;
    const tr = document.createElement("tr");
    for (const v of [day.slice(5), diff == null ? "—" : (diff >= 0 ? "+" : "−") + n0(Math.abs(diff)), n0((r.harvested || 0) + (r.trees || 0)),
      n0(r.planted), n0((r.collected || 0) + (r.mCollected || 0))]) {
      const td = document.createElement("td"); td.textContent = v; tr.appendChild(td);
    }
    tb.appendChild(tr);
  }
  const first = activityLog[0], last = activityLog[activityLog.length - 1];
  const when = (t) => new Date(t).toLocaleString("ar-EG", { day: "numeric", month: "numeric", hour: "numeric", minute: "2-digit" });
  $("logInfo").textContent = activityLog.length
    ? `${n0(activityLog.length)} قرار — من ${when(first.t)} لـ ${when(last.t)} (بيتحفظ آخر 1500)`
    : "السجل فاضي لسه — كل قرار الوكيل بياخده هيتسجّل هنا بالوقت والمزرعة";
}
$("logSave").onclick = async () => {
  const { activityLog = [] } = await chrome.storage.local.get("activityLog");
  if (!activityLog.length) return toast("السجل فاضي", true);
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
  const text = activityLog.map((x) => `${stamp(x.t)}\t${x.scene || ""}\t${x.text}`).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["\ufeff" + text], { type: "text/plain;charset=utf-8" }));
  a.download = `farm-bot-log-${stamp(Date.now()).slice(0, 10)}.txt`;
  a.click();
  toast("💾 اتحفظ في Downloads");
};
$("logClear").onclick = async () => {
  await chrome.storage.local.remove("activityLog");
  renderTrack();
  toast("🗑 السجل اتمسح");
};

// Claude access switch: on for 3 hours
function renderDev(settings) {
  if (!$("devBridge")) return; // not in the standalone build
  const until = Number(settings.devBridgeUntil) || 0, on = until > Date.now();
  $("devBridge").checked = on;
  $("devBridgeReadOnly").checked = settings.devBridgeReadOnly === true;
  $("devBridgeInfo").textContent = on
    ? `✅ شغال (${settings.devBridgeReadOnly === true ? "قراءة بس" : "تحكم كامل"}) — هيتقفل لوحده الساعة ${new Date(until).toLocaleTimeString("ar-EG", { hour: "numeric", minute: "2-digit" })}`
    : "مقفول. لما تفتحه بيتقفل لوحده بعد 3 ساعات.";
}
if ($("devBridge")) {
  $("devBridge").onchange = (e) => saveSettings({ devBridgeUntil: e.target.checked ? Date.now() + 3 * 3600000 : 0 });
  $("devBridgeReadOnly").onchange = (e) => saveSettings({ devBridgeReadOnly: e.target.checked });
  // "popup.html#reload", opened from this PC by tools/claude-bridge.js: loads the extension's new files while the
  // access is on with control (a web page can't open an extension page, so only the PC's own user gets here)
  if (location.hash === "#reload") chrome.storage.local.get("settings").then(({ settings = {} }) => {
    if (Number(settings.devBridgeUntil) > Date.now() && settings.devBridgeReadOnly !== true) chrome.runtime.reload();
    else document.title = "Farm Bot: وصول Claude مقفول";
  });
}

// ---------- selling / farms / watchdog settings ----------
const NUM_SETTINGS = { sellKeepMin: 30, sellMaxEach: 500, sellReserve: 0, sceneMinMin: 3, sceneMaxMin: 20, goalCoins: 100000000, stockTarget: 5000, sellCashFloor: 2000000, sellBarnTrigger: 10000000, stockMax: 10000, focusLowPct: 20, campaignTarget: 6000, planGrowPct: 10, planBankPct: 50, greenGoal: 0, askMin: 100 };
const BOOL_SETTINGS = { sellOn: true, sellSurplus: true, scenesOn: true, watchdog: true, dailyReloadOn: true, fOrders: true, fShipOrders: true, fFertilize: true, fDryer: true, fGiftCoins: true, fSocial: true, fCrafts: true, fEvents: true, fMachineSwitch: true, fAskNeighbors: true, focusAuto: true, focusPause: false, planOn: true, waterGreen: true };
for (const k in NUM_SETTINGS) $(k).onchange = (e) => saveSettings({ [k]: Math.max(0, Number(e.target.value) || 0) });
for (const k in BOOL_SETTINGS) $(k).onchange = (e) => saveSettings({ [k]: e.target.checked });

async function loadSellPlan() {
  const r = await send({ type: "farm", action: "sell-plan" });
  const ul = $("sellPlan");
  ul.innerHTML = "";
  if (!r) return;
  if (!r.plan.length) { ul.innerHTML = '<li class="empty">مفيش حاجة محتاجة تتباع دلوقتي</li>'; return; }
  for (const x of r.plan) {
    const li = document.createElement("li");
    li.innerHTML = '<span><span class="name"></span> <span class="count"></span></span><span class="badge ready"></span>';
    li.querySelector(".name").textContent = x.name;
    li.querySelector(".count").textContent = "×" + x.n;
    li.querySelector(".badge").textContent = "+" + Number(x.coins).toLocaleString() + " 🪙";
    ul.appendChild(li);
  }
}
$("sellNow").onclick = async () => { await runFarm("sell", "💰 بيبيع..."); loadSellPlan(); };

// ---------- mode: full agent / manual ----------
function renderMode(mode) {
  document.body.classList.toggle("agent-mode", mode === "agent");
  for (const b of $("modeSel").children) b.classList.toggle("on", b.dataset.v === mode);
}
for (const b of $("modeSel").children) {
  b.onclick = () => {
    renderMode(b.dataset.v);
    saveSettings(b.dataset.v === "agent" ? { mode: "agent", paused: false } : { mode: "manual" });
    toast(b.dataset.v === "agent" ? "🤖 الوكيل الكامل اشتغل — هيعمل كل حاجة لوحده" : "🛠 التحكم اليدوي");
  };
}

$("botOn").onchange = async (e) => {
  const { settings } = await getAll();
  saveSettings(isAgent(settings) ? { paused: !e.target.checked } : { botOn: e.target.checked });
  toast(e.target.checked ? "🤖 البوت اشتغل — هيفضل شغال طول ما اللعبة مفتوحة" : "⏸ البوت وقف");
};
// ---------- smart planting ----------
const MODE_HELP = {
  agent: "🤖 بيحسب كل حاجة لوحده: الأول اللي المكن والحيوانات محتاجاه، وبعده مخزون خاماتهم، والباقي حسب التركيز اللي مختاره فوق " +
    "(وبيحسب إن المحصول اللي هيجهز وهو مستريح هيستنى لحد ما يرجع). البذرة اللي تحت مش بتتستخدم.",
  smart: "🧠 بيزرع اللي المكن والحيوانات محتاجاه (مكنة ← خاماتها ← … ← البذرة)، والأرض الباقية بالبذرة اللي تحت.",
  manual: ""
};
function renderSeedMode(v) {
  for (const b of $("seedMode").children) b.classList.toggle("on", b.dataset.v === v);
  $("smartBox").hidden = v === "manual";
  $("modeHelp").textContent = MODE_HELP[v] || "";
  $("seedMeta").dataset.mode = v;
}
for (const b of $("seedMode").children) {
  b.onclick = () => { renderSeedMode(b.dataset.v); saveSettings({ seedMode: b.dataset.v }); if (b.dataset.v !== "manual") loadPlan(); };
}
async function loadPlan() {
  if (!isGameTab()) return;
  const r = await send({ type: "farm", action: "plan" });
  const ul = $("planList");
  ul.innerHTML = "";
  if (!r) return;
  if (!r.plan.length) {
    ul.innerHTML = `<li class="empty">${r.soils ? "المكن والحيوانات مش محتاجين حاجة دلوقتي — هيزرع البذرة اللي تحت" : "مفيش أرض فاضية"}</li>`;
    return;
  }
  for (const x of r.plan) {
    const li = document.createElement("li");
    li.innerHTML = '<span><span class="name"></span> <span class="count"></span></span><span class="badge ready"></span>';
    li.querySelector(".name").textContent = x.name;
    li.querySelector(".count").textContent = "×" + x.n;
    li.querySelector(".badge").textContent = "لـ " + x.for.slice(0, 2).join("، ");
    ul.appendChild(li);
  }
  if (r.left) ul.insertAdjacentHTML("beforeend", `<li class="empty">والباقي (${r.left}) بالبذرة اللي تحت</li>`);
}

// ---------- rest ----------
$("restOn").onchange = (e) => saveSettings({ restOn: e.target.checked });
$("restFrom").onchange = (e) => saveSettings({ restFrom: e.target.value });
$("restTo").onchange = (e) => saveSettings({ restTo: e.target.value });
$("dailyReload").onchange = (e) => saveSettings({ dailyReload: e.target.value || "08:00" });

function renderSpeed(v) {
  for (const b of $("botSpeed").children) b.classList.toggle("on", b.dataset.v === v);
}
for (const b of $("botSpeed").children) {
  b.onclick = (e) => { e.preventDefault(); renderSpeed(b.dataset.v); saveSettings({ botSpeed: b.dataset.v }); };
}
$("botInterval").onchange = (e) => saveSettings({ botInterval: Math.max(2, Number(e.target.value) || 5) });

chrome.storage.onChanged.addListener(async (ch, area) => {
  if (area === "local" && (ch.dayStats || ch.activityLog)) renderTrack();
  if (area !== "local" || !(ch.botStatus || ch.settings || ch.seedUsage)) return;
  const { settings, botStatus, seedUsage: usage } = await getAll();
  if (ch.settings) {
    $("botOn").checked = botEnabled(settings);
    renderMode(settings.mode || "agent");
    renderFocus(settings.focus);
    if ((settings.seedId || "") !== currentSeedId) { currentSeedId = settings.seedId || ""; renderSeedCard(); }
  }
  if (ch.seedUsage) { seedUsage = usage; if (!$("seedSheet").hidden) renderSeeds(); }
  if (ch.settings) renderDev(settings);
  renderBot(botStatus, botEnabled(settings));
});

// ---------- actions ----------

const ACTION_BUTTONS = ["farmAll", "farmHarvest", "farmPlant", "farmAnimals", "farmMachines"];

async function runFarm(action, label) {
  if (!isGameTab()) return toast("⚠ افتح صفحة اللعبة على فيسبوك الأول", true);
  ACTION_BUTTONS.forEach((id) => ($(id).disabled = true));
  if (label) toast(label);
  try {
    const r = await send({ type: "farm", action });
    if (!r) return;
    renderFarm(r);
    if (action === "status") return;
    const d = r.done, parts = [];
    if (d.harvested || d.trees) parts.push(`🌾 ${d.harvested} • 🍌 ${d.trees}`);
    if (d.collected || d.fed) parts.push(`🐄 جمع ${d.collected} • أكل ${d.fed}`);
    if (d.mCollected || d.mRefilled) parts.push(`⚙️ جمع ${d.mCollected} • تعبئة ${d.mRefilled}`);
    if (d.planted) parts.push(`🌱 ${d.planted}`);
    const w = r.warnings && r.warnings.length ? ` — ⚠ ${r.warnings[r.warnings.length - 1]}` : "";
    toast((parts.length ? "✅ " + parts.join(" | ") : "✅ مفيش حاجة جاهزة دلوقتي") + w);
  } finally {
    ACTION_BUTTONS.forEach((id) => ($(id).disabled = false));
  }
}

$("farmAll").onclick = () => runFarm("all", "⚡ شغال على المزرعة كلها...");
$("farmHarvest").onclick = () => runFarm("harvest", "🌾 بيحصد...");
$("farmPlant").onclick = () => runFarm("plant", "🌱 بيزرع...");
$("farmAnimals").onclick = () => runFarm("animals", "🐄 بيجمّع ويأكّل واحد واحد...");
$("farmMachines").onclick = () => runFarm("machines", "⚙️ بيجمّع ويعبّي واحدة واحدة...");
$("farmStatus").onclick = () => runFarm("status");
$("farmStop").onclick = () => { send({ type: "stop" }); toast("⏹ اتوقف"); };

async function saveFarmOpts() {
  const farm = {};
  for (const k of FARM_OPTS) farm[k] = $(k).checked;
  await saveSettings({ farm });
}
for (const k of FARM_OPTS) $(k).onchange = saveFarmOpts;
$("autoPlantOnPick").onchange = (e) => saveSettings({ autoPlantOnPick: e.target.checked });

// ---------- seeds ----------

const seedById = (id) => seeds.find((s) => String(s.id) === String(id));
const seedMeta = (s) => `⏱ ${s.hours} ساعة • 🪙 ${s.price} • مستوى ${s.level}`;

function renderSeedCard() {
  const s = seedById(currentSeedId);
  $("seedName").textContent = s ? s.name : currentSeedId ? `بذرة #${currentSeedId}` : "⭐ تلقائي";
  $("seedMeta").textContent = s ? seedMeta(s) : "أكتر بذرة موجودة في المزرعة";
}

function seedButton(s, tag) {
  const b = document.createElement("button");
  b.className = "seed-item" + (String(s.id) === String(currentSeedId) ? " current" : "");
  b.innerHTML = '<span class="seed-emoji">🌱</span><span class="seed-text"><b></b><small></small></span>';
  b.querySelector("b").textContent = s.name;
  b.querySelector("small").textContent = seedMeta(s);
  if (tag) {
    const t = document.createElement("span");
    t.className = "tag";
    t.textContent = tag;
    b.appendChild(t);
  }
  b.onclick = () => pickSeed(s.id);
  return b;
}

function renderSeeds() {
  const list = $("seedList");
  list.innerHTML = "";
  const q = $("seedSearch").value.trim();
  const onlyMine = $("seedLevelOnly").checked && playerLevel > 0;
  const visible = seeds.filter((s) => (!onlyMine || s.level <= playerLevel) && (!q || s.name.includes(q)));

  const auto = document.createElement("button");
  auto.className = "seed-item" + (!currentSeedId ? " current" : "");
  auto.innerHTML = '<span class="seed-emoji">⭐</span><span class="seed-text"><b>تلقائي</b><small>أكتر بذرة موجودة في المزرعة</small></span>';
  auto.onclick = () => pickSeed("");
  if (!q) list.appendChild(auto);

  const fav = visible.filter((s) => seedUsage[s.id] > 0).sort((a, b) => seedUsage[b.id] - seedUsage[a.id]).slice(0, 8);
  if (fav.length) {
    list.insertAdjacentHTML("beforeend", "<h4>⭐ بتزرعهم كتير</h4>");
    for (const s of fav) list.appendChild(seedButton(s, `${seedUsage[s.id]} مرة`));
  }
  list.insertAdjacentHTML("beforeend", `<h4>كل البذور (${visible.length})</h4>`);
  const favIds = new Set(fav.map((s) => s.id));
  for (const s of visible) if (!favIds.has(s.id)) list.appendChild(seedButton(s));
  if (!seeds.length) list.insertAdjacentHTML("beforeend", '<p class="muted">افتح اللعبة واستنى تحمّل عشان أقرأ البذور</p>');
}

async function pickSeed(id) {
  currentSeedId = String(id || "");
  $("seedSheet").hidden = true;
  const { settings, seedUsage: usage } = await getAll();
  if (id) {
    usage[id] = (usage[id] || 0) + 1;
    seedUsage = usage;
    await chrome.storage.local.set({ seedUsage: usage, settings: { ...settings, seedId: currentSeedId } });
  } else {
    await saveSettings({ seedId: "" });
  }
  renderSeedCard();
  const s = seedById(id);
  if ($("autoPlantOnPick").checked) runFarm("plant", `🌱 بيزرع ${s ? s.name : "تلقائي"} في كل الأرض الفاضية...`);
  else toast(`✔ البذرة: ${s ? s.name : "تلقائي"}`);
}

$("seedCard").onclick = () => {
  $("seedSheet").hidden = false;
  $("seedSearch").value = "";
  renderSeeds();
  $("seedSearch").focus();
};
$("seedBack").onclick = () => ($("seedSheet").hidden = true);
$("seedSearch").oninput = renderSeeds;
$("seedLevelOnly").onchange = renderSeeds;

async function loadSeeds() {
  const r = await send({ type: "farm", action: "seeds" });
  if (!r || !r.seeds.length) return;
  seeds = r.seeds;
  playerLevel = r.level;
  chrome.storage.local.set({ seedsCache: { seeds, level: playerLevel } });
  $("seedLevelOnly").closest("label").style.display = playerLevel ? "" : "none";
  renderSeedCard();
  if (!$("seedSheet").hidden) renderSeeds();
}

// ---------- advanced reports ----------

async function saveReport(type, file) {
  if (!isGameTab()) return toast("⚠ افتح صفحة اللعبة الأول", true);
  toast("⏳ بيجهّز التقرير...");
  const r = await send({ type });
  if (!r) return;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(r)], { type: "application/json" }));
  a.download = file;
  a.click();
  toast("💾 اتحفظ في Downloads");
}
$("apiScan").onclick = () => saveReport("api-scan", "family-farm-api.json");
$("deepScan").onclick = () => saveReport("deep-scan", "family-farm-deep.json");
$("netScan").onclick = () => saveReport("scan", "family-farm-network.json");
$("econScan").onclick = () => saveReport("econ-scan", "family-farm-econ.json");
$("capsScan").onclick = () => saveReport("caps-scan", "family-farm-caps.json");
$("worldScan").onclick = () => saveReport("world-scan", "family-farm-world.json");

// ---------- init ----------

(async () => {
  await tabReady;
  const { settings, botStatus, seedUsage: usage, seedsCache } = await getAll();
  seedUsage = usage;
  currentSeedId = settings.seedId || "";
  for (const k of FARM_OPTS) if (settings.farm && k in settings.farm) $(k).checked = settings.farm[k];
  $("autoPlantOnPick").checked = settings.autoPlantOnPick !== false;
  renderMode(settings.mode || "agent");
  $("botOn").checked = botEnabled(settings);
  if (settings.botInterval) $("botInterval").value = settings.botInterval;
  renderSpeed(settings.botSpeed || "turbo");
  renderSeedMode(settings.seedMode || "agent");
  for (const k in NUM_SETTINGS) $(k).value = settings[k] ?? NUM_SETTINGS[k];
  renderDev(settings);
  for (const k in BOOL_SETTINGS) $(k).checked = settings[k] ?? BOOL_SETTINGS[k];
  renderFocus(settings.focus);
  renderTrack();
  $("restOn").checked = settings.restOn !== false;
  if (settings.restFrom) $("restFrom").value = settings.restFrom;
  if (settings.restTo) $("restTo").value = settings.restTo;
  if (settings.dailyReload) $("dailyReload").value = settings.dailyReload;
  if (settings.lastTab) document.querySelector(`.tab[data-tab="${settings.lastTab}"]`)?.click();
  if (seedsCache) { seeds = seedsCache.seeds; playerLevel = seedsCache.level; }
  if (!playerLevel) $("seedLevelOnly").closest("label").style.display = "none";
  renderSeedCard();
  renderBot(botStatus, botEnabled(settings));
  if (!isGameTab()) return toast("افتح اللعبة على فيسبوك عشان البوت يشتغل");
  await runFarm("status");
  if ((settings.seedMode || "agent") !== "manual") loadPlan();
  loadSellPlan();
  await loadSeeds();
})();
