// 后台代理：content script 在 https 页面里不能直接请求 http://127.0.0.1，统一走这里。

async function toDataUrl(response) {
  const type = response.headers.get("content-type") || "image/png";
  const bytes = new Uint8Array(await response.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return { dataUrl: `data:${type};base64,${btoa(binary)}`, size: bytes.length, type };
}

// 官方下载取图：插件点 Gemini / ChatGPT 自带的「下载完整尺寸」按钮时截住这次下载。
// 1) 地址是 data: → 取消下载，地址交回页面自己读；blob: 地址会被页面立刻作废，直接等落盘；
// 2) https 地址且仍在下载中 → 后台带 cookie 直接抓，成功就取消下载；
// 3) 抓不到或已落盘 → 让 Chrome 下完，把本机路径交给本地服务读取（读完即删）。
let pendingCapture = null;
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

function finishCapture(capture, result) {
  if (!capture || capture.settled) return;
  capture.settled = true;
  clearTimeout(capture.timer);
  clearInterval(capture.pollTimer);
  if (pendingCapture === capture) pendingCapture = null;
  capture.resolve(result);
}

function isEligibleItem(capture, item) {
  if (!item || capture.existingIds.has(item.id)) return false;
  if (item.state === "interrupted") return false;
  if (item.startTime) {
    const started = Date.parse(item.startTime);
    if (!Number.isNaN(started) && started < capture.startedAt - 2000) return false;
  }
  return true;
}

async function claimDownload(capture, item) {
  if (!capture || capture.claimed || capture.settled) return;
  if (!isEligibleItem(capture, item)) return;
  const url = item.finalUrl || item.url || "";
  if (!isAllowedDownload(item, url)) {
    capture.skipped.set(item.id, `${describeUrl(url)} mime=${item.mime || "-"} file=${(item.filename || "").split(/[\\/]/).pop() || "-"}`);
    return;
  }
  capture.claimed = true;
  clearTimeout(capture.timer);
  clearInterval(capture.pollTimer);
  if (pendingCapture === capture) pendingCapture = null;

  const host = describeUrl(url);
  try {
    if (url.startsWith("data:")) {
      dropDownload(item.id);
      return finishCapture(capture, { success: true, url, host });
    }
    if (item.state === "complete" && item.filename) {
      chrome.downloads.erase({ id: item.id }, () => void chrome.runtime.lastError);
      return finishCapture(capture, { success: true, host, via: "file", local_path: item.filename });
    }
    // blob: 地址点完可能立刻作废，页面里再读会 Failed to fetch，直接让 Chrome 下完走本机文件读取
    let fetchError = url.startsWith("blob:") ? "blob 地址直接落盘" : (!url.startsWith("https://") ? "非 https 地址直接落盘" : "");
    if (!fetchError) {
      chrome.downloads.pause(item.id, () => void chrome.runtime.lastError);
      try {
        const response = await fetch(url, { credentials: "include", referrer: capture.referrer || "https://gemini.google.com/" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const type = response.headers.get("content-type") || "";
        if (!type.startsWith("image/")) throw new Error(`不是图片: ${type}`);
        const res = await toDataUrl(response);
        dropDownload(item.id);
        return finishCapture(capture, { success: true, host, via: "fetch", ...res });
      } catch (e) {
        fetchError = String((e && e.message) || e);
        chrome.downloads.resume(item.id, () => void chrome.runtime.lastError);
      }
    }
    const done = await waitDownloadDone(item.id, 90000);
    if (done.ok) {
      chrome.downloads.erase({ id: item.id }, () => void chrome.runtime.lastError);  // 只清下载记录，文件留给本地服务读
      return finishCapture(capture, { success: true, host, via: "file", local_path: done.path, fetchError });
    }
    finishCapture(capture, { success: false, host, error: `后台抓取失败（${fetchError}），落盘也失败（${done.error}）` });
  } catch (e) {
    finishCapture(capture, { success: false, host, error: `下载捕获异常：${String((e && e.message) || e)}` });
  }
}

function scanRecentDownloads(capture, onDone) {
  if (!capture || capture.claimed || capture.settled) {
    if (onDone) onDone();
    return;
  }
  chrome.downloads.search({ limit: 15, orderBy: ["-startTime"] }, (items) => {
    void chrome.runtime.lastError;
    for (const item of items || []) {
      if (capture.claimed || capture.settled) break;
      claimDownload(capture, item);
    }
    if (onDone) onDone();
  });
}

chrome.downloads.onCreated.addListener((item) => {
  if (!pendingCapture || pendingCapture.claimed) return;
  claimDownload(pendingCapture, item);
});

chrome.downloads.onChanged.addListener((delta) => {
  if (!pendingCapture || pendingCapture.claimed) return;
  if (!delta || (!delta.finalUrl && !delta.filename && !delta.mime && !delta.state)) return;
  const capture = pendingCapture;
  if (capture.existingIds.has(delta.id)) return;
  chrome.downloads.search({ id: delta.id }, (items) => {
    void chrome.runtime.lastError;
    if (items && items[0]) claimDownload(capture, items[0]);
  });
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "CAPTURE_DOWNLOAD") {
    if (pendingCapture) {
      finishCapture(pendingCapture, { success: false, error: "被新的捕获请求替换" });
    }
    new Promise((resolve) => {
      const capture = {
        resolve,
        timer: null,
        pollTimer: null,
        startedAt: Date.now(),
        existingIds: new Set(),
        skipped: new Map(),
        claimed: false,
        settled: false,
        referrer: request.referrer || "https://gemini.google.com/",
      };
      pendingCapture = capture;
      chrome.downloads.search({ limit: 50, orderBy: ["-startTime"] }, (items) => {
        void chrome.runtime.lastError;
        for (const it of items || []) {
          const t = it.startTime ? Date.parse(it.startTime) : 0;
          if (!t || t < capture.startedAt - 1500) capture.existingIds.add(it.id);
        }
      });
      // 每秒轮询 downloads.search：既兜底 onCreated/onChanged 漏字段，也防止 MV3 Service Worker 休眠
      capture.pollTimer = setInterval(() => scanRecentDownloads(capture), 1000);
      capture.timer = setTimeout(() => {
        scanRecentDownloads(capture, () => {
          if (capture.claimed || capture.settled) return;
          const skipped = [...capture.skipped.values()].slice(0, 3).join("；");
          finishCapture(capture, {
            success: false,
            error: skipped ? `没有捕获到下载（期间忽略：${skipped}）` : "没有捕获到下载",
          });
        });
      }, request.timeoutMs || 35000);
    }).then(sendResponse);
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
