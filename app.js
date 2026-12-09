import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signInWithRedirect, signOut }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore, doc, onSnapshot, setDoc, writeBatch, serverTimestamp }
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
const SLOTS = ["p1", "p2"];
const MAX_ANSWER = 3000;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const newId = () => Math.random().toString(36).slice(2, 10);

// ---------- state ----------
let me = null;            // lower-case email
let isAdmin = false;
let cfg = null;           // { partners:{p1:{name,email},p2:{..}}, questions:[{id,text}] } | null
let cfgLoaded = false;
let mySlot = null;        // "p1" | "p2" | null
const status = { p1: false, p2: false };
let myAnswers = null;     // { qid: text } — local copy is the source of truth while typing
const results = { p1: null, p2: null };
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
  if (!user) { show("vSignIn"); $("tabs").hidden = true; return; }
  show("vLoading");
  listenConfig();
});

function stopAll() {
  unsubs.forEach((u) => u()); unsubs = [];
  stopResults();
  cfg = null; cfgLoaded = false; mySlot = null; myAnswers = null;
  status.p1 = status.p2 = false; quizKey = ""; draft = null; dirty = false;
}
function stopResults() { resultUnsubs.forEach((u) => u()); resultUnsubs = []; results.p1 = results.p2 = null; }

function listenConfig() {
  unsubs.push(onSnapshot(doc(db, "config", "main"), (snap) => {
    cfg = snap.exists() ? snap.data() : null;
    cfgLoaded = true;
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
    if (err.code === "permission-denied") { $("deniedEmail").textContent = me; show("vDenied"); }
    else { console.error(err); toast("שגיאה בטעינה: " + err.code); }
  }));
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
  }
}

function listenMine() {
  unsubs.push(onSnapshot(doc(db, "answers", mySlot), (snap) => {
    if (myAnswers === null) { myAnswers = snap.exists() ? { ...(snap.data().answers || {}) } : {}; route(); }
  }, (err) => console.error("answers", err)));
}

function bothDone() { return status.p1 && status.p2; }

