/**
 * Checkin — Surge cron script for V2EX / NodeSeek daily check-in.
 *
 * Ported from the QingLong scripts (v2ex_checkin.py / nodeseek_checkin.py):
 *  - daily random target minute derived from (date, cookie seed), fixed once persisted
 *  - cron only wakes every 10 minutes; before target / after max attempts / during
 *    failure cooldown it exits without any network request
 *  - up to 3 attempts per day, 20-minute cooldown after a failed attempt
 *  - 1-45s random jitter before the first request
 *  - state persisted in $persistentStore (not in this file, not in the repo)
 *
 * Argument layout (joined by "|||"):
 *   v2ex_cookie ||| nodeseek_cookie ||| v2ex_window ||| nodeseek_window ||| policy ||| user_agent
 *
 * Cookie sources:
 *  1. captured from Safari by the module's http-request script (persisted in
 *     $persistentStore key x-ww.checkin.capture.<svc>, together with Safari's
 *     User-Agent) — preferred, so V2EX PB3_SESSION / NodeSeek cf_clearance stay fresh;
 *  2. module argument v2ex_cookie / nodeseek_cookie — fallback when capture has
 *     not happened yet (or MITM is disabled).
 * Captured User-Agent is used when a captured cookie is selected; user_agent
 * module argument overrides it.
 *
 * Manual trigger (long-press in Surge, Shortcuts, script editor) sets $trigger and
 * behaves like V2EX_FORCE=1 in the QingLong scripts: skips the target-time check
 * and jitter. It still respects the local "claimed today" state.
 * Cookies must never be placed in this file; only in the local module parameters.
 */

