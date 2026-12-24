/**
 * po0 防火墙自动加白（Surge iOS / Surge Mac）。
 *
 * 支持两种官方加白接口并支持切换或自动回退：
 * 1. 纯 IP 方式：POST https://<API_IP>/api/firewall/<token>/add[?slot=N]
 * 2. 域名方式：GET  https://<API_DOMAIN>/modules/servers/penguin/api/firewall.php
 *                  ?action=add&serviceId=<serviceId>&token=<token>[&slot=N]
 *                  （若服务端返回 HTTP 405，自动回退 POST JSON）
 *
 * 所有请求均强制通过 Surge 直连发出（域名与 IPv4 接口额外通过 `policy-descriptor`
 * 锁定 `ip-version=v4-only`，避免双栈网络访问 Cloudflare 域名接口时走 IPv6 导致
 * 未加白本机 IPv4 出口），确保服务端记录本机真实直连出口 IP，且不在脚本或模块中硬编码
 * 任何 token、serviceId 或 API IP。
 */

const STORE_PREFIX = "po0_fw_v2_";
const DIRECT_V4_POLICY_DESCRIPTOR = "po0-direct-v4 = direct, ip-version=v4-only";
const DOMAIN_API_PATH = "/modules/servers/penguin/api/firewall.php";
const HIST_WINDOW_MS = 24 * 3600 * 1000;
const REQUEST_TIMEOUT = 12;
const MAX_ATTEMPTS = 3;
const FAILOVER_DELAY_MS = 500;
const RETRY_DELAY_MS = 1200;

function isUnset(raw) {
  if (raw === undefined || raw === null) {
    return true;
  }
  const text = String(raw).trim();
  if (!text) {
    return true;
  }
  return /^(none|null|undefined|-|\(none\))$/i.test(text) || /^\{\{\{.*\}\}\}$/.test(text);
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch (e) {
    return value;
  }
}

function isIpBoundaryChar(ch) {
  return Boolean(ch) && /[0-9A-Fa-f.:]/.test(ch);
}

function replaceLiteralBounded(text, target, replacement) {
  let out = "";
  let pos = 0;
  while (pos < text.length) {
    const idx = text.indexOf(target, pos);
    if (idx === -1) {
      out += text.slice(pos);
      break;
    }
    const prev = idx > 0 ? text.charAt(idx - 1) : "";
    const next = idx + target.length < text.length ? text.charAt(idx + target.length) : "";
    if (!isIpBoundaryChar(prev) && !isIpBoundaryChar(next)) {
      out += text.slice(pos, idx) + replacement;
    } else {
      out += text.slice(pos, idx + target.length);
    }
    pos = idx + target.length;
  }
  return out;
}