function syncResults() {
  if (bothDone() && !resultUnsubs.length) {
    for (const p of SLOTS) {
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
const nameOf = (p) => cfg?.partners?.[p]?.name || (p === "p1" ? "בן/בת זוג 1" : "בן/בת זוג 2");
const other = () => (mySlot === "p1" ? "p2" : "p1");
const questions = () => (cfg?.questions || []).filter((q) => q.text?.trim());

function renderQuiz() {
  const qs = questions();
  const mode = bothDone() ? (results.p1 && results.p2 ? "results" : "loading") : status[mySlot] ? "waiting" : "answer";
  const key = mode + "|" + JSON.stringify(qs) + "|" + nameOf("p1") + nameOf("p2");
  if (key === quizKey) return; // don't rebuild while typing
  quizKey = key;

  const head = $("quizHead"), list = $("quizList"), foot = $("quizFoot");
  list.className = "qlist " + mode;

  if (mode === "answer") {
    head.innerHTML = `<p>שלום ${esc(nameOf(mySlot))} 👋 ענה/י על ${qs.length} השאלות. כל תשובה נשמרת לבד תוך כדי כתיבה,
      ואפשר לחזור ולערוך עד שלוחצים <b>סיימתי</b>. התשובות של ${esc(nameOf(other()))} יופיעו רק כששניכם תסיימו.</p>
      <p id="saveState" class="muted"></p>`;
    list.innerHTML = qs.map((q) => `<li class="q"><div class="qt">${esc(q.text)}</div>
      <textarea data-q="${esc(q.id)}" rows="3" maxlength="${MAX_ANSWER}" placeholder="התשובה שלך…">${esc(myAnswers[q.id] || "")}</textarea></li>`).join("");
    list.querySelectorAll("textarea").forEach((ta) => { autoGrow(ta); ta.oninput = () => { autoGrow(ta); myAnswers[ta.dataset.q] = ta.value; queueSave(); }; });
    foot.innerHTML = `<button id="btnDone" class="primary big">סיימתי ✓</button>`;
    $("btnDone").onclick = finish;
  } else if (mode === "waiting") {
    head.innerHTML = `<p>✓ סיימת. מחכים ל${esc(nameOf(other()))}… ברגע ששניכם תסיימו יופיעו כאן התשובות של שניכם.</p>
      <p class="muted">אלה התשובות שלך (נעולות לעריכה):</p>`;
    list.innerHTML = qs.map((q) => `<li class="q"><div class="qt">${esc(q.text)}</div>
      <div class="ans mine">${fmt(myAnswers[q.id])}</div></li>`).join("");
    foot.innerHTML = "";
  } else if (mode === "loading") {
    head.innerHTML = `<p>שניכם סיימתם! טוען תשובות…</p>`; list.innerHTML = ""; foot.innerHTML = "";
  } else {
    head.innerHTML = `<p>🎉 שניכם סיימתם. הנה התשובות:</p>`;
    list.innerHTML = qs.map((q) => `<li class="q"><div class="qt">${esc(q.text)}</div>
      ${SLOTS.map((p) => `<div class="ans ${p}"><span class="who">${esc(nameOf(p))}</span>${fmt(results[p][q.id])}</div>`).join("")}</li>`).join("");
    foot.innerHTML = "";
  }
}

const fmt = (s) => (s && s.trim() ? `<div class="txt">${esc(s)}</div>` : `<div class="txt none">(לא נענתה)</div>`);
function autoGrow(ta) { ta.style.height = "auto"; ta.style.height = ta.scrollHeight + 2 + "px"; }

let saveTimer = null, saving = null;
function queueSave() {
  const s = $("saveState"); if (s) s.textContent = "…";
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 700);
}
async function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  const p = setDoc(doc(db, "answers", mySlot), { answers: { ...myAnswers }, at: serverTimestamp() });
  saving = p;
  try { await p; const s = $("saveState"); if (s && saving === p) s.textContent = "נשמר ✓"; }
  catch (e) { console.error(e); const s = $("saveState"); if (s) s.textContent = "⚠ השמירה נכשלה – בדוק חיבור"; throw e; }
}
window.addEventListener("beforeunload", () => { if (saveTimer) saveNow(); });

async function finish() {
  const qs = questions();
  const empty = qs.filter((q) => !(myAnswers[q.id] || "").trim()).length;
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
  const base = cfg || { partners: { p1: { name: "", email: ADMIN }, p2: { name: "", email: "" } }, questions: [] };
  draft = JSON.parse(JSON.stringify(base));
  for (const p of SLOTS) draft.partners[p] ||= { name: "", email: "" };
  draft.questions ||= [];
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
  if (!$("adminList").contains(document.activeElement)) renderAdminList();
  const anyDone = status.p1 || status.p2;
  $("adminWarn").hidden = !anyDone;
  $("adminWarn").textContent = bothDone()
    ? "שניכם כבר סיימתם. שינוי בשאלות ישנה את מסך התוצאות; שאלה שנמחקת תיעלם ממנו, ושאלה חדשה תופיע בלי תשובות. לסבב חדש מחקו את התשובות למטה."
    : "מישהו כבר לחץ סיימתי ולא יוכל לענות על שאלות חדשות או ערוכות.";
  $("roundState").textContent = SLOTS.map((p) => `${nameOf(p)}: ${status[p] ? "סיים/ה ✓" : "עוד לא סיים/ה"}`).join(" · ");
  setDirty(dirty);
}

function renderAdminList() {
  const list = $("adminList");
  const qs = draft.questions;
  $("qCount").textContent = `(${qs.length})`;
  list.innerHTML = qs.map((q, i) => `<li data-i="${i}">
      <textarea rows="2" maxlength="500" placeholder="טקסט השאלה">${esc(q.text)}</textarea>
      <div class="row">
        <button class="ghost sm up" ${i === 0 ? "disabled" : ""} title="למעלה">▲</button>
        <button class="ghost sm down" ${i === qs.length - 1 ? "disabled" : ""} title="למטה">▼</button>
        <button class="ghost sm del" title="מחיקה">🗑</button>
      </div></li>`).join("") || `<p class="muted">אין עדיין שאלות.</p>`;
  list.querySelectorAll("li").forEach((li) => {
    const i = +li.dataset.i, ta = li.querySelector("textarea");
    autoGrow(ta);
    ta.oninput = () => { autoGrow(ta); draft.questions[i].text = ta.value; setDirty(); };
    li.querySelector(".up").onclick = () => move(i, -1);
    li.querySelector(".down").onclick = () => move(i, 1);
    li.querySelector(".del").onclick = () => {
      const t = draft.questions[i].text.trim();
      if (t && !confirm(`למחוק את השאלה?\n"${t.slice(0, 80)}"`)) return;
      draft.questions.splice(i, 1); setDirty(); renderAdminList();
    };
  });
}
function move(i, d) {
  const qs = draft.questions; [qs[i], qs[i + d]] = [qs[i + d], qs[i]];
  setDirty(); renderAdminList();
}

$("btnAdd").onclick = () => {
  draft.questions.push({ id: newId(), text: "" });
  setDirty(); renderAdminList();
  const tas = $("adminList").querySelectorAll("textarea"); tas[tas.length - 1]?.focus();
};
for (const p of SLOTS) {
  $(p + "name").oninput = (e) => { draft.partners[p].name = e.target.value; setDirty(); };
  $(p + "email").oninput = (e) => { draft.partners[p].email = e.target.value; setDirty(); };
}
$("btnRevert").onclick = () => { loadDraft(); setDirty(false); $("saveMsg").textContent = ""; renderAdmin(); };

$("btnSave").onclick = async () => {
  const out = {
    partners: {},
    questions: draft.questions.map((q) => ({ id: q.id, text: q.text.trim() })).filter((q) => q.text),
  };
  for (const p of SLOTS) {
    out.partners[p] = { name: draft.partners[p].name.trim(), email: draft.partners[p].email.trim().toLowerCase() };
  }
  const bad = SLOTS.find((p) => out.partners[p].email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(out.partners[p].email));
  if (bad) return toast(`כתובת המייל של ${bad === "p1" ? "1" : "2"} לא תקינה`);
  if (out.partners.p1.email && out.partners.p1.email === out.partners.p2.email) return toast("שני בני הזוג עם אותו מייל");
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
  if (!confirm("למחוק את כל התשובות של שניכם ואת סימוני \"סיימתי\"?\nאי אפשר לשחזר.")) return;
  try {
    const b = writeBatch(db);
    for (const p of SLOTS) { b.delete(doc(db, "answers", p)); b.delete(doc(db, "status", p)); }
    await b.commit();
    myAnswers = mySlot ? {} : null; quizKey = "";
    toast("התשובות נמחקו. אפשר להתחיל סבב חדש.");
    route();
  } catch (e) { console.error(e); toast("המחיקה נכשלה: " + (e.code || e.message)); }
};

window.addEventListener("beforeunload", (e) => { if (dirty && view === "admin" && cfg) { e.preventDefault(); e.returnValue = ""; } });
