(async () => {
  // 数据链路:
  //   api64.ipify.org    -> 当前出口 IP（Scamalytics 必须指定要查询的 IP，先取出口）
  //   Scamalytics v3     -> 官方欺诈分/风险等级 + 网络类型 + 外部黑名单
  //   AbuseIPDB（可选）  -> 所展示地址的信誉分，需要模块参数 abuseipdb_key
  // 全链路失败时回退上次缓存并标 alert。
  const CACHE_KEY = "x-ww.ip-panel.scamalytics";
  const REQUEST_TIMEOUT = 6; // 秒；最坏 4 次请求共 24s，低于脚本 timeout=30
  const IPIFY_URL = "https://api64.ipify.org?format=json";
  const SCAMALYTICS_NODES = [
    "https://api12.scamalytics.com/v3", // EU
    "https://api11.scamalytics.com/v3", // US；账号绑定节点不同时自动兜底
  ];
  const ABUSEIPDB_URL = "https://api.abuseipdb.com/api/v2/check";
  const ARG_KEYS = ["scamalytics_username", "scamalytics_key", "abuseipdb_key"];
  const RISK_LABELS = {
    low: "低风险",
    medium: "中风险",
    high: "高风险",
    "very high": "极高风险",
  };
  const MAX_ISP_LENGTH = 18;
  const PREMIUM_PLACEHOLDER = /^PREMIUM FIELD/i;

  const decode = (value) => {
    try { return decodeURIComponent(value); } catch (_) { return value; }
  };

  // 只有一个 argument 字符串，按已知 key 边界拆分，值里含 & 或 = 也不会被截断
  const parseArgs = (raw) => {
    const result = {};
    if (!raw) return result;
    const splitter = /&(?=(?:scamalytics_username|scamalytics_key|abuseipdb_key)=)/;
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
  const username = cleanArg(args.scamalytics_username);
  const apiKey = cleanArg(args.scamalytics_key);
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

  const fetchCallerIp = async () => {
    const data = await requestJson(IPIFY_URL);
    const ip = data && typeof data.ip === "string" ? data.ip.trim() : "";
    if (!isIpLike(ip)) {
      const err = new Error("IP 回显格式异常");
      err.code = "parse";
      throw err;
    }
    return ip;
  };

  const hasScore = (s) => {
    const raw = s && s.scamalytics_score;
    if (typeof raw === "number") return Number.isFinite(raw);
    return typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw));
  };

  const scoreOf = (s) => Number(s.scamalytics_score);

  const fetchScamalytics = async (ip) => {
    let lastError = null;
    for (const base of SCAMALYTICS_NODES) {
      const url = `${base}/${encodeURIComponent(username)}`
        + `?key=${encodeURIComponent(apiKey)}&ip=${encodeURIComponent(ip)}`;
      try {
        const payload = await requestJson(url);
        const s = payload && payload.scamalytics;
        if (!s || s.status !== "ok" || !hasScore(s)) {
          const err = new Error((s && typeof s.error === "string" && s.error) || "Scamalytics 返回异常");
          err.code = "api";
          throw err;
        }
        return payload;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error("Scamalytics 查询失败");
  };

  const describeScamalyticsError = (error) => {
    const status = error && error.status;
    const message = String((error && error.message) || "");
    if (status === 401 || status === 403 || status === 404 || /unauthori[sz]ed|invalid api ?key/i.test(message)) {
      return "Scamalytics 认证失败，请检查 username 与 key";
    }
    if (status === 429 || /excess limit|credits exhausted|quota/i.test(message)) {
      return "Scamalytics 本月额度已用尽或请求过多";
    }
    if (status === 400 || /invalid ip/i.test(message)) {
      return "Scamalytics 请求参数错误";
    }
    if (/timeout|timed out|超时/i.test(message)) return "Scamalytics 请求超时";
    if (typeof status === "number") return `Scamalytics 查询失败（HTTP ${status}）`;
    return "Scamalytics 查询失败";
  };

  const usableText = (value) => {
    if (typeof value !== "string") return "";
    const text = value.trim();
    return text && !PREMIUM_PLACEHOLDER.test(text) ? text : "";
  };

  // 去掉 ISP 末尾的法律实体后缀，避免面板第一行过长换行
  const shortIsp = (isp) => String(isp || "")
    .replace(/[\s,]+(?:co\.,?\s*ltd\.?|pte\.?\s*ltd\.?|llc|l\.l\.c\.|inc\.?|incorporated|corp\.?|corporation|ltd\.?|limited|plc|llp|gmbh|ag|s\.?a\.?s\.?|s\.?a\.?|b\.?v\.?|n\.?v\.?|company|co\.?)$/i, "")
    .trim();

  const pickIsp = (ip2p, mm, inf) => {
    const primary = shortIsp(
      usableText(ip2p.isp_name)
      || usableText(mm.as_name)
      || usableText(inf.as_name)
      || usableText(ip2p.as_name)
    );
    if (primary && primary.length <= MAX_ISP_LENGTH) return primary;
    // 首选 ISP 过长时（如基金会全称），退回较短的组织名
    const alternatives = [ip2p.as_name, mm.as_name, inf.as_name]
      .map(usableText)
      .filter(Boolean)
      .map(shortIsp)
      .filter(Boolean)
      .sort((a, b) => a.length - b.length);
    return alternatives[0] && (!primary || alternatives[0].length < primary.length)
      ? alternatives[0]
      : primary;
  };

  const normalizeAsn = (value) => {
    const raw = String(value == null ? "" : value).trim().toUpperCase();
    if (/^AS\d+$/.test(raw)) return raw;
    if (/^\d+$/.test(raw)) return `AS${raw}`;
    return "";
  };

  const pickCountry = (ip2p, mm, inf) => {
    for (const code of [ip2p.ip_country_code, mm.ip_country_code, inf.ip_country_code]) {
      if (typeof code === "string" && /^[A-Za-z]{2}$/.test(code)) return code.toUpperCase();
    }
    return "";
  };

  const parseScamalytics = (payload, queriedIp) => {
    const s = payload.scamalytics || {};
    const ext = payload.external_datasources || {};
    const ip2p = ext.ip2proxy_lite || {};
    const mm = ext.maxmind_geolite2 || {};
    const inf = ext.ipinfo || {};
    const firehol = ext.firehol || {};
    const ipsum = ext.ipsum || {};
    const spamhaus = ext.spamhaus_drop || {};
    const x4b = ext.x4bnet || {};
    const proxy = s.scamalytics_proxy || {};
    const relayData = ext.apple_icloud_private_relay && ext.apple_icloud_private_relay.data;

    const isVpn = proxy.is_vpn === true || x4b.is_vpn === true;
    const isTor = x4b.is_tor === true;
    const isRelay = proxy.is_apple_icloud_private_relay === true
      || Boolean(relayData && usableText(relayData.ip_prefix));
    const isProxy = ip2p.proxy_type === "PUB" || firehol.is_proxy === true;
    const isDatacenter = proxy.is_datacenter === true || x4b.is_datacenter === true;

    let type = "常规网络";
    if (isVpn) type = "VPN";
    else if (isTor) type = "Tor";
    else if (isRelay) type = "iCloud中继";
    else if (isProxy) type = "代理";
    else if (isDatacenter) type = "数据中心";

    const blacklist = s.is_blacklisted_external === true
      || ip2p.ip_blacklisted === true
      || firehol.ip_blacklisted_30 === true
      || firehol.ip_blacklisted_1day === true
      || ipsum.ip_blacklisted === true
      || spamhaus.ip_blacklisted === true;

    const riskRaw = String(s.scamalytics_risk || "").trim().toLowerCase();
    return {
      ip: queriedIp,
      country_code: pickCountry(ip2p, mm, inf),
      asn: normalizeAsn(inf.asn) || normalizeAsn(ip2p.asn) || normalizeAsn(mm.asn),
      isp: pickIsp(ip2p, mm, inf),
      type,
      blacklist,
      score: scoreOf(s),
      risk: RISK_LABELS[riskRaw] || (riskRaw ? riskRaw : "风险未知"),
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

  const identityText = (geo) => [geo.asn, geo.isp, geo.type, geo.blacklist && "黑名单"]
    .filter(Boolean)
    .join(" · ");

  const scoreText = (geo) => {
    const parts = [];
    if (typeof geo.score === "number") parts.push(`欺诈分 ${geo.score}/100`);
    if (geo.risk) parts.push(geo.risk);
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

  if (!username || !apiKey) {
    return done("需要配置", "请填写 scamalytics_username 和 scamalytics_key", "alert");
  }

  try {
    let callerIp;
    try {
      callerIp = await fetchCallerIp();
    } catch (_) {
      return staleFallback("获取出口 IP 失败");
    }

    let payload;
    try {
      payload = await fetchScamalytics(callerIp);
    } catch (error) {
      return staleFallback(describeScamalyticsError(error));
    }

    let geo;
    try {
      geo = parseScamalytics(payload, callerIp);
    } catch (_) {
      return staleFallback("Scamalytics 返回异常");
    }

    const rep = await fetchAbuse(geo.ip).catch(() => null);
    if (rep) geo.reputation = rep;

    $persistentStore.write(JSON.stringify({ geo, at: Date.now() }), CACHE_KEY);
    done(panelTitle(geo), render(geo));
  } catch (_) {
    staleFallback("Scamalytics 查询失败");
  }
})();
