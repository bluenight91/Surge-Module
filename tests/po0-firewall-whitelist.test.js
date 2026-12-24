const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const script = fs.readFileSync(
  path.join(__dirname, "..", "scripts", "po0-firewall-whitelist.js"),
  "utf8"
);

async function runScript({
  argument = "",
  iface = "en0",
  storeInit = {},
  responder = () => ({ status: 200, body: {} }),
  now = 1700000000000
} = {}) {
  const store = new Map(Object.entries(storeInit));
  const requests = [];
  const notifications = [];
  const logs = [];
  let doneValue = null;
  let doneCount = 0;
  let resolveDone;

  const donePromise = new Promise(resolve => {
    resolveDone = resolve;
  });

  const httpClient = {
    post(opts, cb) {
      if (this !== httpClient) {
        throw new TypeError("self type check failed for Objective-C instance method");
      }
      requests.push({ method: "POST", ...opts });
      Promise.resolve()
        .then(() => responder({ method: "POST", ...opts }, requests.length))
        .then(r => {
          if (r && r.error !== undefined) {
            cb(r.error, null, null);
          } else {
            const body =
              typeof r.body === "string" ? r.body : JSON.stringify(r.body);
            cb(null, { status: r.status || 200 }, body);
          }
        });
    },
    get(opts, cb) {
      if (this !== httpClient) {
        throw new TypeError("self type check failed for Objective-C instance method");
      }
      requests.push({ method: "GET", ...opts });
      Promise.resolve()
        .then(() => responder({ method: "GET", ...opts }, requests.length))
        .then(r => {
          if (r && r.error !== undefined) {
            cb(r.error, null, null);
          } else {
            const body =
              typeof r.body === "string" ? r.body : JSON.stringify(r.body);
            cb(null, { status: r.status || 200 }, body);
          }
        });
    }
  };

  const context = {
    $argument: argument,
    $network: iface ? { v4: { primaryInterface: iface } } : {},
    $persistentStore: {
      read(key) {
        return store.has(key) ? store.get(key) : null;
      },
      write(val, key) {
        store.set(key, String(val));
        return true;
      }
    },
    $httpClient: httpClient,
    $notification: {
      post(title, subtitle, body) {
        notifications.push({ title, subtitle, body });
      }
    },
    $done(value) {
      doneCount += 1;
      doneValue = value;
      resolveDone();
    },
    console: {
      log(msg) {
        logs.push(String(msg));
      }
    },
    Date: {
      now: () => now
    },
    setTimeout(fn) {
      Promise.resolve().then(fn);
      return 0;
    }
  };

  vm.runInNewContext(script, context, {
    filename: "po0-firewall-whitelist.js"
  });

  await donePromise;

  return {
    doneCount,
    done: doneValue,
    logs,
    notifications,
    requests,
    store
  };
}

