"use strict";
const VERSION = "9";
// Platserna i huset, per plan, med ikon. Sparas i kolumnen category.
const PLACES = {
  "Källarplan": { "Pannrum": "heat", "Bastu": "steam", "Dusch": "shower", "Toalett och tvätt": "machine", "Hobbyrum": "star", "Hall, källarplan": "hanger" },
  "Markplan": { "Entré": "door", "Hall, markplan": "hanger", "Kök": "pot", "Vardagsrum": "sofa" },
  "Övre plan": { "Hall, övre plan": "hanger", "Badrum": "tub", "Lilla sovrummet": "bed", "Stora sovrummet": "bed", "Vind": "attic" },
  "Utomhus": { "Framsida": "fence", "Baksida": "tree", "Tak": "roof" },
  "Allmänt": { "Hela huset": "house", "Ärenden": "paper" },
};
const ALL_PLACES = Object.assign({}, ...Object.values(PLACES));
const UNITS = { day: ["dag", "dagar"], week: ["vecka", "veckor"], month: ["månad", "månader"], year: ["år", "år"] };

const app = document.getElementById("app");
const toastEl = document.getElementById("toast");
const S = { user: null, members: [], tasks: [], entries: [], manuals: null, voice: null, urls: {}, view: "todo", list: false, skipped: {}, card: null, cardAt: 0, month: null, who: "", cat: "", loaded: false };
const trail = [];   // senaste händelserna, följer med feedback
const sheets = [];  // öppna dialoger, överst sist
let sb;

// ---------- Hjälpare ----------
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== "list") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...kids.flat().filter(k => k != null && k !== false));
  return el;
}
const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const today = () => iso(new Date());
const parse = s => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d, 12); };
const days = (a, b) => Math.round((parse(b) - parse(a)) / 864e5);
function shift(s, n, unit) {
  const d = parse(s);
  if (unit === "month") {
    const day = d.getDate();
    d.setDate(1); d.setMonth(d.getMonth() + n);
    d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
  } else d.setDate(d.getDate() + n * (unit === "week" ? 7 : 1));
  return iso(d);
}
function fmt(s) {
  const o = { day: "numeric", month: "short" };
  if (s.slice(0, 4) !== today().slice(0, 4)) o.year = "numeric";
  return parse(s).toLocaleDateString("sv-SE", o);
}
function dueText(t) {
  if (!t.due) return "";
  const n = days(today(), t.due);
  if (n === 0) return "idag";
  if (n === 1) return "imorgon";
  if (n < 0) return `${-n} ${n === -1 ? "dag" : "dagar"} sen`;
  if (n < 7) return parse(t.due).toLocaleDateString("sv-SE", { weekday: "long" });
  return fmt(t.due);
}
function repeatText(t) {
  if (!t.every) return "";
  const u = UNITS[t.unit];
  const txt = t.every === 1 ? (t.unit === "year" ? "varje år" : `varje ${u[0]}`) : `var ${t.every}:e ${u[0]}`;
  return t.anchor === "fixed" ? `${txt}, fast datum` : txt;
}
const nameOf = id => S.members.find(m => m.user_id === id)?.name || "Någon";
const me = () => nameOf(S.user.id);
const slug = s => (s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/, "") || "uppgift")
  + "-" + Math.random().toString(36).slice(2, 6).padEnd(4, "0");

function note(what, data) {
  trail.push({ at: new Date().toISOString(), what, ...(data || {}) });
  if (trail.length > 40) trail.shift();
}
addEventListener("error", e => note("fel", { error: String(e.message).slice(0, 300), where: `${e.filename}:${e.lineno}` }));
addEventListener("unhandledrejection", e => note("fel", { error: String(e.reason?.stack || e.reason).slice(0, 600) }));

let toastTimer;
function toast(text, label, fn) {
  clearTimeout(toastTimer);
  if (toastEl.matches(":popover-open")) toastEl.hidePopover();
  // En modal dialog gör allt utanför sig otryckbart, så toasten måste ligga i den översta.
  (sheets.at(-1)?.dlg || document.body).append(toastEl);
  toastEl.replaceChildren(h("span", {}, text), label ? h("button", { onclick: () => { hideToast(); fn(); } }, label) : "");
  toastEl.showPopover();
  toastTimer = setTimeout(hideToast, label ? 8000 : 4000);
}
function hideToast() { clearTimeout(toastTimer); if (toastEl.matches(":popover-open")) toastEl.hidePopover(); }

class Changed extends Error {}
function check({ data, error }) {
  if (!error) return data;
  if (error.message === "changed") throw new Changed();
  throw Object.assign(new Error(error.message), { code: error.code });
}
// Kör en ändring, visa fel begripligt och hämta sedan det nya läget.
async function act(name, info, fn, button) {
  note(name, info);
  if (button) button.disabled = true;
  try {
    const r = await fn();
    await load(true);
    return r === undefined ? true : r;
  } catch (e) {
    note("fel", { during: name, error: String(e.message).slice(0, 300), code: e.code });
    if (e instanceof Changed) { await load(true); toast("Uppgiften hade redan ändrats. Nu visas det senaste."); }
    else toast(navigator.onLine === false ? "Ingen uppkoppling. Inget sparades." : "Det gick inte att spara. Försök igen.");
    return false;
  } finally {
    if (button) button.disabled = false;
  }
}

// ---------- Data ----------
// Tabeller från en nyare version av databas.sql än den som körts: funktionen döljs i stället för att allt stannar.
const optional = r => r.error?.code === "PGRST205" ? null : check(r);
let loading;
async function load(force) {
  if (loading) { await loading; if (!force) return; }
  loading = (async () => {
    try {
      const [m, t, e, man, v] = await Promise.all([
        sb.from("members").select("user_id,name").order("name"),
        sb.from("tasks").select("id,title,category,assignee,notes,every,unit,anchor,due,start_on,done_on,rev").eq("deleted", false),
        sb.from("entries").select("id,task_id,kind,body,on_date,next_due,photo_path,user_id,created_at").eq("deleted", false)
          .order("on_date", { ascending: false }).order("created_at", { ascending: false }).limit(1000),
        sb.from("manuals").select("id,title,model,status,note,file_path,file_size,rev").eq("deleted", false),
        sb.from("voice").select("id,audio_path,seconds,user_id,created_at").order("created_at"),
      ]);
      [S.members, S.tasks, S.entries] = [check(m), check(t), check(e)];
      [S.manuals, S.voice] = [man, v].map(optional);
      // Kolumnen finns först när senaste databas.sql är körd.
      S.voiceFeedback ||= !(await sb.from("feedback").select("audio_path").limit(1)).error;
      S.loaded = true; S.failed = false;
    } catch (err) {
      note("fel", { during: "hämta", error: String(err.message).slice(0, 300) });
      S.failed = true;
    }
  })();
  await loading;
  loading = null;
  if (!S.user) return;
  // Rita bara om när något ändrats, annars stängs öppna menyer vid varje bakgrundshämtning.
  const sig = JSON.stringify([S.members, S.tasks, S.entries, S.manuals, S.voice, S.failed, today()]);
  if (sig === S.sig) return;
  S.sig = sig;
  render();
  for (const s of [...sheets]) s.refresh?.();
}
// Länkar till privata filer gäller en timme. De hämtas i förväg, eftersom iPhone blockerar fönster som öppnas efter en väntan.
async function sign(bucket, paths) {
  const old = paths.filter(p => !(S.urls[p]?.until > Date.now()));
  if (!old.length) return;
  for (const p of old) S.urls[p] = { until: Date.now() + 30000 };
  const { data } = await sb.storage.from(bucket).createSignedUrls(old, 3600);
  let got = false;
  for (const d of data || []) if (d.signedUrl) { S.urls[d.path] = { url: d.signedUrl, until: Date.now() + 50 * 60000 }; got = true; }
  if (got) render();
}
async function update(t, fields, table = "tasks") {
  const rows = check(await sb.from(table).update(fields).eq("id", t.id).eq("rev", t.rev).select("id"));
  if (!rows.length) throw new Changed();
}

