import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signInWithRedirect, signOut }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore, doc, onSnapshot, setDoc, updateDoc, writeBatch, serverTimestamp }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const app = initializeApp({
  apiKey: "AIzaSyAG0Nm3L56ftMHChhqtTE72kMJqvsPP2Z4",
  authDomain: "couple-quiz-222f2d.firebaseapp.com",
  projectId: "couple-quiz-222f2d",
  storageBucket: "couple-quiz-222f2d.firebasestorage.app",
  messagingSenderId: "290174501631",
  appId: "1:290174501631:web:853e7f7ce534cfbc6e82ca",
});
const auth = getAuth(app);
const db = getFirestore(app);

const ADMIN = "gavishori@gmail.com"; // must match firestore.rules
const SLOTS = ["p1", "p2", "p3"]; // p3 is optional: it takes part only once it has an email
const MAX_ANSWER = 3000;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const newId = () => Math.random().toString(36).slice(2, 10);
const newToken = () => [...crypto.getRandomValues(new Uint8Array(18))].map((b) => b.toString(16).padStart(2, "0")).join("");

// ---------- invite link (#invite=TOKEN) ----------
// Kept in sessionStorage so it survives the Google sign-in redirect.
const INVITE_KEY = "quizInvite";
{
  const m = location.hash.match(/invite=([0-9a-f]{20,})/);
  if (m) {
    try { sessionStorage.setItem(INVITE_KEY, m[1]); } catch {}
    history.replaceState(null, "", location.pathname + location.search);
  }
}
const pendingInvite = () => { try { return sessionStorage.getItem(INVITE_KEY); } catch { return null; } };
const clearInvite = () => { try { sessionStorage.removeItem(INVITE_KEY); } catch {} };
const inviteUrl = (t) => location.origin + location.pathname + "#invite=" + t;

// ---------- state ----------
let me = null;            // lower-case email
let isAdmin = false;
let cfg = null;           // { partners:{p1:{name,email},p2:{..}}, questions:[{id,text}] } | null
let cfgLoaded = false;
let mySlot = null;        // "p1" | "p2" | null
const status = { p1: false, p2: false, p3: false };
const progress = { p1: [], p2: [], p3: [] }; // ids of questions each partner answered (no content); shown in admin
let myAnswers = null;     // { qid: text } — local copy is the source of truth while typing
const results = { p1: null, p2: null, p3: null };
let view = "quiz";        // "quiz" | "admin" (tab)
let unsubs = [];
let resultUnsubs = [];
let quizKey = "";         // what the quiz list was last rendered for