(function () {
  "use strict";

  var ARG_SEP = "|||";
  var TZ_OFFSET_MS = 8 * 60 * 60 * 1000; // Asia/Shanghai, matches QingLong
  var DEFAULT_WINDOW = "08:00-17:50";
  // Must match the module's cron expression "*/10 8-17 * * *".
  var SCHEDULE_START = 8 * 60;
  var SCHEDULE_END = 17 * 60 + 50;
  var MAX_ATTEMPTS = 3;
  var RETRY_MINUTES = 20;
  var REQUEST_TIMEOUT = 15; // seconds
  var JITTER_LOW = 1;
  var JITTER_HIGH = 45;
  var DEFAULT_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15";
  var V2EX_BASE = "https://www.v2ex.com";
  var NODESEEK_BASE = "https://www.nodeseek.com";
  var DONE_HINTS = ["已完成签到", "已经签到", "已签到", "请勿重复"];
  var STORE_KEYS = {
    v2ex: "x-ww.checkin.v2ex",
    nodeseek: "x-ww.checkin.nodeseek",
  };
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
  var v2exWindowRaw = argAt(2);
  var nodeseekWindowRaw = argAt(3);
  var policy = argAt(4);
  var userAgentArg = argAt(5);

  // Manual invocations (editor / Shortcuts / long-press) set $trigger; cron
  // timer runs do not. Treat manual runs as force for easy testing.
  var force = typeof $trigger === "string" && $trigger.length > 0;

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

  var notify = function (svc, message) {
    var title = svc === "v2ex" ? "V2EX 签到" : "NodeSeek 签到";
    try {
      if (typeof $notification !== "undefined" && typeof $notification.post === "function") {
        $notification.post(title, "", message);
      }
    } catch (_) {}
  };

  var cnNow = function () {
    var epoch = Date.now();
    var d = new Date(epoch + TZ_OFFSET_MS);
    var day = d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
    return {
      sec: Math.floor(epoch / 1000),
      day: day,
      compactDay: day.replace(/-/g, ""),
      minute: d.getUTCHours() * 60 + d.getUTCMinutes(),
    };
  };

  var fmtMinute = function (minutes) {
    return pad2(Math.floor(minutes / 60)) + ":" + pad2(minutes % 60);
  };

  var sleep = function (ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  };

  var randomInt = function (low, high) {
    return low + Math.floor(Math.random() * (high - low + 1));
  };

  // ---------- window / target time ----------

  var parseWindow = function (raw) {
    var text = raw || DEFAULT_WINDOW;
    var m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(text);
    if (!m) {
      return { error: "时间窗口格式应为 HH:MM-HH:MM，收到 " + text };
    }
    var sm = Number(m[2]);
    var em = Number(m[4]);
    var start = Number(m[1]) * 60 + sm;
    var end = Number(m[3]) * 60 + em;
    if (sm >= 60 || em >= 60 || start < 0 || end > 1440 || start >= end) {
      return { error: "时间窗口不合法（结束时刻必须晚于开始时刻）：" + text };
    }
    if (start < SCHEDULE_START || end > SCHEDULE_END) {
      return { error: "时间窗口需落在 08:00-17:50 内（与模块 cron 一致）：" + text };
    }
    return { start: start, end: end, text: fmtMinute(start) + "-" + fmtMinute(end) };
  };

  // Deterministic 32-bit mixer used only to spread the daily target minute.
  // The seed is the user's cookie (unpredictable to outsiders), so this does
  // not need cryptographic strength; it only needs to vary by day and seed.
  var dailyOffset = function (seed, day) {
    var text = seed + "\n" + day;
    var h1 = 0xdeadbeef;
    var h2 = 0x41c6ce57;
    for (var i = 0; i < text.length; i += 1) {
      var c = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761);
      h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h1 ^ h2) >>> 0;
  };

  var targetMinute = function (day, seed, start, end) {
    return start + (dailyOffset(seed, day) % (end - start));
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

  var cooldownLeft = function (state, now, day) {
    if (state.attemptsDay !== day || !state.attempts) return 0;
    var last = Number(state.lastAttempt || 0);
    if (!isFinite(last) || last <= 0) return 0;
    return Math.max(0, Math.floor(RETRY_MINUTES * 60 - (now.sec - last)));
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
    if (!Object.keys(map).length) return { error: "Cookie 格式无效" };
    if (kind === "nodeseek" && !map.session) {
      return { error: "Cookie 中缺少 session，请从 Safari Network 复制完整 Cookie" };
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
      "Cookie": cookieHeader(map),
    };
    if (referer) headers.Referer = referer;
    return headers;
  };

  var v2exCheckin = async function (map, compactDay, ua) {
    var page = await httpRequest("v2ex", "GET", V2EX_BASE + "/mission/daily", v2exHeaders(map, null, ua));
    absorbSetCookie(map, page.headers);

    if (page.error) return { ok: false, message: "任务页网络请求异常: " + page.error };
    if (page.status === 429 || isChallenge(page.body)) {
      return { ok: false, message: "Cloudflare 限流/挑战（HTTP " + page.status + " 或验证页）" };
    }
    if (page.status !== 200 || !page.body) {
      return { ok: false, message: "任务页请求失败 HTTP " + page.status };
    }
    if (page.body.indexOf("你要查看的页面需要先登录") >= 0) {
      return { ok: false, message: "Cookie 已失效（未登录），请更新 v2ex_cookie" };
    }
    if (page.body.indexOf("奇奇怪怪") >= 0) {
      return { ok: false, message: "V2EX 反爬拦截：浏览器指纹校验失败，请提供 Safari 网络请求里的完整 Cookie（含 PB3_SESSION）" };
    }
    if (page.body.indexOf("每日登录奖励已领取") >= 0) {
      return { ok: true, already: true, message: "今日已领取（页面显示）" };
    }

    var match = /redeem\?once=(\d+)/.exec(page.body);
    if (!match) return { ok: false, message: "未找到 once，页面结构可能已变更" };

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
    if (paid) return { ok: true, message: "签到成功，获得 " + paid[1] + " 铜币" };
    if ((redeem.body || "").indexOf("每日登录奖励已领取") >= 0) {
      return { ok: true, message: "签到成功（页面显示今日已领取）" };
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
      return { ok: true, message: "签到成功（余额页确认，获得 " + balanceMatch[1] + " 铜币）" };
    }
    var suffix = notes.length ? "（" + notes.join("；") + "）" : "";
    return { ok: false, message: "余额页未见今日奖励（HTTP " + balance.status + "）" + suffix };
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
      "Cookie": cookieHeader(map),
    };
  };

  var nodeseekCheckin = async function (map, ua) {
    var res = await httpRequest(
      "nodeseek",
      "POST",
      NODESEEK_BASE + "/api/attendance?random=true",
      nodeseekHeaders(map, ua)
    );

    if (res.error) return { ok: false, message: "请求异常: " + res.error };
    if (isChallenge(res.body)) {
      return {
        ok: false,
        message: "Cloudflare 挑战页（HTTP " + res.status + "）：通常是 Cookie 里的 cf_clearance 过期，或与当前出口 IP/User-Agent 不匹配，请从 Safari 重新复制完整 Cookie 并保持同一出口策略",
      };
    }

    var data;
    try {
      data = JSON.parse(res.body);
    } catch (_) {
      return { ok: false, message: "接口返回非 JSON（HTTP " + res.status + "）: " + res.body.slice(0, 120) };
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { ok: false, message: "接口返回异常结构: " + res.body.slice(0, 120) };
    }

    var message = String(data.message || data.msg || "").trim();
    var gain = data.gain;
    var current = data.current;

    if (data.success) {
      var tail = current != null ? "，当前 " + current + " 鸡腿" : "";
      return { ok: true, message: gain != null ? "签到成功，获得 " + gain + " 鸡腿" + tail : "签到成功" + tail };
    }
    for (var i = 0; i < DONE_HINTS.length; i += 1) {
      if (message.indexOf(DONE_HINTS[i]) >= 0) {
        var doneTail = current != null ? "（当前 " + current + " 鸡腿）" : "";
        return { ok: true, already: true, message: "今日已签到" + doneTail + (message ? "：" + message : "") };
      }
    }
    if (res.status === 401 || res.status === 403 || message.toUpperCase().indexOf("USER NOT FOUND") >= 0) {
      return { ok: false, message: "登录态无效（HTTP " + res.status + "）：Cookie 缺少有效的 session 或已过期" };
    }
    return { ok: false, message: "签到失败（HTTP " + res.status + "）" + (message ? ": " + message : "") };
  };

  // ---------- runner ----------

  var runService = async function (svc) {
    var isV2ex = svc === "v2ex";
    var rawCookie = isV2ex ? v2exCookieRaw : nodeseekCookieRaw;
    var windowRaw = isV2ex ? v2exWindowRaw : nodeseekWindowRaw;
    var key = STORE_KEYS[svc];
    var action = isV2ex ? "领取" : "签到";

    var now = cnNow();
    var day = now.day;

    var captured = loadCapture(svc);

    // Prefer the cookie captured from Safari (fresh cf_clearance/PB3_SESSION);
    // module parameters remain as a manual fallback.
    var sources = [];
    if (captured && captured.cookie) sources.push(captured.cookie);
    if (rawCookie) sources.push(rawCookie);

    var cookieInfo = null;
    var chosenCookie = "";
    var chosenFromCapture = false;
    var cookieError = "";
    for (var s = 0; s < sources.length; s += 1) {
      var candidate = normalizeCookie(sources[s], svc);
      if (!candidate.error) {
        cookieInfo = candidate;
        chosenCookie = sources[s];
        chosenFromCapture = Boolean(captured && captured.cookie && sources[s] === captured.cookie);
        break;
      }
      cookieError = candidate.error;
    }
    if (!cookieInfo) {
      var missing = sources.length
        ? cookieError
        : "未配置 " + (isV2ex ? "v2ex_cookie" : "nodeseek_cookie") + "，且尚未从 Safari 抓取到 Cookie，跳过";
      log(svc, missing);
      if (force) notify(svc, missing);
      return;
    }

    // Keep the UA paired with the captured cookie so NodeSeek's cf_clearance
    // (bound to IP + UA) and V2EX fingerprint checks still match Safari.
    var ua = userAgentArg || (chosenFromCapture && captured && captured.ua) || DEFAULT_UA;

    var parsedWindow = parseWindow(windowRaw);
    if (parsedWindow.error) {
      log(svc, "❌ " + parsedWindow.error);
      if (force) notify(svc, parsedWindow.error);
      return;
    }

    var state = loadState(key);
    if (state.claimed === day) {
      var alreadyLocal = "今日已" + action + "（本地记录 " + state.claimed + "）";
      log(svc, alreadyLocal);
      if (force) notify(svc, alreadyLocal);
      return;
    }

    if (state.day === day && typeof state.target === "number" && isFinite(state.target)) {
      if (state.window == null) {
        state.window = parsedWindow.text;
        saveState(key, state);
      } else if (state.window !== parsedWindow.text) {
        log(svc, "提示：今日目标时刻已缓存为 " + fmtMinute(state.target) + "，窗口改为 " + parsedWindow.text + " 明天生效");
      }
    } else {
      var prevClaimed = state.claimed;
      state = {
        day: day,
        target: targetMinute(day, chosenCookie, parsedWindow.start, parsedWindow.end),
        attempts: 0,
        attemptsDay: day,
        window: parsedWindow.text,
      };
      if (prevClaimed) state.claimed = prevClaimed;
      saveState(key, state);
    }

    var target = state.target;
    if (!force && now.minute < target) {
      log(svc, "未到随机时刻 " + fmtMinute(target) + "，跳过（不请求接口）");
      return;
    }

    if (!force && state.attemptsDay === day && Number(state.attempts || 0) >= MAX_ATTEMPTS) {
      log(svc, "今日已失败 " + state.attempts + " 次，停止重试");
      return;
    }

    var cooldown = force ? 0 : cooldownLeft(state, now, day);
    if (cooldown > 0) {
      log(svc, "⏳ 失败冷却中（约 " + (Math.floor(cooldown / 60) + 1) + " 分钟后可重试），本轮不发请求");
      return;
    }

    // Re-check after the jitter, in case another trigger (e.g. manual run)
    // finished while this invocation was sleeping.
    if (!force) {
      var seconds = randomInt(JITTER_LOW, JITTER_HIGH);
      log(svc, "随机抖动 " + seconds + "s");
      await sleep(seconds * 1000);
    }

    var fresh = loadState(key);
    var now2 = cnNow();

    if (fresh.claimed === now2.day) {
      log(svc, "今日已" + action + "（本地记录 " + fresh.claimed + "）");
      return;
    }
    if (!force && fresh.attemptsDay === now2.day && Number(fresh.attempts || 0) >= MAX_ATTEMPTS) {
      log(svc, "今日已失败 " + fresh.attempts + " 次，停止重试");
      return;
    }
    var cooldown2 = force ? 0 : cooldownLeft(fresh, now2, now2.day);
    if (cooldown2 > 0) {
      log(svc, "⏳ 失败冷却中（约 " + (Math.floor(cooldown2 / 60) + 1) + " 分钟后可重试），本轮不发请求");
      return;
    }

    var result;
    try {
      result = isV2ex
        ? await v2exCheckin(cookieInfo.map, now2.compactDay, ua)
        : await nodeseekCheckin(cookieInfo.map, ua);
    } catch (err) {
      result = { ok: false, message: "脚本异常: " + errorText(err) };
    }

    if (result.ok) {
      fresh.claimed = now2.day;
      fresh.attempts = 0;
      fresh.attemptsDay = now2.day;
      saveState(key, fresh);
      log(svc, result.message);
      notify(svc, result.message);
      return;
    }

    var attemptsNow = (fresh.attemptsDay === now2.day ? Number(fresh.attempts || 0) : 0) + 1;
    fresh.attempts = attemptsNow;
    fresh.attemptsDay = now2.day;
    fresh.lastAttempt = Math.floor(Date.now() / 1000);
    saveState(key, fresh);

    var failMessage = result.message + "（今日第 " + attemptsNow + " 次" +
      (attemptsNow < MAX_ATTEMPTS ? "，" + RETRY_MINUTES + " 分钟后允许重试" : "，今日不再重试") + "）";
    log(svc, failMessage);
    notify(svc, failMessage);
  };

  var safeRun = async function (svc) {
    try {
      await runService(svc);
    } catch (err) {
      var message = "脚本异常: " + errorText(err);
      log(svc, message);
      notify(svc, message);
    }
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
  // and expects a pass-through $done({}); it must never run the cron logic.
  if (typeof $request !== "undefined" && $request) {
    captureRequest($request);
    $done({});
    return;
  }

  Promise.all([safeRun("v2ex"), safeRun("nodeseek")]).then(
    function () { $done(); },
    function (err) {
      log("main", errorText(err));
      try { $done(); } catch (_) {}
    }
  );
})();