// ---------- Åtgärder ----------
async function complete(t, on, text, button) {
  const id = await act("klart", { task: t.id, on }, async () =>
    check(await sb.rpc("complete_task", { p_id: t.id, p_rev: t.rev, p_on: on, p_note: text || "" })), button);
  if (!id) return false;
  const now = S.tasks.find(x => x.id === t.id);
  toast(now?.due && now.every ? `Klart. Nästa gång ${fmt(now.due)}` : "Klart.", "Ångra", () => undo(id));
  return true;
}
const undo = (id, button) => act("ångra", { entry: id }, async () => { check(await sb.rpc("undo_done", { p_entry: id })); }, button);
async function postpone(t, due, button, sheetToClose) {
  const before = t.due;
  if (!await act("skjut upp", { task: t.id, due }, () => update(t, { due }), button)) return;
  sheetToClose.close();
  toast(`Flyttad till ${fmt(due)}`, "Ångra", () => {
    const now = S.tasks.find(x => x.id === t.id);
    if (now) act("ångra uppskjutning", { task: t.id }, () => update(now, { due: before }));
  });
}
async function shrink(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  const k = Math.min(1, 1800 / Math.max(bmp.width, bmp.height));
  const c = h("canvas", { width: Math.round(bmp.width * k), height: Math.round(bmp.height * k) });
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  const blob = await new Promise(r => c.toBlob(r, "image/jpeg", .82));
  if (!blob) throw new Error("kunde inte läsa bilden");
  return blob;
}
async function upload(folder, file) {
  const path = `${folder}/${crypto.randomUUID()}.jpg`;
  check(await sb.storage.from("photos").upload(path, await shrink(file), { contentType: "image/jpeg" }));
  return path;
}
// Bilden är en länk till sig själv, så att den går att öppna och förstora.
function photo(path, alt) {
  const img = h("img", { alt, loading: "lazy" }), a = h("a", { className: "photo", target: "_blank", rel: "noopener" }, img);
  sb.storage.from("photos").createSignedUrl(path, 3600).then(({ data }) => {
    if (data) img.src = a.href = data.signedUrl; else img.alt = "Bilden kunde inte hämtas";
  });
  return a;
}

async function record() {
  const type = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"].find(t => MediaRecorder.isTypeSupported(t));
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const rec = new MediaRecorder(stream, { mimeType: type, audioBitsPerSecond: 48000 }), parts = [], start = Date.now();
  rec.ondataavailable = e => e.data.size && parts.push(e.data);
  const ended = new Promise(r => { rec.onstop = r; });
  rec.start(1000);
  const off = () => { if (rec.state !== "inactive") rec.stop(); stream.getTracks().forEach(t => t.stop()); };
  return { seconds: () => Math.round((Date.now() - start) / 1000), cancel: off,
    async finish() { const seconds = this.seconds(); off(); await ended; return { seconds, blob: new Blob(parts, { type: type.split(";")[0] }) }; } };
}

// ---------- Dialoger ----------
// Feedbackknappen finns i varje dialog, eftersom sidan bakom inte går att trycka på.
function sheet(name, info = {}) {
  const body = h("div", { className: "body" });
  const s = { name, info, body };
  s.dlg = h("dialog", { "aria-label": name },
    h("div", { className: "head" },
      h("button", { className: "btn", type: "button", onclick: () => s.close() }, "Stäng"),
      name !== "Feedback" && h("button", { className: "btn", type: "button", onclick: feedback }, "Feedback")),
    body);
  s.close = () => s.dlg.close();
  s.dlg.addEventListener("close", () => {
    s.onclose?.();
    sheets.splice(sheets.indexOf(s), 1);
    if (s.dlg.contains(toastEl)) {
      const open = toastEl.matches(":popover-open");
      (sheets.at(-1)?.dlg || document.body).append(toastEl);
      if (open) toastEl.showPopover();
    }
    s.dlg.remove();
  });
  document.body.append(s.dlg);
  sheets.push(s);
  note("öppnade", { sheet: name, ...info });
  s.dlg.showModal();
  return s;
}
const field = (label, input) => h("label", { className: "field" }, h("span", {}, label), input);
const options = (sel, list) => list.map(([v, l]) => h("option", { value: v, selected: v === sel }, l));