function toast(msg, ms = 2600) {
  const t = $("toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}

function show(id) {
  for (const v of ["vLoading", "vSignIn", "vDenied", "vEmpty", "vQuiz", "vAdmin"]) $(v).hidden = v !== id;
}

// ---------- auth ----------
$("btnIn").onclick = async () => {
  $("signErr").textContent = "";
  try { await signInWithPopup(auth, new GoogleAuthProvider()); }
  catch (e) {
    if (["auth/popup-blocked", "auth/operation-not-supported-in-this-environment"].includes(e.code))
      await signInWithRedirect(auth, new GoogleAuthProvider());
    else if (e.code !== "auth/popup-closed-by-user" && e.code !== "auth/cancelled-popup-request")
      $("signErr").textContent = "הכניסה נכשלה: " + (e.code || e.message);
  }
};
$("btnOut").onclick = () => signOut(auth);

onAuthStateChanged(auth, (user) => {
  stopAll();
  me = user?.email?.toLowerCase() || null;
  isAdmin = me === ADMIN;
  $("btnOut").hidden = !user;
  if (!user) {
    show("vSignIn"); $("tabs").hidden = true;
    if (pendingInvite()) $("signErr").innerHTML = '<span class="inv">הוזמנת לשאלון 💞 התחבר/י עם Google כדי להצטרף.</span>';
    return;
  }
  show("vLoading");
  listenConfig();
});

function stopAll() {
  unsubs.forEach((u) => u()); unsubs = [];
  stopResults();
  cfg = null; cfgLoaded = false; mySlot = null; myAnswers = null;
  SLOTS.forEach((p) => (status[p] = false)); quizKey = ""; draft = null; dirty = false;
}
function stopResults() { resultUnsubs.forEach((u) => u()); resultUnsubs = []; SLOTS.forEach((p) => (results[p] = null)); }

function listenConfig() {
  unsubs.push(onSnapshot(doc(db, "config", "main"), (snap) => {
    const prev = cfg;
    cfg = snap.exists() ? snap.data() : null;
    // someone joined by invite while the admin has unsaved edits: take the join into the draft
    for (const s of ["p2", "p3"]) {
      const j = cfg?.partners?.[s];
      if (draft && dirty && j?.email && draft.partners[s].email === (prev?.partners?.[s]?.email || "")) {
        draft.partners[s].email = j.email;
        if (!draft.partners[s].name) draft.partners[s].name = j.name || "";
      }
    }
    cfgLoaded = true;
    if (pendingInvite()) clearInvite(); // already allowed in (admin or partner); nothing to claim
    const slot = cfg ? SLOTS.find((p) => cfg.partners?.[p]?.email === me) || null : null;
    if (slot !== mySlot) {
      mySlot = slot;
      unsubs.slice(1).forEach((u) => u()); unsubs = unsubs.slice(0, 1);
      stopResults(); myAnswers = null; quizKey = "";
      if (mySlot || isAdmin) listenStatus();
      if (mySlot) listenMine();
    } else if (!unsubs[1] && isAdmin) {
      listenStatus();
    }
    if (!draft || !dirty) loadDraft();
    route();
  }, (err) => {
    // a signed-in account that is neither admin nor a partner can't read config
    if (err.code === "permission-denied" && pendingInvite()) joinByInvite(pendingInvite());
    else if (err.code === "permission-denied") { $("deniedEmail").textContent = me; show("vDenied"); }
    else { console.error(err); toast("שגיאה בטעינה: " + err.code); }
  }));
}

async function joinByInvite(token) {
  const ref = doc(db, "config", "main");
  const first = (auth.currentUser?.displayName || "").trim().split(/\s+/)[0] || "";
  // The link fills slot 2, or slot 3 once 2 is taken (each slot has its own link). The rules decide which
  // one this token opens, so try 2 then 3; the name is only accepted when the admin left that name empty.
  const tryJoin = async () => {
    let last;
    for (const s of ["p2", "p3"]) for (const withName of first ? [true, false] : [false]) {
      try {
        await updateDoc(ref, { [`partners.${s}.email`]: me, ...(withName ? { [`partners.${s}.name`]: first } : {}), claim: token });
        return;
      } catch (e) { if (e.code !== "permission-denied") throw e; last = e; }
    }
    throw last;
  };
  try {
    await tryJoin();
    clearInvite();
    toast("הצטרפת לשאלון 💞");
    stopAll(); show("vLoading"); listenConfig();
  } catch (e) {
    console.error(e); clearInvite();
    $("deniedEmail").textContent = me; show("vDenied");
    $("vDenied").querySelector("p").insertAdjacentHTML("afterend",
      '<p class="muted">קישור ההזמנה כבר נוצל או הוחלף. בקש/י קישור חדש.</p>');
  }
}

function listenStatus() {
  for (const p of SLOTS) {
    unsubs.push(onSnapshot(doc(db, "status", p), (snap) => {
      const was = status[p];
      status[p] = snap.exists() && snap.data().done === true;
      // admin started a new round: forget the old local answers
      if (p === mySlot && was && !status[p]) { myAnswers = {}; quizKey = ""; }
      syncResults();
      route();
    }, (err) => console.error("status", p, err)));
    if (isAdmin) unsubs.push(onSnapshot(doc(db, "progress", p), (snap) => {
      progress[p] = (snap.exists() && snap.data().answered) || [];
      paintProgress();
    }, (err) => console.error("progress", p, err)));
  }
}

function listenMine() {
  unsubs.push(onSnapshot(doc(db, "answers", mySlot), (snap) => {
    if (myAnswers === null) { myAnswers = snap.exists() ? { ...(snap.data().answers || {}) } : {}; route(); writeProgress(); }
  }, (err) => console.error("answers", err)));
}

// the slots taking part in this round: 1 and 2 always, 3 only once it has an email
const active = () => SLOTS.filter((p) => p !== "p3" || cfg?.partners?.p3?.email);
function bothDone() { return active().every((p) => status[p]); }
const together = () => (active().length > 2 ? "כולכם" : "שניכם");

function syncResults() {
  if (bothDone() && !resultUnsubs.length) {
    for (const p of active()) {
      resultUnsubs.push(onSnapshot(doc(db, "answers", p), (snap) => {
        results[p] = snap.exists() ? snap.data().answers || {} : {};
        route();
      }, (err) => console.error("results", p, err)));
    }
  } else if (!bothDone() && resultUnsubs.length) {
    stopResults();
  }
}

// ---------- routing ----------
$("tabQuiz").onclick = () => { view = "quiz"; route(); };
$("tabAdmin").onclick = () => { view = "admin"; route(); };

function route() {
  if (!cfgLoaded) return;
  $("tabs").hidden = !(isAdmin && mySlot);
  $("tabQuiz").classList.toggle("on", view === "quiz");
  $("tabAdmin").classList.toggle("on", view === "admin");

  if (isAdmin && (view === "admin" || !mySlot)) { show("vAdmin"); renderAdmin(); return; }
  if (!mySlot) {
    if (!cfg) { show("vEmpty"); return; }
    $("deniedEmail").textContent = me; show("vDenied"); return;
  }
  if (myAnswers === null) { show("vLoading"); return; }
  show("vQuiz");
  renderQuiz();
}

// ---------- quiz (partner) ----------
const nameOf = (p) => cfg?.partners?.[p]?.name || `משתתף/ת ${p.slice(1)}`;
// the others' names, e.g. "ארז" or "ארז ודנה"
const othersNames = () => {
  const n = active().filter((p) => p !== mySlot).map(nameOf);
  return n.length > 1 ? n.slice(0, -1).join(", ") + " ו" + n[n.length - 1] : n[0] || "";
};

// A question: { id, text, section?, help?, basis?, kind?: ""|"grid"|"multi", rows?:[{id,label}],
//   cols?:[{id,label}] (grid only: one choice per row per column, e.g. per place),
//   options?:[string], fields?:[{id,label}], main?: bool (free-text box, default true) }.
// Answers stay a flat map of strings: "<qid>" main box, "<qid>:<rowId|fieldId>", "<qid>:<rowId>:<colId>",
// "<qid>:multi" ("a | b").
function normQ(q) {
  return {
    id: q.id, text: q.text || "", section: q.section || "", help: q.help || "", basis: q.basis || "",
    kind: q.kind || "", rows: q.rows || [], cols: q.cols || [], options: q.options || [], fields: q.fields || [], main: q.main !== false,
  };
}
const questions = () => (cfg?.questions || []).filter((q) => q.text?.trim()).map(normQ);
const MULTI_SEP = " | ";
const gridCols = (q) => (q.cols.length ? q.cols : [null]);
const gridKey = (q, r, c) => q.id + ":" + r.id + (c ? ":" + c.id : "");
// the answer keys a question currently has (answers left over from an older version of it don't count)
function answerKeys(q) {
  const ks = [];
  if (q.kind === "grid") for (const r of q.rows) for (const c of gridCols(q)) ks.push(gridKey(q, r, c));
  if (q.kind === "multi") ks.push(q.id + ":multi");
  for (const f of q.fields) ks.push(q.id + ":" + f.id);
  if (q.main) ks.push(q.id);
  return ks;
}
const hasAnswer = (ans, q) => answerKeys(q).some((k) => String(ans?.[k] ?? "").trim());
// text with line breaks; [label](https://…) becomes a link that opens in a new tab
const para = (s) => esc(s)
  .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
  .replace(/\n/g, "<br>");

function questionHead(q) {
  return `<div class="qt">${esc(q.text)}</div>
    ${q.help ? `<div class="help">${para(q.help)}</div>` : ""}
    ${q.basis ? `<details class="basis"><summary>על מה זה מבוסס</summary><div>${para(q.basis)}</div></details>` : ""}`;
}
const sectionLi = (q) => (q.section ? `<li class="sec">${esc(q.section)}</li>` : "");

function questionInputs(q) {
  const a = myAnswers;
  let h = "";
  if (q.kind === "grid" && q.rows.length) {
    h += `<div class="grid">${q.rows.map((r) => `<div class="grow-row"><div class="rl">${esc(r.label)}</div>${gridCols(q).map((c) => {
      const k = gridKey(q, r, c);
      return `<div class="opts">${c ? `<span class="cl">${esc(c.label)}</span>` : ""}${q.options.map((o) =>
        `<label class="chip"><input type="radio" name="${esc(k)}" data-k="${esc(k)}" value="${esc(o)}" ${a[k] === o ? "checked" : ""}><span>${esc(o)}</span></label>`).join("")}</div>`;
    }).join("")}</div>`).join("")}</div>`;
  }
  if (q.kind === "multi" && q.options.length) {
    const k = q.id + ":multi", sel = (a[k] || "").split(MULTI_SEP);
    h += `<div class="opts multi">${q.options.map((o) =>
      `<label class="chip"><input type="checkbox" data-k="${esc(k)}" value="${esc(o)}" ${sel.includes(o) ? "checked" : ""}><span>${esc(o)}</span></label>`).join("")}</div>`;
  }
  for (const f of q.fields) {
    const k = q.id + ":" + f.id;
    h += `<label class="fl">${esc(f.label)}<textarea data-k="${esc(k)}" rows="2" maxlength="${MAX_ANSWER}">${esc(a[k] || "")}</textarea></label>`;
  }
  if (q.main) h += `<textarea data-k="${esc(q.id)}" rows="3" maxlength="${MAX_ANSWER}" placeholder="התשובה שלך…">${esc(a[q.id] || "")}</textarea>`;
  return h;
}

// read-only view of one or both partners' answers to a question
function questionAnswers(q, slots, ansOf) {
  const who = (p) => (slots.length > 1 ? `<span class="who">${esc(nameOf(p))}</span>` : "");
  const boxes = (k) => slots.map((p) => `<div class="ans ${slots.length > 1 ? p : "mine"}">${who(p)}${fmt(ansOf(p)[k])}</div>`).join("");
  let h = "";
  if (q.kind === "grid" && q.rows.length) {
    for (const c of gridCols(q)) h += `${c ? `<div class="sub">${esc(c.label)}</div>` : ""}<table class="cmp"><thead><tr><th></th>${slots.map((p) => `<th>${slots.length > 1 ? esc(nameOf(p)) : "התשובה שלי"}</th>`).join("")}</tr></thead><tbody>
      ${q.rows.map((r) => {
        const k = gridKey(q, r, c), vals = slots.map((p) => ansOf(p)[k] || "");
        const same = slots.length > 1 && vals[0] && vals.every((v) => v === vals[0]);
        return `<tr class="${same ? "same" : ""}"><td>${esc(r.label)}</td>${vals.map((v) => `<td>${v ? esc(v) : '<span class="none">—</span>'}</td>`).join("")}</tr>`;
      }).join("")}</tbody></table>`;
  }
  if (q.kind === "multi" && q.options.length) h += boxes(q.id + ":multi");
  for (const f of q.fields) h += `<div class="sub">${esc(f.label)}</div>${boxes(q.id + ":" + f.id)}`;
  if (q.main) h += (q.fields.length ? `<div class="sub">תשובה חופשית</div>` : "") + boxes(q.id);
  return h;
}

function introHtml() {
  const t = cfg?.title?.trim(), i = cfg?.intro?.trim();
  return (t ? `<h2 class="qtitle">${esc(t)}</h2>` : "") + (i ? `<div class="intro">${para(i)}</div>` : "");
}
const outroHtml = () => (cfg?.outro?.trim() ? `<div class="card outro">${para(cfg.outro.trim())}</div>` : "");

function renderQuiz() {
  const qs = questions();
  const mode = bothDone() ? (active().every((p) => results[p]) ? "results" : "loading") : status[mySlot] ? "waiting" : "answer";
  const key = mode + "|" + JSON.stringify(cfg?.questions) + cfg?.title + cfg?.intro + cfg?.outro + active().map(nameOf).join();
  if (key === quizKey) return; // don't rebuild while typing
  quizKey = key;

  const head = $("quizHead"), list = $("quizList"), foot = $("quizFoot");
  list.className = "qlist " + mode;

  if (mode === "answer") {
    head.innerHTML = `${introHtml()}<p class="hello">שלום ${esc(nameOf(mySlot))} 👋 ${qs.length} שאלות. כל תשובה נשמרת לבד תוך כדי כתיבה,
      ואפשר לחזור ולערוך עד שלוחצים <b>סיימתי</b>. התשובות של ${esc(othersNames())} יופיעו רק כש${together()} תסיימו.</p>
      <p id="saveState" class="muted"></p>`;
    list.innerHTML = qs.map((q) => `${sectionLi(q)}<li class="q">${questionHead(q)}${questionInputs(q)}</li>`).join("");
    list.querySelectorAll("textarea").forEach((ta) => {
      autoGrow(ta);
      ta.oninput = () => { autoGrow(ta); setAns(ta.dataset.k, ta.value); };
    });
    list.querySelectorAll('input[type="radio"]').forEach((r) => {
      // a second click on the chosen option clears it
      r.onclick = () => {
        if (myAnswers[r.dataset.k] === r.value && r.dataset.was === "1") { r.checked = false; setAns(r.dataset.k, ""); r.dataset.was = ""; }
        else { list.querySelectorAll(`input[name="${CSS.escape(r.name)}"]`).forEach((x) => (x.dataset.was = "")); r.dataset.was = "1"; setAns(r.dataset.k, r.value); }
      };
      if (r.checked) r.dataset.was = "1";
    });
    list.querySelectorAll('input[type="checkbox"]').forEach((c) => {
      c.onchange = () => {
        const all = [...list.querySelectorAll(`input[type="checkbox"][data-k="${CSS.escape(c.dataset.k)}"]`)];
        setAns(c.dataset.k, all.filter((x) => x.checked).map((x) => x.value).join(MULTI_SEP));
      };
    });
    foot.innerHTML = `${outroHtml()}<button id="btnDone" class="primary big">סיימתי ✓</button>`;
    $("btnDone").onclick = finish;
  } else if (mode === "waiting") {
    head.innerHTML = `${introHtml()}<p class="hello">✓ סיימת. מחכים ל${esc(othersNames())}… ברגע ש${together()} תסיימו יופיעו כאן התשובות של ${together()}.</p>
      <p class="muted">אלה התשובות שלך (נעולות לעריכה):</p>`;
    list.innerHTML = qs.map((q) => `${sectionLi(q)}<li class="q">${questionHead(q)}${questionAnswers(q, [mySlot], () => myAnswers)}</li>`).join("");
    foot.innerHTML = outroHtml();
  } else if (mode === "loading") {
    head.innerHTML = `<p>${together()} סיימתם! טוען תשובות…</p>`; list.innerHTML = ""; foot.innerHTML = "";
  } else {
    head.innerHTML = `${cfg?.title?.trim() ? `<h2 class="qtitle">${esc(cfg.title)}</h2>` : ""}
      <p class="hello">🎉 ${together()} סיימתם. הנה התשובות. בטבלאות, שורה מסומנת היא מקום שבו בחרתם אותו דבר.</p>
      ${cfg?.intro?.trim() ? `<details class="basis"><summary>הקדמה</summary><div>${para(cfg.intro)}</div></details>` : ""}`;
    list.innerHTML = qs.map((q) => `${sectionLi(q)}<li class="q">${questionHead(q)}${questionAnswers(q, active(), (p) => results[p])}</li>`).join("");
    foot.innerHTML = outroHtml();
  }
}

function setAns(k, v) {
  if (v && String(v).trim()) myAnswers[k] = v; else delete myAnswers[k];
  queueSave();
}

const fmt = (s) => (s && s.trim() ? `<div class="txt">${esc(s)}</div>` : `<div class="txt none">(לא נענתה)</div>`);
function autoGrow(ta) { ta.style.height = "auto"; ta.style.height = ta.scrollHeight + 2 + "px"; }

let saveTimer = null, saving = null;
function queueSave() {
  const s = $("saveState"); if (s) s.textContent = "…";
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 700);
}
let lastProgress = null;
function writeProgress() {
  if (!mySlot || !myAnswers || status[mySlot]) return;
  const answered = questions().filter((q) => hasAnswer(myAnswers, q)).map((q) => q.id);
  const key = answered.join(",");
  if (key === lastProgress) return;
  lastProgress = key;
  setDoc(doc(db, "progress", mySlot), { answered, at: serverTimestamp() })
    .catch((e) => { lastProgress = null; console.error("progress", e); });
}

async function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  const p = setDoc(doc(db, "answers", mySlot), { answers: { ...myAnswers }, at: serverTimestamp() });
  writeProgress();
  saving = p;
  try { await p; const s = $("saveState"); if (s && saving === p) s.textContent = "נשמר ✓"; }
  catch (e) { console.error(e); const s = $("saveState"); if (s) s.textContent = "⚠ השמירה נכשלה – בדוק חיבור"; throw e; }
}
window.addEventListener("beforeunload", () => { if (saveTimer) saveNow(); });