function redactSensitive(text, apiIps) {
  let out = String(text || "");
  out = out.replace(/pgnfw_[A-Za-z0-9_-]+/g, "pgnfw_***");
  out = out.replace(/([?&]token=)[^&\s"']+/gi, "$1***");
  out = out.replace(/([?&]serviceId=)[^&\s"']+/gi, "$1***");
  if (Array.isArray(apiIps)) {
    for (let i = 0; i < apiIps.length; i += 1) {
      const ip = String(apiIps[i] || "").trim();
      if (ip.length >= 4) {
        out = replaceLiteralBounded(out, ip, "[API_IP]");
      }
    }
  }
  return out;
}

function stripWrappingQuotes(text) {
  if (
    text.length >= 2 &&
    ((text.charAt(0) === '"' && text.charAt(text.length - 1) === '"') ||
      (text.charAt(0) === "'" && text.charAt(text.length - 1) === "'"))
  ) {
    return text.slice(1, -1).trim();
  }
  return text;
}

function parseRawArgument(arg) {
  const result = {
    mode: "",
    domain: "",
    ip: "",
    serviceId: "",
    tokens: ""
  };

  if (arg === undefined || arg === null) {
    return result;
  }

  if (typeof arg === "object") {
    result.mode = arg.mode !== undefined ? String(arg.mode) : "";
    result.domain = arg.domain !== undefined ? String(arg.domain) : "";
    result.ip = arg.ip !== undefined ? String(arg.ip) : "";
    result.serviceId = arg.serviceId !== undefined ? String(arg.serviceId) : "";
    result.tokens = arg.tokens !== undefined ? String(arg.tokens) : "";
    return result;
  }

  if (typeof arg !== "string") {
    return result;
  }

  let text = stripWrappingQuotes(arg.trim());
  if (!text) {
    return result;
  }

  if (text.charAt(0) === "{") {
    try {
      return parseRawArgument(JSON.parse(text));
    } catch (e) {}
  }

  const pairs = text.split("&");
  for (let i = 0; i < pairs.length; i += 1) {
    const idx = pairs[i].indexOf("=");
    if (idx <= 0) {
      continue;
    }
    const key = pairs[i].slice(0, idx).trim();
    const val = safeDecodeURIComponent(pairs[i].slice(idx + 1).trim());
    if (Object.prototype.hasOwnProperty.call(result, key)) {
      result[key] = val;
    }
  }
  return result;
}

function normalizeDomain(raw) {
  if (isUnset(raw)) {
    return { value: "", error: null };
  }
  let value = String(raw).trim();
  value = value.replace(/^https?:\/\//i, "");
  const slashIdx = value.indexOf("/");
  if (slashIdx !== -1) {
    value = value.slice(0, slashIdx);
  }
  value = value.trim();
  if (!value) {
    return { value: "", error: null };
  }

  const match = value.match(/^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+)(?::(\d{1,5}))?$/);
  if (!match) {
    return { value: "", error: "API_DOMAIN 格式无效，请填写合法域名（如 example.com）或 none" };
  }
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { value: "", error: "API_DOMAIN 端口无效，须为 1–65535 的整数" };
    }
  }
  return { value, error: null };
}

function isValidIpv4(ip) {
  const parts = String(ip).split(".");
  if (parts.length !== 4) {
    return false;
  }
  for (let i = 0; i < 4; i += 1) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(parts[i])) {
      return false;
    }
    const n = Number(parts[i]);
    if (n < 0 || n > 255) {
      return false;
    }
  }
  return true;
}

function isValidIpv6(ip) {
  const text = String(ip);
  if (!text.includes(":") || !/^[0-9a-fA-F:]+$/.test(text)) {
    return false;
  }
  const doubleColons = text.split("::");
  if (doubleColons.length > 2) {
    return false;
  }
  if (doubleColons.length === 2) {
    const left = doubleColons[0] ? doubleColons[0].split(":") : [];
    const right = doubleColons[1] ? doubleColons[1].split(":") : [];
    if (left.length + right.length >= 8) {
      return false;
    }
    const all = left.concat(right);
    return all.every(group => /^[0-9a-fA-F]{1,4}$/.test(group));
  }
  const groups = text.split(":");
  return groups.length === 8 && groups.every(group => /^[0-9a-fA-F]{1,4}$/.test(group));
}