test("auto mode prefers pure IP POST with DIRECT policy and panel tag", async () => {
  const res = await runScript({
    argument:
      "mode=auto&domain=console.po0.io&ip=203.0.113.10&serviceId=1001&tokens=pgnfw_example_token_1",
    responder: () => ({
      status: 200,
      body: {
        enabled: true,
        whitelist: [{ ip: "198.51.100.0/24", slot: null }],
        limit: 5,
        currentIp: "198.51.100.25"
      }
    })
  });

  assert.equal(res.doneCount, 1);
  assert.equal(res.requests.length, 1);
  assert.equal(res.requests[0].method, "POST");
  assert.equal(
    res.requests[0].url,
    "https://203.0.113.10/api/firewall/pgnfw_example_token_1/add"
  );
  assert.equal(res.requests[0].policy, "DIRECT");
  assert.equal(
    res.requests[0]["policy-descriptor"],
    "po0-direct-v4 = direct, ip-version=v4-only"
  );
  assert.equal(res.requests[0]["auto-cookie"], false);
  assert.equal(res.requests[0]["auto-redirect"], false);
  assert.equal(res.done.icon, "checkmark.shield");
  assert.match(res.done.content, /^#1 \[纯IP\] ✅ 1\/5/m);
  assert.match(res.done.content, /198\.51\.100\.0\/24 ←/);
  assert.equal(res.notifications.length, 1);
});

for (const failureCase of [
  { name: "network error", reply: { error: "connection timed out" } },
  { name: "HTTP 502", reply: { status: 502, body: "Bad Gateway" } },
  { name: "HTTP 302 redirect", reply: { status: 302, body: "" } },
  {
    name: "HTTP 400 serviceId required",
    reply: { status: 400, body: { code: 400, message: "serviceId is required" } }
  }
]) {
  test(`auto mode falls back to domain GET when pure IP fails with ${failureCase.name}`, async () => {
    const res = await runScript({
      argument:
        "mode=auto&domain=console.po0.io&ip=203.0.113.10&serviceId=1001&tokens=pgnfw_example_token_1",
      responder: req => {
        if (req.url.startsWith("https://203.0.113.10/")) {
          return failureCase.reply;
        }
        return {
          status: 200,
          body: {
            enabled: true,
            whitelist: [{ ip: "198.51.100.0/24", slot: null }],
            limit: 5,
            currentIp: "198.51.100.30"
          }
        };
      }
    });

    assert.equal(res.requests.length, 2);
    assert.equal(res.requests[0].method, "POST");
    assert.equal(res.requests[1].method, "GET");
    assert.equal(
      res.requests[1].url,
      "https://console.po0.io/modules/servers/penguin/api/firewall.php?action=add&serviceId=1001&token=pgnfw_example_token_1"
    );
    assert.equal(res.requests[1].policy, "DIRECT");
    assert.equal(
      res.requests[1]["policy-descriptor"],
      "po0-direct-v4 = direct, ip-version=v4-only"
    );
    assert.equal(res.done.icon, "checkmark.shield");
    assert.match(res.done.content, /^#1 \[域名\] ✅ 1\/5/m);
  });
}

test("auto mode with API_IP=none goes directly to domain GET", async () => {
  const res = await runScript({
    argument:
      "mode=auto&domain=console.po0.io&ip=none&serviceId=1001&tokens=pgnfw_example_token_1",
    responder: () => ({
      status: 200,
      body: {
        enabled: true,
        whitelist: [{ ip: "198.51.100.0/24", slot: null }],
        limit: 5,
        currentIp: "198.51.100.40"
      }
    })
  });

  assert.equal(res.requests.length, 1);
  assert.equal(res.requests[0].method, "GET");
  assert.match(res.requests[0].url, /^https:\/\/console\.po0\.io\/modules\/servers\/penguin\/api\/firewall\.php\?/);
  assert.match(res.done.content, /^#1 \[域名\] ✅ 1\/5/m);
});

test("auto mode with SERVICE_ID=none goes directly to pure IP POST", async () => {
  const res = await runScript({
    argument:
      "mode=auto&domain=console.po0.io&ip=203.0.113.10&serviceId=none&tokens=pgnfw_example_token_1",
    responder: () => ({
      status: 200,
      body: {
        enabled: true,
        whitelist: [{ ip: "198.51.100.0/24", slot: null }],
        limit: 5,
        currentIp: "198.51.100.41"
      }
    })
  });

  assert.equal(res.requests.length, 1);
  assert.equal(res.requests[0].method, "POST");
  assert.match(res.done.content, /^#1 \[纯IP\] ✅ 1\/5/m);
});

test("domain mode uses domain GET only and errors when SERVICE_ID is missing", async () => {
  const missing = await runScript({
    argument:
      "mode=domain&domain=console.po0.io&ip=203.0.113.10&serviceId=none&tokens=pgnfw_example_token_1"
  });

  assert.equal(missing.requests.length, 0);
  assert.equal(missing.done.icon, "exclamationmark.shield");
  assert.match(missing.done.content, /缺少 SERVICE_ID/);

  const ok = await runScript({
    argument:
      "mode=domain&domain=console.po0.io&ip=203.0.113.10&serviceId=1001&tokens=pgnfw_example_token_1",
    responder: () => ({
      status: 200,
      body: {
        enabled: true,
        whitelist: [{ ip: "198.51.100.0/24", slot: null }],
        limit: 5,
        currentIp: "198.51.100.42"
      }
    })
  });

  assert.equal(ok.requests.length, 1);
  assert.equal(ok.requests[0].method, "GET");
  assert.match(ok.done.content, /^#1 \[域名\] ✅ 1\/5/m);
});

test("domain mode falls back to POST JSON when server responds HTTP 405", async () => {
  const res = await runScript({
    argument:
      "mode=domain&domain=console.po0.io&ip=none&serviceId=1001&tokens=pgnfw_example_token_1@0",
    responder: req => {
      if (req.method === "GET") {
        return { status: 405, body: { code: 405, message: "Method not allowed" } };
      }
      return {
        status: 200,
        body: {
          enabled: true,
          whitelist: [{ ip: "198.51.100.0/24", slot: 0 }],
          limit: 5,
          currentIp: "198.51.100.43"
        }
      };
    }
  });

  assert.equal(res.requests.length, 2);
  assert.equal(res.requests[0].method, "GET");
  assert.equal(res.requests[1].method, "POST");
  assert.deepEqual(JSON.parse(res.requests[1].body), {
    action: "add",
    serviceId: 1001,
    token: "pgnfw_example_token_1",
    slot: 0
  });
  assert.equal(
    res.requests[1]["policy-descriptor"],
    "po0-direct-v4 = direct, ip-version=v4-only"
  );
  assert.equal(res.done.icon, "checkmark.shield");
});

test("explicit IPv6 API_IP literal keeps DIRECT without forcing v4-only descriptor", async () => {
  const res = await runScript({
    argument:
      "mode=ip&domain=none&ip=2001:db8::10&serviceId=none&tokens=pgnfw_example_token_1",
    responder: () => ({
      status: 200,
      body: {
        code: 200,
        currentIp: "2001:db8::99"
      }
    })
  });

  assert.equal(res.requests.length, 1);
  assert.equal(
    res.requests[0].url,
    "https://[2001:db8::10]/api/firewall/pgnfw_example_token_1/add"
  );
  assert.equal(res.requests[0].policy, "DIRECT");
  assert.equal(res.requests[0]["policy-descriptor"], undefined);
  assert.equal(res.done.icon, "checkmark.shield");
});

test("ip mode supports multiple backup IPs and errors when API_IP is missing", async () => {
  const missing = await runScript({
    argument:
      "mode=ip&domain=console.po0.io&ip=none&serviceId=1001&tokens=pgnfw_example_token_1"
  });
  assert.equal(missing.requests.length, 0);
  assert.equal(missing.done.icon, "exclamationmark.shield");
  assert.match(missing.done.content, /必须配置有效的 API_IP/);

  const multi = await runScript({
    argument:
      "mode=ip&domain=console.po0.io&ip=203.0.113.10,203.0.113.11&serviceId=1001&tokens=pgnfw_example_token_1",
    responder: req => {
      if (req.url.includes("203.0.113.10")) {
        return { error: "connect ECONNREFUSED" };
      }
      return {
        status: 200,
        body: {
          enabled: true,
          whitelist: [{ ip: "198.51.100.0/24", slot: null }],
          limit: 5,
          currentIp: "198.51.100.44"
        }
      };
    }
  });

  assert.equal(multi.requests.length, 2);
  assert.match(multi.requests[0].url, /^https:\/\/203\.0\.113\.10\//);
  assert.match(multi.requests[1].url, /^https:\/\/203\.0\.113\.11\//);
  assert.equal(multi.done.icon, "checkmark.shield");
  assert.match(multi.done.content, /^#1 \[纯IP#2\] ✅ 1\/5/m);
});

test("multi-machine mapping works for parallel SERVICE_ID and inline serviceId:token@slot", async () => {
  const parallel = await runScript({
    argument:
      "mode=auto&domain=console.po0.io&ip=203.0.113.10&serviceId=1001,1002&tokens=pgnfw_aaa@0,pgnfw_bbb",
    responder: req => {
      if (req.url.includes("pgnfw_aaa")) {
        return { error: "timeout" };
      }
      return {
        status: 200,
        body: {
          enabled: true,
          whitelist: [{ ip: "198.51.100.0/24", slot: null }],
          limit: 5,
          currentIp: "198.51.100.50"
        }
      };
    }
  });

  const domainReqA = parallel.requests.find(
    r => r.method === "GET" && r.url.includes("pgnfw_aaa")
  );
  const ipReqA = parallel.requests.find(
    r => r.method === "POST" && r.url.includes("pgnfw_aaa")
  );
  assert.match(ipReqA.url, /\?slot=0$/);
  assert.match(domainReqA.url, /serviceId=1001&token=pgnfw_aaa&slot=0/);

  const inline = await runScript({
    argument:
      "mode=domain&domain=console.po0.io&ip=none&serviceId=none&tokens=1001:pgnfw_aaa@0,1002:pgnfw_bbb",
    responder: () => ({
      status: 200,
      body: {
        enabled: true,
        whitelist: [{ ip: "198.51.100.0/24", slot: null }],
        limit: 5,
        currentIp: "198.51.100.51"
      }
    })
  });

  assert.equal(inline.requests.length, 2);
  assert.match(inline.requests[0].url, /serviceId=1001&token=pgnfw_aaa&slot=0/);
  assert.match(inline.requests[1].url, /serviceId=1002&token=pgnfw_bbb$/);
});

test("403 slot conflict and 401 unauthorized stop immediately without failover or retry", async () => {
  const conflict = await runScript({
    argument:
      "mode=auto&domain=console.po0.io&ip=203.0.113.10&serviceId=1001&tokens=pgnfw_aaa@0",
    responder: () => ({
      status: 403,
      body: { code: 403, message: "slot conflict", currentIp: "198.51.100.1" }
    })
  });
  assert.equal(conflict.requests.length, 1);
  assert.equal(conflict.done.icon, "exclamationmark.shield");
  assert.match(conflict.done.content, /槽位冲突/);

  const unauth = await runScript({
    argument:
      "mode=auto&domain=console.po0.io&ip=203.0.113.10&serviceId=1001&tokens=pgnfw_aaa",
    responder: () => ({
      status: 401,
      body: { code: 401, message: "Unauthorized" }
    })
  });
  assert.equal(unauth.requests.length, 1);
  assert.equal(unauth.done.icon, "exclamationmark.shield");
  assert.match(unauth.done.content, /HTTP 401/);
});

test("C-block matching, cellular icon history, and quiet unchanged notifications", async () => {
  const first = await runScript({
    argument:
      "mode=domain&domain=console.po0.io&ip=none&serviceId=1001&tokens=pgnfw_cell_tok",
    iface: "pdp_ip0",
    now: 1700000000000,
    responder: () => ({
      status: 200,
      body: {
        enabled: true,
        whitelist: [{ ip: "198.51.100.0/24", slot: null }],
        limit: 5,
        currentIp: "198.51.100.77"
      }
    })
  });

  assert.equal(first.notifications.length, 1);
  assert.match(first.done.title, /📶$/);
  assert.match(first.done.content, /198\.51\.100\.0\/24 📶 ←/);

  const second = await runScript({
    argument:
      "mode=domain&domain=console.po0.io&ip=none&serviceId=1001&tokens=pgnfw_cell_tok",
    iface: "en0",
    now: 1700000060000,
    storeInit: Object.fromEntries(first.store.entries()),
    responder: () => ({
      status: 200,
      body: {
        enabled: true,
        whitelist: [{ ip: "198.51.100.0/24", slot: null }],
        limit: 5,
        currentIp: "198.51.100.77"
      }
    })
  });

  assert.equal(second.done.icon, "checkmark.shield");
  assert.equal(second.notifications.length, 0);
  assert.match(second.done.content, /198\.51\.100\.0\/24 📶 ←/);
});

test("supports minimal 2xx JSON response and wrapped data payload", async () => {
  const minimal = await runScript({
    argument:
      "mode=domain&domain=console.po0.io&ip=none&serviceId=1001&tokens=pgnfw_min",
    responder: () => ({
      status: 200,
      body: { code: 200, message: "ok", currentIp: "198.51.100.1" }
    })
  });

  assert.equal(minimal.done.icon, "checkmark.shield");
  assert.match(minimal.done.content, /✅ 加白成功/);
  assert.match(minimal.done.content, /198\.51\.100\.1 ←/);

  const wrapped = await runScript({
    argument:
      "mode=domain&domain=console.po0.io&ip=none&serviceId=1001&tokens=pgnfw_wrap",
    responder: () => ({
      status: 200,
      body: {
        code: 200,
        data: {
          enabled: true,
          whitelist: [{ ip: "198.51.100.0/24", slot: 1 }],
          limit: 5,
          currentIp: "198.51.100.99"
        }
      }
    })
  });

  assert.equal(wrapped.done.icon, "checkmark.shield");
  assert.match(wrapped.done.content, /198\.51\.100\.0\/24 📌1 ←/);
});

test("redacts sensitive tokens, serviceIds, and API IPs from errors and notifications", async () => {
  const res = await runScript({
    argument:
      "mode=ip&domain=none&ip=203.0.113.10&serviceId=9876&tokens=pgnfw_secret_abc123",
    responder: () => ({
      error:
        "request failed to https://203.0.113.10/api/firewall/pgnfw_secret_abc123/add?serviceId=9876&token=pgnfw_secret_abc123"
    })
  });

  assert.equal(res.done.icon, "exclamationmark.shield");
  assert.doesNotMatch(res.done.content, /pgnfw_secret_abc123/);
  assert.doesNotMatch(res.done.content, /203\.0\.113\.10/);
  assert.doesNotMatch(res.done.content, /9876/);
  assert.match(res.done.content, /\[API_IP\]/);
  assert.match(res.done.content, /pgnfw_\*\*\*/);
  assert.equal(res.notifications.length, 1);
  assert.doesNotMatch(res.notifications[0].body, /pgnfw_secret_abc123/);
  assert.doesNotMatch(res.notifications[0].body, /203\.0\.113\.10/);
});

test("rejects invalid mode, invalid API_IP, invalid slot, and empty/unsubstituted tokens", async () => {
  const badMode = await runScript({
    argument: "mode=ftp&domain=console.po0.io&ip=none&serviceId=none&tokens=pgnfw_aaa"
  });
  assert.equal(badMode.requests.length, 0);
  assert.match(badMode.done.content, /API_MODE 仅支持/);

  const badIp = await runScript({
    argument: "mode=ip&domain=none&ip=999.999.1.1&serviceId=none&tokens=pgnfw_aaa"
  });
  assert.equal(badIp.requests.length, 0);
  assert.match(badIp.done.content, /无效 IP/);

  const badSlot = await runScript({
    argument: "mode=ip&domain=none&ip=203.0.113.10&serviceId=none&tokens=pgnfw_aaa@abc"
  });
  assert.equal(badSlot.requests.length, 0);
  assert.match(badSlot.done.content, /槽位号 '@abc' 无效/);

  const emptyTok = await runScript({
    argument: "mode=auto&domain=console.po0.io&ip=none&serviceId=none&tokens={{{TOKENS}}}"
  });
  assert.equal(emptyTok.requests.length, 0);
  assert.match(emptyTok.done.title, /未配置 token/);
});