async function finish() {
  const qs = questions();
  const empty = qs.filter((q) => !hasAnswer(myAnswers, q)).length;
  const msg = (empty ? `יש ${empty} שאלות בלי תשובה.\n` : "") + "בטוח/ה? אחרי \"סיימתי\" אי אפשר לערוך יותר.";
  if (!confirm(msg)) return;
  const btn = $("btnDone"); btn.disabled = true;
  try {
    await saveNow();
    await setDoc(doc(db, "status", mySlot), { done: true, at: serverTimestamp() });
  } catch (e) {
    console.error(e); toast("לא הצלחתי לסיים: " + (e.code || e.message)); btn.disabled = false;
  }
}

// ---------- admin ----------
let draft = null, dirty = false;

function loadDraft() {
  const base = cfg || { title: "", intro: "", outro: "", partners: { p1: { name: "", email: ADMIN }, p2: { name: "", email: "" }, p3: { name: "", email: "" } }, questions: [] };
  draft = JSON.parse(JSON.stringify(base));
  for (const p of SLOTS) draft.partners[p] ||= { name: "", email: "" };
  draft.questions ||= [];
  for (const k of ["title", "intro", "outro"]) draft[k] ||= "";
  dirty = !cfg; // a brand-new quiz starts unsaved
  if (!cfg) view = "admin"; // stay in admin after the first save
}

