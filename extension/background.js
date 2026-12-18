// 后台代理：content script 在 https 页面里不能直接请求 http://127.0.0.1，统一走这里。

async function toDataUrl(response) {
  const type = response.headers.get("content-type") || "image/png";
  const bytes = new Uint8Array(await response.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return { dataUrl: `data:${type};base64,${btoa(binary)}`, size: bytes.length, type };
}

// 官方下载取图：插件点 Gemini / ChatGPT 自带的「下载完整尺寸」按钮时截住这次下载。
// 多标签页并发时通过 FIFO 下载槽队列（activeSlot + slotQueue）串行化“点击下载→截获落盘”窗口，
// 避免同浏览器 Profile 下多个窗口同时点下载互相顶掉或把 blob:null 下载文件串台。
let activeSlot = null;
const slotQueue = [];
const completedSlots = new Map();

const ALLOWED_HOSTS = /(^|\.)(gemini\.google\.com|googleusercontent\.com|google\.com|gstatic\.com|ggpht\.com|googleapis\.com|chatgpt\.com|oaiusercontent\.com|oaistatic\.com|openai\.com|blob\.core\.windows\.net)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|jfif)$/i;
const NON_IMAGE_EXT_RE = /\.(pdf|zip|rar|7z|exe|msi|dmg|csv|json|txt|html?|docx?|xlsx?|pptx?|mp4|mp3)$/i;

const describeUrl = (u) => {
  const s = String(u || "");
  if (!s) return "(空)";
  try {
    const inner = s.startsWith("blob:") ? s.slice(5) : s;
    const x = new URL(inner);
    if (s.startsWith("blob:")) return `blob:${x.host || x.protocol}`;
    return x.protocol === "https:" || x.protocol === "http:" ? x.host : x.protocol;
  } catch (_) {
    return s.slice(0, 32);
  }
};

function isAllowedDownload(item, url) {
  const u = String(url || "");
  if (
    u.startsWith("data:image/") ||
    u.startsWith("data:application/octet-stream") ||
    u.startsWith("blob:null/")
  ) return true;
  const inner = u.startsWith("blob:") ? u.slice(5) : u;
  try {
    const h = new URL(inner).hostname;
    if (h && ALLOWED_HOSTS.test(h)) return true;
  } catch (_) {}
  if (typeof item.referrer === "string" && item.referrer) {
    try {
      const rh = new URL(item.referrer).hostname;
      if (rh && ALLOWED_HOSTS.test(rh)) return true;
    } catch (_) {}
  }
  const mime = String(item.mime || "").toLowerCase();
  const fname = String(item.filename || "");
  if (mime.startsWith("image/")) return true;
  if (IMAGE_EXT_RE.test(fname) || /Gemini_Generated_Image/i.test(fname)) return true;
  // 处于主动捕获窗口内，blob: 且未明确标记为非图片文件时也放行
  if (u.startsWith("blob:") && (!mime || mime === "application/octet-stream") && (!fname || !NON_IMAGE_EXT_RE.test(fname))) {
    return true;
  }
  return false;
}

function dropDownload(id) {
  chrome.downloads.cancel(id, () => {
    void chrome.runtime.lastError;
    chrome.downloads.removeFile(id, () => {
      void chrome.runtime.lastError;
      chrome.downloads.erase({ id }, () => void chrome.runtime.lastError);
    });
  });
}

function waitDownloadDone(id, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      clearTimeout(timer);
      clearInterval(keepAlive);
      resolve(v);
    };
    const checkItem = (it) => {
      if (!it) return;
      if (it.state === "complete") {
        finish(it.filename ? { ok: true, path: it.filename, mime: it.mime } : { ok: false, error: "下载完成但查不到文件路径" });
      } else if (it.state === "interrupted") {
        finish({ ok: false, error: `下载中断：${it.error || ""}` });
      }
    };
    const onChanged = (d) => {
      if (d.id !== id || !d.state) return;
      if (d.state.current === "complete") {
        chrome.downloads.search({ id }, (items) => checkItem(items && items[0]));
      } else if (d.state.current === "interrupted") {
        finish({ ok: false, error: `下载中断：${(d.error && d.error.current) || ""}` });
      }
    };
    const timer = setTimeout(() => finish({ ok: false, error: "下载超时" }), timeoutMs);
    // 定期查询下载进度：既防错过事件，也保持 MV3 Service Worker 在慢速下载期间不被休眠回收
    const keepAlive = setInterval(() => {
      chrome.downloads.search({ id }, (items) => {
        void chrome.runtime.lastError;
        checkItem(items && items[0]);
      });
    }, 1500);
    chrome.downloads.onChanged.addListener(onChanged);
    chrome.downloads.search({ id }, (items) => {
      void chrome.runtime.lastError;
      checkItem(items && items[0]);
    });
  });
}