function normalizeIps(raw) {
  if (isUnset(raw)) {
    return { ips: [], error: null };
  }
  const items = String(raw)
    .split(/[,，|;、\s]+/)
    .map(s => s.trim())
    .filter(Boolean);

  const ips = [];
  const seen = Object.create(null);

  for (let i = 0; i < items.length; i += 1) {
    let item = items[i];
    if (isUnset(item)) {
      continue;
    }
    item = item.replace(/^https?:\/\//i, "");
    const slashIdx = item.indexOf("/");
    if (slashIdx !== -1) {
      item = item.slice(0, slashIdx);
    }
    if (item.charAt(0) === "[" && item.charAt(item.length - 1) === "]") {
      item = item.slice(1, -1);
    }
    item = item.trim();
    if (!isValidIpv4(item) && !isValidIpv6(item)) {
      return { ips: [], error: "API_IP 包含无效 IP 地址，请检查或设为 none" };
    }
    if (!seen[item]) {
      seen[item] = true;
      ips.push(item);
    }
  }
  return { ips, error: null };
}

function parseServiceIds(raw) {
  if (isUnset(raw)) {
    return [];
  }
  return String(raw)
    .split(/[,，|;、\s]+/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(item => {
      if (isUnset(item)) {
        return { value: null, error: null };
      }
      if (!/^[A-Za-z0-9_-]+$/.test(item)) {
        return { value: null, error: "SERVICE_ID 含非法字符" };
      }
      return { value: item, error: null };
    });
}

function parseTargetEntries(rawTokens, rawServiceIds) {
  if (isUnset(rawTokens)) {
    return [];
  }
  const serviceIds = parseServiceIds(rawServiceIds);
  const chunks = String(rawTokens)
    .split(/[,，|;、\s]+/)
    .map(s => s.trim())
    .filter(Boolean);

  const entries = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    if (isUnset(chunk) || /[^\x20-\x7E]/.test(chunk)) {
      continue;
    }

    const entryIndex = entries.length;
    const colonIdx = chunk.indexOf(":");
    let inlineSidRaw = "";
    let rest = chunk;
    if (colonIdx !== -1) {
      inlineSidRaw = chunk.slice(0, colonIdx).trim();
      rest = chunk.slice(colonIdx + 1).trim();
    }

    const atIdx = rest.indexOf("@");
    let tok = rest;
    let slot = null;
    let slotError = null;
    if (atIdx !== -1) {
      tok = rest.slice(0, atIdx);
      const slotRaw = rest.slice(atIdx + 1);
      if (!/^\d+$/.test(slotRaw)) {
        slotError = "槽位号 '@" + slotRaw + "' 无效（须为数字，如 @0）";
      } else {
        slot = parseInt(slotRaw, 10);
      }
    }

    let tokenError = null;
    if (!tok) {
      tokenError = "缺少 token";
    } else if (tok.indexOf("pgnfw_") !== 0) {
      tokenError = "token 须以 pgnfw_ 开头";
    } else if (!/^pgnfw_[A-Za-z0-9_-]+$/.test(tok)) {
      tokenError = "token 含非法字符";
    }

    let resolvedSid = null;
    let sidError = null;
    if (inlineSidRaw && !isUnset(inlineSidRaw)) {
      if (!/^[A-Za-z0-9_-]+$/.test(inlineSidRaw)) {
        sidError = "serviceId 含非法字符";
      } else {
        resolvedSid = inlineSidRaw;
      }
    } else {
      const sidItem = serviceIds[entryIndex];
      if (sidItem) {
        if (sidItem.error) {
          sidError = sidItem.error;
        } else {
          resolvedSid = sidItem.value;
        }
      }
    }

    entries.push({
      token: tok,
      slot,
      serviceId: resolvedSid,
      invalidError: tokenError || slotError || sidError || null
    });
  }

  return entries;
}

function storeRead(key) {
  try {
    if (typeof $persistentStore !== "undefined") {
      return $persistentStore.read(key);
    }
  } catch (e) {}
  return null;
}

function storeWrite(value, key) {
  try {
    if (typeof $persistentStore !== "undefined") {
      return $persistentStore.write(String(value), key);
    }
  } catch (e) {}
  return false;
}

function notify(title, subtitle, body) {
  try {
    if (typeof $notification !== "undefined") {
      $notification.post(title, subtitle, body);
    }
  } catch (e) {}
}

function finish(title, content, allOk) {
  $done({
    title,
    content,
    icon: allOk ? "checkmark.shield" : "exclamationmark.shield",
    "icon-color": allOk ? "#34C759" : "#FF3B30"
  });
}

function onCellular() {
  try {
    const iface =
      ($network.v4 && $network.v4.primaryInterface) ||
      ($network.v6 && $network.v6.primaryInterface) ||
      "";
    return iface.indexOf("pdp_ip") === 0;
  } catch (e) {
    return false;
  }
}

function sameC24(a, b) {
  if (!a || !b) {
    return false;
  }
  const sa = String(a);
  const sb = String(b);
  if (sa === sb) {
    return true;
  }
  if (sa.slice(-3) !== "/24" && sb.slice(-3) !== "/24") {
    return false;
  }
  const pa = sa.replace("/24", "").split(".");
  const pb = sb.replace("/24", "").split(".");
  return (
    pa.length === 4 &&
    pb.length === 4 &&
    pa[0] === pb[0] &&
    pa[1] === pb[1] &&
    pa[2] === pb[2]
  );
}

function readHistory(key) {
  try {
    const h = JSON.parse(storeRead(key) || "[]");
    if (!Array.isArray(h)) {
      return [];
    }
    const cutoff = Date.now() - HIST_WINDOW_MS;
    return h.filter(e => e && e.ts > cutoff);
  } catch (e) {
    return [];
  }
}

function isCellIpInHistory(hist, ip) {
  if (!ip) {
    return false;
  }
  for (let i = 0; i < hist.length; i += 1) {
    if (hist[i].src === "cell" && sameC24(hist[i].ip, ip)) {
      return true;
    }
  }
  return false;
}

function describeHttpError(error) {
  let text;
  if (error === null || error === undefined) {
    text = "";
  } else if (typeof error === "object") {
    text = String(error.message || error.error || error.description || "");
  } else {
    text = String(error);
  }
  text = text.trim();
  if (!text || text === "null" || text === "undefined" || text === "{}") {
    return "网络请求失败（超时 / 握手失败 / 被拦截）";
  }
  return text;
}

function delay(ms) {
  return new Promise(resolve => {
    if (typeof setTimeout === "function") {
      setTimeout(resolve, ms);
    } else {
      resolve();
    }
  });
}

function httpRequestOnce(method, reqOpts) {
  return new Promise(resolve => {
    if (typeof $httpClient === "undefined") {
      resolve({ error: "当前环境不支持 $httpClient" });
      return;
    }
    const opts = {
      url: reqOpts.url,
      headers: reqOpts.headers || {},
      policy: "DIRECT",
      "auto-cookie": false,
      "auto-redirect": false,
      timeout: REQUEST_TIMEOUT
    };
    if (!reqOpts.ipv6Literal) {
      opts["policy-descriptor"] = DIRECT_V4_POLICY_DESCRIPTOR;
    }
    if (method === "POST") {
      opts.body = reqOpts.body !== undefined ? reqOpts.body : "";
    }
    const cb = (error, response, body) => {
      if (error) {
        resolve({ error: describeHttpError(error) });
        return;
      }
      const status = Number(response && (response.status || response.statusCode)) || 0;
      resolve({ status, body });
    };
    if (method === "POST") {
      $httpClient.post(opts, cb);
    } else {
      $httpClient.get(opts, cb);
    }
  });
}

function buildCandidates(config, entry) {
  const ipCandidates = config.apiIps.map((ip, idx) => {
    const isV6 = ip.includes(":");
    const host = isV6 ? "[" + ip + "]" : ip;
    let url = "https://" + host + "/api/firewall/" + encodeURIComponent(entry.token) + "/add";
    if (entry.slot !== null && entry.slot !== undefined) {
      url += "?slot=" + encodeURIComponent(entry.slot);
    }
    return {
      kind: "ip",
      label: config.apiIps.length > 1 ? "纯IP#" + (idx + 1) : "纯IP",
      method: "POST",
      url,
      ipv6Literal: isV6,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: ""
    };
  });

  let domainCandidate = null;
  if (config.apiDomain && entry.serviceId) {
    const baseUrl = "https://" + config.apiDomain + DOMAIN_API_PATH;
    const queryParts = [
      "action=add",
      "serviceId=" + encodeURIComponent(entry.serviceId),
      "token=" + encodeURIComponent(entry.token)
    ];
    if (entry.slot !== null && entry.slot !== undefined) {
      queryParts.push("slot=" + encodeURIComponent(entry.slot));
    }
    const jsonPayload = {
      action: "add",
      serviceId: /^\d+$/.test(entry.serviceId) ? Number(entry.serviceId) : entry.serviceId,
      token: entry.token
    };
    if (entry.slot !== null && entry.slot !== undefined) {
      jsonPayload.slot = entry.slot;
    }
    domainCandidate = {
      kind: "domain",
      label: "域名",
      method: "GET",
      url: baseUrl + "?" + queryParts.join("&"),
      headers: {
        Accept: "application/json"
      },
      postFallback: {
        url: baseUrl,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json"
        },
        body: JSON.stringify(jsonPayload)
      }
    };
  }

  if (config.mode === "ip") {
    if (ipCandidates.length === 0) {
      return { error: "API_MODE=ip 时必须配置有效的 API_IP" };
    }
    return { candidates: ipCandidates };
  }

  if (config.mode === "domain") {
    if (!config.apiDomain) {
      return { error: "API_MODE=domain 时必须配置有效的 API_DOMAIN" };
    }
    if (!entry.serviceId) {
      return { error: "域名方式缺少 SERVICE_ID，请在模块参数或 token 前缀填写" };
    }
    return { candidates: [domainCandidate] };
  }

  // auto mode: IP candidates first when configured, then domain candidate if configured
  const candidates = ipCandidates.slice();
  if (domainCandidate) {
    candidates.push(domainCandidate);
  }
  if (candidates.length === 0) {
    if (config.apiDomain && !entry.serviceId) {
      return { error: "未配置 API_IP，且使用域名方式缺少 SERVICE_ID" };
    }
    return { error: "未配置可用接口，请填写 API_IP 或（API_DOMAIN + SERVICE_ID）" };
  }
  return { candidates };
}