function setDirty(v = true) {
  dirty = v;
  $("btnSave").disabled = !dirty;
  $("btnRevert").disabled = !dirty || !cfg;
  if (dirty) $("saveMsg").textContent = "יש שינויים שלא נשמרו";
}

function renderAdmin() {
  if (!draft) loadDraft();
  for (const p of SLOTS) {
    const n = $(p + "name"), e = $(p + "email");
    if (document.activeElement !== n) n.value = draft.partners[p].name || "";
    if (document.activeElement !== e) e.value = draft.partners[p].email || "";
  }
  for (const k of ["title", "intro", "outro"]) {
    const el = $("cfg_" + k);
    if (document.activeElement !== el) { el.value = draft[k]; if (el.tagName === "TEXTAREA") autoGrow(el); }
  }
  if (!$("adminList").contains(document.activeElement)) renderAdminList();
  renderInvite();
  const anyDone = SLOTS.some((p) => status[p]);
  $("adminWarn").hidden = !anyDone;
  $("adminWarn").textContent = bothDone()
    ? "כולם כבר סיימו. שינוי בשאלות ישנה את מסך התוצאות; שאלה שנמחקת תיעלם ממנו, ושאלה חדשה תופיע בלי תשובות. לסבב חדש מחקו את התשובות למטה."
    : "מישהו כבר לחץ סיימתי ולא יוכל לענות על שאלות חדשות או ערוכות.";
  $("roundState").textContent = active().map((p) => `${nameOf(p)}: ${status[p] ? "סיים/ה ✓" : "עוד לא סיים/ה"}`).join(" · ");
  setDirty(dirty);
}

