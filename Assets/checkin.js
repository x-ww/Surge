/**
 * Checkin — Surge script for V2EX / NodeSeek daily check-in.
 *
 * Triggered by Surge's "engine-started" event (whenever you turn Surge on),
 * with one fallback cron wake at 23:07. Both sites are handled concurrently.
 *  - On the first run of each day, a random target second (00:00:00-23:59:59
 *    Asia/Shanghai) is picked with Math.random and persisted.
 *  - Each Surge start before the target exits without any network request.
 *  - The first Surge start at/after the target signs in; on success,
 *    { claimed, day, target, attempts: 0 } is persisted and later starts that
 *    day exit silently without any request.
 *  - A failure persists attempts + 1; a later Surge start the same day retries,
 *    up to 3 attempts per day. Intermediate event failures are silent: a
 *    failure notifies only on manual run, fallback cron, or the 3rd failure.
 *  - Manual runs retry immediately.
 *  - The 23:07 fallback cron (detected via $cronexp) ignores the target and the
 *    3-attempt cap, so the day is still attempted if no Surge start happened
 *    after the random target (e.g. Surge stayed on all day).
 *  - Notifications: at most one aggregated banner per run, status-first titles,
 *    short bodies; missing-cookie notice is sent at most once per day for
 *    automatic runs (manual runs always report).
 *
 * Argument layout (joined by "|||"):
 *   v2ex_cookie ||| nodeseek_cookie ||| policy ||| user_agent
 *
 * Cookie sources:
 *  1. captured from Safari by the module's http-request script (persisted in
 *     $persistentStore key x-ww.checkin.capture.<svc>, together with Safari's
 *     User-Agent) — preferred, so V2EX PB3_SESSION / NodeSeek cf_clearance stay fresh;
 *  2. module argument v2ex_cookie / nodeseek_cookie — fallback when capture has
 *     not happened yet (or MITM is disabled; also covers MITM-off manual use).
 * Captured User-Agent is used when a captured cookie is selected; user_agent
 * module argument overrides it.
 *
 * Manual trigger (long-press in Surge, Shortcuts, script editor) sets $trigger
 * and skips the target/attempt checks (still respects "claimed today").
 * Cookies must never be placed in this file; only in the local module parameters.
 */

