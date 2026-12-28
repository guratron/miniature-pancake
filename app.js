"use strict";
const VERSION = "2";
const CATEGORIES = ["Vitvaror", "Hus och tak", "Källare och bad", "Värme", "Övrigt"];
const UNITS = { day: ["dag", "dagar"], week: ["vecka", "veckor"], month: ["månad", "månader"], year: ["år", "år"] };

const app = document.getElementById("app");
const toastEl = document.getElementById("toast");
const S = { user: null, members: [], tasks: [], entries: [], view: "todo", who: "", cat: "", loaded: false };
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
let loading;
async function load(force) {
  if (loading) { await loading; if (!force) return; }
  loading = (async () => {
    try {
      const [m, t, e] = await Promise.all([
        sb.from("members").select("user_id,name").order("name"),
        sb.from("tasks").select("id,title,category,assignee,notes,every,unit,anchor,due,start_on,done_on,rev").eq("deleted", false),
        sb.from("entries").select("id,task_id,kind,body,on_date,next_due,photo_path,user_id,created_at").eq("deleted", false)
          .order("on_date", { ascending: false }).order("created_at", { ascending: false }).limit(1000),
      ]);
      [S.members, S.tasks, S.entries] = [check(m), check(t), check(e)];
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
  const sig = JSON.stringify([S.members, S.tasks, S.entries, S.failed, today()]);
  if (sig === S.sig) return;
  S.sig = sig;
  render();
  for (const s of [...sheets]) s.refresh?.();
}
async function update(t, fields) {
  const rows = check(await sb.from("tasks").update(fields).eq("id", t.id).eq("rev", t.rev).select("id"));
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
function photo(path, alt) {
  const img = h("img", { alt, loading: "lazy" });
  sb.storage.from("photos").createSignedUrl(path, 3600).then(({ data }) => {
    if (data) img.src = data.signedUrl; else img.alt = "Bilden kunde inte hämtas";
  });
  return img;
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

function feedback() {
  const s0 = sheets.at(-1);
  const where = s0 ? s0.name : (S.view === "todo" ? "Att göra" : "Klart");
  const taskId = s0?.info.task;
  const task = S.tasks.find(t => t.id === taskId);
  const draft = localStorage.getItem("feedback-utkast") || "";
  // Allt fångas när knappen trycks, innan feedbackrutan ändrar läget.
  const context = {
    version: VERSION, where, view: S.view, filter: { who: S.who, category: S.cat },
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
  s.body.append(h("h2", {}, "Feedback på appen"),
    h("form", { className: "form", onsubmit: async e => {
      e.preventDefault();
      if (!text.value.trim()) return;
      const ok = await act("feedback", {}, async () => {
        const photo_path = file.files[0] ? await upload("feedback", file.files[0]) : null;
        check(await sb.from("feedback").insert({ body: text.value.trim(), context, photo_path, user_id: S.user.id }));
      }, send);
      if (!ok) return;
      localStorage.removeItem("feedback-utkast");
      s.close();
      toast("Tack, din feedback är sparad.");
    } },
      field("Din feedback", text), field("Skärmbild (valfritt)", file),
      h("p", { className: "dim small" }, `Det här skickas med: var du är (${task ? task.title : where}), uppgiften som är öppen, dina senaste tryck, tekniska fel och vilken telefon du har.`),
      send));
  text.focus();
}

function edit(t) {
  const s = sheet(t ? "Ändra uppgift" : "Ny uppgift", t ? { task: t.id } : {});
  const f = {
    title: h("input", { value: t?.title || "", required: true, maxLength: 200, autocomplete: "off" }),
    category: h("select", {}, options(t?.category || "Övrigt", categories().map(c => [c, c]))),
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
      h("div", { className: "two" }, field("Kategori", f.category), field("Ansvarig", f.assignee)),
      field("Upprepas?", f.repeat), interval, dueLabel, field("Beskrivning", f.notes), save),
    t && h("button", { className: "btn danger", type: "button", onclick: async e => {
      if (!confirm(`Ta bort ”${t.title}”?`)) return;
      if (!await act("ta bort", { task: t.id }, () => update(t, { deleted: true }), e.target)) return;
      s.close();
      toast("Uppgiften är borttagen.", "Ångra", () => act("ångra borttagning", { task: t.id }, async () => {
        check(await sb.from("tasks").update({ deleted: false }).eq("id", t.id));
      }));
    } }, "Ta bort uppgiften"));
  if (!t) f.title.focus();
}

function snoozeOptions(t) {
  const now = today(), from = t.due && t.due > now ? t.due : now;
  const saturday = shift(now, (6 - parse(now).getDay() + 7) % 7 || 7, "day");
  const list = [["Imorgon", shift(now, 1, "day")], ["Till helgen", saturday], ["1 vecka", shift(from, 1, "week")], ["1 månad", shift(from, 1, "month")]];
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
function clock() {
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg"), path = document.createElementNS(ns, "path");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true");
  path.setAttribute("d", "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 7.5V12l3 2");
  svg.append(path);
  return svg;
}

function detail(id) {
  const s = sheet("Uppgift", { task: id });
  const top = h("div", { className: "form" }), log = h("ul", { className: "log" });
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
    log.replaceChildren(...(mine.length ? mine.map(e => h("li", {},
      h("span", { className: "dim small" }, `${{ done: "Klart", note: "Anteckning", photo: "Foto" }[e.kind]} · ${fmt(e.on_date)} · ${nameOf(e.user_id)}`),
      e.body && h("p", { className: "notes" }, e.body),
      e.photo_path && photo(e.photo_path, e.body || `Foto till ${t.title}`),
      h("button", { className: "link", onclick: ev => e.kind === "done" ? undo(e.id, ev.target)
        : confirm(e.kind === "photo" ? "Ta bort fotot?" : "Ta bort anteckningen?") && act("ta bort post", { entry: e.id }, async () => {
            check(await sb.from("entries").update({ deleted: true }).eq("id", e.id));
          }, ev.target) }, e.kind === "done" ? "Ångra" : "Ta bort"))) : [h("li", { className: "dim" }, "Inget än.")]));
  };
  s.body.append(top, report, h("h3", {}, "Historik"), log);
  s.refresh();
}

// ---------- Listor ----------
const categories = () => [...new Set([...CATEGORIES, ...S.tasks.map(t => t.category)])];
const visible = t => (!S.who || !t.assignee || t.assignee === S.who) && (!S.cat || t.category === S.cat);

function taskRow(t) {
  const late = t.due && t.due < today();
  const meta = [t.assignee, t.category, repeatText(t)].filter(Boolean).join(" · ");
  return h("li", {},
    h("button", { className: "tick", "aria-label": `Markera ”${t.title}” som klar`, onclick: e => complete(t, today(), "", e.currentTarget) }),
    h("button", { className: "row", onclick: () => detail(t.id) }, h("strong", {}, t.title),
      h("span", { className: "dim small" }, t.due && h("span", { className: late ? "late" : "" }, dueText(t)), t.due && " · ", meta)),
    h("button", { className: "later", "aria-label": `Skjut upp ”${t.title}”`, onclick: () => snooze(t.id) }, clock()));
}
function group(title, list, cls = "") {
  return list.length ? h("section", { className: `group ${cls}` }, h("h2", {}, title, h("span", {}, String(list.length))), h("ul", { className: "list" }, list.map(taskRow))) : "";
}
function todo() {
  const open = S.tasks.filter(t => !t.done_on && visible(t))
    .sort((a, b) => (a.due || "9").localeCompare(b.due || "9") || a.title.localeCompare(b.title, "sv"));
  if (!open.length) return [h("p", { className: "empty" }, S.tasks.length && (S.who || S.cat) ? "Inget att göra med det här filtret." : "Inget att göra. Lägg till något med knappen Ny.")];
  const now = today();
  const sunday = shift(now, (7 - parse(now).getDay()) % 7, "day"), month = shift(now, 1, "month");
  const pick = f => open.filter(f);
  return [
    group("Försenat", pick(t => t.due && t.due < now), "late"),
    group("Denna vecka", pick(t => t.due >= now && t.due <= sunday)),
    group("Kommande månad", pick(t => t.due > sunday && t.due <= month)),
    group("Senare", pick(t => t.due > sunday && t.due > month)),
    group("Utan datum", pick(t => !t.due)),
  ];
}
function history() {
  const rows = S.entries.map(e => [e, S.tasks.find(t => t.id === e.task_id)]).filter(([e, t]) => e.kind === "done" && t
    && (!S.cat || t.category === S.cat) && (!S.who || nameOf(e.user_id) === S.who));
  if (!rows.length) return [h("p", { className: "empty" }, "Inget avklarat att visa än.")];
  const months = Map.groupBy ? Map.groupBy(rows, ([e]) => e.on_date.slice(0, 7))
    : rows.reduce((m, r) => m.set(r[0].on_date.slice(0, 7), [...(m.get(r[0].on_date.slice(0, 7)) || []), r]), new Map());
  return [...months].map(([m, list]) => {
    const label = parse(m + "-01").toLocaleDateString("sv-SE", { month: "long", year: "numeric" });
    return h("section", { className: "group" }, h("h2", {}, label[0].toUpperCase() + label.slice(1)), h("ul", { className: "list" },
      list.map(([e, t]) => h("li", {}, h("button", { className: "row full", onclick: () => detail(t.id) }, h("strong", {}, t.title),
        h("span", { className: "dim small" }, [fmt(e.on_date), nameOf(e.user_id), e.body].filter(Boolean).join(" · ")))))));
  });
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
  const tab = (v, l) => h("button", { className: "tab", "aria-current": S.view === v ? "page" : null, onclick: () => go(v) }, l);
  const y = scrollY;
  app.replaceChildren(
    h("main", { className: "page" },
      h("div", { className: "top" }, h("h1", {}, S.view === "todo" ? "Att göra" : "Klart"),
        h("button", { className: "link", onclick: () => confirm("Logga ut?") && sb.auth.signOut() }, me())),
      S.failed && h("p", { className: "err" }, "Kunde inte uppdatera. Listan kan vara gammal."),
      h("div", { className: "filters" },
        h("select", { "aria-label": "Person", onchange: e => { S.who = e.target.value; render(); } }, options(S.who, [["", "Alla"], ...S.members.map(m => [m.name, m.name])])),
        h("select", { "aria-label": "Kategori", onchange: e => { S.cat = e.target.value; render(); } }, options(S.cat, [["", "Alla kategorier"], ...categories().map(c => [c, c])]))),
      S.view === "todo" ? todo() : history()),
    h("nav", { className: "bar" }, h("div", {}, tab("todo", "Att göra"), h("button", { className: "btn main", onclick: () => edit() }, "Ny"), tab("done", "Klart"), h("button", { className: "tab", onclick: feedback }, "Feedback"))));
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
  } }, h("h1", {}, "Huslistan"), field("E-post", email), field("Lösenord", pass), err, btn));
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
      Object.assign(S, { members: [], tasks: [], entries: [], loaded: false, sig: "", who: "", cat: "" });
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