const openDetails = new Set(); // question ids whose "more" panel is open in the editor
const lines = (s) => s.split("\n").map((x) => x.trim()).filter(Boolean);
// keep the ids of rows/fields whose label didn't change, so existing answers stay attached
function relabel(oldItems, text) {
  const pool = [...(oldItems || [])];
  return lines(text).map((label) => {
    const i = pool.findIndex((x) => x.label === label);
    return i >= 0 ? pool.splice(i, 1)[0] : { id: newId(), label };
  });
}

function renderAdminList() {
  const list = $("adminList");
  const qs = draft.questions;
  $("qCount").textContent = `(${qs.length})`;
  list.innerHTML = qs.map((raw, i) => {
    const q = normQ(raw);
    return `<li data-i="${i}" data-kind="${esc(q.kind)}">
      <textarea data-f="text" rows="2" maxlength="500" placeholder="טקסט השאלה">${esc(q.text)}</textarea>
      <details ${openDetails.has(q.id) ? "open" : ""}><summary>הסבר, בחירות ושדות${q.help || q.kind || q.fields.length || !q.main ? " ●" : ""}</summary>
        <label>כותרת מקטע לפני השאלה (לא חובה)<input data-f="section" maxlength="120" value="${esc(q.section)}"></label>
        <label>מה הכוונה (הסבר שמופיע מתחת לשאלה)<textarea data-f="help" rows="2" maxlength="3000">${esc(q.help)}</textarea></label>
        <label>על מה מבוסס (נפתח בלחיצה). קישור כותבים כך: [שם](https://…)<textarea data-f="basis" rows="2" maxlength="3000">${esc(q.basis)}</textarea></label>
        <label>סוג בחירה
          <select data-f="kind">
            <option value="" ${q.kind === "" ? "selected" : ""}>בלי בחירה</option>
            <option value="grid" ${q.kind === "grid" ? "selected" : ""}>טבלה: בחירה אחת בכל שורה</option>
            <option value="multi" ${q.kind === "multi" ? "selected" : ""}>סימון של כמה אפשרויות</option>
          </select></label>
        <label class="k-grid">שורות הטבלה (שורה לכל פריט)<textarea data-f="rows" rows="3">${esc(q.rows.map((r) => r.label).join("\n"))}</textarea></label>
        <label class="k-grid">עמודות, למשל מקומות (שורה לכל עמודה, לא חובה)<textarea data-f="cols" rows="2">${esc(q.cols.map((c) => c.label).join("\n"))}</textarea></label>
        <label class="k-opt">אפשרויות (שורה לכל אפשרות)<textarea data-f="options" rows="3">${esc(q.options.join("\n"))}</textarea></label>
        <label>שדות להשלמה (שורה לכל שדה)<textarea data-f="fields" rows="2">${esc(q.fields.map((f) => f.label).join("\n"))}</textarea></label>
        <label class="inline"><input type="checkbox" data-f="main" ${q.main ? "checked" : ""}> תיבת תשובה חופשית</label>
      </details>
      <div class="row">
        <button class="ghost sm up" ${i === 0 ? "disabled" : ""} title="למעלה">▲</button>
        <button class="ghost sm down" ${i === qs.length - 1 ? "disabled" : ""} title="למטה">▼</button>
        <span class="seen" data-q="${esc(q.id)}"></span>
        <button class="ghost sm del" title="מחיקה">🗑</button>
      </div></li>`;
  }).join("") || `<p class="muted">אין עדיין שאלות.</p>`;
  list.querySelectorAll("li").forEach((li) => {
    const i = +li.dataset.i, q = draft.questions[i];
    li.querySelectorAll("textarea").forEach(autoGrow);
    li.querySelector("details").ontoggle = (e) => {
      if (e.target.open) { openDetails.add(q.id); e.target.querySelectorAll("textarea").forEach(autoGrow); } else openDetails.delete(q.id);
    };
    li.querySelectorAll("[data-f]").forEach((el) => {
      const f = el.dataset.f;
      el.oninput = el.onchange = () => {
        if (el.tagName === "TEXTAREA") autoGrow(el);
        if (f === "rows" || f === "fields" || f === "cols") q[f] = relabel(q[f], el.value);
        else if (f === "options") q.options = lines(el.value);
        else if (f === "main") q.main = el.checked;
        else if (f === "kind") { q.kind = el.value; li.dataset.kind = el.value; }
        else q[f] = el.value;
        setDirty();
      };
    });
    li.querySelector(".up").onclick = () => move(i, -1);
    li.querySelector(".down").onclick = () => move(i, 1);
    li.querySelector(".del").onclick = () => {
      const t = q.text.trim();
      if (t && !confirm(`למחוק את השאלה?\n"${t.slice(0, 80)}"`)) return;
      draft.questions.splice(i, 1); setDirty(); renderAdminList();
    };
  });
  paintProgress();
}
// a dot per other partner next to each question: green = they wrote something, red = not yet (never what)
function paintProgress() {
  const others = active().filter((p) => p !== mySlot);
  $("adminList").querySelectorAll(".seen").forEach((el) => {
    el.innerHTML = others.map((p) => {
      const yes = progress[p].includes(el.dataset.q);
      const tip = `${nameOf(p)}: ${yes ? "כתב/ה משהו" : "עוד לא התייחס/ה"}`;
      return `<span class="dot ${yes ? "yes" : "no"}" title="${esc(tip)}" aria-label="${esc(tip)}"></span>`;
    }).join("");
  });
}

