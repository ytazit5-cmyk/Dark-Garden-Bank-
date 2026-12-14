/* Shadow Garden — connects the app to Supabase.
   The app talks to window.claude.use("db" | "user" | "assets" | "downloads").
   This file provides those four pieces using your own Supabase project. */
(function () {
  const C = window.APP_CONFIG || {};
  const ready = C.supabaseUrl && C.supabaseKey && !/XXXX|PASTE/.test(C.supabaseUrl + C.supabaseKey) && window.supabase;
  const sb = ready ? window.supabase.createClient(C.supabaseUrl, C.supabaseKey) : null;

  window.BLOB = (id) => (sb && id ? sb.storage.from("files").getPublicUrl(id).data.publicUrl : "");

  const sessionP = sb ? sb.auth.getSession().then((r) => r.data.session).catch(() => null) : Promise.resolve(null);
  const rid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  const colOf = (p) => p.split("/").slice(0, -1).join("/");
  const snapDoc = (id, data) => ({ id, exists: data != null, data: () => (data == null ? undefined : data), metadata: { fromCache: false, hasPendingWrites: false } });
  const fail = (e) => ({ code: e && (e.code === "42501" || /row-level security|permission/i.test(e.message || "")) ? "invalid_argument" : "unavailable", message: (e && e.message) || String(e) });

  async function fetchCol(col) {
    const { data, error } = await sb.from("docs").select("id,data").eq("col", col).limit(20000);
    if (error) throw fail(error);
    return data || [];
  }
  async function fetchDoc(path) {
    const { data, error } = await sb.from("docs").select("data").eq("path", path).maybeSingle();
    if (error) throw fail(error);
    return data ? data.data : null;
  }

  /* listeners: refetch when something changes */
  const L = { col: new Map(), doc: new Map() }, T = {};
  function refresh(kind, key) {
    const k = kind + ":" + key;
    clearTimeout(T[k]);
    T[k] = setTimeout(async () => {
      const ls = L[kind].get(key);
      if (!ls || !ls.size) return;
      try {
        if (kind === "col") {
          const docs = (await fetchCol(key)).map((r) => snapDoc(r.id, r.data));
          const snap = { docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false, hasPendingWrites: false }, docChanges: () => [] };
          ls.forEach((l) => l.next(snap));
        } else {
          const s = snapDoc(key.split("/").pop(), await fetchDoc(key));
          ls.forEach((l) => l.next(s));
        }
      } catch (e) { /* keep listening; the next change or poll tries again */ }
    }, 120);
  }
  const touched = (path) => { refresh("col", colOf(path)); refresh("doc", path); };
  function listen(kind, key, next, error) {
    let set = L[kind].get(key);
    if (!set) L[kind].set(key, (set = new Set()));
    const l = { next, error };
    set.add(l);
    refresh(kind, key);
    return () => set.delete(l);
  }
  if (sb) {
    sb.channel("docs-all")
      .on("postgres_changes", { event: "*", schema: "public", table: "docs" }, (p) => {
        const path = (p.new && p.new.path) || (p.old && p.old.path);
        if (path) touched(path);
      })
      .subscribe();
    setInterval(() => { L.col.forEach((_, k) => refresh("col", k)); L.doc.forEach((_, k) => refresh("doc", k)); }, 30000);
  }

  function docRef(path) {
    const id = path.split("/").pop();
    return {
      id, path,
      get: async () => snapDoc(id, await fetchDoc(path)),
      set: async (data) => {
        const { error } = await sb.from("docs").upsert({ path, col: colOf(path), id, data, updated_at: new Date().toISOString() });
        if (error) throw fail(error);
        touched(path);
      },
      update: async (data) => {
        const cur = await fetchDoc(path);
        if (!cur) throw { code: "invalid_argument", message: "missing document" };
        const { error } = await sb.from("docs").update({ data: Object.assign({}, cur, data) }).eq("path", path);
        if (error) throw fail(error);
        touched(path);
      },
      delete: async () => {
        const { error } = await sb.from("docs").delete().eq("path", path);
        if (error) throw fail(error);
        touched(path);
      },
      onSnapshot: (next, error) => listen("doc", path, next, error),
      collection: (sub) => colRef(path + "/" + sub),
    };
  }
  function colRef(col) {
    return {
      path: col,
      doc: (id) => docRef(col + "/" + (id || rid())),
      add: async (data) => { const r = docRef(col + "/" + rid()); await r.set(data); return r; },
      get: async () => { const docs = (await fetchCol(col)).map((r) => snapDoc(r.id, r.data)); return { docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false } }; },
      onSnapshot: (next, error) => listen("col", col, next, error),
    };
  }

  const db = sb ? { doc: docRef, collection: colRef } : null;

  const user = sb ? {
    id: async () => { const s = await sessionP; return s ? s.user.id : null; },
    isOwner: async () => { const s = await sessionP; return !!s && (s.user.email || "").toLowerCase() === String(C.ownerEmail || "").toLowerCase(); },
    canEdit: async () => !!(await sessionP),
    can: async () => null,
    profiles: async () => ({}),
  } : null;

  const assets = sb ? {
    upload: async (f) => {
      if (!(await sessionP)) throw { code: "not_granted", message: "سجل الدخول أولا" };
      const ext = ((f.type || "").split("/")[1] || "bin").replace("jpeg", "jpg").replace(/[^a-z0-9]/g, "");
      const id = rid() + "." + ext;
      const { error } = await sb.storage.from("files").upload(id, f, { contentType: f.type, upsert: false });
      if (error) throw { code: "unavailable", message: error.message };
      return { id, url: window.BLOB(id), sizeBytes: f.size, contentType: f.type };
    },
    delete: async (id) => { await sb.storage.from("files").remove([id]); },
    list: async () => ({ assets: [], usage: {} }),
  } : null;

  const downloads = {
    save: async ({ filename, data }) => {
      const b = data instanceof Blob ? data : new Blob([data]);
      const u = URL.createObjectURL(b), a = document.createElement("a");
      a.href = u; a.download = filename; document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(u), 8000);
      return { status: "saved" };
    },
  };

  window.claude = { use: async (n) => ({ db, user, assets, downloads, sample: null })[n] || null };

  /* ---------- supervisor sign-in ---------- */
  document.addEventListener("DOMContentLoaded", async () => {
    if (!sb) {
      const p = document.createElement("p");
      p.className = "virt";
      p.textContent = "الخادم غير مُعد بعد: افتح ملف config.js واكتب فيه بيانات مشروع سوبابيس.";
      document.querySelector("header .wrap")?.append(p);
      return;
    }
    const s = await sessionP;
    const btn = document.createElement("button");
    btn.textContent = s ? "خروج" : "دخول المشرفين";
    document.querySelector(".hrow")?.insertBefore(btn, document.getElementById("btnSet"));
    const dlg = document.createElement("dialog");
    dlg.innerHTML = `<form novalidate><h2>دخول المشرفين</h2>
      <p class="hint">الأعضاء لا يحتاجون حسابا. هذا للمشرفين فقط: أنشئ حسابا، ثم انتظر قبول صاحب التطبيق.</p>
      <label><span>البريد الإلكتروني</span><input type="email" name="e" dir="ltr" autocomplete="email"></label>
      <label><span>كلمة السر (6 أحرف أو أكثر)</span><input type="password" name="p" dir="ltr" autocomplete="current-password"></label>
      <p class="err"></p>
      <div class="btns"><button type="button" data-x>إلغاء</button><button type="button" data-up>حساب جديد</button><button type="submit" class="pri">دخول</button></div></form>`;
    document.body.append(dlg);
    const f = dlg.querySelector("form"), err = dlg.querySelector(".err");
    const go = async (signup) => {
      const email = f.e.value.trim(), password = f.p.value;
      if (!email || password.length < 6) { err.textContent = "اكتب البريد وكلمة سر من 6 أحرف أو أكثر"; return; }
      err.textContent = "جاري…";
      const r = signup ? await sb.auth.signUp({ email, password }) : await sb.auth.signInWithPassword({ email, password });
      if (r.error) { err.textContent = /invalid login/i.test(r.error.message) ? "البريد أو كلمة السر خطأ" : /registered/i.test(r.error.message) ? "هذا البريد له حساب، اضغط دخول" : r.error.message; return; }
      if (signup && !r.data.session) { err.textContent = "أرسلنا رابط تأكيد إلى بريدك. افتحه ثم ارجع واضغط دخول."; return; }
      location.reload();
    };
    f.addEventListener("submit", (e) => { e.preventDefault(); go(false); });
    dlg.querySelector("[data-up]").addEventListener("click", () => go(true));
    dlg.querySelector("[data-x]").addEventListener("click", () => dlg.close());
    btn.addEventListener("click", async () => {
      if (s) { await sb.auth.signOut(); location.reload(); }
      else { err.textContent = ""; dlg.showModal(); }
    });
  });

  if ("serviceWorker" in navigator) addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
})();
