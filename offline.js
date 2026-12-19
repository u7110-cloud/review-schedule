/* オフライン対応（復習スケジュール / 過去問成績記録 / 1日プランナー共通）
   - Supabase REST への変更（POST/PATCH/DELETE）を横取りし、オフライン時や
     通信失敗時は端末のキュー（localStorage）に溜めて、オンライン復帰時と
     起動時に順番に自動送信する。
   - GET の成功応答を端末に保存し、オフライン起動時に最後のデータを表示する。
   - insert には端末側で UUID を振ってから送るので、オフラインで作った行を
     そのまま undo（削除）したり編集したりしても、同期後にIDがずれない。
   アプリ本体のスクリプトより前に読み込むこと（fetch を差し替えるため）。 */
(function () {
  "use strict";
  var SUPABASE_URL = window.SUPABASE_URL || "";
  var ANON_KEY = window.SUPABASE_ANON_KEY || "";
  var QUEUE_KEY = "offlineQueueV1";
  var CACHE_KEY = "offlineGetCacheV1";
  // id 列を持つテーブル（insert 時に UUID を注入してよいもの）
  var ID_TABLES = {
    review_items: 1, review_completions: 1, score_exams: 1,
    planner_priorities: 1, planner_missions: 1, planner_blocks: 1,
    planner_review_dismissals: 1
  };

  /* ---------- 保存 ---------- */
  function readJSON(key, fallback) {
    try {
      var v = localStorage.getItem(key);
      return v ? JSON.parse(v) : fallback;
    } catch (e) { return fallback; }
  }
  function writeJSON(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
  }
  var queue = readJSON(QUEUE_KEY, []);
  if (!Array.isArray(queue)) queue = [];
  var getCache = readJSON(CACHE_KEY, {});
  if (!getCache || typeof getCache !== "object") getCache = {};
  function saveQueue() { writeJSON(QUEUE_KEY, queue); updatePill(); }
  function saveCache() { writeJSON(CACHE_KEY, getCache); }

  /* ---------- 表示（未送信バッジ） ---------- */
  var pill = null, pillTimer = null, lastFlushFailed = false;
  function ensurePill() {
    if (pill || !document.body) return;
    pill = document.createElement("div");
    pill.id = "offlinePill";
    pill.setAttribute("role", "status");
    pill.style.cssText = "position:fixed;top:calc(8px + env(safe-area-inset-top));left:50%;" +
      "transform:translateX(-50%);z-index:200;background:#111827;color:#fff;" +
      "border-radius:999px;padding:8px 16px;font-size:.88rem;font-weight:700;" +
      "box-shadow:0 6px 24px rgba(0,0,0,.3);display:none;max-width:94vw;text-align:center";
    document.body.appendChild(pill);
  }
  function updatePill(message) {
    ensurePill();
    if (!pill) return;
    clearTimeout(pillTimer);
    var text = "";
    if (message) {
      text = message;
      pillTimer = setTimeout(function () { updatePill(); }, 4000);
    } else if (!navigator.onLine) {
      text = "📴 オフライン" + (queue.length ? "（未送信" + queue.length + "件）" : "");
    } else if (queue.length) {
      text = lastFlushFailed
        ? "未送信" + queue.length + "件（送信できませんでした。ネットを確認してください）"
        : "未送信" + queue.length + "件を送信中…";
    }
    pill.textContent = text;
    pill.style.display = text ? "block" : "none";
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { updatePill(); });
  }

  /* ---------- ユーティリティ ---------- */
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
  }
  function tableOf(url) {
    var m = /\/rest\/v1\/([a-z_]+)/.exec(url);
    return m ? m[1] : "";
  }
  function isRest(url) {
    return SUPABASE_URL && url.indexOf(SUPABASE_URL + "/rest/v1/") === 0;
  }
  function currentAccessToken() {
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && /^sb-.*-auth-token$/.test(k)) {
          var v = JSON.parse(localStorage.getItem(k));
          if (v && v.access_token) return v.access_token;
          if (Array.isArray(v) && v[0]) return v[0];
        }
      }
    } catch (e) {}
    return null;
  }
  // insert ボディに id が無ければ注入する（同期後のIDずれ防止）
  function injectIds(url, method, bodyText) {
    if (method !== "POST" || !ID_TABLES[tableOf(url)] || !bodyText) return bodyText;
    try {
      var body = JSON.parse(bodyText);
      var changed = false;
      var addId = function (row) {
        if (row && typeof row === "object" && !row.id) { row.id = uuid(); changed = true; }
      };
      if (Array.isArray(body)) body.forEach(addId); else addId(body);
      return changed ? JSON.stringify(body) : bodyText;
    } catch (e) { return bodyText; }
  }
  // オフラインで受け付けた変更への、PostgREST 風の成功応答
  function fakeResponse(method, bodyText, prefer, accept) {
    var wantsRows = /return=representation/.test(prefer || "");
    if (!wantsRows) {
      return new Response(null, { status: method === "POST" ? 201 : 204 });
    }
    var now = new Date().toISOString();
    var rows = [];
    try {
      var body = bodyText ? JSON.parse(bodyText) : null;
      var list = Array.isArray(body) ? body : (body ? [body] : []);
      rows = list.map(function (row) {
        var out = { done: false, created_at: now, updated_at: now };
        Object.keys(row || {}).forEach(function (k) { out[k] = row[k]; });
        return out;
      });
    } catch (e) {}
    var single = /vnd\.pgrst\.object/.test(accept || "");
    var payload = single ? (rows[0] || {}) : rows;
    return new Response(JSON.stringify(payload), {
      status: method === "POST" ? 201 : 200,
      headers: { "Content-Type": "application/json" }
    });
  }
  function cachedGetResponse(url) {
    var hit = getCache[url];
    if (!hit) return null;
    return new Response(hit.body, {
      status: 200,
      headers: { "Content-Type": hit.ct || "application/json" }
    });
  }

  /* ---------- キュー送信 ---------- */
  var flushing = false;
  var realFetch = window.fetch.bind(window);
  function flushQueue() {
    if (flushing || !queue.length || !navigator.onLine) { updatePill(); return; }
    flushing = true;
    updatePill();
    var sent = 0;
    var step = function () {
      if (!queue.length) {
        flushing = false;
        lastFlushFailed = false;
        saveQueue();
        if (sent > 0) {
          updatePill("✓ 同期しました（" + sent + "件）");
          // 画面を最新データに合わせる（各アプリの更新ボタンを使う）
          var btn = document.getElementById("refreshBtn");
          if (btn && !btn.disabled) setTimeout(function () { btn.click(); }, 300);
        }
        return;
      }
      var entry = queue[0];
      var headers = {
        "apikey": ANON_KEY,
        "Authorization": "Bearer " + (currentAccessToken() || ANON_KEY),
        "Content-Type": "application/json"
      };
      if (entry.prefer) headers["Prefer"] = entry.prefer;
      if (entry.accept) headers["Accept"] = entry.accept;
      realFetch(entry.url, {
        method: entry.method, headers: headers, body: entry.body || undefined
      }).then(function (res) {
        // 409 = 既に反映済み（同じIDの再送など）として先へ進める
        if (res.ok || (entry.method === "POST" && res.status === 409)) {
          queue.shift();
          sent++;
          writeJSON(QUEUE_KEY, queue);
          step();
        } else {
          flushing = false;
          lastFlushFailed = true;
          updatePill();
        }
      }).catch(function () {
        flushing = false;
        lastFlushFailed = true;
        updatePill();
      });
    };
    step();
  }

  /* ---------- fetch 差し替え ---------- */
  window.fetch = function (input, init) {
    var url = typeof input === "string" ? input : (input && input.url) || "";
    var method = ((init && init.method) || (input && input.method) || "GET").toUpperCase();
    if (!isRest(url)) return realFetch(input, init);

    var headers = new Headers((init && init.headers) || (input && input.headers) || {});
    var prefer = headers.get("prefer") || "";
    var accept = headers.get("accept") || "";

    if (method === "GET" || method === "HEAD") {
      if (!navigator.onLine) {
        var cached = cachedGetResponse(url);
        if (cached) return Promise.resolve(cached);
      }
      return realFetch(input, init).then(function (res) {
        if (res.ok && method === "GET") {
          res.clone().text().then(function (text) {
            if (text.length < 1500000) {
              getCache[url] = {
                body: text,
                ct: res.headers.get("content-type") || "application/json",
                ts: Date.now()
              };
              saveCache();
            }
          }).catch(function () {});
        }
        return res;
      }).catch(function (err) {
        var fallback = cachedGetResponse(url);
        if (fallback) return fallback;
        throw err;
      });
    }

    // 変更系
    var bodyText = init && typeof init.body === "string" ? init.body : null;
    bodyText = injectIds(url, method, bodyText);
    var sendInit = init;
    if (bodyText !== null && init && init.body !== bodyText) {
      sendInit = Object.assign({}, init, { body: bodyText });
    }
    var enqueue = function () {
      queue.push({
        url: url, method: method, body: bodyText,
        prefer: prefer, accept: accept, ts: Date.now()
      });
      saveQueue();
      return fakeResponse(method, bodyText, prefer, accept);
    };
    if (!navigator.onLine) return Promise.resolve(enqueue());
    return realFetch(input, sendInit).catch(function () {
      // 通信失敗（オフライン等）→ 溜めて成功として扱う。
      // HTTPエラー応答（競合・権限など）はそのままアプリに返す。
      return enqueue();
    });
  };

  /* ---------- 起動・復帰時の送信 ---------- */
  window.addEventListener("online", function () { updatePill(); flushQueue(); });
  window.addEventListener("offline", function () { updatePill(); });
  setInterval(function () { if (queue.length) flushQueue(); }, 20000);
  setTimeout(flushQueue, 1500);
  window.__offlineQueueLength = function () { return queue.length; };
  window.__flushOfflineQueue = flushQueue;

  /* ---------- Service Worker 登録 ---------- */
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("sw.js").catch(function () {});
    });
  }
})();
