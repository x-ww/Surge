(async () => {
  // 数据链路(单栈展示):
  //   HackMyIP /api/score -> 当前出口 IP/位置/ASN/ISP/类型/质量分(同源数据,不再查询 ip.sb)
  //   AbuseIPDB(可选)     -> 所展示地址的信誉分,需要模块参数 abuseipdb_key
  // 基础信息一次请求拿全；全部失败时回退上次缓存并标 alert。
  const CACHE_KEY = "x-ww.ip-panel.last";

  const decode = (value) => {
    try { return decodeURIComponent(value); } catch (_) { return value; }
  };

  const rawArgument = typeof $argument === "string" ? $argument : "";
  const KEY_PREFIX = "abuseipdb_key=";
  // 只有 abuseipdb_key 一个参数：直接取前缀后的完整值，避免值含 & 或 = 时被拆分截断
  const abuseipdbKey = rawArgument.startsWith(KEY_PREFIX)
    ? decode(rawArgument.slice(KEY_PREFIX.length)).trim()
    : "";

  // style 一旦给出,icon / icon-color 会被忽略,所以成功态不传 style
  const done = (title, content, style) => $done({
    title,
    content,
    ...(style ? { style } : {}),
  });

  const fetchWithTimeout = (url, timeout = 8000, headers) =>
    new Promise((resolve, reject) => {
      $httpClient.get({ url, timeout: timeout / 1000, ...(headers ? { headers } : {}) }, (err, resp, body) => {
        if (err) return reject(new Error(err));
        if (!resp) return reject(new Error("无响应"));
        resolve({ resp, body });
      });
    });

  const fetchJson = async (url, headers) => {
    const { resp, body } = await fetchWithTimeout(url, 8000, headers);
    if (resp.status !== 200) return null;
    try { return JSON.parse(body); } catch (_) { return null; }
  };

  const toAsn = (value) => {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "") {
      const n = Number(value);
      if (Number.isFinite(n)) return n;
    }
    return null;
  };

  // /api/score 同时返回 location / network / privacy，均对应本次调用的同一出口 IP
  const fetchInfo = async () => {
    const r = await fetchJson("https://hackmyip.com/api/score");
    const d = r && r.success && r.data;
    const p = d && d.privacy;
    if (!d || !d.ip || !p) return null;
    const loc = d.location || {};
    const net = d.network || {};
    return {
      quality: {
        ip:          d.ip,
        score:       typeof p.score === "number" ? p.score : "",
        grade:       p.grade || "",
        type:        p.type || "",
        vpn:         p.is_vpn === true,
        datacenter:  p.is_datacenter === true,
        residential: p.is_residential === true,
      },
      // 同源地理/网络信息
      geo: {
        ip:           d.ip,
        country_code: loc.country_code || loc.country || "",
        asn:          toAsn(net.asn),
        isp:          net.isp || net.organization || "",
      },
    };
  };

  // abuseConfidenceScore 越高越脏,反转为 0-100 的信誉分
  const fetchAbuse = async (ip) => {
    if (!ip || !abuseipdbKey) return null;
    const r = await fetchJson(
      `https://api.abuseipdb.com/api/v2/check?ipAddress=${encodeURIComponent(ip)}&maxAgeInDays=90`,
      { Accept: "application/json", Key: abuseipdbKey }
    );
    const data = r && r.data;
    if (!data || typeof data.abuseConfidenceScore !== "number") return null;
    return { abuse: data.abuseConfidenceScore, reports: data.totalReports || 0 };
  };

  // type 和两个 is_* 标可能指向同一类,去重后拼成一行
  const typeLabel = (q) => {
    const label = ({ datacenter: "数据中心", residential: "住宅", vpn: "VPN" }[q.type] || q.type);
    const extra = [q.vpn && "VPN", q.datacenter && "数据中心", q.residential && "住宅"].filter(Boolean);
    return [...new Set([label, ...extra].filter(Boolean))].join(" · ");
  };

  // 去掉 ISP 末尾的法律实体后缀，避免面板第一行过长换行
  const shortIsp = (isp) => String(isp || "")
    .replace(/[\s,]+(?:co\.,?\s*ltd\.?|pte\.?\s*ltd\.?|llc|l\.l\.c\.|inc\.?|incorporated|corp\.?|corporation|ltd\.?|limited|plc|llp|gmbh|ag|s\.?a\.?s\.?|s\.?a\.?|b\.?v\.?|n\.?v\.?|company|co\.?)$/i, "")
    .trim();

  // ASN + ISP 合成一行;拿不到 ASN 就只剩 ISP
  const networkInfo = (geo) => [geo.asn ? `AS${geo.asn}` : "", shortIsp(geo.isp)].filter(Boolean).join(" · ");

  // 身份行：ASN + ISP + 类型
  const identityText = (geo) => {
    const parts = [networkInfo(geo)];
    const q = geo.quality;
    if (q) {
      const t = typeLabel(q);
      if (t) parts.push(t);
    }
    return parts.filter(Boolean).join(" · ");
  };

  // 评分行：质量 + 信誉
  const scoreText = (geo) => {
    const parts = [];
    const q = geo.quality;
    if (q && q.score !== "") parts.push(`质量 ${q.score}${q.grade ? `/${q.grade}` : ""}`);
    if (geo.reputation) parts.push(`信誉 ${100 - geo.reputation.abuse}`);
    return parts.join(" · ");
  };

  // country_code (如 US) -> 国旗 emoji；非二位字母码返回空
  const flag = (cc) => /^[A-Za-z]{2}$/.test(cc || "")
    ? String.fromCodePoint(...[...cc.toUpperCase()].map(c => 0x1F1E6 + c.charCodeAt(0) - 65))
    : "";

  const panelTitle = (geo) => {
    const f = flag(geo.country_code);
    return f ? `${f} ${geo.ip}` : geo.ip;
  };

  const render = (geo) => [identityText(geo), scoreText(geo)]
    .filter(Boolean)
    .join("\n");

  const stamp = (ts) => {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  const staleFallback = (reason) => {
    let cached = null;
    try { cached = JSON.parse($persistentStore.read(CACHE_KEY) || "null"); } catch (_) {}
    const geo = cached && (cached.geo || cached.geo4); // 兼容分栈时代的缓存格式
    if (geo && geo.ip) return done(panelTitle(geo), `${render(geo)}\n更新于 ${stamp(cached.at)}`, "alert");
    // 首次运行且请求失败时无值可回落,只能裸报错
    return done("查询失败", reason, "error");
  };

  try {
    const info = await fetchInfo().catch(() => null);
    const geo = info && info.geo;
    if (!geo || !geo.ip) return staleFallback("IP 查询失败");
    if (info.quality && info.quality.ip === geo.ip) geo.quality = info.quality;

    const rep = await fetchAbuse(geo.ip).catch(() => null);
    if (rep) geo.reputation = rep;

    $persistentStore.write(JSON.stringify({ geo, at: Date.now() }), CACHE_KEY);
    done(panelTitle(geo), render(geo));

  } catch (e) {
    staleFallback(e.message || "未知错误");
  }
})();