function move(i, d) {
  const qs = draft.questions; [qs[i], qs[i + d]] = [qs[i + d], qs[i]];
  setDirty(); renderAdminList();
}

$("btnAdd").onclick = () => {
  draft.questions.push(normQ({ id: newId(), text: "" }));
  setDirty(); renderAdminList();
  const tas = $("adminList").querySelectorAll("textarea"); tas[tas.length - 1]?.focus();
};
for (const k of ["title", "intro", "outro"]) {
  $("cfg_" + k).oninput = (e) => { draft[k] = e.target.value; if (e.target.tagName === "TEXTAREA") autoGrow(e.target); setDirty(); };
}
for (const p of SLOTS) {
  $(p + "name").oninput = (e) => { draft.partners[p].name = e.target.value; setDirty(); };
  $(p + "email").oninput = (e) => { draft.partners[p].email = e.target.value; setDirty(); };
}
// each joinable slot has its own link, so the link already sent for slot 2 can't fill slot 3
const SLOT_INVITE = { p2: "invite", p3: "invite3" };
function renderInvite() {
  const box = $("inviteBox");
  if (!cfg) { box.innerHTML = `<p class="muted">שמרו קודם את השאלון, ואז אפשר ליצור קישור הזמנה.</p>`; return; }
  const joined = ["p2", "p3"].filter((s) => cfg.partners?.[s]?.email);
  const slot = ["p2", "p3"].find((s) => !cfg.partners?.[s]?.email);
  let h = joined.map((s) => `<p class="muted">✓ ${s.slice(1)} מחובר/ת: <bdi dir="ltr">${esc(cfg.partners[s].email)}</bdi></p>`).join("");
  if (!slot) {
    box.innerHTML = h + `<p class="muted">כל המקומות תפוסים. כדי להזמין מישהו אחר, מחקו מייל, שמרו וצרו קישור חדש.</p>`;
    return;
  }
  const n = slot.slice(1), key = SLOT_INVITE[slot], token = cfg[key];
  if (!token) {
    h += `<p class="muted">לא צריך לדעת את המייל: צרו קישור ושלחו אותו. מי שייכנס דרכו עם Google יצורף כמשתתף/ת ${n}.</p>
      <button id="btnInvite" class="primary">יצירת קישור הזמנה ל־${n}</button>`;
  } else {
    const url = inviteUrl(token);
    const wa = "https://wa.me/?text=" + encodeURIComponent("בוא/י לענות על השאלון שלנו 💞\n" + url);
    h += `<p class="muted">שלחו את הקישור. מי שייכנס דרכו עם Google יצורף כמשתתף/ת ${n} (פעם אחת בלבד).</p>
      <input id="inviteUrl" dir="ltr" readonly value="${esc(url)}">
      <div class="row">
        <button id="btnCopy" class="primary">העתקה</button>
        <a class="btn" href="${esc(wa)}" target="_blank" rel="noopener">שליחה בוואטסאפ</a>
        <span class="grow"></span>
        <button id="btnInvite" class="ghost sm" title="הקישור הקודם יפסיק לעבוד">קישור חדש</button>
      </div>`;
  }
  box.innerHTML = h;
  if (token) {
    const url = inviteUrl(token);
    $("inviteUrl").onclick = (e) => e.target.select();
    $("btnCopy").onclick = async () => {
      try { await navigator.clipboard.writeText(url); toast("הקישור הועתק"); }
      catch { $("inviteUrl").select(); toast("סמנו והעתיקו את הקישור"); }
    };
  }
  $("btnInvite").onclick = async () => {
    if (token && !confirm("ליצור קישור חדש? הקישור הקודם יפסיק לעבוד.")) return;
    try { await updateDoc(doc(db, "config", "main"), { [key]: newToken() }); }
    catch (e) { console.error(e); toast("יצירת הקישור נכשלה: " + (e.code || e.message)); }
  };
}

