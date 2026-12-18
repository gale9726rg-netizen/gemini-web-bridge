const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const bgCode = fs.readFileSync(path.join(__dirname, "../extension/background.js"), "utf8");

function createHarness() {
  const onCreatedListeners = [];
  const onChangedListeners = [];
  const onMessageListeners = [];
  const onTabRemovedListeners = [];
  const downloads = new Map();
  const erased = [];

  const chrome = {
    runtime: {
      lastError: null,
      onMessage: {
        addListener(fn) { onMessageListeners.push(fn); },
      },
    },
    tabs: {
      onRemoved: {
        addListener(fn) { onTabRemovedListeners.push(fn); },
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

  const sendMsg = (msg, tabId = 1) =>
    new Promise((resolve) => {
      onMessageListeners[0](msg, { tab: { id: tabId } }, resolve);
    });

  const startCapture = (timeoutMs = 2500, tabId = 1) =>
    sendMsg({ action: "CAPTURE_DOWNLOAD", timeoutMs, referrer: "https://gemini.google.com/" }, tabId);

  return {
    sandbox,
    downloads,
    erased,
    sendMsg,
    startCapture,
    closeTab(tabId) {
      onTabRemovedListeners.forEach((fn) => fn(tabId));
    },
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

  // 5. 多标签页并发申请下载捕获槽：按 FIFO 串行放行，不互相顶掉也不串图
  const h4 = createHarness();
  const s1 = await h4.sendMsg({ action: "ACQUIRE_DOWNLOAD_SLOT", referrer: "https://gemini.google.com/" }, 10);
  assert.equal(s1.success, true);
  let s2Resolved = false;
  const s2Promise = h4.sendMsg({ action: "ACQUIRE_DOWNLOAD_SLOT", referrer: "https://gemini.google.com/" }, 20).then((v) => {
    s2Resolved = true;
    return v;
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(s2Resolved, false, "标签页 1 持有槽位期间，标签页 2 必须排队等待");

  const wait1 = h4.sendMsg({ action: "WAIT_DOWNLOAD_RESULT", token: s1.token, timeoutMs: 3000 }, 10);
  h4.emitCreated({
    id: 401,
    url: "blob:null/tab1-img",
    filename: "D:\\Download\\Gemini_Generated_Image_tab1.jpg",
    mime: "image/jpeg",
    state: "complete",
    startTime: new Date().toISOString(),
  });
  const dl1 = await wait1;
  assert.equal(dl1.success, true);
  assert.equal(dl1.local_path, "D:\\Download\\Gemini_Generated_Image_tab1.jpg");

  // 标签页 1 释放后，标签页 2 自动获得槽位并捕获自己的文件
  const s2 = await s2Promise;
  assert.equal(s2.success, true);
  const wait2 = h4.sendMsg({ action: "WAIT_DOWNLOAD_RESULT", token: s2.token, timeoutMs: 3000 }, 20);
  h4.emitCreated({
    id: 402,
    url: "blob:null/tab2-img",
    filename: "D:\\Download\\Gemini_Generated_Image_tab2.jpg",
    mime: "image/jpeg",
    state: "complete",
    startTime: new Date().toISOString(),
  });
  const dl2 = await wait2;
  assert.equal(dl2.success, true);
  assert.equal(dl2.local_path, "D:\\Download\\Gemini_Generated_Image_tab2.jpg");

  // 6. 持有槽位的标签页意外关闭时自动释放槽位，不阻塞后续标签页
  const h5 = createHarness();
  const s3 = await h5.sendMsg({ action: "ACQUIRE_DOWNLOAD_SLOT", referrer: "https://gemini.google.com/" }, 30);
  assert.equal(s3.success, true);
  const s4Promise = h5.sendMsg({ action: "ACQUIRE_DOWNLOAD_SLOT", referrer: "https://gemini.google.com/" }, 40);
  h5.closeTab(30);
  const s4 = await s4Promise;
  assert.equal(s4.success, true);
  await h5.sendMsg({ action: "RELEASE_DOWNLOAD_SLOT", token: s4.token }, 40);

  console.log("ok 6 download capture scenarios");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