function parseApiResponse(r, candidate, apiIps) {
  if (r.error) {
    return {
      error: redactSensitive(r.error, apiIps),
      retryable: true,
      failover: true
    };
  }

  if (r.status >= 300 && r.status < 400) {
    return {
      error: "HTTP " + r.status + ": 接口发生重定向，请检查接口地址或 token",
      retryable: false,
      failover: true
    };
  }

  let rawData = null;
  let isJson = false;
  if (r.body !== undefined && r.body !== null && String(r.body).trim() !== "") {
    try {
      rawData = JSON.parse(r.body);
      isJson = rawData !== null && typeof rawData === "object";
    } catch (e) {}
  }

  const jsonCode = isJson && typeof rawData.code === "number" ? rawData.code : 0;

  if (r.status === 403 || jsonCode === 403) {
    const payload =
      isJson && rawData.data && typeof rawData.data === "object" ? rawData.data : rawData;
    return {
      error: "槽位冲突：本机 IP 已在其它槽位，请先去面板删除",
      conflict: true,
      currentIp: (payload && (payload.currentIp || payload.current_ip || payload.ip)) || "",
      retryable: false,
      failover: false
    };
  }

  if (r.status === 401 || jsonCode === 401) {
    return {
      error: "HTTP 401: 鉴权失败，请检查 token 或 serviceId",
      retryable: false,
      failover: false
    };
  }

  const httpErrorStatus = r.status && (r.status < 200 || r.status >= 300) ? r.status : 0;
  const bodyErrorStatus =
    isJson && (jsonCode >= 400 || rawData.success === false || rawData.ok === false || rawData.error)
      ? jsonCode >= 400
        ? jsonCode
        : httpErrorStatus || 400
      : 0;
  const errStatus = httpErrorStatus || bodyErrorStatus;

  if (errStatus) {
    const rawMsg =
      (isJson && (rawData.message || rawData.msg || rawData.error)) ||
      String(r.body || "").trim().slice(0, 80) ||
      "请求被拒绝";
    const retryable = errStatus >= 500 || errStatus === 429 || !isJson;
    const failover = retryable || candidate.kind === "ip";
    return {
      error: "HTTP " + errStatus + ": " + redactSensitive(rawMsg, apiIps),
      retryable,
      failover
    };
  }

  if (!isJson) {
    return {
      error: "响应异常: " + redactSensitive(String(r.body || "").trim().slice(0, 80), apiIps),
      retryable: true,
      failover: true
    };
  }

  const payload =
    rawData.data && typeof rawData.data === "object" && !Array.isArray(rawData.data)
      ? rawData.data
      : rawData;
  const currentIp = String(
    payload.currentIp || payload.current_ip || payload.ip || rawData.currentIp || rawData.ip || ""
  ).trim();
  const enabled = payload.enabled !== undefined ? payload.enabled : rawData.enabled;
  const limit = Number(payload.limit || rawData.limit) || 5;

  if (Array.isArray(payload.whitelist)) {
    const slotOf = {};
    const whitelist = [];
    for (let i = 0; i < payload.whitelist.length; i += 1) {
      const item = payload.whitelist[i];
      if (item && typeof item === "object") {
        const ip = item.ip;
        if (ip) {
          whitelist.push(ip);
          if (item.slot !== null && item.slot !== undefined) {
            slotOf[ip] = item.slot;
          }
        }
      } else if (item) {
        whitelist.push(item);
      }
    }
    const applied =
      enabled !== false &&
      (currentIp ? whitelist.some(ip => sameC24(ip, currentIp)) : whitelist.length > 0);
    return {
      via: candidate.label,
      enabled: enabled !== false,
      whitelist,
      slotOf,
      limit,
      currentIp,
      applied
    };
  }

  if (enabled === false) {
    return {
      via: candidate.label,
      enabled: false,
      whitelist: [],
      slotOf: {},
      limit,
      currentIp,
      applied: false
    };
  }

  if (
    rawData.success === true ||
    rawData.ok === true ||
    rawData.code === 0 ||
    rawData.code === 200 ||
    payload.added === true ||
    currentIp
  ) {
    return {
      via: candidate.label,
      enabled: true,
      whitelist: currentIp ? [currentIp] : [],
      slotOf: {},
      limit,
      currentIp,
      applied: true,
      minimal: true
    };
  }

  return {
    error: "响应格式异常: " + redactSensitive(String(r.body || "").trim().slice(0, 80), apiIps),
    retryable: true,
    failover: true
  };
}

