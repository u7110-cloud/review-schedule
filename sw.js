/* 復習スケジュール Service Worker
   画面（index.html等）を端末に保存してオフラインでも開けるようにする。
   オンライン時は裏で新しい版を取りに行く（stale-while-revalidate）ので、
   古い画面に固定されない。次に開いたときに新しい版になる。 */
"use strict";
var CACHE = "review-app-v14-20261221";
var PREFIX = "review-app-";
var PRECACHE = ["./", "./index.html", "./config.js", "./icon.svg", "./offline.js", "./manifest.webmanifest"];
// このSWが担当するパス。これ以外（他アプリ）には手を出さない。
var SCOPE_PATH = "/review-schedule/";
var EXCLUDE = ["/review-schedule/score/", "/review-schedule/planner/"];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE)
      .then(function (cache) { return cache.addAll(PRECACHE); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys
        .filter(function (k) { return k.indexOf(PREFIX) === 0 && k !== CACHE; })
        .map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

function inScope(url) {
  if (url.pathname.indexOf(SCOPE_PATH) !== 0) return false;
  for (var i = 0; i < EXCLUDE.length; i++) {
    if (url.pathname.indexOf(EXCLUDE[i]) === 0) return false;
  }
  return true;
}

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  var isCdn = url.hostname === "cdn.jsdelivr.net";
  if (!isCdn && (url.origin !== self.location.origin || !inScope(url))) return;
  event.respondWith(
    caches.open(CACHE).then(function (cache) {
      return cache.match(req, { ignoreSearch: req.mode === "navigate" }).then(function (cached) {
        var network = fetch(req, req.mode === "navigate" ? { cache: "no-cache" } : undefined).then(function (res) {
          if (res && res.ok) cache.put(req, res.clone());
          return res;
        }).catch(function () { return cached; });
        // ページ自体は新しい版を優先（古い画面に固定されないように）。
        // オフライン時はキャッシュで開く。それ以外はキャッシュ優先＋裏で更新。
        if (req.mode === "navigate") return network.then(function (res) { return res || cached; });
        return cached || network;
      });
    })
  );
});