(function () {
  "use strict";

  var ARG_SEP = "|||";
  var TZ_OFFSET_MS = 8 * 60 * 60 * 1000; // Asia/Shanghai, matches QingLong
  var SECONDS_PER_DAY = 24 * 60 * 60;
  var MAX_ATTEMPTS = 3;
  var REQUEST_TIMEOUT = 15; // seconds
  var DEFAULT_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15";
  var V2EX_BASE = "https://www.v2ex.com";
  var NODESEEK_BASE = "https://www.nodeseek.com";
  var DONE_HINTS = ["已完成签到", "已经签到", "已签到", "请勿重复"];
  var STORE_KEYS = {
    v2ex: "x-ww.checkin.v2ex",
    nodeseek: "x-ww.checkin.nodeseek",
  };
  var MISSING_KEYS = {
    v2ex: "x-ww.checkin.notice.v2ex",
    nodeseek: "x-ww.checkin.notice.nodeseek",
  };
  var SERVICE_LABELS = { v2ex: "V2EX", nodeseek: "NodeSeek" };
  var SITE_HOSTS = { v2ex: "v2ex.com", nodeseek: "nodeseek.com" };
  var CAPTURE_KEYS = {
    v2ex: "x-ww.checkin.capture.v2ex",
    nodeseek: "x-ww.checkin.capture.nodeseek",
  };

  var hasOwn = Object.prototype.hasOwnProperty;

  // ---------- arguments ----------

  var cleanArg = function (value) {
    if (typeof value !== "string") return "";
    var text = value.trim();
    if (!text) return "";
    // Module argument default "-" means unset; Surge may also leave an
    // unresolved placeholder literally when a parameter was never configured.
    if (text === "-" || /^\{\{\{[^}]+\}\}\}$/.test(text)) return "";
    return text;
  };

  var parts = (typeof $argument === "string" ? $argument : "").split(ARG_SEP);
  var argAt = function (index) {
    return index < parts.length ? cleanArg(parts[index]) : "";
  };

  var v2exCookieRaw = argAt(0);
  var nodeseekCookieRaw = argAt(1);
  var policy = argAt(2);
  var userAgentArg = argAt(3);

  // Manual invocations (editor / Shortcuts / long-press) set $trigger; cron
  // runs get $cronexp, event runs get $event. Only affects an extra local
  // "already done" notice and whether the fallback cron bypasses target/attempts.
  var manual = typeof $trigger === "string" && $trigger.length > 0;
  var fallback = typeof $cronexp !== "undefined" && typeof $event === "undefined";

  // ---------- basics ----------

  var pad2 = function (n) {
    return n < 10 ? "0" + n : String(n);
  };

  var errorText = function (err) {
    if (!err) return "";
    if (typeof err === "string") return err;
    if (typeof err.message === "string" && err.message) return err.message;
    return String(err);
  };

  var log = function (svc, message) {
    if (typeof console !== "undefined" && typeof console.log === "function") {
      console.log("[checkin:" + svc + "] " + message);
    }
  };

  var postNotification = function (title, body) {
    try {
      if (typeof $notification !== "undefined" && typeof $notification.post === "function") {
        $notification.post(title, "", body);
      }
    } catch (_) {}
  };

  var cnNow = function () {
    var d = new Date(Date.now() + TZ_OFFSET_MS);
    var day = d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
    return {
      day: day,
      compactDay: day.replace(/-/g, ""),
      secOfDay: d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds(),
    };
  };

  var fmtTimeOfDay = function (sec) {
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    return pad2(h) + ":" + pad2(m) + ":" + pad2(s);
  };

  // ---------- persistent state ----------

  var loadState = function (key) {
    try {
      if (typeof $persistentStore === "undefined") return {};
      var raw = $persistentStore.read(key);
      if (!raw) return {};
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  };

  var saveState = function (key, state) {
    try {
      if (typeof $persistentStore === "undefined") return false;
      var ok = $persistentStore.write(JSON.stringify(state), key);
      if (ok === false) log("state", "状态写入失败，本次状态不会持久化");
      return ok !== false;
    } catch (err) {
      log("state", "状态写入异常: " + errorText(err));
      return false;
    }
  };

  // Missing-cookie notification: at most once per day for automatic runs.
  var markMissingNotified = function (svc, day) {
    try {
      if (typeof $persistentStore === "undefined") return true;
      var key = MISSING_KEYS[svc];
      if ($persistentStore.read(key) === day) return false;
      $persistentStore.write(day, key);
      return true;
    } catch (_) {
      return true;
    }
  };

  // ---------- HTTP / cookies ----------

  var httpRequest = function (svc, method, url, headers) {
    return new Promise(function (resolve) {
      var options = {
        url: url,
        headers: headers,
        timeout: REQUEST_TIMEOUT,
        "auto-cookie": false,
      };
      if (policy) options.policy = policy;
      var settled = false;
      var callback = function (error, response, body) {
        if (settled) return;
        settled = true;
        resolve({
          error: error ? errorText(error) : "",
          status: response && typeof response.status === "number" ? response.status : 0,
          headers: response && response.headers && typeof response.headers === "object" ? response.headers : {},
          body: typeof body === "string" ? body : (body == null ? "" : String(body)),
        });
      };
      try {
        if (method === "POST") {
          options.body = "";
          $httpClient.post(options, callback);
        } else {
          $httpClient.get(options, callback);
        }
      } catch (err) {
        if (settled) return;
        settled = true;
        resolve({ error: errorText(err), status: 0, headers: {}, body: "" });
      }
    });
  };

  var parseCookieMap = function (raw) {
    var map = Object.create(null);
    var pieces = String(raw || "").split(";");
    for (var i = 0; i < pieces.length; i += 1) {
      var piece = pieces[i].trim();
      if (!piece) continue;
      var eq = piece.indexOf("=");
      if (eq <= 0) continue;
      var name = piece.slice(0, eq).trim();
      var value = piece.slice(eq + 1).trim();
      if (name) map[name] = value;
    }
    return map;
  };

  var cookieHeader = function (map) {
    var out = [];
    for (var name in map) {
      if (hasOwn.call(map, name)) out.push(name + "=" + map[name]);
    }
    return out.join("; ");
  };

  var normalizeCookie = function (raw, kind) {
    var text = cleanArg(raw);
    if (text.toLowerCase().indexOf("cookie:") === 0) text = text.slice(7).trim();
    if (text.length >= 2) {
      var first = text.charAt(0);
      var last = text.charAt(text.length - 1);
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        text = text.slice(1, -1).trim();
      }
    }
    if (!text) return { error: "未设置 Cookie" };
    // V2EX accepts a bare A2 value; mirror the QingLong normalization.
    if (kind === "v2ex" && text.indexOf(";") < 0 && !/^[A-Za-z0-9_.\-]+\s*=/.test(text)) {
      text = "A2=" + text;
    }
    var map = parseCookieMap(text);
    if (!Object.keys(map).length) return { error: "登录状态格式无效，请用 Safari 登录访问一次 " + SITE_HOSTS[kind] };
    if (kind === "nodeseek" && !map.session) {
      return { error: "尚未抓取到有效登录状态（缺少 session），请用 Safari 登录访问一次 nodeseek.com" };
    }
    return { map: map };
  };

  // $httpClient has no shared cookie jar here (auto-cookie=false); consume
  // Set-Cookie from responses explicitly so V2EX's PB3_SESSION can be sent back.
  var absorbSetCookie = function (map, headers) {
    if (!headers || typeof headers !== "object") return;
    var values = [];
    var keys = Object.keys(headers);
    for (var i = 0; i < keys.length; i += 1) {
      if (keys[i].toLowerCase() !== "set-cookie") continue;
      var value = headers[keys[i]];
      if (Array.isArray(value)) {
        for (var j = 0; j < value.length; j += 1) values.push(String(value[j]));
      } else if (value != null) {
        values.push(String(value));
      }
    }
    for (var k = 0; k < values.length; k += 1) {
      // Expires contains a comma; split only before the next cookie name.
      var cookies = values[k].split(/,(?=\s*[A-Za-z0-9_.\-]+\s*=)/);
      for (var n = 0; n < cookies.length; n += 1) {
        var segments = cookies[n].split(";");
        var first = segments[0].trim();
        var eq = first.indexOf("=");
        if (eq <= 0) continue;
        var name = first.slice(0, eq).trim();
        var val = first.slice(eq + 1).trim();
        if (!name) continue;
        var attrs = segments.slice(1).join(";");
        if (!val || /max-age\s*=\s*0\b/i.test(attrs)) {
          delete map[name];
        } else {
          map[name] = val;
        }
      }
    }
  };

  var isChallenge = function (text) {
    return typeof text === "string" && (
      text.indexOf("Just a moment") >= 0 || text.indexOf("challenge-platform") >= 0
    );
  };

  // ---------- V2EX ----------

  var v2exHeaders = function (map, referer, ua) {
    var headers = {
      "User-Agent": ua,
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "zh-CN,zh-Hans;q=0.9",
      "Sec-Fetch-Dest": "document",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "none",
      "Priority": "u=0, i",
      "Cookie": cookieHeader(map)
    };
    if (referer) headers.Referer = referer;
    return headers;
  };

  var v2exCheckin = async function (map, compactDay, ua) {
    var page = await httpRequest("v2ex", "GET", V2EX_BASE + "/mission/daily", v2exHeaders(map, null, ua));
    absorbSetCookie(map, page.headers);

    if (page.error) {
      log("v2ex", "任务页网络请求异常: " + page.error);
      return { ok: false, message: "请求异常，请稍后重试" };
    }
    if (page.status === 429 || isChallenge(page.body)) {
      return { ok: false, message: "Cloudflare 限流/验证，请稍后重试" };
    }
    if (page.status !== 200 || !page.body) {
      return { ok: false, message: "请求失败（HTTP " + page.status + "）" };
    }
    if (page.body.indexOf("你要查看的页面需要先登录") >= 0) {
      return { ok: false, message: "Cookie 已失效，请用 Safari 重新登录 v2ex.com" };
    }
    if (page.body.indexOf("奇奇怪怪") >= 0) {
      return { ok: false, message: "V2EX 反爬拦截，请用 Safari 访问一次刷新 Cookie" };
    }
    if (page.body.indexOf("每日登录奖励已领取") >= 0) {
      return { ok: true, already: true, detail: "今日已完成" };
    }

    var match = /redeem\?once=(\d+)/.exec(page.body);
    if (!match) return { ok: false, message: "页面结构变化，未找到签到入口" };

    var redeem = await httpRequest(
      "v2ex",
      "GET",
      V2EX_BASE + "/mission/daily/redeem?once=" + match[1],
      v2exHeaders(map, V2EX_BASE + "/mission/daily", ua)
    );
    absorbSetCookie(map, redeem.headers);

    var notes = [];
    if (redeem.error) {
      notes.push("领取请求异常: " + redeem.error);
    } else if (redeem.status === 429 || isChallenge(redeem.body)) {
      notes.push("领取响应被 Cloudflare 挡住，将通过余额页核实");
    } else if (redeem.status !== 200) {
      notes.push("领取请求 HTTP " + redeem.status);
    }
    if ((redeem.body || "").indexOf("奇奇怪怪") >= 0) {
      notes.push("V2EX 反爬拦截：会话校验失败");
    }

    var paid = /已成功领取每日登录奖励\s*(\d+)\s*铜币/.exec(redeem.body || "");
    if (paid) return { ok: true, detail: "获得 " + paid[1] + " 铜币" };
    if ((redeem.body || "").indexOf("每日登录奖励已领取") >= 0) {
      return { ok: true, already: true, detail: "今日已完成" };
    }

    var balance = await httpRequest(
      "v2ex",
      "GET",
      V2EX_BASE + "/balance",
      v2exHeaders(map, V2EX_BASE + "/mission/daily", ua)
    );
    absorbSetCookie(map, balance.headers);
    var balanceMatch = new RegExp(compactDay + " 的每日登录奖励\\s*(\\d+)\\s*铜币").exec(balance.body || "");
    if (balanceMatch) {
      return { ok: true, detail: "获得 " + balanceMatch[1] + " 铜币" };
    }
    log("v2ex", "余额页未见今日奖励（HTTP " + balance.status + "）" +
      (notes.length ? "（" + notes.join("；") + "）" : ""));
    return { ok: false, message: "签到未确认，请稍后重试" };
  };

  // ---------- NodeSeek ----------

  var nodeseekHeaders = function (map, ua) {
    return {
      "User-Agent": ua,
      "Accept": "application/json, text/plain, */*",
      "Accept-Language": "zh-CN,zh-Hans;q=0.9",
      "Referer": NODESEEK_BASE + "/",
      "Origin": NODESEEK_BASE,
      "Content-Type": "application/json",
      "Cookie": cookieHeader(map)
    };
  };

  var nodeseekCheckin = async function (map, ua) {
    var res = await httpRequest(
      "nodeseek",
      "POST",
      NODESEEK_BASE + "/api/attendance?random=true",
      nodeseekHeaders(map, ua)
    );

    if (res.error) {
      log("nodeseek", "请求异常: " + res.error);
      return { ok: false, message: "请求异常，请稍后重试" };
    }
    if (isChallenge(res.body)) {
      return { ok: false, message: "Cloudflare 验证未通过，请用 Safari 访问一次刷新 Cookie" };
    }

    var data;
    try {
      data = JSON.parse(res.body);
    } catch (_) {
      log("nodeseek", "接口返回非 JSON（HTTP " + res.status + "）: " + res.body.slice(0, 120));
      return { ok: false, message: "接口返回异常（HTTP " + res.status + "）" };
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      log("nodeseek", "接口返回异常结构: " + res.body.slice(0, 120));
      return { ok: false, message: "接口返回异常（HTTP " + res.status + "）" };
    }

    var message = String(data.message || data.msg || "").trim();
    var gain = data.gain;
    var current = data.current;

    if (data.success) {
      var detail;
      if (gain != null && current != null) detail = "获得 " + gain + " 鸡腿（当前 " + current + "）";
      else if (gain != null) detail = "获得 " + gain + " 鸡腿";
      else if (current != null) detail = "当前 " + current + " 鸡腿";
      else detail = "今日已完成";
      return { ok: true, detail: detail };
    }
    for (var i = 0; i < DONE_HINTS.length; i += 1) {
      if (message.indexOf(DONE_HINTS[i]) >= 0) {
        return { ok: true, already: true, detail: current != null ? "今日已完成（当前 " + current + "）" : "今日已完成" };
      }
    }
    if (res.status === 401 || res.status === 403 || message.toUpperCase().indexOf("USER NOT FOUND") >= 0) {
      return { ok: false, message: "Cookie 已失效，请用 Safari 重新登录 nodeseek.com" };
    }
    return { ok: false, message: "签到失败（HTTP " + res.status + "）" + (message ? "：" + message : "") };
  };

  // ---------- Safari cookie capture (http-request script) ----------

  var getHeader = function (headers, name) {
    if (!headers || typeof headers !== "object") return "";
    var target = name.toLowerCase();
    for (var key in headers) {
      if (hasOwn.call(headers, key) && key.toLowerCase() === target) {
        var value = headers[key];
        return value == null ? "" : String(value);
      }
    }
    return "";
  };

  var loadCapture = function (svc) {
    try {
      if (typeof $persistentStore === "undefined") return null;
      var raw = $persistentStore.read(CAPTURE_KEYS[svc]);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || typeof parsed.cookie !== "string" || !parsed.cookie) {
        return null;
      }
      return {
        cookie: parsed.cookie,
        ua: typeof parsed.ua === "string" ? parsed.ua : "",
        at: typeof parsed.at === "number" ? parsed.at : 0,
      };
    } catch (_) {
      return null;
    }
  };

  var saveCapture = function (svc, data) {
    try {
      if (typeof $persistentStore === "undefined") return false;
      var ok = $persistentStore.write(JSON.stringify(data), CAPTURE_KEYS[svc]);
      if (ok === false) log("capture", svc + " 捕获状态写入失败");
      return ok !== false;
    } catch (err) {
      log("capture", "捕获状态写入异常: " + errorText(err));
      return false;
    }
  };

  var captureRequest = function (request) {
    try {
      if (!request || typeof request.url !== "string") return;
      var hostMatch = /^https?:\/\/([^\/:?#]+)/i.exec(request.url);
      if (!hostMatch) return;
      var host = hostMatch[1].toLowerCase();
      var svc = "";
      if (/(?:^|\.)v2ex\.com$/.test(host)) svc = "v2ex";
      else if (/(?:^|\.)nodeseek\.com$/.test(host)) svc = "nodeseek";
      if (!svc) return;

      var headers = request.headers && typeof request.headers === "object" ? request.headers : {};
      var cookie = cleanArg(getHeader(headers, "cookie"));
      if (!cookie) return;
      var map = parseCookieMap(cookie);
      // Never overwrite a logged-in cookie with an anonymous browsing cookie.
      if (svc === "v2ex" && !map.A2) return;
      if (svc === "nodeseek" && !map.session) return;

      var normalized = cookieHeader(map);
      var ua = getHeader(headers, "user-agent");
      var prev = loadCapture(svc);
      // Some requests may omit UA; keep the last known Safari UA instead of
      // overwriting it with an empty value (which would break cf_clearance).
      if (!ua && prev && prev.ua) ua = prev.ua;
      if (prev && prev.cookie === normalized && prev.ua === ua) return;

      if (saveCapture(svc, { cookie: normalized, ua: ua, at: Date.now() })) {
        log("capture", svc + " cookie updated");
      }
    } catch (err) {
      log("capture", "捕获异常: " + errorText(err));
    }
  };

  // When this same script is loaded as http-request, Surge provides $request
  // and expects a pass-through $done({}); it must never run the check-in logic.
  if (typeof $request !== "undefined" && $request) {
    captureRequest($request);
    $done({});
    return;
  }

  // ---------- status panel (generic script, read-only) ----------

  var panelLine = function (label, state, now) {
    if (state && state.claimed === now.day) {
      var targetText = typeof state.target === "number" && isFinite(state.target)
        ? "目标 " + fmtTimeOfDay(state.target) + " · "
        : "";
      return label + "：" + targetText + "已签到";
    }
    if (!state || state.day !== now.day || typeof state.target !== "number" || !isFinite(state.target)) {
      return label + "：待下次打开 Surge 随机";
    }
    var attempts = Number(state.attempts || 0);
    var status;
    if (attempts >= MAX_ATTEMPTS) status = "已失败 " + attempts + " 次，今日不再自动重试";
    else if (now.secOfDay < state.target) status = "未到目标时刻";
    else status = attempts > 0 ? "已失败 " + attempts + " 次，下次打开 Surge 重试" : "已过目标，下次打开 Surge 签到";
    return label + "：" + fmtTimeOfDay(state.target) + " · " + status;
  };

  var showPanel = function () {
    var now = cnNow();
    $done({
      title: "签到状态",
      content: panelLine("V2EX", loadState(STORE_KEYS.v2ex), now) + "\n" +
        panelLine("NodeSeek", loadState(STORE_KEYS.nodeseek), now),
    });
  };

  if (typeof $input !== "undefined" && $input && $input.purpose === "panel") {
    showPanel();
    return;
  }

  // ---------- runner ----------

  var runService = async function (svc) {
    var isV2ex = svc === "v2ex";
    var rawCookie = isV2ex ? v2exCookieRaw : nodeseekCookieRaw;
    var key = STORE_KEYS[svc];
    var action = isV2ex ? "领取" : "签到";
    var now = cnNow();

    var captured = loadCapture(svc);
    // Prefer the cookie captured from Safari (fresh cf_clearance/PB3_SESSION);
    // module parameters remain as a manual fallback.
    var sources = [];
    if (captured && captured.cookie) sources.push(captured.cookie);
    if (rawCookie) sources.push(rawCookie);

    var cookieInfo = null;
    var chosenFromCapture = false;
    var cookieError = "";
    for (var s = 0; s < sources.length; s += 1) {
      var candidate = normalizeCookie(sources[s], svc);
      if (!candidate.error) {
        cookieInfo = candidate;
        chosenFromCapture = Boolean(captured && captured.cookie && sources[s] === captured.cookie);
        break;
      }
      cookieError = candidate.error;
    }
    if (!cookieInfo) {
      var missing = sources.length
        ? cookieError
        : "尚未抓取到登录状态，请用 Safari 登录访问一次 " + SITE_HOSTS[svc];
      log(svc, missing);
      var firstMissingToday = markMissingNotified(svc, now.day);
      return { svc: svc, type: manual || firstMissingToday ? "missing" : "silent", detail: missing };
    }

    // Keep the UA paired with the captured cookie so NodeSeek's cf_clearance
    // (bound to IP + UA) and V2EX fingerprint checks still match Safari.
    var ua = userAgentArg || (chosenFromCapture && captured && captured.ua) || DEFAULT_UA;

    var state = loadState(key);
    if (state.claimed === now.day) {
      var alreadyLocal = "今日已" + action + "（本地记录 " + now.day + "）";
      log(svc, alreadyLocal);
      return manual
        ? { svc: svc, type: "claimed", detail: "今日已完成" }
        : { svc: svc, type: "silent" };
    }

    if (state.day !== now.day || typeof state.target !== "number" || !isFinite(state.target) ||
        state.target < 0 || state.target >= SECONDS_PER_DAY || Math.floor(state.target) !== state.target) {
      state = {
        day: now.day,
        target: Math.floor(Math.random() * SECONDS_PER_DAY),
        attempts: 0,
      };
      saveState(key, state);
    }

    if (!manual && !fallback) {
      if (now.secOfDay < state.target) {
        log(svc, "今日随机目标 " + fmtTimeOfDay(state.target) + "，当前 " + fmtTimeOfDay(now.secOfDay) + " 未到，跳过（不请求接口）");
        return { svc: svc, type: "silent" };
      }
      if (Number(state.attempts || 0) >= MAX_ATTEMPTS) {
        log(svc, "今日已失败 " + state.attempts + " 次，停止重试");
        return { svc: svc, type: "silent" };
      }
    }

    var result;
    try {
      result = isV2ex
        ? await v2exCheckin(cookieInfo.map, now.compactDay, ua)
        : await nodeseekCheckin(cookieInfo.map, ua);
    } catch (err) {
      result = { ok: false, message: "脚本异常: " + errorText(err) };
    }

    if (result.ok) {
      state.claimed = now.day;
      state.attempts = 0;
      saveState(key, state);
      var successDetail = result.detail || "今日已完成";
      log(svc, "今日已" + action + "：" + successDetail);
      return { svc: svc, type: result.already ? "already" : "success", detail: successDetail };
    }

    var attemptsNow = Number(state.attempts || 0) + 1;
    state.attempts = attemptsNow;
    saveState(key, state);
    var canAutoRetry = !fallback && attemptsNow < MAX_ATTEMPTS;
    log(svc, result.message + "（今日第 " + attemptsNow + " 次失败" +
      (canAutoRetry ? "，下次打开 Surge 时自动重试" : "，今日不再自动重试") + "）");
    var shouldNotifyFailure = manual || fallback || attemptsNow >= MAX_ATTEMPTS;
    return shouldNotifyFailure
      ? { svc: svc, type: "failed", detail: result.message }
      : { svc: svc, type: "silent" };
  };

  var isOkOutcome = function (o) {
    return o.type === "success" || o.type === "already" || o.type === "claimed";
  };

  // One notification per run: aggregate both sites, use status-first titles,
  // keep bodies short, and avoid technical "local record" wording.
  var notifyOutcomes = function (outcomes) {
    var list = [];
    for (var i = 0; i < outcomes.length; i += 1) {
      if (outcomes[i] && outcomes[i].type !== "silent") list.push(outcomes[i]);
    }
    if (!list.length) return;

    var title = "";
    var content = "";
    if (list.length === 1) {
      var o = list[0];
      var label = SERVICE_LABELS[o.svc];
      if (o.type === "success") {
        title = label + " 签到成功";
        content = o.detail || "今日已完成";
      } else if (o.type === "already") {
        title = label + " 已签到";
        content = o.detail || "今日已完成";
      } else if (o.type === "claimed") {
        title = "今日已签到";
        content = label + " 已完成";
      } else if (o.type === "missing") {
        title = label + " 未配置";
        content = o.detail;
      } else {
        title = label + " 签到失败";
        content = o.detail || "请稍后重试";
      }
    } else {
      var allOk = true;
      var allCompleted = true;
      var names = [];
      for (var j = 0; j < list.length; j += 1) {
        if (!isOkOutcome(list[j])) allOk = false;
        if (!(list[j].type === "already" || list[j].type === "claimed")) allCompleted = false;
        names.push(SERVICE_LABELS[list[j].svc]);
      }
      if (allOk && allCompleted) {
        title = "今日已签到";
        content = names.join("、") + " 均已完成";
      } else {
        title = allOk ? "签到完成" : "签到未完成";
        var lines = [];
        for (var k = 0; k < list.length; k += 1) {
          lines.push(SERVICE_LABELS[list[k].svc] + "：" + (list[k].detail || "未完成"));
        }
        content = lines.join("\n");
      }
    }
    postNotification(title, content);
  };

  var safeRun = async function (svc) {
    try {
      return await runService(svc);
    } catch (err) {
      log(svc, "脚本异常: " + errorText(err));
      return { svc: svc, type: "failed", detail: "脚本异常，请查看 Surge 日志" };
    }
  };

  var main = async function () {
    var outcomes = await Promise.all([safeRun("v2ex"), safeRun("nodeseek")]);
    notifyOutcomes(outcomes);
  };

  main().then(
    function () { $done(); },
    function (err) {
      log("main", errorText(err));
      try { $done(); } catch (_) {}
    }
  );
})();