$("btnRevert").onclick = () => { loadDraft(); setDirty(false); $("saveMsg").textContent = ""; renderAdmin(); };

$("btnSave").onclick = async () => {
  const out = {
    ...(cfg?.invite ? { invite: cfg.invite } : {}),
    ...(cfg?.invite3 ? { invite3: cfg.invite3 } : {}),
    partners: {},
    title: draft.title.trim(), intro: draft.intro.trim(), outro: draft.outro.trim(),
    questions: draft.questions.map(normQ).map((q) => ({
      ...q, text: q.text.trim(), section: q.section.trim(), help: q.help.trim(), basis: q.basis.trim(),
      rows: q.kind === "grid" ? q.rows : [], cols: q.kind === "grid" ? q.cols : [], options: q.kind ? q.options : [],
    })).filter((q) => q.text),
  };
  for (const p of SLOTS) {
    out.partners[p] = { name: draft.partners[p].name.trim(), email: draft.partners[p].email.trim().toLowerCase() };
  }
  const bad = SLOTS.find((p) => out.partners[p].email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(out.partners[p].email));
  if (bad) return toast(`כתובת המייל של ${bad.slice(1)} לא תקינה`);
  const emails = SLOTS.map((p) => out.partners[p].email).filter(Boolean);
  if (new Set(emails).size !== emails.length) return toast("אותו מייל מופיע פעמיים");
  if (!out.questions.length) return toast("צריך לפחות שאלה אחת");
  $("btnSave").disabled = true; $("saveMsg").textContent = "שומר…";
  try {
    await setDoc(doc(db, "config", "main"), { ...out, at: serverTimestamp() });
    draft = JSON.parse(JSON.stringify(out));
    setDirty(false); $("saveMsg").textContent = "נשמר ✓"; renderAdmin();
  } catch (e) {
    console.error(e); $("saveMsg").textContent = "⚠ השמירה נכשלה: " + (e.code || e.message); setDirty(true);
  }
};

$("btnReset").onclick = async () => {
  if (!confirm("למחוק את כל התשובות של כולם ואת סימוני \"סיימתי\"?\nאי אפשר לשחזר.")) return;
  try {
    const b = writeBatch(db);
    for (const p of SLOTS) { b.delete(doc(db, "answers", p)); b.delete(doc(db, "status", p)); b.delete(doc(db, "progress", p)); }
    await b.commit();
    myAnswers = mySlot ? {} : null; quizKey = "";
    toast("התשובות נמחקו. אפשר להתחיל סבב חדש.");
    route();
  } catch (e) { console.error(e); toast("המחיקה נכשלה: " + (e.code || e.message)); }
};

window.addEventListener("beforeunload", (e) => { if (dirty && view === "admin" && cfg) { e.preventDefault(); e.returnValue = ""; } });