const TITLES = { todo: "Att göra", done: "Klart", manuals: "Manualer" };
function feedback() {
  const s0 = sheets.at(-1);
  const where = s0 ? s0.name : TITLES[S.view];
  const taskId = s0?.info.task;
  const task = S.tasks.find(t => t.id === taskId);
  const draft = localStorage.getItem("feedback-utkast") || "";
  // Allt fångas när knappen trycks, innan feedbackrutan ändrar läget.
  const context = {
    version: VERSION, where, view: S.view, list: S.list, card: S.view === "todo" && !S.list ? S.card : null, month: S.month, filter: { who: S.who, category: S.cat },
    sheets: sheets.map(s => ({ name: s.name, ...s.info })),
    task: task ? { ...task } : null,
    unsaved: s0?.values?.() || null,
    counts: { tasks: S.tasks.length, entries: S.entries.length }, loadFailed: !!S.failed,
    trail: trail.slice(),
    device: { ua: navigator.userAgent, width: innerWidth, height: innerHeight, dpr: devicePixelRatio, online: navigator.onLine,
      installed: matchMedia("(display-mode: standalone)").matches, dark: matchMedia("(prefers-color-scheme: dark)").matches,
      localTime: new Date().toString() },
  };
  const s = sheet("Feedback");
  const text = h("textarea", { required: true, maxLength: 5000, rows: 5, value: draft, placeholder: "Vad saknas, krånglar eller kunde vara bättre?",
    oninput: () => localStorage.setItem("feedback-utkast", text.value) });
  const file = h("input", { type: "file", accept: "image/*" });
  const send = h("button", { className: "btn main" }, "Skicka feedback");
  const submit = async (blob, seconds, button) => {
    const ok = await act("feedback", blob ? { seconds } : {}, async () => {
      const row = { body: text.value.trim(), context, user_id: S.user.id };
      if (file.files[0]) row.photo_path = await upload("feedback", file.files[0]);
      if (blob) row.audio_path = await uploadVoice(blob);
      check(await sb.from("feedback").insert(row));
    }, button);
    if (!ok) return false;
    localStorage.removeItem("feedback-utkast");
    s.close();
    toast("Tack, din feedback är sparad.");
    return true;
  };
  s.body.append(h("h2", {}, "Feedback på appen"),
    h("form", { className: "form", onsubmit: async e => {
      e.preventDefault();
      if (!text.value.trim()) return;
      submit(null, 0, send);
    } },
      field("Din feedback", text), field("Skärmbild (valfritt)", file),
      h("p", { className: "dim small" }, `Det här skickas med: var du är (${task ? task.title : where}), uppgiften som är öppen, dina senaste tryck, tekniska fel och vilken telefon du har.`),
      send));
  if (S.voiceFeedback && canRecord()) s.body.children[0].after(voiceBox(s, "Skicka inspelningen", submit));
  else text.focus();
}

