(async () => {
  // 数据链路:
  //   1. 双栈 IP 回显竞速（icanhazip / cloudflare trace / api.ip.sb）快速识别出口 IP
  //      注意：建议让回显域名与 proxycheck.io 在 Surge 中走同一分流策略，避免出口 IP 不一致
  //   2. 按 IP 命中本地 LRU 缓存（3h TTL）且无过期数据时直接返回，0 API 消耗
  //   3. 缓存未命中/过期时，并行查询 proxycheck.io v3 与 AbuseIPDB（填 key 时不再先发无 key /v3/ 探测）
  //   4. 无 key 且回显全部失败时，回退 proxycheck.io /v3/（auto-redirect: false 读取 302 Location）
  //   5. 失败时回退上次缓存并标 alert + 简短原因；首次无缓存标 error
  const CACHE_KEY = "x-ww.ip-panel.proxycheck";
  const CACHE_VERSION = 2;
  const MAX_CACHE_ENTRIES = 16;

  // 均为整数秒（兼容各版本 Surge）；最坏路径 3s + max(5s, 4s) = 8s，低于脚本 timeout=15
  const ECHO_TIMEOUT = 3;
  const PROXYCHECK_TIMEOUT = 5;
  const ABUSE_TIMEOUT = 4;

  const PROXYCHECK_TTL_MS = 3 * 60 * 60 * 1000;
  const ABUSE_TTL_MS = 3 * 60 * 60 * 1000;
  const QUOTA_BACKOFF_MS = 15 * 60 * 1000;
  const AUTH_BACKOFF_MS = 6 * 60 * 60 * 1000;

  const PROXYCHECK_URL = "https://proxycheck.io/v3/";
  const ABUSEIPDB_URL = "https://api.abuseipdb.com/api/v2/check";
  const ECHO_SOURCES = [
    {
      url: "https://icanhazip.com/",
      parse: (body) => (typeof body === "string" ? body.trim() : ""),
    },
    {
      url: "https://www.cloudflare.com/cdn-cgi/trace",
      parse: (body) => {
        if (typeof body !== "string") return "";
        const match = /^ip=(.+)$/m.exec(body);
        return match ? match[1].trim() : "";
      },
    },
    {
      url: "https://api.ip.sb/ip",
      parse: (body) => (typeof body === "string" ? body.trim() : ""),
    },
  ];

  const ARG_KEYS = ["proxycheck_key", "abuseipdb_key"];
  const CC_RE = /^[A-Za-z]{2}$/;
  const hasOwn = Object.prototype.hasOwnProperty;
  const NETWORK_TYPES = {
    Residential: "家宽",
    Business: "企业专线",
    Wireless: "移动网络",
    Hosting: "数据中心",
  };
  const MAX_ISP_LENGTH = 18;
  const ISP_SUFFIX_RE = /[\s,]+(?:co\.?,?\s*ltd\.?|pte\.?,?\s*ltd\.?|l\.l\.c\.?|llc\.?|inc\.?|incorporated\.?|corp\.?|corporation\.?|ltd\.?|limited\.?|plc\.?|llp\.?|gmbh\.?|ag\.?|s\.a\.r\.l\.?|s\.r\.l\.?|s\.a\.s\.?|s\.a\.?|b\.v\.?|n\.v\.?|company\.?|co\.)$/i;

  const decode = (value) => {
    try { return decodeURIComponent(value); } catch (_) { return value; }
  };

  // 单个 $argument 字符串，按已知 key 边界拆分，值里含 & 或 = 也不会被截断
  const parseArgs = (raw) => {
    const result = {};
    if (!raw) return result;
    const splitter = new RegExp(`&(?=(?:${ARG_KEYS.join("|")})=)`);
    for (const part of raw.split(splitter)) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      const key = part.slice(0, eq).trim();
      if (ARG_KEYS.includes(key)) result[key] = part.slice(eq + 1);
    }
    return result;
  };

  const cleanArg = (value) => {
    if (typeof value !== "string") return "";
    const decoded = decode(value).trim();
    // 参数未填写且无默认值时，Surge 可能原样留下占位符，不能当凭证使用
    return /^\{\{\{[^}]+\}\}\}$/.test(decoded) ? "" : decoded;
  };

  // 非加密短哈希：仅用于缓存键比对，避免在 $persistentStore 中明文存储 API key
  const hashKey = (value) => {
    if (!value) return "";
    let h = 2166136261;
    for (let i = 0; i < value.length; i += 1) {
      h ^= value.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  };

  const args = parseArgs(typeof $argument === "string" ? $argument : "");
  const pcKey = cleanArg(args.proxycheck_key);
  const abuseKey = cleanArg(args.abuseipdb_key);
  const pcKeyHash = hashKey(pcKey);
  const abuseKeyHash = hashKey(abuseKey);

  const riskVisual = (risk) => {
    if (typeof risk !== "number" || !Number.isFinite(risk)) {
      return { icon: "network", "icon-color": "#8E8E93" };
    }
    if (risk <= 33) return { icon: "checkmark.shield.fill", "icon-color": "#34C759" };
    if (risk <= 66) return { icon: "exclamationmark.shield.fill", "icon-color": "#FF9500" };
    return { icon: "xmark.shield.fill", "icon-color": "#FF3B30" };
  };

  // style 一旦给出，icon / icon-color 会被忽略，所以成功态只传 icon / icon-color
  const doneOk = (title, content, risk) => $done({
    title,
    content,
    ...riskVisual(risk),
  });

  const doneStyled = (title, content, style) => $done({
    title,
    content,
    ...(style ? { style } : {}),
  });

  const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

  const isValidIpv4 = (value) => {
    const parts = value.split(".");
    if (parts.length !== 4) return false;
    for (let i = 0; i < 4; i += 1) {
      const part = parts[i];
      if (!/^\d{1,3}$/.test(part)) return false;
      if (part.length > 1 && part[0] === "0") return false;
      if (Number(part) > 255) return false;
    }
    return true;
  };

  const isValidIpv6 = (value) => {
    if (!value.includes(":") || !/^[0-9a-f:.]+$/i.test(value)) return false;
    if (value === "::" || value.includes(":::")) return false;
    if ((value.startsWith(":") && !value.startsWith("::")) || (value.endsWith(":") && !value.endsWith("::"))) {
      return false;
    }
    const halves = value.split("::");
    if (halves.length > 2) return false;
    const countGroups = (segment) => {
      if (!segment) return 0;
      const parts = segment.split(":");
      let count = 0;
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        if (part.includes(".")) {
          if (i !== parts.length - 1 || !isValidIpv4(part)) return -1;
          count += 2;
        } else if (/^[0-9a-f]{1,4}$/i.test(part)) {
          count += 1;
        } else {
          return -1;
        }
      }
      return count;
    };
    const left = countGroups(halves[0]);
    if (left < 0) return false;
    if (halves.length === 1) return left === 8;
    const right = countGroups(halves[1]);
    if (right < 0) return false;
    if (halves[0].includes(".")) return false;
    return left + right < 8;
  };

  const isIpLike = (value) => typeof value === "string" && (isValidIpv4(value) || isValidIpv6(value));

  // 自定义 ES6 竞速 / 聚合工具（避免依赖较新 JSC 的 Promise.any / Promise.allSettled）
  const raceFirst = (promises) => new Promise((resolve, reject) => {
    const total = promises.length;
    if (!total) return reject(new Error("无可用回显源"));
    let settled = false;
    let failed = 0;
    let lastError = null;
    for (let i = 0; i < total; i += 1) {
      Promise.resolve(promises[i]).then(
        (value) => {
          if (!settled) {
            settled = true;
            resolve(value);
          }
        },
        (error) => {
          lastError = error;
          failed += 1;
          if (!settled && failed === total) {
            reject(lastError || new Error("全部请求失败"));
          }
        }
      );
    }
  });

  const settleAll = (promises) => Promise.all(
    promises.map((p) => Promise.resolve(p).then(
      (value) => ({ status: "fulfilled", value }),
      (reason) => ({ status: "rejected", reason })
    ))
  );

  const errorMessageOf = (error) => {
    if (!error) return "";
    if (typeof error === "string") return error;
    if (typeof error.message === "string" && error.message) return error.message;
    return String(error);
  };

  const getHeader = (headers, name) => {
    if (!headers || typeof headers !== "object") return "";
    const target = name.toLowerCase();
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === target) {
        const value = headers[key];
        return value == null ? "" : String(value);
      }
    }
    return "";
  };

  const parseErrorBody = (body) => {
    if (typeof body !== "string" || !body.trim()) return { apiStatus: "", message: "" };
    try {
      const parsed = JSON.parse(body);
      if (!isPlainObject(parsed)) return { apiStatus: "", message: "" };
      return {
        apiStatus: typeof parsed.status === "string" ? parsed.status.toLowerCase() : "",
        message: typeof parsed.message === "string" ? parsed.message.trim() : "",
      };
    } catch (_) {
      return { apiStatus: "", message: "" };
    }
  };

  const makeHttpError = (status, body) => {
    const info = parseErrorBody(body);
    const err = new Error(info.message || `HTTP ${status}`);
    err.status = status;
    err.body = body;
    if (info.apiStatus) err.apiStatus = info.apiStatus;
    return err;
  };

  const requestRaw = (options) => new Promise((resolve, reject) => {
    $httpClient.get(options, (error, response, body) => {
      if (error) return reject(new Error(errorMessageOf(error) || "请求失败"));
      if (!response) return reject(new Error("无响应"));
      resolve({
        status: response.status,
        headers: response.headers || {},
        body,
      });
    });
  });

  const requestText = async (url, headers, timeout) => {
    const opts = { url, timeout };
    if (headers) opts.headers = headers;
    const res = await requestRaw(opts);
    if (res.status !== 200) throw makeHttpError(res.status, res.body);
    return res.body;
  };

  const requestJson = async (url, headers, timeout) => {
    const body = await requestText(url, headers, timeout);
    try {
      return JSON.parse(body);
    } catch (_) {
      const err = new Error("响应不是合法 JSON");
      err.code = "parse";
      throw err;
    }
  };

  const isQuotaError = (error) => {
    const status = error && error.status;
    const message = errorMessageOf(error);
    return status === 429
      || /rate.?limit|limit reached|quota|exceeded.*limit|daily.*limit|too many requests|queries exhausted/i.test(message);
  };

  // 说明：proxycheck.io v3 实测对不存在的假 key 可能仍返回 HTTP 200 ok（视同无 key 额度）；
  // 因此 auth 退避仅在真实 HTTP 401/403 或明确认证错误文案下触发。
  const isAuthError = (error) => {
    if (isQuotaError(error)) return false;
    const status = error && error.status;
    const message = errorMessageOf(error);
    return status === 401
      || status === 403
      || /invalid api ?key|api ?key is invalid|key.*invalid|key.*disabled|key.*not found|unauthori[sz]ed|forbidden/i.test(message);
  };

  const isDeniedError = (error) => {
    const apiStatus = error && error.apiStatus;
    const message = errorMessageOf(error);
    return apiStatus === "denied" || /\bdenied\b/i.test(message);
  };

  const isTimeoutError = (error) => /timeout|timed out|超时/i.test(errorMessageOf(error));

  const describeProxycheckError = (error) => {
    if (isQuotaError(error)) return "proxycheck.io 今日额度已用尽或请求过多";
    if (isAuthError(error)) return "proxycheck.io 认证失败，请检查 proxycheck_key";
    if (isDeniedError(error)) {
      return pcKey
        ? "proxycheck.io 请求被拒绝，请检查 key 或额度"
        : "proxycheck.io 今日额度已用尽或请求被拒绝";
    }
    const status = error && error.status;
    const message = errorMessageOf(error);
    if (status === 400 || /invalid ip/i.test(message)) return "proxycheck.io 请求参数错误";
    if (isTimeoutError(error)) return "proxycheck.io 请求超时";
    if (error && error.code === "parse") return "proxycheck.io 返回异常";
    if (typeof status === "number") return `proxycheck.io 查询失败（HTTP ${status}）`;
    return "proxycheck.io 查询失败";
  };

  const shortReason = (reason) => {
    const text = String(reason || "");
    if (/额度|限额|请求过多/.test(text)) return "额度已满";
    if (/认证失败/.test(text)) return "认证失败";
    if (/被拒绝/.test(text)) return "请求被拒绝";
    if (/返回异常/.test(text)) return "返回异常";
    if (/超时/.test(text)) return "超时";
    if (/参数错误/.test(text)) return "参数错误";
    const httpMatch = /HTTP\s+(\d{3})/.exec(text);
    if (httpMatch) return `HTTP ${httpMatch[1]}`;
    return "查询失败";
  };

  const findEntry = (payload) => {
    if (!isPlainObject(payload)) return null;
    for (const key of Object.keys(payload)) {
      if (isIpLike(key) && isPlainObject(payload[key])) {
        return { ip: key, data: payload[key] };
      }
    }
    return null;
  };

  const warningTagOf = (message) => {
    if (!message) return "";
    if (/quota|limit|exhaust|10%|burst|queries/i.test(message)) return "接近限额";
    if (/disabled|invalid|key|tos|terms|denied/i.test(message)) return "key告警";
    return "";
  };

  const parseProxycheckPayload = (payload) => {
    const status = isPlainObject(payload) ? String(payload.status || "").toLowerCase() : "";
    if (status !== "ok" && status !== "warning") {
      const err = new Error(
        (isPlainObject(payload) && typeof payload.message === "string" && payload.message.trim())
        || `proxycheck.io 返回状态 ${status || "未知"}`
      );
      err.code = "api";
      if (status) err.apiStatus = status;
      throw err;
    }

    let warning = "";
    if (status === "warning") {
      const warnMsg = typeof payload.message === "string" ? payload.message.trim() : "";
      if (warnMsg && typeof console !== "undefined" && typeof console.log === "function") {
        console.log(`[ip-panel] proxycheck warning: ${warnMsg}`);
      }
      warning = warningTagOf(warnMsg);
    }

    const ip = typeof payload.ip === "string" ? payload.ip.trim() : "";
    const entry = (isIpLike(ip) && isPlainObject(payload[ip]) && isPlainObject(payload[ip].detections))
      ? { ip, data: payload[ip] }
      : findEntry(payload);
    if (!entry || !isPlainObject(entry.data) || !isPlainObject(entry.data.detections)) {
      const err = new Error("proxycheck.io 响应缺少检测数据");
      err.code = "parse";
      throw err;
    }
    return { ip: entry.ip, data: entry.data, warning };
  };

  const extractIpFromLocation = (location) => {
    if (!location) return "";
    const clean = location.split("?")[0].split("#")[0];
    const marker = "/v3/";
    const idx = clean.indexOf(marker);
    if (idx < 0) return "";
    const raw = decode(clean.slice(idx + marker.length).replace(/\/+$/, "")).trim();
    return isIpLike(raw) ? raw : "";
  };

  const resolveLocationUrl = (location) => {
    if (!location) return "";
    if (/^https?:\/\//i.test(location)) return location;
    if (location.startsWith("/")) return `https://proxycheck.io${location}`;
    return `${PROXYCHECK_URL}${location}`;
  };

  const fetchCallerIpFast = () => raceFirst(
    ECHO_SOURCES.map((source) => requestText(source.url, null, ECHO_TIMEOUT).then((body) => {
      const ip = source.parse(body);
      if (!isIpLike(ip)) throw new Error("IP 回显格式异常");
      return ip;
    }))
  );

  const fetchProxycheckByIp = async (ip, key) => {
    // encodeURI 保留 IPv6 地址中的冒号；key 单独做严格编码
    const url = PROXYCHECK_URL + encodeURI(ip) + (key ? `?key=${encodeURIComponent(key)}` : "");
    const payload = await requestJson(url, null, PROXYCHECK_TIMEOUT);
    return parseProxycheckPayload(payload);
  };

  // 仅在无 key 且回显全部失败时使用：尝试关闭自动跳转，先拿 302 Location 里的 IP
  const fetchProxycheckAuto = async () => {
    const res = await requestRaw({
      url: PROXYCHECK_URL,
      timeout: PROXYCHECK_TIMEOUT,
      "auto-redirect": false,
    });
    if (res.status >= 300 && res.status < 400) {
      const location = getHeader(res.headers, "location");
      const targetUrl = resolveLocationUrl(location);
      const ip = extractIpFromLocation(location);
      if (ip) return { redirected: true, ip, url: targetUrl };
      if (!targetUrl) throw makeHttpError(res.status, res.body);
      const payload = await requestJson(targetUrl, null, PROXYCHECK_TIMEOUT);
      return { redirected: false, entry: parseProxycheckPayload(payload) };
    }
    if (res.status === 200) {
      let payload;
      try {
        payload = JSON.parse(res.body);
      } catch (_) {
        const err = new Error("响应不是合法 JSON");
        err.code = "parse";
        throw err;
      }
      return { redirected: false, entry: parseProxycheckPayload(payload) };
    }
    throw makeHttpError(res.status, res.body);
  };

  const usableText = (value) => (typeof value === "string" && value.trim() ? value.trim() : "");

  // 去掉 ISP 末尾的法律实体后缀（循环剥离），避免面板第一行过长换行
  // co. / n.v. / b.v. 等要求含点号，避免误剥美国州缩写如 ", CO" / ", NV"
  const shortIsp = (isp) => {
    let cur = String(isp || "").trim();
    while (cur) {
      const next = cur.replace(ISP_SUFFIX_RE, "").trim();
      if (next === cur) break;
      cur = next;
    }
    return cur;
  };

  const pickIsp = (provider, organisation) => {
    const candidates = [provider, organisation]
      .map(usableText)
      .filter(Boolean)
      .map(shortIsp)
      .filter(Boolean);
    if (!candidates.length) return "";
    const primary = candidates[0];
    if (primary.length <= MAX_ISP_LENGTH) return primary;
    const shorter = candidates.slice().sort((a, b) => a.length - b.length)[0];
    return shorter && shorter.length < primary.length ? shorter : primary;
  };

  const normalizeAsn = (value) => {
    const raw = String(value == null ? "" : value).trim().toUpperCase();
    if (/^AS\d+$/.test(raw)) return raw;
    if (/^\d+$/.test(raw)) return `AS${raw}`;
    return "";
  };

  const parseScoreValue = (raw) => {
    if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, Math.min(100, Math.round(raw)));
    if (typeof raw === "string" && raw.trim() !== "") {
      const num = Number(raw);
      if (Number.isFinite(num)) return Math.max(0, Math.min(100, Math.round(num)));
    }
    return null;
  };

  const riskOf = (d) => {
    if (!isPlainObject(d)) return null;
    const primary = parseScoreValue(d.risk);
    if (primary !== null) return primary;
    return parseScoreValue(d.risk_score);
  };

  // 对齐 proxycheck.io v3 官方 3 档阈值：0-33 低风险 / 34-66 高风险 / 67-100 极高风险
  const riskLabel = (score) => {
    if (typeof score !== "number" || !Number.isFinite(score)) return "风险未知";
    if (score <= 33) return "低风险";
    if (score <= 66) return "高风险";
    return "极高风险";
  };

  const parseProxycheck = (entry, queriedIp, warning) => {
    const net = isPlainObject(entry.network) ? entry.network : {};
    const loc = isPlainObject(entry.location) ? entry.location : {};
    const d = isPlainObject(entry.detections) ? entry.detections : {};

    // proxycheck v3 会同时返回多个独立布尔值，具体威胁类型优先于宽泛的 proxy
    let type = "常规网络";
    if (d.compromised === true) type = "失陷主机";
    else if (d.tor === true) type = "Tor";
    else if (d.vpn === true) type = "VPN";
    else if (d.scraper === true) type = "爬虫";
    else if (d.proxy === true) type = "代理";
    else if (d.hosting === true) type = "数据中心";
    else if (d.anonymous === true) type = "匿名网络";
    else if (typeof net.type === "string" && hasOwn.call(NETWORK_TYPES, net.type)) type = NETWORK_TYPES[net.type];

    const country = typeof loc.country_code === "string" && CC_RE.test(loc.country_code)
      ? loc.country_code.toUpperCase()
      : "";
    const risk = riskOf(d);

    const geo = {
      ip: queriedIp,
      country_code: country,
      asn: normalizeAsn(net.asn),
      isp: pickIsp(net.provider, net.organisation),
      type,
      risk,
      risk_label: riskLabel(risk),
    };
    if (warning) geo.warning = warning;
    return geo;
  };

  // abuseConfidenceScore 越高越脏，反转为 0-100 的信誉分
  const fetchAbuse = async (ip) => {
    if (!ip || !abuseKey) return null;
    const data = await requestJson(
      `${ABUSEIPDB_URL}?ipAddress=${encodeURIComponent(ip)}&maxAgeInDays=90`,
      { Accept: "application/json", Key: abuseKey },
      ABUSE_TIMEOUT
    );
    const d = data && data.data;
    if (!isPlainObject(d) || typeof d.abuseConfidenceScore !== "number" || !Number.isFinite(d.abuseConfidenceScore)) {
      return null;
    }
    const abuse = Math.max(0, Math.min(100, Math.round(d.abuseConfidenceScore)));
    const reports = (typeof d.totalReports === "number" && Number.isFinite(d.totalReports) && d.totalReports > 0)
      ? Math.floor(d.totalReports)
      : 0;
    return { abuse, reports };
  };

  // country_code (如 US) -> 国旗 emoji；非二位字母码返回空
  const flag = (cc) => (CC_RE.test(cc || "")
    ? String.fromCodePoint(...[...cc.toUpperCase()].map((c) => 0x1F1E6 + c.charCodeAt(0) - 65))
    : "");

  const panelTitle = (geo) => {
    const f = flag(geo.country_code);
    return f ? `${f} ${geo.ip}` : geo.ip;
  };

  const identityText = (geo) => [geo.asn, geo.isp, geo.type]
    .filter(Boolean)
    .join(" · ");

  const scoreText = (geo, rep, repNote) => {
    const parts = [];
    if (typeof geo.risk === "number" && Number.isFinite(geo.risk)) parts.push(`风险分 ${geo.risk}/100`);
    if (geo.risk_label) parts.push(geo.risk_label);
    if (isPlainObject(rep) && typeof rep.abuse === "number" && Number.isFinite(rep.abuse)) {
      const score = Math.max(0, Math.min(100, Math.round(100 - rep.abuse)));
      const reports = typeof rep.reports === "number" && Number.isFinite(rep.reports) && rep.reports > 0
        ? Math.floor(rep.reports)
        : 0;
      parts.push(reports > 0 ? `信誉 ${score}(${reports}报)` : `信誉 ${score}`);
    } else if (repNote) {
      parts.push(`信誉 ${repNote}`);
    }
    if (geo.warning) parts.push(geo.warning);
    return parts.join(" · ");
  };

  const render = (geo, rep, repNote) => [identityText(geo), scoreText(geo, rep, repNote)]
    .filter(Boolean)
    .join("\n");

  const stamp = (ts) => {
    if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  const emptyCache = () => ({
    v: CACHE_VERSION,
    order: [],
    entries: {},
    lastIp: "",
    pcBackoff: null,
    repBackoff: null,
  });

  const normalizeBackoff = (b) => (
    isPlainObject(b) && typeof b.until === "number" && Number.isFinite(b.until)
      ? {
        until: b.until,
        kind: typeof b.kind === "string" ? b.kind : "",
        keyHash: typeof b.keyHash === "string" ? b.keyHash : "",
        reason: typeof b.reason === "string" ? b.reason : "",
      }
      : null
  );

  const loadCache = () => {
    let raw = null;
    try { raw = JSON.parse($persistentStore.read(CACHE_KEY) || "null"); } catch (_) { return emptyCache(); }
    if (!isPlainObject(raw)) return emptyCache();

    if (raw.v === CACHE_VERSION && isPlainObject(raw.entries)) {
      const order = Array.isArray(raw.order)
        ? raw.order.filter((ip, idx, arr) => typeof ip === "string" && isPlainObject(raw.entries[ip]) && arr.indexOf(ip) === idx)
        : Object.keys(raw.entries).filter((ip) => isPlainObject(raw.entries[ip]));
      const entries = {};
      for (const ip of order.slice(0, MAX_CACHE_ENTRIES)) {
        entries[ip] = raw.entries[ip];
      }
      const trimmedOrder = order.slice(0, MAX_CACHE_ENTRIES);
      const lastIp = typeof raw.lastIp === "string" && entries[raw.lastIp]
        ? raw.lastIp
        : (trimmedOrder[0] || "");
      return {
        v: CACHE_VERSION,
        order: trimmedOrder,
        entries,
        lastIp,
        pcBackoff: normalizeBackoff(raw.pcBackoff),
        repBackoff: normalizeBackoff(raw.repBackoff),
      };
    }

    // 兼容旧版单条缓存 { geo, at }
    if (isPlainObject(raw.geo) && typeof raw.geo.ip === "string" && raw.geo.ip) {
      const ip = raw.geo.ip;
      const at = typeof raw.at === "number" && Number.isFinite(raw.at) && raw.at > 0 ? raw.at : 0;
      const rep = isPlainObject(raw.geo.reputation) ? raw.geo.reputation : null;
      const geo = { ...raw.geo };
      delete geo.reputation;
      return {
        v: CACHE_VERSION,
        order: [ip],
        entries: {
          [ip]: {
            geo,
            pcAt: at,
            pcKeyHash: "",
            rep,
            repAt: rep ? at : 0,
            repKeyHash: "",
          },
        },
        lastIp: ip,
        pcBackoff: null,
        repBackoff: null,
      };
    }

    return emptyCache();
  };

  const saveCache = (cache) => {
    const trimmedOrder = cache.order.slice(0, MAX_CACHE_ENTRIES);
    const trimmedEntries = {};
    for (const ip of trimmedOrder) {
      if (isPlainObject(cache.entries[ip])) trimmedEntries[ip] = cache.entries[ip];
    }
    const payload = {
      v: CACHE_VERSION,
      order: trimmedOrder,
      entries: trimmedEntries,
      lastIp: trimmedEntries[cache.lastIp] ? cache.lastIp : (trimmedOrder[0] || ""),
      pcBackoff: cache.pcBackoff || null,
      repBackoff: cache.repBackoff || null,
    };
    try { $persistentStore.write(JSON.stringify(payload), CACHE_KEY); } catch (_) {}
  };

  const touchEntry = (cache, ip, entry) => {
    cache.entries[ip] = entry;
    cache.order = [ip, ...cache.order.filter((item) => item !== ip)].slice(0, MAX_CACHE_ENTRIES);
    cache.lastIp = ip;
  };

  const isBackoffActive = (backoff, keyHash, now) => (
    Boolean(backoff)
    && typeof backoff.until === "number"
    && backoff.until > now
    && backoff.keyHash === keyHash
  );

  const backoffNote = (backoff) => {
    if (!backoff) return "";
    if (backoff.kind === "auth") return "认证失败";
    if (backoff.kind === "quota") return "额度已满";
    return "";
  };

  const classifyBackoff = (error, keyHash, now, reason) => {
    if (isQuotaError(error)) {
      return { until: now + QUOTA_BACKOFF_MS, kind: "quota", keyHash, reason };
    }
    if (isAuthError(error)) {
      return { until: now + AUTH_BACKOFF_MS, kind: "auth", keyHash, reason };
    }
    return null;
  };

  const pickFallbackEntry = (cache, preferredIp) => {
    if (preferredIp && isPlainObject(cache.entries[preferredIp])) return cache.entries[preferredIp];
    if (cache.lastIp && isPlainObject(cache.entries[cache.lastIp])) return cache.entries[cache.lastIp];
    for (const ip of cache.order) {
      if (isPlainObject(cache.entries[ip])) return cache.entries[ip];
    }
    return null;
  };

  const repForDisplay = (entry) => {
    if (!entry || !isPlainObject(entry.rep)) return null;
    if (!abuseKey) return entry.repKeyHash === "" ? entry.rep : null;
    if (entry.repKeyHash === abuseKeyHash) return entry.rep;
    return null;
  };

  const staleFallback = (reason, cache, preferredIp) => {
    const entry = pickFallbackEntry(cache, preferredIp);
    const geo = entry && isPlainObject(entry.geo) ? entry.geo : null;
    if (geo && geo.ip) {
      const ts = stamp(entry.pcAt);
      const footer = [ts ? `更新于 ${ts}` : "", shortReason(reason)].filter(Boolean).join(" · ");
      const body = [render(geo, repForDisplay(entry), ""), footer].filter(Boolean).join("\n");
      return doneStyled(panelTitle(geo), body, "alert");
    }
    // 首次运行且请求失败时无值可回落，只能裸报错
    return doneStyled("查询失败", reason, "error");
  };

  const logError = (label, error) => {
    if (typeof console !== "undefined" && typeof console.log === "function") {
      console.log(`[ip-panel] ${label}: ${errorMessageOf(error)}`);
    }
  };

  const run = async () => {
    const now = Date.now();
    const cache = loadCache();

    const finishWithIp = async (ip, preloadedPcEntry, preloadedPcUrl) => {
      const existing = isPlainObject(cache.entries[ip]) ? cache.entries[ip] : null;
      const pcFresh = Boolean(
        existing
        && isPlainObject(existing.geo)
        && existing.pcAt > 0
        && (now - existing.pcAt < PROXYCHECK_TTL_MS)
        && existing.pcKeyHash === pcKeyHash
      );
      const pcBackedOff = isBackoffActive(cache.pcBackoff, pcKeyHash, now);
      const repFresh = Boolean(
        !abuseKey
        || (
          existing
          && isPlainObject(existing.rep)
          && existing.repAt > 0
          && (now - existing.repAt < ABUSE_TTL_MS)
          && existing.repKeyHash === abuseKeyHash
        )
      );
      const repBackedOff = Boolean(abuseKey) && isBackoffActive(cache.repBackoff, abuseKeyHash, now);

      const needPc = !preloadedPcEntry && !pcFresh && !pcBackedOff;
      const needRep = Boolean(abuseKey) && !repFresh && !repBackedOff;

      // 温热缓存直接命中：0 次 API 调用
      if (!needPc && !needRep && !preloadedPcEntry) {
        if (pcFresh) {
          const rep = abuseKey ? repForDisplay(existing) : null;
          const repNote = (!rep && repBackedOff) ? backoffNote(cache.repBackoff) : "";
          if (cache.order[0] !== ip || cache.lastIp !== ip) {
            touchEntry(cache, ip, existing);
            saveCache(cache);
          }
          return doneOk(panelTitle(existing.geo), render(existing.geo, rep, repNote), existing.geo.risk);
        }
        if (pcBackedOff) {
          const reason = cache.pcBackoff.reason || (
            cache.pcBackoff.kind === "auth"
              ? "proxycheck.io 认证失败，请检查 proxycheck_key"
              : "proxycheck.io 今日额度已用尽或请求过多"
          );
          return staleFallback(reason, cache, ip);
        }
      }

      const tasks = [];
      const labels = [];
      if (needPc) {
        tasks.push(
          preloadedPcUrl
            ? requestJson(preloadedPcUrl, null, PROXYCHECK_TIMEOUT).then(parseProxycheckPayload)
            : fetchProxycheckByIp(ip, pcKey)
        );
        labels.push("pc");
      }
      if (needRep) {
        tasks.push(fetchAbuse(ip));
        labels.push("rep");
      }

      const settled = await settleAll(tasks);
      const results = {};
      for (let i = 0; i < labels.length; i += 1) {
        results[labels[i]] = settled[i];
      }

      let cacheDirty = false;
      const nextEntry = existing ? { ...existing } : {
        geo: null,
        pcAt: 0,
        pcKeyHash: "",
        rep: null,
        repAt: 0,
        repKeyHash: "",
      };

      // 处理 AbuseIPDB 结果（即使 proxycheck 失败也先保留有效信誉分与退避状态）
      let repNote = "";
      if (results.rep) {
        if (results.rep.status === "fulfilled") {
          if (results.rep.value) {
            nextEntry.rep = results.rep.value;
            nextEntry.repAt = now;
            nextEntry.repKeyHash = abuseKeyHash;
            delete nextEntry.repErr;
            delete nextEntry.repErrAt;
            if (cache.repBackoff) {
              cache.repBackoff = null;
            }
            cacheDirty = true;
          }
        } else {
          const repErr = results.rep.reason;
          logError("AbuseIPDB", repErr);
          const repBo = classifyBackoff(repErr, abuseKeyHash, now, "");
          if (repBo) {
            cache.repBackoff = repBo;
            nextEntry.repErr = repBo.kind;
            nextEntry.repErrAt = now;
            repNote = backoffNote(repBo);
            cacheDirty = true;
          } else if (isTimeoutError(repErr)) {
            repNote = "超时";
          }
        }
      } else if (repBackedOff) {
        repNote = backoffNote(cache.repBackoff);
      }

      // 处理 proxycheck 结果
      let pcErrorText = "";
      if (preloadedPcEntry) {
        try {
          nextEntry.geo = parseProxycheck(preloadedPcEntry.data, preloadedPcEntry.ip, preloadedPcEntry.warning);
          nextEntry.pcAt = now;
          nextEntry.pcKeyHash = pcKeyHash;
          if (cache.pcBackoff) {
            cache.pcBackoff = null;
          }
          cacheDirty = true;
        } catch (err) {
          pcErrorText = "proxycheck.io 返回异常";
          logError("proxycheck parse", err);
        }
      } else if (results.pc) {
        if (results.pc.status === "fulfilled") {
          const pcRes = results.pc.value;
          try {
            nextEntry.geo = parseProxycheck(pcRes.data, pcRes.ip, pcRes.warning);
            nextEntry.pcAt = now;
            nextEntry.pcKeyHash = pcKeyHash;
            if (cache.pcBackoff) {
              cache.pcBackoff = null;
            }
            cacheDirty = true;
          } catch (err) {
            pcErrorText = "proxycheck.io 返回异常";
            logError("proxycheck parse", err);
          }
        } else {
          const pcError = results.pc.reason;
          pcErrorText = describeProxycheckError(pcError);
          logError("proxycheck", pcError);
          const pcBo = classifyBackoff(pcError, pcKeyHash, now, pcErrorText);
          if (pcBo) {
            cache.pcBackoff = pcBo;
            cacheDirty = true;
          }
        }
      } else if (pcBackedOff) {
        pcErrorText = cache.pcBackoff.reason || (
          cache.pcBackoff.kind === "auth"
            ? "proxycheck.io 认证失败，请检查 proxycheck_key"
            : "proxycheck.io 今日额度已用尽或请求过多"
        );
      }

      if (nextEntry.geo && nextEntry.geo.ip) {
        touchEntry(cache, ip, nextEntry);
        if (cacheDirty) saveCache(cache);
      } else if (cacheDirty) {
        // 即使没有 geo，也持久化退避状态（避免重复撞限额/认证错误）
        saveCache(cache);
      }

      if (pcErrorText) {
        return staleFallback(pcErrorText, cache, ip);
      }
      if (!nextEntry.geo || !nextEntry.geo.ip) {
        return staleFallback("proxycheck.io 查询失败", cache, ip);
      }

      const displayRep = abuseKey ? repForDisplay(nextEntry) : null;
      const displayRepNote = displayRep ? "" : repNote;
      return doneOk(
        panelTitle(nextEntry.geo),
        render(nextEntry.geo, displayRep, displayRepNote),
        nextEntry.geo.risk
      );
    };

    // 1. 优先通过双栈回显竞速获取出口 IP（命中缓存仅需 1 个 RTT，0 API 消耗）
    let echoedIp = "";
    try {
      echoedIp = await fetchCallerIpFast();
    } catch (err) {
      logError("IP echo", err);
    }

    if (echoedIp) {
      return finishWithIp(echoedIp, null, "");
    }

    // 2. 填了 key 时绝不退回无 key 的 proxycheck /v3/ 探测（保护共享 100/天额度）
    if (pcKey) {
      return staleFallback("获取出口 IP 失败", cache, "");
    }

    // 3. 无 key 且回显全失败时，回退 proxycheck.io /v3/（尝试拦截 302 以便并行查 AbuseIPDB）
    if (isBackoffActive(cache.pcBackoff, pcKeyHash, now)) {
      const reason = cache.pcBackoff.reason || "proxycheck.io 今日额度已用尽或请求过多";
      return staleFallback(reason, cache, "");
    }

    let auto;
    try {
      auto = await fetchProxycheckAuto();
    } catch (err) {
      const desc = describeProxycheckError(err);
      logError("proxycheck auto", err);
      const pcBo = classifyBackoff(err, pcKeyHash, now, desc);
      if (pcBo) {
        cache.pcBackoff = pcBo;
        saveCache(cache);
      }
      return staleFallback(desc, cache, "");
    }

    if (auto.redirected) {
      return finishWithIp(auto.ip, null, auto.url);
    }
    return finishWithIp(auto.entry.ip, auto.entry, "");
  };

  try {
    await run();
  } catch (err) {
    logError("fatal", err);
    staleFallback("proxycheck.io 查询失败", loadCache(), "");
  }
})();