function finishSlot(slot, result) {
  if (!slot || slot.settled) return;
  slot.settled = true;
  clearTimeout(slot.timer);
  clearTimeout(slot.acquireTimer);
  clearInterval(slot.pollTimer);
  if (activeSlot === slot) activeSlot = null;
  if (slot.resultWaiter) {
    const cb = slot.resultWaiter;
    slot.resultWaiter = null;
    cb(result);
  } else if (result && result.success) {
    // 极快下载可能在 WAIT_DOWNLOAD_RESULT 到达前就已完成，暂存 15 秒供立即取回
    const expire = setTimeout(() => completedSlots.delete(slot.token), 15000);
    completedSlots.set(slot.token, { result, expire });
  }
  grantNextSlot();
}

function isEligibleItem(slot, item) {
  if (!item || slot.existingIds.has(item.id)) return false;
  if (item.state === "interrupted") return false;
  if (item.startTime) {
    const started = Date.parse(item.startTime);
    if (!Number.isNaN(started) && started < slot.startedAt - 2000) return false;
  }
  return true;
}

async function claimDownload(slot, item) {
  if (!slot || slot.claimed || slot.settled) return;
  if (!isEligibleItem(slot, item)) return;
  const url = item.finalUrl || item.url || "";
  if (!isAllowedDownload(item, url)) {
    slot.skipped.set(item.id, `${describeUrl(url)} mime=${item.mime || "-"} file=${(item.filename || "").split(/[\\/]/).pop() || "-"}`);
    return;
  }
  slot.claimed = true;
  clearTimeout(slot.timer);
  clearTimeout(slot.acquireTimer);
  clearInterval(slot.pollTimer);

  const host = describeUrl(url);
  try {
    if (url.startsWith("data:")) {
      dropDownload(item.id);
      return finishSlot(slot, { success: true, url, host });
    }
    if (item.state === "complete" && item.filename) {
      chrome.downloads.erase({ id: item.id }, () => void chrome.runtime.lastError);
      return finishSlot(slot, { success: true, host, via: "file", local_path: item.filename });
    }
    // blob: 地址点完可能立刻作废，页面里再读会 Failed to fetch，直接让 Chrome 下完走本机文件读取
    let fetchError = url.startsWith("blob:") ? "blob 地址直接落盘" : (!url.startsWith("https://") ? "非 https 地址直接落盘" : "");
    if (!fetchError) {
      chrome.downloads.pause(item.id, () => void chrome.runtime.lastError);
      try {
        const response = await fetch(url, { credentials: "include", referrer: slot.referrer || "https://gemini.google.com/" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const type = response.headers.get("content-type") || "";
        if (!type.startsWith("image/")) throw new Error(`不是图片: ${type}`);
        const res = await toDataUrl(response);
        dropDownload(item.id);
        return finishSlot(slot, { success: true, host, via: "fetch", ...res });
      } catch (e) {
        fetchError = String((e && e.message) || e);
        chrome.downloads.resume(item.id, () => void chrome.runtime.lastError);
      }
    }
    const done = await waitDownloadDone(item.id, 90000);
    if (done.ok) {
      chrome.downloads.erase({ id: item.id }, () => void chrome.runtime.lastError);  // 只清下载记录，文件留给本地服务读
      return finishSlot(slot, { success: true, host, via: "file", local_path: done.path, fetchError });
    }
    finishSlot(slot, { success: false, host, error: `后台抓取失败（${fetchError}），落盘也失败（${done.error}）` });
  } catch (e) {
    finishSlot(slot, { success: false, host, error: `下载捕获异常：${String((e && e.message) || e)}` });
  }
}

function scanRecentDownloads(slot, onDone) {
  if (!slot || slot.claimed || slot.settled) {
    if (onDone) onDone();
    return;
  }
  chrome.downloads.search({ limit: 15, orderBy: ["-startTime"] }, (items) => {
    void chrome.runtime.lastError;
    for (const item of items || []) {
      if (slot.claimed || slot.settled) break;
      claimDownload(slot, item);
    }
    if (onDone) onDone();
  });
}

function grantNextSlot() {
  while (!activeSlot && slotQueue.length > 0) {
    const waiter = slotQueue.shift();
    if (!waiter || waiter.cancelled) continue;
    const token = `dl_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    const slot = {
      token,
      tabId: waiter.tabId,
      referrer: waiter.referrer || "https://gemini.google.com/",
      startedAt: Date.now(),
      existingIds: new Set(),
      skipped: new Map(),
      claimed: false,
      settled: false,
      resultWaiter: null,
      timer: null,
      acquireTimer: null,
      pollTimer: null,
    };
    activeSlot = slot;
    chrome.downloads.search({ limit: 50, orderBy: ["-startTime"] }, (items) => {
      void chrome.runtime.lastError;
      for (const it of items || []) {
        const t = it.startTime ? Date.parse(it.startTime) : 0;
        if (!t || t < slot.startedAt - 1500) slot.existingIds.add(it.id);
      }
    });
    // 每秒轮询 downloads.search：既兜底 onCreated/onChanged 漏字段，也防止 MV3 Service Worker 休眠
    slot.pollTimer = setInterval(() => scanRecentDownloads(slot), 1000);
    // 防止内容脚本拿到槽位后异常退出导致队列永久阻塞
    slot.acquireTimer = setTimeout(() => {
      finishSlot(slot, { success: false, error: "下载捕获槽超时未确认" });
    }, 15000);
    waiter.resolve({ success: true, token });
    break;
  }
}

function acquireSlot(tabId, referrer) {
  return new Promise((resolve) => {
    slotQueue.push({ tabId: tabId ?? null, referrer: referrer || "https://gemini.google.com/", resolve, cancelled: false });
    grantNextSlot();
  });
}

function waitSlotResult(token, timeoutMs, sendResponse) {
  if (completedSlots.has(token)) {
    const entry = completedSlots.get(token);
    clearTimeout(entry.expire);
    completedSlots.delete(token);
    return sendResponse(entry.result);
  }
  const slot = activeSlot && activeSlot.token === token ? activeSlot : null;
  if (!slot) return sendResponse({ success: false, error: "下载捕获槽已失效" });
  clearTimeout(slot.acquireTimer);
  slot.resultWaiter = sendResponse;
  slot.timer = setTimeout(() => {
    scanRecentDownloads(slot, () => {
      if (slot.claimed || slot.settled) return;
      const skipped = [...slot.skipped.values()].slice(0, 3).join("；");
      finishSlot(slot, {
        success: false,
        error: skipped ? `没有捕获到下载（期间忽略：${skipped}）` : "没有捕获到下载",
      });
    });
  }, timeoutMs || 40000);
}

function releaseSlot(token, tabId) {
  if (token && completedSlots.has(token)) {
    clearTimeout(completedSlots.get(token).expire);
    completedSlots.delete(token);
  }
  if (token) {
    if (activeSlot && activeSlot.token === token) {
      finishSlot(activeSlot, { success: false, error: "已取消下载捕获" });
    }
    return;
  }
  if (tabId !== null && tabId !== undefined) {
    for (const w of slotQueue) {
      if (w.tabId === tabId && !w.cancelled) {
        w.cancelled = true;
        w.resolve({ success: false, error: "标签页已关闭" });
      }
    }
    if (activeSlot && activeSlot.tabId === tabId) {
      finishSlot(activeSlot, { success: false, error: "标签页已关闭" });
    }
  }
}

chrome.downloads.onCreated.addListener((item) => {
  if (!activeSlot || activeSlot.claimed) return;
  claimDownload(activeSlot, item);
});

chrome.downloads.onChanged.addListener((delta) => {
  if (!activeSlot || activeSlot.claimed) return;
  if (!delta || (!delta.finalUrl && !delta.filename && !delta.mime && !delta.state)) return;
  const slot = activeSlot;
  if (slot.existingIds.has(delta.id)) return;
  chrome.downloads.search({ id: delta.id }, (items) => {
    void chrome.runtime.lastError;
    if (items && items[0]) claimDownload(slot, items[0]);
  });
});

if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => releaseSlot(null, tabId));
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  const tabId = sender && sender.tab ? sender.tab.id : null;

  if (request.action === "ACQUIRE_DOWNLOAD_SLOT") {
    acquireSlot(tabId, request.referrer).then(sendResponse);
    return true;
  }

  if (request.action === "WAIT_DOWNLOAD_RESULT") {
    waitSlotResult(request.token, request.timeoutMs || 40000, sendResponse);
    return true;
  }

  if (request.action === "RELEASE_DOWNLOAD_SLOT") {
    releaseSlot(request.token || null, tabId);
    sendResponse({ success: true });
    return false;
  }

  if (request.action === "CAPTURE_DOWNLOAD") {
    // 兼容单步捕获消息：内部同样走 FIFO 队列，多标签页并发不再互相顶掉
    acquireSlot(tabId, request.referrer).then((acquired) => {
      if (!acquired || !acquired.success) return sendResponse(acquired || { success: false, error: "获取下载槽失败" });
      waitSlotResult(acquired.token, request.timeoutMs || 35000, sendResponse);
    });
    return true;
  }

  if (request.action === "BRIDGE_FETCH") {
    fetch(request.url, request.options || {})
      .then(async (response) => {
        const text = await response.text();
        let data = text;
        try { data = JSON.parse(text); } catch (_) {}
        sendResponse({ success: true, ok: response.ok, status: response.status, data });
      })
      .catch((error) => sendResponse({ success: false, error: String(error && error.message || error) }));
    return true;
  }

  if (request.action === "FETCH_IMAGE") {
    // 带上登录 cookie 抓原图
    fetch(request.url, { credentials: "include", referrer: request.referrer || "https://gemini.google.com/" })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const type = response.headers.get("content-type") || "";
        if (!type.startsWith("image/")) throw new Error(`不是图片: ${type}`);
        sendResponse({ success: true, ...(await toDataUrl(response)) });
      })
      .catch((error) => sendResponse({ success: false, error: String(error && error.message || error) }));
    return true;
  }
});