function runSingleCandidate(candidate, apiIps) {
  return httpRequestOnce(candidate.method, candidate).then(r => {
    if (!r.error && r.status === 405 && candidate.postFallback) {
      return httpRequestOnce("POST", candidate.postFallback).then(r2 =>
        parseApiResponse(r2, candidate, apiIps)
      );
    }
    return parseApiResponse(r, candidate, apiIps);
  });
}

function executeCandidates(candidates, apiIps) {
  const maxAttempts = Math.max(MAX_ATTEMPTS, candidates.length);
  let attemptsUsed = 0;
  let passIndex = 0;
  const retryQueue = [];
  let retryCursor = 0;
  let lastResult = null;
  const triedLabels = {};

  function nextStep() {
    if (passIndex < candidates.length) {
      const candidate = candidates[passIndex];
      passIndex += 1;
      attemptsUsed += 1;
      triedLabels[candidate.label] = true;

      return runSingleCandidate(candidate, apiIps).then(res => {
        if (!res.error) {
          return res;
        }
        lastResult = res;
        if (res.conflict || (!res.retryable && !res.failover)) {
          return res;
        }
        if (res.retryable) {
          retryQueue.push(candidate);
        }
        if (passIndex < candidates.length) {
          return delay(FAILOVER_DELAY_MS).then(nextStep);
        }
        return nextStep();
      });
    }

    if (attemptsUsed < maxAttempts && retryQueue.length > 0) {
      const candidate = retryQueue[retryCursor % retryQueue.length];
      retryCursor += 1;
      const retryRound = Math.ceil(retryCursor / retryQueue.length);
      attemptsUsed += 1;
      triedLabels[candidate.label] = true;

      return delay(RETRY_DELAY_MS * retryRound).then(() =>
        runSingleCandidate(candidate, apiIps).then(res => {
          if (!res.error) {
            return res;
          }
          lastResult = res;
          if (res.conflict || (!res.retryable && !res.failover)) {
            return res;
          }
          return nextStep();
        })
      );
    }

    const triedCount = Object.keys(triedLabels).length;
    const suffix =
      triedCount > 1
        ? "（已尝试 " + triedCount + " 个接口，共 " + attemptsUsed + " 次请求）"
        : attemptsUsed > 1
          ? "（已重试 " + attemptsUsed + " 次）"
          : "";
    return {
      error: (lastResult ? lastResult.error : "加白请求失败") + suffix,
      conflict: lastResult && lastResult.conflict,
      currentIp: lastResult && lastResult.currentIp
    };
  }

  return nextStep();
}

