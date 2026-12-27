(async () => {
  // 数据链路:
  //   proxycheck.io v3  -> 无 key 直查自动识别出口 IP；填 key 时先直查拿到出口 IP 再带 key 查一次，
  //                        返回风险分(0-100) + 网络类型 + ASN/ISP/国家
  //   AbuseIPDB（可选） -> abuseConfidenceScore 反转为信誉分，需要模块参数 abuseipdb_key
  // 全链路失败时回退上次缓存并标 alert。
  const CACHE_KEY = "x-ww.ip-panel.proxycheck";
  const REQUEST_TIMEOUT = 6; // 秒；最坏 3 次请求共 18s，低于脚本 timeout=30
  const PROXYCHECK_URL = "https://proxycheck.io/v3/";
  const ABUSEIPDB_URL = "https://api.abuseipdb.com/api/v2/check";
  const ARG_KEYS = ["proxycheck_key", "abuseipdb_key"];
  const META_KEYS = ["status", "query_time", "message", "blocked"];
  const NETWORK_TYPES = {
    Residential: "家宽",
    Business: "企业专线",
    Wireless: "移动网络",
    Hosting: "数据中心",
  };
  const MAX_ISP_LENGTH = 18;

  const decode = (value) => {
    try { return decodeURIComponent(value); } catch (_) { return value; }
  };

  // 只有一个 argument 字符串，按已知 key 边界拆分，值里含 & 或 = 也不会被截断
  const parseArgs = (raw) => {
    const result = {};
    if (!raw) return result;
    const splitter = /&(?=(?:proxycheck_key|abuseipdb_key)=)/;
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

  const args = parseArgs(typeof $argument === "string" ? $argument : "");
  const pcKey = cleanArg(args.proxycheck_key);
  const abuseKey = cleanArg(args.abuseipdb_key);

  // style 一旦给出,icon / icon-color 会被忽略,所以成功态不传 style
  const done = (title, content, style) => $done({
    title,
    content,
    ...(style ? { style } : {}),
  });

  const requestText = (url, headers) => new Promise((resolve, reject) => {
    $httpClient.get({
      url,
      timeout: REQUEST_TIMEOUT,
      ...(headers ? { headers } : {}),
    }, (error, response, body) => {
      if (error) return reject(new Error(String(error)));
      if (!response) return reject(new Error("无响应"));
      if (response.status !== 200) {
        const err = new Error(`HTTP ${response.status}`);
        err.status = response.status;
        return reject(err);
      }
      resolve(body);
    });
  });

  const requestJson = async (url, headers) => {
    const body = await requestText(url, headers);
    try {
      return JSON.parse(body);
    } catch (_) {
      const err = new Error("响应不是合法 JSON");
      err.code = "parse";
      throw err;
    }
  };

  const isIpLike = (value) => typeof value === "string" && (
    /^(\d{1,3}\.){3}\d{1,3}$/.test(value)
    || (/^[0-9a-f:.]+$/i.test(value) && value.includes(":"))
  );

  const findEntry = (payload) => {
    if (!payload || typeof payload !== "object") return null;
    for (const key of Object.keys(payload)) {
      if (!META_KEYS.includes(key) && isIpLike(key) && payload[key] && typeof payload[key] === "object") {
        return { ip: key, data: payload[key] };
      }
    }
    return null;
  };

  const parseProxycheckPayload = (payload) => {
    const status = String((payload && payload.status) || "").toLowerCase();
    if (status !== "ok" && status !== "warning") {
      const err = new Error(
        (payload && typeof payload.message === "string" && payload.message)
        || `proxycheck.io 返回状态 ${status || "未知"}`
      );
      err.code = "api";
      throw err;
    }
    const ip = payload && typeof payload.ip === "string" ? payload.ip.trim() : "";
    const entry = (isIpLike(ip) && payload[ip] && payload[ip].detections)
      ? { ip, data: payload[ip] }
      : findEntry(payload);
    if (!entry || !entry.data || !entry.data.detections) {
      const err = new Error("proxycheck.io 响应缺少检测数据");
      err.code = "parse";
      throw err;
    }
    return entry;
  };

  const isAuthError = (error) => {
    const status = error && error.status;
    const message = String((error && error.message) || "");
    return status === 401 || status === 403 || /denied|invalid api ?key|unauthori[sz]ed/i.test(message);
  };

  const fetchProxycheck = async (key) => {
    // 官方直查：不带 key 且不指定 IP 时，proxycheck.io 自动查询调用方出口 IP
    // （302 跳转到 /v3/{IP}，Surge $httpClient 自动跟随）。
    // 带 key 的请求官方要求必须显式指定 IP，因此先用无 key 直查拿到出口 IP。
    const auto = await requestJson(PROXYCHECK_URL);
    const detected = parseProxycheckPayload(auto);
    if (!key) return detected;

    const keyedUrl = PROXYCHECK_URL + encodeURI(detected.ip) + "?key=" + encodeURIComponent(key);
    try {
      const keyed = await requestJson(keyedUrl);
      return parseProxycheckPayload(keyed);
    } catch (error) {
      // key 无效时明确报错，避免静默退回 100 次/天的无 key 额度
      if (isAuthError(error)) throw error;
      // 其他临时错误（超时/5xx 等）直接使用已拿到的无 key 结果
      return detected;
    }
  };

  const describeProxycheckError = (error) => {
    const status = error && error.status;
    const message = String((error && error.message) || "");
    if (status === 401 || status === 403 || /denied|invalid api ?key|unauthori[sz]ed/i.test(message)) {
      return "proxycheck.io 认证失败，请检查 proxycheck_key";
    }
    if (status === 429 || /rate limit|limit reached|quota/i.test(message)) {
      return "proxycheck.io 今日额度已用尽或请求过多";
    }
    if (status === 400 || /invalid ip/i.test(message)) return "proxycheck.io 请求参数错误";
    if (/timeout|timed out|超时/i.test(message)) return "proxycheck.io 请求超时";
    if (typeof status === "number") return `proxycheck.io 查询失败（HTTP ${status}）`;
    return "proxycheck.io 查询失败";
  };

  const usableText = (value) => typeof value === "string" && value.trim() ? value.trim() : "";

  // 去掉 ISP 末尾的法律实体后缀，避免面板第一行过长换行
  const shortIsp = (isp) => String(isp || "")
    .replace(/[\s,]+(?:co\.,?\s*ltd\.?|pte\.?\s*ltd\.?|llc|l\.l\.c\.|inc\.?|incorporated|corp\.?|corporation|ltd\.?|limited|plc|llp|gmbh|ag|s\.?a\.?r\.?l\.?|s\.?r\.?l\.?|s\.?a\.?s\.?|s\.?a\.?|b\.?v\.?|n\.?v\.?|company|co\.?)$/i, "")
    .trim();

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

  const riskOf = (d) => {
    const raw = d && (d.risk != null ? d.risk : d.risk_score);
    if (typeof raw === "number" && Number.isFinite(raw)) return Math.round(raw);
    if (typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw))) {
      return Math.round(Number(raw));
    }
    return null;
  };

  // 参考 proxycheck.io 官方风险分档位
  const riskLabel = (score) => {
    if (typeof score !== "number") return "风险未知";
    if (score <= 25) return "低风险";
    if (score <= 50) return "中风险";
    if (score <= 75) return "高风险";
    return "极高风险";
  };

  const parseProxycheck = (entry, queriedIp) => {
    const net = entry.network || {};
    const loc = entry.location || {};
    const d = entry.detections || {};

    let type = "常规网络";
    if (d.proxy === true) type = "代理";
    else if (d.compromised === true) type = "失陷主机";
    else if (d.tor === true) type = "Tor";
    else if (d.vpn === true) type = "VPN";
    else if (d.scraper === true) type = "爬虫";
    else if (d.hosting === true) type = "数据中心";
    else if (d.anonymous === true) type = "匿名网络";
    else if (typeof net.type === "string" && NETWORK_TYPES[net.type]) type = NETWORK_TYPES[net.type];

    const country = typeof loc.country_code === "string" && /^[A-Za-z]{2}$/.test(loc.country_code)
      ? loc.country_code.toUpperCase()
      : "";
    const risk = riskOf(d);

    return {
      ip: queriedIp,
      country_code: country,
      asn: normalizeAsn(net.asn),
      isp: pickIsp(net.provider, net.organisation),
      type,
      risk,
      risk_label: riskLabel(risk),
    };
  };

  // abuseConfidenceScore 越高越脏,反转为 0-100 的信誉分
  const fetchAbuse = async (ip) => {
    if (!ip || !abuseKey) return null;
    const data = await requestJson(
      `${ABUSEIPDB_URL}?ipAddress=${encodeURIComponent(ip)}&maxAgeInDays=90`,
      { Accept: "application/json", Key: abuseKey }
    );
    const d = data && data.data;
    if (!d || typeof d.abuseConfidenceScore !== "number") return null;
    return { abuse: d.abuseConfidenceScore, reports: d.totalReports || 0 };
  };

  // country_code (如 US) -> 国旗 emoji；非二位字母码返回空
  const flag = (cc) => /^[A-Za-z]{2}$/.test(cc || "")
    ? String.fromCodePoint(...[...cc.toUpperCase()].map(c => 0x1F1E6 + c.charCodeAt(0) - 65))
    : "";

  const panelTitle = (geo) => {
    const f = flag(geo.country_code);
    return f ? `${f} ${geo.ip}` : geo.ip;
  };

  const identityText = (geo) => [geo.asn, geo.isp, geo.type]
    .filter(Boolean)
    .join(" · ");

  const scoreText = (geo) => {
    const parts = [];
    if (typeof geo.risk === "number") parts.push(`风险分 ${geo.risk}/100`);
    if (geo.risk_label) parts.push(geo.risk_label);
    if (geo.reputation) parts.push(`信誉 ${100 - geo.reputation.abuse}`);
    return parts.join(" · ");
  };

  const render = (geo) => [identityText(geo), scoreText(geo)].filter(Boolean).join("\n");

  const stamp = (ts) => {
    const d = new Date(Number.isFinite(ts) ? ts : Date.now());
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  const staleFallback = (reason) => {
    let cached = null;
    try { cached = JSON.parse($persistentStore.read(CACHE_KEY) || "null"); } catch (_) {}
    const geo = cached && cached.geo;
    if (geo && geo.ip) return done(panelTitle(geo), `${render(geo)}\n更新于 ${stamp(cached.at)}`, "alert");
    // 首次运行且请求失败时无值可回落,只能裸报错
    return done("查询失败", reason, "error");
  };

  try {
    let entry;
    try {
      entry = await fetchProxycheck(pcKey);
    } catch (error) {
      return staleFallback(describeProxycheckError(error));
    }

    let geo;
    try {
      geo = parseProxycheck(entry.data, entry.ip);
    } catch (_) {
      return staleFallback("proxycheck.io 返回异常");
    }

    const rep = await fetchAbuse(geo.ip).catch(() => null);
    if (rep) geo.reputation = rep;

    try { $persistentStore.write(JSON.stringify({ geo, at: Date.now() }), CACHE_KEY); } catch (_) {}
    done(panelTitle(geo), render(geo));
  } catch (_) {
    staleFallback("proxycheck.io 查询失败");
  }
})();
