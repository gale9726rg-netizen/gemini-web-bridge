const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const bgCode = fs.readFileSync(path.join(__dirname, "../extension/background.js"), "utf8");

function createHarness() {
  const onCreatedListeners = [];
  const onChangedListeners = [];
  const onMessageListeners = [];
  const downloads = new Map();
  const erased = [];

  const chrome = {
    runtime: {
      lastError: null,
      onMessage: {
        addListener(fn) { onMessageListeners.push(fn); },
      },
    },
    downloads: {
      onCreated: { addListener(fn) { onCreatedListeners.push(fn); } },
      onChanged: {
        addListener(fn) { onChangedListeners.push(fn); },
        removeListener(fn) {
          const i = onChangedListeners.indexOf(fn);
          if (i >= 0) onChangedListeners.splice(i, 1);
        },
      },
      search(query, cb) {
        let items = [...downloads.values()];
        if (query && query.id !== undefined) items = items.filter((i) => i.id === query.id);
        items.sort((a, b) => Date.parse(b.startTime || 0) - Date.parse(a.startTime || 0));
        if (query && query.limit) items = items.slice(0, query.limit);
        cb(items);
      },
      pause(_id, cb) { if (cb) cb(); },
      resume(_id, cb) { if (cb) cb(); },
      cancel(_id, cb) { if (cb) cb(); },
      removeFile(_id, cb) { if (cb) cb(); },
      erase(q, cb) { erased.push(q.id); if (cb) cb(); },
    },
  };

  const sandbox = {
    chrome,
    URL,
    Date,
    Set,
    Map,
    Promise,
    Uint8Array,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: async () => { throw new Error("mock fetch disabled"); },
  };
  vm.runInNewContext(bgCode, sandbox, { filename: "background.js" });

  const startCapture = (timeoutMs = 2500) =>
    new Promise((resolve) => {
      onMessageListeners[0]({ action: "CAPTURE_DOWNLOAD", timeoutMs, referrer: "https://gemini.google.com/" }, {}, resolve);
    });

  return {
    sandbox,
    downloads,
    erased,
    startCapture,
    emitCreated(item) {
      downloads.set(item.id, item);
      onCreatedListeners.forEach((fn) => fn(item));
    },
    emitChanged(id, patch, delta) {
      const cur = { ...(downloads.get(id) || { id }), ...patch };
      downloads.set(id, cur);
      onChangedListeners.forEach((fn) => fn({ id, ...delta }));
    },
  };
}

async function run() {
  // 1. isAllowedDownload 规则覆盖
  const h0 = createHarness();
  const allowed = h0.sandbox.isAllowedDownload;
  assert.equal(allowed({}, "blob:https://gemini.google.com/abc"), true);
  assert.equal(allowed({}, "blob:https://lh3.googleusercontent.com/abc"), true);
  assert.equal(allowed({}, "blob:null/12345"), true);
  assert.equal(allowed({}, "data:application/octet-stream;base64,AAAA"), true);
  assert.equal(allowed({}, "https://lh3.ggpht.com/image"), true);
  assert.equal(allowed({ filename: "D:\\Download\\Gemini_Generated_Image_1jahf3.jpg", mime: "" }, ""), true);
  assert.equal(allowed({ mime: "image/jpeg" }, "https://cdn.example.net/x"), true);
  assert.equal(allowed({ mime: "application/pdf", filename: "D:\\Download\\doc.pdf" }, "https://example.com/doc.pdf"), false);

  // 2. onCreated 时 URL/filename 为空，随后 onChanged 补齐 filename 并完成下载 -> 应成功捕获
  const h1 = createHarness();
  const cap1 = h1.startCapture(3000);
  const nowIso = new Date().toISOString();
  h1.emitCreated({ id: 101, url: "", finalUrl: "", mime: "", filename: "", state: "in_progress", startTime: nowIso });
  h1.emitChanged(
    101,
    { filename: "D:\\Download\\Gemini_Generated_Image_1jahf3.jpg", mime: "image/jpeg", state: "complete" },
    { filename: { current: "D:\\Download\\Gemini_Generated_Image_1jahf3.jpg" }, state: { current: "complete" } }
  );
  const res1 = await cap1;
  assert.equal(res1.success, true);
  assert.equal(res1.via, "file");
  assert.equal(res1.local_path, "D:\\Download\\Gemini_Generated_Image_1jahf3.jpg");
  assert.ok(h1.erased.includes(101));

  // 3. 即使漏掉 onCreated 事件，也能通过 downloads.search 兜底轮询捕获已完成图片
  const h2 = createHarness();
  const cap2 = h2.startCapture(3000);
  h2.downloads.set(202, {
    id: 202,
    url: "blob:https://gemini.google.com/deadbeef",
    filename: "D:\\Download\\Gemini_Generated_Image_poll.jpg",
    mime: "image/jpeg",
    state: "complete",
    startTime: new Date().toISOString(),
  });
  const res2 = await cap2;
  assert.equal(res2.success, true);
  assert.equal(res2.via, "file");
  assert.equal(res2.local_path, "D:\\Download\\Gemini_Generated_Image_poll.jpg");

  // 4. 非图片无关下载应被忽略并在超时信息里给出明确诊断
  const h3 = createHarness();
  const cap3 = h3.startCapture(300);
  h3.emitCreated({
    id: 303,
    url: "https://example.com/report.pdf",
    filename: "D:\\Download\\report.pdf",
    mime: "application/pdf",
    state: "complete",
    startTime: new Date().toISOString(),
  });
  const res3 = await cap3;
  assert.equal(res3.success, false);
  assert.match(res3.error, /期间忽略：.*example\.com/);

  console.log("ok 4 download capture scenarios");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