function ensureWhitelisted(config, entry, index) {
  const kvState = STORE_PREFIX + "state_" + index;
  const kvHist = STORE_PREFIX + "hist_" + index;
  const cellular = onCellular();
  const ctx = {
    kvState,
    kvHist,
    slot: entry.slot,
    cellular
  };

  if (entry.invalidError) {
    ctx.st = { error: entry.invalidError };
    return Promise.resolve(ctx);
  }

  const built = buildCandidates(config, entry);
  if (built.error) {
    ctx.st = { error: built.error };
    return Promise.resolve(ctx);
  }

  return executeCandidates(built.candidates, config.apiIps).then(st => {
    if (st.applied && st.currentIp) {
      const hist = readHistory(kvHist);
      const last = hist.length ? hist[hist.length - 1] : null;
      if (!last || last.ip !== st.currentIp) {
        hist.push({ ip: st.currentIp, src: cellular ? "cell" : "fixed", ts: Date.now() });
        storeWrite(JSON.stringify(hist.slice(-10)), kvHist);
      }
    }
    ctx.st = st;
    return ctx;
  });
}

function describe(index, ctx) {
  const st = ctx.st;
  const via = st.via ? " [" + st.via + "]" : "";
  const pin = ctx.slot !== null && ctx.slot !== undefined ? " 📌" + ctx.slot : "";
  const head = "#" + (index + 1) + via + pin + " ";

  if (st.error) {
    return head + "❌ " + st.error;
  }
  if (st.enabled === false) {
    return head + "⚠️ 防火墙未启用";
  }

  const list = Array.isArray(st.whitelist) ? st.whitelist : [];
  const limit = st.limit || 5;
  if (!st.applied) {
    return head + "❌ 加白未生效 " + list.length + "/" + limit;
  }

  const hist = readHistory(ctx.kvHist);
  if (st.minimal) {
    if (!st.currentIp) {
      return head + "✅ 加白成功";
    }
    const cellTag = ctx.cellular || isCellIpInHistory(hist, st.currentIp) ? " 📶" : "";
    return head + "✅ 加白成功\n    " + st.currentIp + cellTag + " ←";
  }

  const slotOf = st.slotOf || {};
  const ips = list
    .map(ip => {
      const slotTag = slotOf[ip] !== undefined ? " 📌" + slotOf[ip] : "";
      const cellTag = isCellIpInHistory(hist, ip) ? " 📶" : "";
      const curTag = st.currentIp && sameC24(ip, st.currentIp) ? " ←" : "";
      return ip + slotTag + cellTag + curTag;
    })
    .join("\n    ");
  return head + "✅ " + list.length + "/" + limit + (ips ? "\n    " + ips : "");
}

