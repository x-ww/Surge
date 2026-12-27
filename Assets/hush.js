/**
 * Hush — Surge http-response script
 *
 * Scope in this build: Bilibili (app.bilibili.com) and Xiaohongshu
 * (edith.xiaohongshu.com) only. Fixed answers for Amap live in [Map Local].
 *
 * Conservative by design:
 *  - unknown URLs / parse failures / oversized bodies pass through untouched
 *  - only explicit ad markers and known ad containers are removed
 *  - schema-preserving: containers are filtered or emptied, never replaced wholesale
 *  - large / unsafe numeric IDs are preserved losslessly through the JSON round-trip
 *  - no network, no persistence, no notifications
 *
 * Tested with Node fixtures in tests/. Keep this file dependency-free and ES5-safe.
 */

(function () {
  "use strict";

  var MAX_BODY = 1048576;

  var url = ($request && $request.url) || "";
  var body = $response && $response.body;

  if (!url) {
    return $done({});
  }

  var parsedUrl = parseUrl(url);
  var host = parsedUrl.host;
  var path = parsedUrl.path;

  if (typeof body !== "string" || body.length === 0) {
    return $done({});
  }

  // 1 MiB guard; the module's script entries use the same max-size. Surge
  // enforces max-size in bytes, so also check UTF-8 bytes for non-ASCII text
  // (the cheap length test alone is only a lower bound).
  if (body.length > MAX_BODY) {
    return $done({});
  }
  if (body.length > 349525 && utf8ByteLength(body) > MAX_BODY) {
    return $done({});
  }

  var hasOwn = Object.prototype.hasOwnProperty;

  // Only unambiguous ad-container keys are deleted from envelopes. Generic
  // business words such as "promotion", "commercial" or "sponsor" are NOT
  // deleted blindly; they are inspected on individual cards by isAdObject().
  var AD_KEYS = [
    "ad",
    "ads",
    "ad_list",
    "adlist",
    "ad_info",
    "adinfo",
    "ad_data",
    "addata",
    "ad_item",
    "ad_items",
    "ad_card",
    "ad_cards",
    "ad_section",
    "ad_sections",
    "ad_slot",
    "ad_slots",
    "ad_unit",
    "ad_units",
    "ad_creative",
    "ad_creatives",
    "ad_material",
    "ad_materials",
    "advert",
    "adverts",
    "advertorial",
    "advertorials",
    "advertisement",
    "advertisements",
    "advertisement_info",
    "advertisement_config",
    "advertising",
    "adjson",
    "ads_info",
    "splash_ad",
    "splash_ads",
    "open_screen_ad",
    "open_screen_ads",
    "feed_ad",
    "feed_ads",
    "banner_ad",
    "banner_ads"
  ];

  var AD_TYPE_VALUES = [
    "ad",
    "ads",
    "advert",
    "advertisement",
    "advertising",
    "advertorial",
    "sponsor",
    "sponsored",
    "promotion",
    "promoted",
    "commercial",
    "splash",
    "open_screen",
    "feed_ad",
    "feed_advert",
    "banner_ad"
  ];

  var BILI_AD_GOTOS = [
    "ad",
    "ad_web_s",
    "ad_av",
    "ad_web_gif",
    "ad_player",
    "ad_inline_3d",
    "ad_inline_eggs",
    "ad_inline_av"
  ];

  function lower(value) {
    return typeof value === "string" ? value.toLowerCase() : "";
  }

  function utf8ByteLength(text) {
    var bytes = 0;
    for (var i = 0; i < text.length; i++) {
      var code = text.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        bytes += 4;
        i++;
      } else bytes += 3;
    }
    return bytes;
  }

  function inList(value, list) {
    for (var i = 0; i < list.length; i++) {
      if (value === list[i]) return true;
    }
    return false;
  }

  function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function trimText(value) {
    return typeof value === "string" ? value.replace(/^\s+|\s+$/g, "") : "";
  }

  function isTruthyFlag(value) {
    if (value === true || value === 1) return true;
    var text = trimText(value).toLowerCase();
    return text === "1" || text === "true";
  }

  // Explicit ad flags occasionally use 2 / "2" (or another positive value).
  function isAdFlag(value) {
    if (isTruthyFlag(value)) return true;
    if (typeof value === "number") return value > 0;
    return /^[1-9][0-9]*$/.test(trimText(value));
  }

  function isZeroLike(value) {
    if (
      value === false ||
      value === 0 ||
      value === "0" ||
      value === "" ||
      value === null ||
      value === undefined ||
      value === -1 ||
      value === "-1"
    ) {
      return true;
    }
    if (typeof value === "string") {
      var text = trimText(value).toLowerCase();
      return (
        text === "" ||
        text === "0" ||
        text === "-1" ||
        text === "false" ||
        text === "null" ||
        text === "undefined" ||
        text === "none" ||
        /^[+-]?0+(?:\.0+)?(?:e[+-]?0+)?$/i.test(text)
      );
    }
    if (Array.isArray(value)) return value.length === 0;
    if (isPlainObject(value)) return Object.keys(value).length === 0;
    return false;
  }

  function hasRealValue(value) {
    return !isZeroLike(value);
  }

  function hasKeys(value) {
    return isPlainObject(value) && Object.keys(value).length > 0;
  }

  function hasAdTypeValue(value) {
    if (isZeroLike(value)) return false;
    if (typeof value === "number") return value > 0;
    var text = lower(value);
    if (!text) return false;
    for (var i = 0; i < AD_TYPE_VALUES.length; i++) {
      if (text === AD_TYPE_VALUES[i]) return true;
    }
    return false;
  }

  /**
   * Type-like enum check for string fields such as "type" / "resource_type".
   * Unlike hasAdTypeValue() it ignores numbers and uses token boundaries so
   * ordinary words containing "ad" (e.g. "loading", "header", "shadow") never match.
   */
  function isAdTypeString(value) {
    var text = lower(value);
    if (!text) return false;
    if (inList(text, AD_TYPE_VALUES)) return true;
    if (text.indexOf("advert") !== -1) return true;
    return /(^|[_-])ads?($|[_-])/.test(text);
  }

  function parseUrl(raw) {
    var m = /^https?:\/\/([^/?#]+)([^?#]*)(\?[^#]*)?/i.exec(raw);
    if (!m) return { host: "", path: raw, search: "" };
    var hostPart = lower(m[1]);
    var colon = hostPart.indexOf(":");
    if (colon !== -1) hostPart = hostPart.slice(0, colon);
    return { host: hostPart, path: lower(m[2] || "/"), search: m[3] || "" };
  }

  /**
   * Explicit, high-confidence ad object detector shared by Bilibili and XHS.
   * Deliberately does NOT treat the mere presence of an "ad" key as an ad,
   * because many normal payloads carry an empty "ad": {} placeholder.
   */
  function isAdObject(item, depth) {
    if (!isPlainObject(item)) return false;
    depth = depth || 0;
    if (depth > 4) return false;

    if (
      isAdFlag(item.is_ad) ||
      isAdFlag(item.isAd) ||
      isAdFlag(item.is_advert) ||
      isAdFlag(item.is_advertisement)
    ) {
      return true;
    }
    if (isAdFlag(item.ad_state) || isAdFlag(item.AdState)) return true;

    if (hasAdTypeValue(item.ad_type) || hasAdTypeValue(item.adType) || hasAdTypeValue(item.commentAdType)) return true;
    if (hasRealValue(item.ad_id) || hasRealValue(item.adId) || hasRealValue(item.adid)) return true;

    if (item.card_type !== undefined && item.card_type !== null) {
      var cardType = lower(item.card_type);
      if (cardType === "cm_v2" || /^ad([_-]|$)/i.test(String(item.card_type))) return true;
    }
    if (inList(lower(item.card_goto), BILI_AD_GOTOS) || lower(item.goto) === "ad") return true;

    var modelType = lower(item.model_type);
    if (modelType === "ad" || modelType === "ads" || modelType.indexOf("advert") === 0 || /^ads?[_-]/.test(modelType)) {
      return true;
    }

    // Only string enums here; a numeric "type" is usually a content-type ID, not an ad flag.
    if (isAdTypeString(item.type)) return true;

    if (item.page_info && typeof item.page_info === "object") {
      var pageType = lower(item.page_info.type || item.page_info.page_type);
      if (pageType === "ad" || pageType === "advert" || pageType === "advertisement") return true;
    }

    // An "ad" / "ad_info" / "promotion" object with real content is a strong signal.
    if (isPlainObject(item.ad) && hasKeys(item.ad)) {
      if (
        hasRealValue(item.ad.id) ||
        hasRealValue(item.ad.ad_id) ||
        hasRealValue(item.ad.creative) ||
        hasRealValue(item.ad.materials) ||
        hasRealValue(item.ad.url)
      ) {
        return true;
      }
    }
    if (isPlainObject(item.ad_info) && hasKeys(item.ad_info)) {
      if (
        hasRealValue(item.ad_info.id) ||
        hasRealValue(item.ad_info.ad_id) ||
        hasRealValue(item.ad_info.creative_id) ||
        hasRealValue(item.ad_info.url)
      ) {
        return true;
      }
    }
    if (isPlainObject(item.promotion)) {
      if (lower(item.promotion.type) === "ad") return true;
      if (
        hasKeys(item.promotion) &&
        (hasRealValue(item.promotion.id) ||
          hasRealValue(item.promotion.ad_id) ||
          hasRealValue(item.promotion.creative_id) ||
          hasRealValue(item.promotion.url))
      ) {
        return true;
      }
    }
    if (isPlainObject(item.ads_material_info) && isTruthyFlag(item.ads_material_info.is_ads)) {
      return true;
    }

    // Some envelopes wrap a card under "data" or "status".
    if (isPlainObject(item.data) && isAdObject(item.data, depth + 1)) return true;
    if (isPlainObject(item.status) && isAdObject(item.status, depth + 1)) return true;
    return false;
  }

  function filterAdArray(list, predicate) {
    if (!Array.isArray(list)) return list;
    var fn = predicate || isAdObject;
    var out = [];
    for (var i = 0; i < list.length; i++) {
      if (!fn(list[i])) out.push(list[i]);
    }
    return out;
  }

  function deleteAdKeys(node) {
    if (!node || typeof node !== "object") return;
    for (var i = 0; i < AD_KEYS.length; i++) {
      var key = AD_KEYS[i];
      if (hasOwn.call(node, key)) {
        delete node[key];
      }
    }
  }

  function cleanContainer(container, arrayKeys, predicate) {
    if (!container || typeof container !== "object") return;
    deleteAdKeys(container);
    for (var i = 0; i < arrayKeys.length; i++) {
      var key = arrayKeys[i];
      if (Array.isArray(container[key])) {
        container[key] = filterAdArray(container[key], predicate);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Bilibili (app.bilibili.com)
  // ---------------------------------------------------------------------------

  function isBiliSplashPath(p) {
    return p === "/x/v2/splash" || p === "/x/v2/splash/list" || p === "/x/v2/splash/show";
  }

  function isBiliPath(p) {
    return p === "/x/v2/feed/index" || isBiliSplashPath(p);
  }

  function stripBilibili(obj, p) {
    var data = obj && obj.data;
    if (!isPlainObject(data)) return obj;

    if (isBiliSplashPath(p)) {
      if (Array.isArray(data.items)) data.items = [];
      if (Array.isArray(data.ads)) data.ads = [];
      if (data.show !== undefined && !isZeroLike(data.show)) data.show = 0;
      return obj;
    }

    if (Array.isArray(data.items)) data.items = filterAdArray(data.items, isAdObject);
    if (Array.isArray(data.banner_item)) data.banner_item = filterAdArray(data.banner_item, isAdObject);
    if (data.banner_item && !Array.isArray(data.banner_item) && isAdObject(data.banner_item)) delete data.banner_item;
    if (data.top_item && isAdObject(data.top_item)) delete data.top_item;
    if (Array.isArray(data.cards)) data.cards = filterAdArray(data.cards, isAdObject);
    if (Array.isArray(data.feed)) data.feed = filterAdArray(data.feed, isAdObject);

    // Newer feed payload: banner_v8.banner_item[] with type=ad.
    if (isPlainObject(data.banner_v8)) {
      if (Array.isArray(data.banner_v8.banner_item)) {
        data.banner_v8.banner_item = filterAdArray(data.banner_v8.banner_item, isAdObject);
      } else if (isAdObject(data.banner_v8.banner_item)) {
        delete data.banner_v8.banner_item;
      }
    }
    return obj;
  }

  // ---------------------------------------------------------------------------
  // Xiaohongshu (edith.xiaohongshu.com)
  // ---------------------------------------------------------------------------

  function isXhsPath(p) {
    return (
      /\/system_service\/splash_config$/.test(p) ||
      /(?:^|\/)homefeed$/.test(p) ||
      /(?:^|\/)followfeed$/.test(p) ||
      /\/search\/notes$/.test(p) ||
      /\/note\/widgets$/.test(p)
    );
  }

  function isXhsAd(item, depth) {
    if (!isPlainObject(item)) return false;
    // Live cards (and normal notes, including goods notes) are legitimate feed content.
    if (lower(item.model_type) === "live_v2") return false;
    if (isAdObject(item, depth || 0)) return true;
    // Sponsored feed notes carry an ads_info member (even when empty). Null /
    // false / "0" / empty-array placeholders on organic notes are ignored.
    if (hasOwn.call(item, "ads_info")) {
      var adsInfo = item.ads_info;
      if (isPlainObject(adsInfo)) return true;
      if (!isZeroLike(adsInfo)) return true;
    }
    // "card_icon" alone may be a shopping tag, so only an explicit ad icon counts.
    if (isPlainObject(item.card_icon)) {
      var iconType = lower(item.card_icon.type || item.card_icon.icon_type);
      if (iconType === "ad" || iconType === "advert") return true;
    }
    return false;
  }

  function stripXhs(obj, p) {
    if (!isPlainObject(obj)) return obj;
    var data = obj.data;

    if (/\/system_service\/splash_config$/.test(p)) {
      if (isPlainObject(data) && Array.isArray(data.ads_groups)) {
        for (var i = 0; i < data.ads_groups.length; i++) {
          var group = data.ads_groups[i];
          if (!isPlainObject(group)) continue;
          group.start_time = 3818332800; // 2090-12-31 00:00:00 UTC+8
          group.end_time = 3818419199;   // 2090-12-31 23:59:59 UTC+8
          if (Array.isArray(group.ads)) {
            for (var j = 0; j < group.ads.length; j++) {
              var ad = group.ads[j];
              if (isPlainObject(ad)) {
                ad.start_time = 3818332800;
                ad.end_time = 3818419199;
              }
            }
          }
        }
      }
      return obj;
    }

    if (/\/note\/widgets$/.test(p)) {
      if (isPlainObject(data)) {
        var keys = ["cooperate_binds", "generic", "note_next_step", "widget_list"];
        for (var k = 0; k < keys.length; k++) {
          if (hasOwn.call(data, keys[k])) delete data[keys[k]];
        }
      }
      return obj;
    }

    // homefeed (data[] array), followfeed / search notes (data.items[]).
    if (Array.isArray(data)) {
      obj.data = filterAdArray(data, isXhsAd);
    } else if (isPlainObject(data)) {
      cleanContainer(data, ["items", "feeds", "list", "notes"], isXhsAd);
    }
    cleanContainer(obj, ["items", "feeds", "list", "notes"], isXhsAd);
    return obj;
  }

  // ---------------------------------------------------------------------------
  // Lossless JSON round-trip
  // ---------------------------------------------------------------------------

  /**
   * JSON.parse/stringify loses precision for numbers beyond 2^53 and also
   * rewrites decimal/exponent formatting. Replace every unsafe numeric literal
   * with a unique string placeholder before parsing, then restore the exact
   * literals in a single pass after stringifying.
   */
  function isUnsafeNumberToken(token) {
    if (/^-?\d{16,}$/.test(token)) return true;
    if (!/[.eE]/.test(token)) return false;
    var value = Number(token);
    if (!isFinite(value) || Math.abs(value) > 9007199254740991) return true;
    var digits = token
      .replace(/[eE].*$/, "")
      .replace(/^-/, "")
      .replace(".", "")
      .replace(/^0+/, "");
    return digits.length >= 16;
  }

  /**
   * Pick a marker that does not occur literally in the raw body. Doubling the
   * marker keeps the search cheap even for bodies containing long underscore
   * runs. A cap prevents a pathological body from creating huge placeholders.
   */
  function pickPrefix(raw, attempt) {
    var prefix = "__ADBIG_";
    for (var i = 0; i < attempt; i++) prefix += "_";
    while (raw.indexOf(prefix) !== -1) {
      prefix += prefix;
      if (prefix.length > 256) return "";
    }
    return prefix;
  }

  function tokenizeJson(raw, prefix) {
    var bigs = [];
    var out = "";
    var inString = false;
    var escaped = false;
    var i = 0;
    while (i < raw.length) {
      var c = raw.charAt(i);
      if (inString) {
        out += c;
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') inString = false;
        i++;
        continue;
      }
      if (c === '"') {
        inString = true;
        out += c;
        i++;
        continue;
      }
      if (c === "-" || (c >= "0" && c <= "9")) {
        var prev = i === 0 ? "" : raw.charAt(i - 1);
        var j = i + 1;
        while (j < raw.length && /[0-9eE+\-.]/.test(raw.charAt(j))) j++;
        var token = raw.slice(i, j);
        if (isUnsafeNumberToken(token) && (i === 0 || /[\s:\[,]/.test(prev))) {
          var placeholder = prefix + bigs.length + "__";
          bigs.push({ placeholder: placeholder, raw: token });
          out += '"' + placeholder + '"';
        } else {
          out += token;
        }
        i = j;
        continue;
      }
      out += c;
      i++;
    }

    try {
      return { obj: JSON.parse(out), bigs: bigs };
    } catch (err) {
      return null;
    }
  }

  /**
   * An original string or object key that is exactly a placeholder would be
   * mistaken for a numeric literal during restoration. Unicode escapes can
   * produce such a string even when the raw text does not contain the marker,
   * so decode the original JSON strings once when big numbers are present.
   */
  function isPlaceholderLike(text, prefix) {
    if (text.length <= prefix.length + 2) return false;
    if (text.slice(0, prefix.length) !== prefix) return false;
    if (text.slice(-2) !== "__") return false;
    return /^[0-9]+$/.test(text.slice(prefix.length, -2));
  }

  function decodeJsonString(text) {
    return text.replace(/\\(u[0-9a-fA-F]{4}|["\\\/bfnrt])/g, function (match, code) {
      if (code.length > 1) return String.fromCharCode(parseInt(code.slice(1), 16));
      switch (code) {
        case '"': return '"';
        case "\\": return "\\";
        case "/": return "/";
        case "b": return "\b";
        case "f": return "\f";
        case "n": return "\n";
        case "r": return "\r";
        case "t": return "\t";
        default: return match;
      }
    });
  }

  function rawHasPlaceholderString(raw, prefix) {
    var inString = false;
    var escaped = false;
    var start = 0;
    for (var i = 0; i < raw.length; i++) {
      var c = raw.charAt(i);
      if (!inString) {
        if (c === '"') {
          inString = true;
          start = i + 1;
        }
        continue;
      }
      if (escaped) {
        escaped = false;
        continue;
      }
      if (c === "\\") {
        escaped = true;
        continue;
      }
      if (c === '"') {
        if (isPlaceholderLike(decodeJsonString(raw.slice(start, i)), prefix)) return true;
        inString = false;
      }
    }
    return false;
  }

  function parseJsonLossless(raw) {
    // A few retries only happen on the extremely unlikely decoded-string
    // collision; normal bodies are tokenized exactly once.
    for (var attempt = 0; attempt < 3; attempt++) {
      var prefix = pickPrefix(raw, attempt);
      if (!prefix) return null;
      var built = tokenizeJson(raw, prefix);
      if (!built) return null;
      if (built.bigs.length && rawHasPlaceholderString(raw, prefix)) continue;
      return { obj: built.obj, bigs: built.bigs, prefix: prefix };
    }
    return null;
  }

  function finish(parsed) {
    try {
      var out = JSON.stringify(parsed.obj);
      if (parsed.bigs.length) {
        var markers = {};
        for (var i = 0; i < parsed.bigs.length; i++) {
          markers[parsed.bigs[i].placeholder] = parsed.bigs[i].raw;
        }
        var re = new RegExp('"' + parsed.prefix + '([0-9]+)__"', "g");
        out = out.replace(re, function (match, index) {
          var key = parsed.prefix + index + "__";
          return hasOwn.call(markers, key) ? markers[key] : match;
        });
      }
      return $done({ body: out });
    } catch (err) {
      return $done({});
    }
  }

  var parsed = parseJsonLossless(body);
  if (!parsed || !isPlainObject(parsed.obj)) {
    return $done({});
  }

  try {
    var result = null;

    // Bilibili: only the two high-value JSON endpoints.
    if (host === "app.bilibili.com" && isBiliPath(path)) {
      result = stripBilibili(parsed.obj, path);
    }
    // Xiaohongshu: only the five high-value JSON endpoints.
    else if (host === "edith.xiaohongshu.com" && isXhsPath(path)) {
      result = stripXhs(parsed.obj, path);
    }

    if (!result) {
      return $done({});
    }
    finish({ obj: result, bigs: parsed.bigs, prefix: parsed.prefix });
  } catch (err) {
    // A broken handler must never break the app.
    return $done({});
  }
})();