function edit(t) {
  const s = sheet(t ? "Ändra uppgift" : "Ny uppgift", t ? { task: t.id } : {});
  const f = {
    title: h("input", { value: t?.title || "", required: true, maxLength: 200, autocomplete: "off" }),
    category: h("select", {}, placeOptions(t?.category || "Hela huset")),
    assignee: h("select", {}, options(t?.assignee || "", [["", "Vem som helst"], ...S.members.map(m => [m.name, m.name])])),
    repeat: h("select", { onchange: sync }, options(t?.every ? t.anchor : "", [["", "Nej, en gång"], ["done", "Ja, räknat från när det gjordes"], ["fixed", "Ja, på fasta datum"]])),
    every: h("input", { type: "number", inputMode: "numeric", min: 1, max: 120, step: 1, value: t?.every || 1 }),
    unit: h("select", {}, options(t?.unit || "month", [["day", "dagar"], ["week", "veckor"], ["month", "månader"], ["year", "år"]])),
    due: h("input", { type: "date", value: t?.due || "" }),
    notes: h("textarea", { value: t?.notes || "", maxLength: 5000 }),
  };
  s.values = () => Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value]));
  const interval = h("div", { className: "two" }, field("Var", f.every), field("Enhet", f.unit));
  const dueLabel = field("", f.due);
  function sync() {
    const r = !!f.repeat.value;
    interval.hidden = !r;
    f.due.required = r;
    f.every.required = r; f.every.disabled = !r;
    dueLabel.firstChild.textContent = r ? "Nästa gång" : "Datum (valfritt)";
  }
  sync();
  const save = h("button", { className: "btn main" }, t ? "Spara" : "Lägg till");
  s.body.append(h("h2", {}, t ? "Ändra uppgift" : "Ny uppgift"),
    h("form", { className: "form", onsubmit: async e => {
      e.preventDefault();
      if (!f.title.value.trim()) { f.title.focus(); return; }
      const rep = f.repeat.value;
      const row = { title: f.title.value.trim(), category: f.category.value, assignee: f.assignee.value || null, notes: f.notes.value.trim(),
        every: rep ? Number(f.every.value) : null, unit: rep ? f.unit.value : null, anchor: rep || "done", due: f.due.value || null };
      if (rep) row.done_on = null;
      // Fast datum flyttas bara om schemat eller datumet verkligen ändrats här.
      const same = t && t.every === row.every && t.unit === row.unit && t.anchor === row.anchor && t.due === row.due;
      row.start_on = rep === "fixed" ? (same ? t.start_on : row.due) : null;
      const ok = await act(t ? "ändra" : "ny uppgift", t ? { task: t.id } : {}, async () => {
        if (t) return update(t, row);
        delete row.done_on;
        check(await sb.from("tasks").insert({ id: slug(row.title), ...row }));
      }, save);
      if (ok) { s.close(); toast(t ? "Ändringen är sparad." : "Uppgiften är tillagd."); }
    } },
      field("Vad ska göras?", f.title),
      h("div", { className: "two" }, field("Plats", f.category), field("Ansvarig", f.assignee)),
      field("Upprepas?", f.repeat), interval, dueLabel, field("Beskrivning", f.notes), save),
    t && h("button", { className: "btn danger", type: "button", onclick: async e => {
      if (!confirm(`Ta bort ”${t.title}”?`)) return;
      if (!await act("ta bort", { task: t.id }, () => update(t, { deleted: true }), e.target)) return;
      s.close();
      toast("Uppgiften är borttagen.", "Ångra", () => act("ångra borttagning", { task: t.id }, async () => {
        check(await sb.from("tasks").update({ deleted: false }).eq("id", t.id));
      }));
    } }, "Ta bort uppgiften"));
  if (!t && S.voice && canRecord()) s.body.children[0].after(voiceBox(s, "Spara inspelningen", async (blob, seconds, button) => {
    const ok = await act("röstmeddelande", { seconds, bytes: blob.size, type: blob.type }, async () => {
      check(await sb.from("voice").insert({ audio_path: await uploadVoice(blob), seconds, user_id: S.user.id }));
    }, button);
    if (ok) { s.close(); toast("Sparat. Blir en uppgift vid nästa synk."); }
    return ok;
  }));
  else if (!t) f.title.focus();
}
const canRecord = () => window.MediaRecorder && navigator.mediaDevices;
async function uploadVoice(blob) {
  const path = `${crypto.randomUUID()}.${blob.type === "audio/mp4" ? "m4a" : "webm"}`;
  check(await sb.storage.from("voice").upload(path, blob, { contentType: blob.type }));
  return path;
}
// send(blob, sekunder, knapp) sparar inspelningen och svarar false om det misslyckades.
function voiceBox(s, label, send) {
  const box = h("div", { className: "form" });
  let rec, timer;
  const stop = () => { clearInterval(timer); rec?.cancel(); rec = null; };
  s.onclose = stop;
  const idle = () => box.replaceChildren(h("button", { className: "btn", type: "button", onclick: start }, "Tala in i stället"));
  async function start(e) {
    e.target.disabled = true;
    note("spelar in");
    try { rec = await record(); } catch (err) {
      note("fel", { during: "mikrofon", error: String(err).slice(0, 200) });
      idle(); toast("Mikrofonen gick inte att använda. Tillåt den i webbläsaren."); return;
    }
    if (!s.dlg.open) { stop(); return; }
    const clock = h("p", { role: "timer" }, "Spelar in 0:00");
    const save = h("button", { className: "btn main grow", type: "button", onclick: finish }, label);
    timer = setInterval(() => {
      const n = rec.seconds();
      clock.textContent = `Spelar in ${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
      if (n >= 180) finish();
    }, 500);
    async function finish() {
      if (save.disabled) return;
      save.disabled = true; clearInterval(timer);
      const { blob, seconds } = await rec.finish();
      clock.textContent = "Sparar …";
      const retry = async () => {
        if (!await send(blob, seconds, save)) { clock.textContent = "Inspelningen är inte sparad än."; save.onclick = null; save.replaceWith(h("button", { className: "btn main grow", type: "button", onclick: retry }, "Försök spara igen")); }
      };
      await retry();
    }
    box.replaceChildren(clock, h("div", { className: "wrap" }, save, h("button", { className: "btn", type: "button", onclick: () => { stop(); idle(); } }, "Avbryt")));
  }
  idle();
  return box;
}

const STATUS = { saknas: "Saknas", utdaterad: "Utdaterad", finns: "Finns" };
function editManual(m) {
  const s = sheet(m ? "Ändra manual" : "Ny manual", m ? { manual: m.id } : {});
  const f = {
    title: h("input", { value: m?.title || "", required: true, maxLength: 200, autocomplete: "off" }),
    model: h("input", { value: m?.model || "", maxLength: 200, autocomplete: "off" }),
    status: h("select", {}, options(m?.status || "saknas", Object.entries(STATUS))),
    note: h("textarea", { value: m?.note || "", maxLength: 5000 }),
  };
  s.values = () => Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value]));
  const file = h("input", { type: "file", accept: "application/pdf,.pdf", onchange: () => { if (file.files[0]) f.status.value = "finns"; } });
  const save = h("button", { className: "btn main" }, m ? "Spara" : "Lägg till");
  s.body.append(h("h2", {}, m ? m.title : "Ny manual"),
    h("form", { className: "form", onsubmit: async e => {
      e.preventDefault();
      if (!f.title.value.trim()) { f.title.focus(); return; }
      const pdf = file.files[0];
      if (pdf && pdf.size > 50 * 1048576) { toast("Filen är större än 50 MB och går inte att ladda upp."); return; }
      const row = { title: f.title.value.trim(), model: f.model.value.trim(), status: f.status.value, note: f.note.value.trim() };
      if (row.status === "finns" && !pdf && !m?.file_path) { toast("Välj en PDF, eller sätt status till Saknas."); return; }
      const label = save.textContent;
      save.textContent = pdf ? "Laddar upp …" : "Sparar …";
      const ok = await act(m ? "ändra manual" : "ny manual", { manual: m?.id, bytes: pdf?.size }, async () => {
        if (pdf) {
          row.file_path = `app/${crypto.randomUUID()}.pdf`; row.file_size = pdf.size;
          check(await sb.storage.from("manuals").upload(row.file_path, pdf, { contentType: "application/pdf" }));
        }
        if (m) return update(m, row, "manuals");
        check(await sb.from("manuals").insert({ id: slug(row.title), ...row }));
      }, save);
      save.textContent = label;
      if (ok) { s.close(); toast("Manualen är sparad."); }
    } },
      field("Produkt", f.title), field("Modell", f.model), field("Status", f.status),
      field(m?.file_path ? "Byt PDF" : "Lägg till PDF", file), field("Anteckning", f.note), save),
    m && h("button", { className: "btn danger", type: "button", onclick: async e => {
      if (!confirm(`Ta bort ”${m.title}” från listan?`)) return;
      if (!await act("ta bort manual", { manual: m.id }, () => update(m, { deleted: true }, "manuals"), e.target)) return;
      s.close();
      toast("Manualen är borttagen.", "Ångra", () => act("ångra borttagning", { manual: m.id }, async () => {
        check(await sb.from("manuals").update({ deleted: false }).eq("id", m.id));
      }));
    } }, "Ta bort från listan"));
}

function snoozeOptions(t) {
  const now = today(), from = t.due && t.due > now ? t.due : now;
  const saturday = shift(now, (6 - parse(now).getDay() + 7) % 7 || 7, "day");
  const list = [["Imorgon", shift(now, 1, "day")], ["Till helgen", saturday], ["1 vecka", shift(from, 1, "week")], ["2 veckor", shift(from, 2, "week")], ["1 månad", shift(from, 1, "month")]];
  // Visa bara det som verkligen flyttar fram uppgiften, och inget datum två gånger.
  return list.filter(([label, d]) => d > from && !(label === "Till helgen" && list.some(x => x[0] !== label && x[1] === d)));
}
function snooze(id) {
  const t = S.tasks.find(x => x.id === id);
  if (!t) return;
  const s = sheet("Skjut upp", { task: id });
  const pick = h("input", { type: "date", min: shift(today(), 1, "day"), "aria-label": "Välj datum" });
  const move = (due, button) => {
    const cur = S.tasks.find(x => x.id === id);
    if (cur) postpone(cur, due, button, s); else s.close();
  };
  s.body.append(h("div", {}, h("h2", {}, "Skjut upp"), h("p", { className: "dim" }, t.title)),
    h("div", { className: "choices" }, snoozeOptions(t).map(([label, due]) =>
      h("button", { className: "btn", onclick: e => move(due, e.currentTarget) }, h("span", {}, label),
        h("span", { className: "dim small" }, parse(due).toLocaleDateString("sv-SE", { weekday: "short", day: "numeric", month: "short" }))))),
    h("div", { className: "two" }, pick,
      h("button", { className: "btn", onclick: e => pick.value ? move(pick.value, e.currentTarget) : pick.focus() }, "Flytta till datum")));
}
const ICONS = {
  clock: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 7.5V12l3 2",
  list: "M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01",
  check: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M8 12.3l2.8 2.8L16 9.5",
  plus: "M12 5v14M5 12h14",
  book: "M12 6.5C10 5 7 4.5 4 5v13c3-.5 6 0 8 1.5 2-1.5 5-2 8-1.5V5c-3-.5-6 0-8 1.5zM12 6.5v13",
  chat: "M4 5h16v11H10l-4 4v-4H4z",
  machine: "M5 3h14v18H5zM5 7.5h14M8 5.3h.01M12 10.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7",
  house: "M3 11.5 12 4l9 7.5M6 9.5V20h12V9.5M10 20v-5h4v5",
  tub: "M3 12h18v2.5a4.5 4.5 0 0 1-4.5 4.5h-9A4.5 4.5 0 0 1 3 14.5zM6 12V6a2.5 2.5 0 0 1 5 0M7 19v2M17 19v2",
  heat: "M14 14.2V5a2 2 0 1 0-4 0v9.2a4 4 0 1 0 4 0M12 9v8",
  steam: "M7 4c-2 3 2 5 0 8M12 4c-2 3 2 5 0 8M17 4c-2 3 2 5 0 8M4 16h16M4 20h16",
  shower: "M5 21V7a4 4 0 0 1 8 0M9 9.5h8M9 7h8v2.5H9zM10 13v1.5M13 13v1.5M16 13v1.5M10 17.5V19M13 17.5V19M16 17.5V19",
  star: "M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1.1 5.9-5.3-2.9-5.3 2.9 1.1-5.9-4.3-4.1 5.9-.8z",
  hanger: "M10 6.5a2 2 0 1 1 2.6 1.9c-.4.1-.6.4-.6.8V10l9 6.5c.6.5.3 1.5-.5 1.5h-17c-.8 0-1.1-1-.5-1.5L12 10",
  door: "M6 21V3h12v18M3.5 21h17M14.5 12h.01",
  pot: "M5 10h14v7a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3zM2.5 10h19M9 6.5V4M12 6.5V4M15 6.5V4",
  sofa: "M5 11V8a3 3 0 0 1 3-3h8a3 3 0 0 1 3 3v3M3 13a2 2 0 0 1 4 0v2h10v-2a2 2 0 0 1 4 0v5H3zM6 18v2M18 18v2",
  bed: "M3 20v-7h18v7M3 17h18M5 13V6h14v7M8 13v-2.5h8V13",
  attic: "M2.5 14 12 5l9.5 9M8 19v-6h8v6zM12 13v6",
  fence: "M4 21V8l2-2.5L8 8v13zM10 21V8l2-2.5L14 8v13zM16 21V8l2-2.5L20 8v13zM2.5 12H4M8 12h2M14 12h2M20 12h1.5M2.5 17H4M8 17h2M14 17h2M20 17h1.5",
  tree: "M12 21V10M12 15a6 6 0 1 0 0-12 6 6 0 0 0 0 12M12 13l3-2.5",
  roof: "M2.5 13 12 5l9.5 8M6 17l6-5 6 5M16.5 8.5V5H19v5.5",
  paper: "M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6",
  tool: "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94z",
};
function icon(name) {
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg"), path = document.createElementNS(ns, "path");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true"); svg.setAttribute("class", "icon");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}
const catIcon = c => icon(ALL_PLACES[c] || "tool");

function detail(id) {
  const s = sheet("Uppgift", { task: id });
  const top = h("div", { className: "form" }), guide = h("div", { className: "form guide" }), log = h("ul", { className: "log" });
  const on = h("input", { type: "date", value: today(), max: today() });
  const text = h("textarea", { rows: 2, maxLength: 5000 });
  s.values = () => ({ date: on.value, text: text.value });
  const cur = () => S.tasks.find(t => t.id === id);
  const done = h("button", { className: "btn main grow", onclick: async () => {
    if (await complete(cur(), on.value || today(), text.value.trim(), done)) text.value = "";
  } }, "Markera som klar");
  const addNote = h("button", { className: "btn grow", onclick: async () => {
    if (!text.value.trim()) { text.focus(); return; }
    const ok = await act("anteckning", { task: id }, async () => {
      check(await sb.from("entries").insert({ task_id: id, kind: "note", body: text.value.trim(), on_date: on.value || today(), user_id: S.user.id }));
    }, addNote);
    if (ok) { text.value = ""; toast("Anteckningen är sparad."); }
  } }, "Spara bara anteckningen");
  const file = h("input", { type: "file", accept: "image/*", hidden: true, onchange: async () => {
    const chosen = file.files[0];
    if (!chosen) return;
    addPhoto.textContent = "Laddar upp …";
    const ok = await act("foto", { task: id, bytes: chosen.size, type: chosen.type }, async () => {
      const photo_path = await upload("tasks", chosen);
      check(await sb.from("entries").insert({ task_id: id, kind: "photo", body: text.value.trim(), on_date: on.value || today(), photo_path, user_id: S.user.id }));
    }, addPhoto);
    addPhoto.textContent = "Lägg till foto";
    file.value = "";
    if (ok) { text.value = ""; toast("Fotot är sparat."); }
  } });
  const addPhoto = h("button", { className: "btn grow", onclick: () => file.click() }, "Lägg till foto");
  const report = h("div", { className: "form" }, field("Anteckning (valfri)", text), field("Datum", on),
    h("div", { className: "wrap" }, done), h("div", { className: "wrap" }, addNote, addPhoto), file);
  let shown = "";
  s.refresh = () => {
    const t = cur();
    if (!t) { s.close(); return; }
    done.hidden = !!t.done_on;
    const bits = [t.category, t.assignee || "Vem som helst", repeatText(t)].filter(Boolean).join(" · ");
    top.replaceChildren(h("h2", {}, t.title), h("p", { className: "dim" }, bits),
      t.done_on ? h("p", {}, `Klar ${fmt(t.done_on)}`) : t.due ? h("p", { className: t.due < today() ? "err" : "" }, `Ska göras ${fmt(t.due)}${dueText(t) === fmt(t.due) ? "" : ` (${dueText(t)})`}`) : "",
      t.notes ? h("p", { className: "notes" }, t.notes) : "",
      h("div", { className: "wrap" }, !t.done_on && h("button", { className: "btn", onclick: () => snooze(id) }, "Skjut upp"),
        h("button", { className: "btn", onclick: () => edit(cur()) }, "Ändra"),
        t.done_on && h("button", { className: "btn", onclick: e => {
          const last = S.entries.find(x => x.task_id === id && x.kind === "done");
          last ? undo(last.id, e.target) : act("öppna igen", { task: id }, () => update(cur(), { done_on: null }), e.target);
        } }, "Öppna igen")));
    const mine = S.entries.filter(e => e.task_id === id);
    const key = mine.map(e => e.id).join();
    if (key === shown && log.childElementCount) return;  // laddar inte om bilder i onödan
    shown = key;
    // Foton med en text som börjar "Ur manualen" är instruktioner och ligger överst i stället för i historiken.
    const isGuide = e => e.kind === "photo" && /^ur manualen/i.test(e.body);
    guide.replaceChildren(...mine.filter(isGuide).map(e => {
      const pic = photo(e.photo_path, e.body), img = pic.firstChild;
      const more = h("button", { className: "btn", type: "button", hidden: true, onclick: () => { more.textContent = pic.classList.toggle("cut") ? "Visa hela" : "Visa mindre"; } }, "Visa hela");
      // Långa utdrag visas som en förhandsvisning, annars hamnar "Markera som klar" långt ner.
      img.addEventListener("load", () => { if (img.offsetHeight > 320) { pic.classList.add("cut"); more.hidden = false; } }, { once: true });
      return h("figure", {}, h("figcaption", { className: "dim small" }, e.body), pic, more);
    }));
    const past = mine.filter(e => !isGuide(e));
    log.replaceChildren(...(past.length ? past.map(e => h("li", {},
      h("span", { className: "dim small" }, `${{ done: "Klart", note: "Anteckning", photo: "Foto" }[e.kind]} · ${fmt(e.on_date)} · ${nameOf(e.user_id)}`),
      e.body && h("p", { className: "notes" }, e.body),
      e.photo_path && photo(e.photo_path, e.body || `Foto till ${t.title}`),
      h("button", { className: "link", onclick: ev => e.kind === "done" ? undo(e.id, ev.target)
        : confirm(e.kind === "photo" ? "Ta bort fotot?" : "Ta bort anteckningen?") && act("ta bort post", { entry: e.id }, async () => {
            check(await sb.from("entries").update({ deleted: true }).eq("id", e.id));
          }, ev.target) }, e.kind === "done" ? "Ångra" : "Ta bort"))) : [h("li", { className: "dim" }, "Inget än.")]));
  };
  s.body.append(top, guide, report, h("h3", {}, "Historik"), log);
  s.refresh();
}

// ---------- Listor ----------
const PLAN = "plan:";
// Alla platser under sitt plan. Okända platser hamnar sist, så att inget går att tappa bort.
function placeOptions(sel, whole) {
  const extra = [...new Set([...S.tasks.map(t => t.category), sel])].filter(c => c && !c.startsWith(PLAN) && !(c in ALL_PLACES));
  return [...Object.entries(PLACES).map(([plan, l]) => [plan, Object.keys(l)]), ["Annat", extra]].filter(([, l]) => l.length)
    .map(([plan, l]) => h("optgroup", { label: plan }, options(sel, [...(whole && PLACES[plan] ? [[PLAN + plan, plan === "Allmänt" ? "Allt allmänt" : plan === "Utomhus" ? "Allt utomhus" : `Hela ${plan.toLowerCase()}`]] : []), ...l.map(c => [c, c])])));
}
const inPlace = t => !S.cat || t.category === S.cat || (S.cat.startsWith(PLAN) && t.category in PLACES[S.cat.slice(PLAN.length)]);
const visible = t => (!S.who || !t.assignee || t.assignee === S.who) && inPlace(t);

function taskRow(t) {
  const late = t.due && t.due < today();
  const meta = [t.assignee, t.category, repeatText(t)].filter(Boolean).join(" · ");
  return h("li", {},
    h("button", { className: "tick", "aria-label": `Markera ”${t.title}” som klar`, onclick: e => complete(t, today(), "", e.currentTarget) }),
    h("button", { className: "row", onclick: () => detail(t.id) }, h("strong", {}, t.title),
      h("span", { className: "dim small" }, catIcon(t.category), t.due && h("span", { className: late ? "late" : "" }, dueText(t)), t.due && " · ", meta)),
    h("button", { className: "later", "aria-label": `Skjut upp ”${t.title}”`, onclick: () => snooze(t.id) }, icon("clock")));
}
function group(title, list, cls = "") {
  return list.length ? h("section", { className: `group ${cls}` }, h("h2", {}, title, h("span", {}, String(list.length))), h("ul", { className: "list" }, list.map(taskRow))) : "";
}
// Hopfälld grupp för sådant som inte ska göras än. Telefonen minns om den är öppen.
function folded(title, key, list) {
  if (!list.length) return "";
  const d = h("details", { className: "group", open: localStorage.getItem(key) === "1" },
    h("summary", {}, h("h2", {}, title, h("span", {}, String(list.length)))), h("ul", { className: "list" }, list.map(taskRow)));
  d.addEventListener("toggle", () => localStorage.setItem(key, d.open ? "1" : "0"));
  return d;
}
function openTasks() {
  return S.tasks.filter(t => !t.done_on && visible(t))
    .sort((a, b) => (a.due || "9").localeCompare(b.due || "9") || a.title.localeCompare(b.title, "sv"));
}
const sunday = () => shift(today(), (7 - parse(today()).getDay()) % 7, "day");
function toggleList() { S.list = !S.list; note(S.list ? "hela listan" : "en i taget"); render(); scrollTo(0, 0); }
// En sak i taget: försenat först, sedan denna vecka, sist det utan datum. Överhoppade hamnar längst bak.
function card() {
  const open = openTasks(), end = sunday();
  const now = open.filter(t => !t.due || t.due <= end).sort((a, b) => (S.skipped[a.id] || 0) - (S.skipped[b.id] || 0));
  const all = h("button", { className: "btn all", onclick: toggleList }, icon("list"), "Visa hela listan");
  const t = now[0];
  if (t?.id !== S.card) { S.card = t?.id || null; S.cardAt = Date.now(); }
  if (!t) {
    const next = open[0];
    return [h("section", { className: "card calm" }, icon("check"), h("h2", {}, S.who || S.cat ? "Inget att göra nu med det här filtret" : "Klart för nu"),
      next && h("p", { className: "dim" }, `Nästa: ${next.title}, ${dueText(next)}.`)), open.length > 0 && all];
  }
  const late = t.due && t.due < today();
  const ready = () => Date.now() - S.cardAt > 500;  // ett dubbeltryck ska inte träffa nästa kort
  const skip = () => {
    if (!ready()) return;
    note("inte nu", { task: t.id });
    S.skipped[t.id] = Math.max(0, ...Object.values(S.skipped)) + 1;
    render();
    app.querySelector(".card .skip")?.focus({ preventScroll: true });
  };
  return [h("p", { className: "dim count" }, now.length === 1 ? "1 sak att göra nu" : `${now.length} saker att göra nu`),
    h("section", { className: "card", "aria-label": "Gör nu" },
      h("div", { className: "cardtop" }, h("span", { className: "badge" }, catIcon(t.category)),
        h("span", { className: "dim small" }, t.category, t.due && h("span", { className: `when ${late ? "late" : ""}` }, dueText(t))),
        h("button", { className: "later", "aria-label": `Skjut upp ”${t.title}”`, onclick: () => snooze(t.id) }, icon("clock"))),
      h("button", { className: "cardmain", onclick: () => detail(t.id) }, h("strong", {}, t.title),
        t.notes && h("span", { className: "dim about" }, t.notes),
        (t.assignee || t.every) && h("span", { className: "dim small" }, [t.assignee, repeatText(t)].filter(Boolean).join(" · "))),
      h("div", { className: "two" },
        h("button", { className: "btn main", onclick: e => ready() && complete(t, today(), "", e.currentTarget) }, "Klar"),
        h("button", { className: "btn skip", disabled: now.length === 1, onclick: skip }, "Inte nu"))),
    all];
}
function todo() {
  const open = openTasks();
  if (!open.length) return [h("p", { className: "empty" }, S.tasks.length && (S.who || S.cat) ? "Inget att göra med det här filtret." : "Inget att göra. Lägg till något med knappen Ny.")];
  const now = today(), end = sunday();
  const pick = f => open.filter(f);
  return [
    group("Försenat", pick(t => t.due && t.due < now), "late"),
    group("Att göra nu", pick(t => !t.due || (t.due >= now && t.due <= end))),
    folded("Framskjutet", "visa-framskjutet", pick(t => !t.every && t.due > end)),
    folded("Återkommande", "visa-aterkommande", pick(t => t.every && t.due > end)),
  ];
}
function manuals() {
  const list = [...S.manuals].sort((a, b) => a.title.localeCompare(b.title, "sv"));
  if (!list.length) return [h("p", { className: "empty" }, "Inga manualer än. Lägg till en med knappen Ny.")];
  sign("manuals", list.map(m => m.file_path).filter(Boolean));
  const mb = n => n ? `${Math.max(.1, n / 1048576).toLocaleString("sv-SE", { maximumFractionDigits: n > 1e7 ? 0 : 1 })} MB` : "";
  const row = m => {
    const text = [h("strong", {}, m.title), h("span", { className: "dim small" }, [m.model, m.note, m.file_path && mb(m.file_size)].filter(Boolean).join(" · "))];
    const url = m.file_path && S.urls[m.file_path]?.url;
    return h("li", {},
      url ? h("a", { className: "row full", href: url, target: "_blank", rel: "noopener", onclick: () => note("öppnade manual", { manual: m.id }) }, text)
        : h("button", { className: "row full", onclick: () => editManual(m) }, text),
      h("button", { className: "side", "aria-label": `Ändra ”${m.title}”`, onclick: () => editManual(m) }, m.file_path ? "Ändra" : "Lägg till"));
  };
  const section = (title, st, cls = "") => {
    const l = list.filter(m => m.status === st);
    return l.length ? h("section", { className: `group ${cls}` }, h("h2", {}, title, h("span", {}, String(l.length))), h("ul", { className: "list" }, l.map(row))) : "";
  };
  return [section("Saknas", "saknas", "late"), section("Utdaterade", "utdaterad"), section("Finns", "finns")];
}
function voices() {
  if (!S.voice?.length) return "";
  sign("voice", S.voice.map(v => v.audio_path));
  return h("section", { className: "group" }, h("h2", {}, "Röstmeddelanden", h("span", {}, "tolkas vid nästa synk")), h("ul", { className: "list" }, S.voice.map(v => h("li", { className: "voice" },
    h("span", { className: "dim small" }, `${nameOf(v.user_id)} · ${new Date(v.created_at).toLocaleString("sv-SE", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}`),
    S.urls[v.audio_path]?.url && h("audio", { controls: true, preload: "metadata", src: S.urls[v.audio_path].url }),
    h("button", { className: "side", onclick: e => confirm("Ta bort röstmeddelandet?") && act("ta bort röstmeddelande", { voice: v.id }, async () => {
      check(await sb.storage.from("voice").remove([v.audio_path]));
      check(await sb.from("voice").delete().eq("id", v.id));
    }, e.currentTarget) }, "Ta bort")))));
}
const monthOf = s => s.slice(0, 7);
function monthName(m, long) {
  const l = parse(m + "-01").toLocaleDateString("sv-SE", long ? { month: "long", year: "numeric" } : { month: "short" }).replace(".", "");
  return long ? l[0].toUpperCase() + l.slice(1) : l.slice(0, 3);
}
// Kommande datum för en uppgift, till och med end. Första gången gäller datumet den har nu, sedan intervallet.
function planned(t, end) {
  if (!t.due) return [];
  const first = t.due < today() ? today() : t.due, dates = first <= end ? [first] : [];
  if (!t.every) return dates;
  const base = t.anchor === "fixed" ? t.start_on || t.due : first;
  const [n, unit] = t.unit === "year" ? [t.every * 12, "month"] : [t.every, t.unit];
  for (let k = 1; k < 2000; k++) {
    const d = shift(base, n * k, unit);
    if (d > end) break;
    if (d > first) dates.push(d);
  }
  return dates;
}
const doneRow = ([e, t]) => h("li", {}, h("button", { className: "row full", onclick: () => detail(t.id) }, h("strong", {}, t.title),
  h("span", { className: "dim small" }, catIcon(t.category), [fmt(e.on_date), nameOf(e.user_id), e.body].filter(Boolean).join(" · "))));
const section = (title, rows) => h("section", { className: "group" }, h("h2", {}, title, h("span", {}, String(rows.length))), h("ul", { className: "list" }, rows));

function history() {
  const rows = S.entries.map(e => [e, S.tasks.find(t => t.id === e.task_id)]).filter(([e, t]) => e.kind === "done" && t
    && inPlace(t) && (!S.who || nameOf(e.user_id) === S.who));
  const cur = monthOf(today()), add = (m, n) => monthOf(shift(m + "-01", n, "month"));
  const last = add(cur, 12), end = shift(add(last, 1) + "-01", -1, "day");
  const oldest = rows.length ? monthOf(rows.at(-1)[0].on_date) : cur, limit = add(cur, -12);
  const months = [];
  for (let m = oldest < limit ? limit : oldest > cur ? cur : oldest; m <= last; m = add(m, 1)) months.push({ m, done: [], plan: [] });
  const at = m => months.find(x => x.m === m);
  for (const r of rows) at(monthOf(r[0].on_date))?.done.push(r);
  for (const t of S.tasks) if (!t.done_on && visible(t)) for (const d of planned(t, end)) at(monthOf(d)).plan.push([d, t]);
  const size = x => x.done.length + x.plan.length, max = Math.max(1, ...months.map(size));
  if (S.month && !at(S.month)) S.month = null;

  const bar = (n, cls) => n > 0 && h("i", { className: cls, style: `height:${Math.max(4, Math.round(n / max * 96))}px` });
  const chart = h("div", { className: "year" }, months.map(x => h("button", { className: x.m === cur ? "now" : "", "aria-pressed": String(S.month === x.m),
    "aria-label": `${monthName(x.m, true)}: ${x.done.length} gjorda, ${x.plan.length} planerade`,
    onclick: () => { S.month = S.month === x.m ? null : x.m; note("månad", { month: S.month }); render(); app.querySelector(`[data-m="${x.m}"]`)?.focus({ preventScroll: true }); }, "data-m": x.m },
    h("b", {}, S.month === x.m || size(x) === max ? String(size(x)) : ""), bar(x.plan.length, "plan"), bar(x.done.length, "did"),
    h("span", {}, monthName(x.m)), h("small", {}, x.m.endsWith("-01") ? x.m.slice(0, 4) : ""))));
  const out = [h("section", { className: "group stats" }, h("div", { className: "key small dim" }, h("span", {}, h("i", { className: "did" }), "Gjort"), h("span", {}, h("i", { className: "plan" }), "Planerat")), chart)];
  // Bredden finns först när diagrammet ligger på sidan.
  const x0 = app.querySelector(".year")?.scrollLeft;
  queueMicrotask(() => { chart.scrollLeft = x0 ?? chart.querySelector(".now").offsetLeft - chart.offsetLeft - 60; });

  if (S.month) {
    const x = at(S.month);
    out.push(h("div", { className: "top pick" }, h("h2", {}, monthName(x.m, true)), h("button", { className: "link", onclick: () => { S.month = null; render(); } }, "Visa allt gjort")));
    if (x.done.length) out.push(section("Gjort", x.done.map(doneRow)));
    if (x.plan.length) out.push(section("Planerat", x.plan.sort((a, b) => a[0].localeCompare(b[0])).map(([d, t]) => h("li", {}, h("button", { className: "row full", onclick: () => detail(t.id) }, h("strong", {}, t.title),
      h("span", { className: "dim small" }, catIcon(t.category), [fmt(d), t.assignee, repeatText(t)].filter(Boolean).join(" · ")))))));
    if (!size(x)) out.push(h("p", { className: "empty" }, "Inget den månaden."));
    return out;
  }
  if (!rows.length) return [...out, h("p", { className: "empty" }, "Inget avklarat att visa än.")];
  const by = new Map();
  for (const r of rows) by.set(monthOf(r[0].on_date), [...(by.get(monthOf(r[0].on_date)) || []), r]);
  return [...out, ...[...by].map(([m, list]) => section(monthName(m, true), list.map(doneRow)))];
}
function go(view) { S.view = view; note("vy", { view }); render(); scrollTo(0, 0); }

function render() {
  if (!S.loaded) {
    app.replaceChildren(h("div", { className: "center" }, S.failed ? "Det gick inte att hämta listan." : "Laddar …",
      S.failed && h("p", {}, h("button", { className: "btn main", onclick: () => load(true) }, "Försök igen"))));
    return;
  }
  if (!S.members.some(m => m.user_id === S.user.id)) {
    app.replaceChildren(h("div", { className: "center" }, h("p", {}, "Kontot har inte tillgång till listan."), h("button", { className: "link", onclick: () => sb.auth.signOut() }, "Logga ut")));
    return;
  }
  const tab = (v, l, i) => h("button", { className: "tab", "aria-current": S.view === v ? "page" : null, onclick: () => go(v) }, icon(i), l);
  const single = S.view === "todo" && !S.list;
  const y = scrollY;
  app.replaceChildren(
    h("main", { className: "page" },
      h("div", { className: "top" }, h("h1", {}, TITLES[S.view]),
        h("button", { className: "link", onclick: () => confirm("Logga ut?") && sb.auth.signOut() }, me())),
      S.failed && h("p", { className: "err" }, "Kunde inte uppdatera. Listan kan vara gammal."),
      S.view !== "manuals" && (!single || S.who || S.cat) && h("div", { className: "filters" },
        h("select", { "aria-label": "Person", onchange: e => { S.who = e.target.value; render(); } }, options(S.who, [["", "Alla"], ...S.members.map(m => [m.name, m.name])])),
        h("select", { "aria-label": "Plats", onchange: e => { S.cat = e.target.value; render(); } }, options(S.cat, [["", "Alla platser"]]), placeOptions(S.cat, true))),
      S.view === "manuals" ? manuals() : single ? [...card(), voices()] : S.view === "todo" ? [h("button", { className: "btn all", onclick: toggleList }, "Visa en i taget"), voices(), ...todo()] : history()),
    h("nav", { className: "bar" }, h("div", {}, tab("todo", "Att göra", "list"), tab("done", "Klart", "check"), h("button", { className: "btn main", onclick: () => S.view === "manuals" ? editManual() : edit() }, icon("plus"), "Ny"), S.manuals && tab("manuals", "Manualer", "book"), h("button", { className: "tab", onclick: feedback }, icon("chat"), "Feedback"))));
  scrollTo(0, y);
}

function login() {
  const email = h("input", { type: "email", autocomplete: "username", required: true });
  const pass = h("input", { type: "password", autocomplete: "current-password", required: true });
  const err = h("p", { className: "err", role: "alert" });
  const btn = h("button", { className: "btn main" }, "Logga in");
  app.replaceChildren(h("form", { className: "login", onsubmit: async e => {
    e.preventDefault();
    btn.disabled = true; err.textContent = "";
    const { error } = await sb.auth.signInWithPassword({ email: email.value.trim(), password: pass.value });
    btn.disabled = false;
    if (error) err.textContent = error.code === "invalid_credentials" ? "Fel e-post eller lösenord." : "Det gick inte att logga in. Försök igen.";
  } }, h("h1", {}, "Gimålistan"), field("E-post", email), field("Lösenord", pass), err, btn));
}

// ---------- Start ----------
if (!CONFIG.url) app.replaceChildren(h("p", { className: "center" }, "Appen är inte kopplad till någon databas än."));
else {
  sb = supabase.createClient(CONFIG.url, CONFIG.key);
  sb.auth.onAuthStateChange((event, session) => {
    const user = session?.user || null;
    if (user?.id === S.user?.id && S.booted) return;
    S.booted = true; S.user = user;
    if (!user) {
      Object.assign(S, { members: [], tasks: [], entries: [], manuals: null, voice: null, urls: {}, view: "todo", list: false, skipped: {}, card: null, month: null, loaded: false, sig: "", who: "", cat: "" });
      trail.length = 0;
      hideToast();
      for (const s of [...sheets]) s.close();
      login();
    } else { render(); setTimeout(load, 0); }  // supabase-js låser sig om man anropar den direkt härifrån
  });
  addEventListener("visibilitychange", () => { if (!document.hidden && S.user) load(); });
  addEventListener("online", () => S.user && load());
  setInterval(() => { if (!document.hidden && S.user) load(); }, 60000);
}
