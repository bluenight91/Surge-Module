const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.join(__dirname, "..");

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

test("controller and Payload module names remain aligned", () => {
  const controller = read("scripts/carrier-controller.js");
  const payload = read("cu-cellular-payload.sgmodule");

  assert.match(controller, /payloadModule:\s*"CU Cellular Payload"/);
  assert.match(payload, /^#!name=CU Cellular Payload$/m);
});

test("controller keeps all event and conditional DNS entry points", () => {
  const module = read("5gpn-cellular-controller.sgmodule");
  const scriptLines = module
    .split("\n")
    .filter(line => line.includes("type="));
  const eventLines = scriptLines.filter(line => line.includes("type=event"));
  const dnsLine = scriptLines.find(line => line.includes("type=dns"));

  assert.match(module, /event-name=network-changed/);
  assert.match(module, /event-name=engine-started/);
  assert.match(module, /event-name=profile-reloaded/);
  assert.match(module, /type=dns,[^\n]*carrier-dns\.js/);
  assert.match(module, /^\{\{\{TARGET_DOMAIN\}\}\} = script:运营商条件DNS$/m);
  assert.equal(eventLines.length, 3);
  assert.ok(eventLines.every(line => line.includes("engine=webview")));
  assert.match(dnsLine, /engine=jsc$/);
});

test("PluginHub2Surge keeps the ad-block category and hub rewrites", () => {
  const module = read("pluginhub2surge.sgmodule");

  assert.match(module, /^#!name=PluginHub2Surge$/m);
  assert.match(module, /^#!category=去广告$/m);
  assert.match(module, /^\[Body Rewrite\]$/m);
  assert.match(
    module,
    /^http-response \^https:\/\/hub\\\.kelee\\\.one\/list\\\.json /m
  );
  assert.match(
    module,
    /^http-request \^https:\/\/hub\\\.kelee\\\.one\/list\\\.json header-del if-none-match$/m
  );
  assert.match(module, /^hostname = %APPEND% hub\.kelee\.one$/m);
});

test("Payload keeps cellular DIRECT and encrypted DNS semantics", () => {
  const payload = read("cu-cellular-payload.sgmodule");

  assert.match(
    payload,
    /^AND,\(\(SUBNET,TYPE:CELLULAR\),\(NOT,\(\(RULE-SET,\{\{\{DIRECT_EXCLUDE_URL\}\}\}\)\)\)\),DIRECT$/m
  );
  assert.match(
    payload,
    /^TYPE:CELLULAR encrypted-dns-server=\{\{\{ENCRYPTED_DNS_URL\}\}\}$/m
  );
});

test("po0 firewall module keeps dual-endpoint arguments, entry points, and zero secrets", () => {
  const module = read("po0-firewall-whitelist.sgmodule");
  const script = read("scripts/po0-firewall-whitelist.js");
  const readme = read("README.md");

  assert.match(module, /^#!name=po0 防火墙自动加白$/m);
  assert.match(module, /^#!category=po0$/m);
  assert.match(
    module,
    /^#!arguments=API_MODE:auto,API_DOMAIN:console\.po0\.io,API_IP:none,SERVICE_ID:none,TOKENS:none$/m
  );
  assert.doesNotMatch(module, /^\[Rule\]$/m);
  assert.match(module, /^\[Panel\]$/m);

  const scriptLines = module
    .split("\n")
    .filter(line => line.includes("type="));
  assert.equal(scriptLines.length, 3);
  assert.ok(scriptLines.some(line => line.includes("type=cron")));
  assert.ok(scriptLines.some(line => line.includes("event-name=network-changed")));
  assert.ok(scriptLines.some(line => line.includes("type=generic")));
  assert.ok(
    scriptLines.every(
      line =>
        line.includes(
          "https://raw.githubusercontent.com/bluenight91/Surge-Module/main/scripts/po0-firewall-whitelist.js"
        ) && line.includes("engine=jsc")
    )
  );

  // Security: ensure no hardcoded tokens or IPv4 literals leak into the public repo
  assert.doesNotMatch(module, /pgnfw_[0-9a-f]{16,}/i);
  assert.doesNotMatch(script, /pgnfw_[0-9a-f]{16,}/i);
  assert.doesNotMatch(module, /\b(?:\d{1,3}\.){3}\d{1,3}\b(?<!203\.0\.113\.10)/);
  assert.doesNotMatch(script, /\b(?:\d{1,3}\.){3}\d{1,3}\b/);
  assert.match(script, /policy:\s*"DIRECT"/);
  assert.match(script, /direct,\s*ip-version=v4-only/);

  assert.match(
    readme,
    /https:\/\/raw\.githubusercontent\.com\/bluenight91\/Surge-Module\/refs\/heads\/main\/po0-firewall-whitelist\.sgmodule/
  );
  assert.match(
    readme,
    /surge:\/\/\/install-module\?url=https%3A%2F%2Fraw\.githubusercontent\.com%2Fbluenight91%2FSurge-Module%2Frefs%2Fheads%2Fmain%2Fpo0-firewall-whitelist\.sgmodule/
  );
});

test("default cellular DIRECT exclusion ruleset includes WireGuard backup network", () => {
  const list = read("rules/cu-cellular-direct-exclude.list");
  const entries = list
    .split("\n")
    .map(line => line.trim())
    .filter(line => line && !line.startsWith("#"));

  assert.ok(entries.includes("IP-CIDR,10.77.0.0/16,no-resolve"));
  assert.ok(entries.includes("DOMAIN-SUFFIX,wg"));
  const policies = new Set(["DIRECT", "PROXY", "REJECT", "WG-BACKUP"]);
  assert.ok(
    entries.every(
      line => !policies.has(line.split(",").pop().trim().toUpperCase())
    )
  );
});