function failConfig(title, detail) {
  notify("po0 防火墙加白", title, detail);
  finish("po0 加白：" + title, detail, false);
}

(function main() {
  try {
    const args = parseRawArgument(typeof $argument !== "undefined" ? $argument : "");
    const rawMode = isUnset(args.mode) ? "auto" : String(args.mode).trim().toLowerCase();
    if (rawMode !== "auto" && rawMode !== "ip" && rawMode !== "domain") {
      failConfig("参数错误", "API_MODE 仅支持 auto / ip / domain");
      return;
    }

    const domainInfo = normalizeDomain(args.domain);
    if (domainInfo.error) {
      failConfig("参数错误", domainInfo.error);
      return;
    }

    const ipInfo = normalizeIps(args.ip);
    if (ipInfo.error) {
      failConfig("参数错误", ipInfo.error);
      return;
    }

    const config = {
      mode: rawMode,
      apiDomain: domainInfo.value,
      apiIps: ipInfo.ips
    };

    const entries = parseTargetEntries(args.tokens, args.serviceId);
    if (entries.length === 0) {
      failConfig("未配置 token", "请在模块参数 TOKENS 中填入 pgnfw_ 开头的 token");
      return;
    }

    Promise.all(entries.map((entry, idx) => ensureWhitelisted(config, entry, idx)))
      .then(results => {
        let okCount = 0;
        let exitIp = "?";
        const lines = [];
        let changed = false;

        for (let i = 0; i < results.length; i += 1) {
          const st = results[i].st;
          if (st.applied) {
            okCount += 1;
          }
          if (st.currentIp) {
            exitIp = st.currentIp;
          }
          lines.push(describe(i, results[i]));

          const slotKey =
            results[i].slot !== null && results[i].slot !== undefined
              ? String(results[i].slot)
              : "-";
          const state =
            (st.currentIp || "?") + "|" + (st.applied ? "1" : "0") + "|" + slotKey;
          if (storeRead(results[i].kvState) !== state) {
            storeWrite(state, results[i].kvState);
            changed = true;
          }
        }

        const allOk = okCount === results.length;
        const title =
          "po0 加白 " +
          okCount +
          "/" +
          results.length +
          " · 出口 " +
          exitIp +
          (onCellular() ? " 📶" : "");
        const content = lines.join("\n");

        if (changed || !allOk) {
          notify("po0 防火墙加白", title, content);
        }
        finish(title, content, allOk);
      })
      .catch(err => {
        const msg = redactSensitive(err && err.message ? err.message : err, config.apiIps);
        notify("po0 防火墙加白", "脚本异常", msg);
        finish("po0 加白：脚本异常", msg, false);
      });
  } catch (err) {
    const msg = redactSensitive(err && err.message ? err.message : err, []);
    notify("po0 防火墙加白", "脚本异常", msg);
    finish("po0 加白：脚本异常", msg, false);
  }
})();
