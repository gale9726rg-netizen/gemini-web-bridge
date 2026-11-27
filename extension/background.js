// 后台代理：content script 在 https 页面里不能直接请求 http://127.0.0.1，统一走这里。

async function toDataUrl(response) {
  const type = response.headers.get("content-type") || "image/png";
  const bytes = new Uint8Array(await response.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return { dataUrl: `data:${type};base64,${btoa(binary)}`, size: bytes.length, type };
}

// 官方下载取图：插件点 Gemini 自带的「下载完整尺寸」按钮时截住这次下载。
// 1) 地址是 data: → 取消下载，地址交回页面自己读；blob: 地址会被 Gemini 立刻作废，走 3)；
// 2) https 地址 → 后台带 cookie 直接抓，成功就取消下载；
// 3) 抓不到（跨域/跳转等）→ 让 Chrome 把文件下完，把本机路径交给本地服务读取（读完即删）。
let pendingCapture = null;
const describeUrl = (u) => { try { const x = new URL(u); return x.protocol === "https:" ? x.host : x.protocol; } catch (_) { return String(u).slice(0, 30); } };

function isAllowedDownload(item, url) {
  if (
    url.startsWith("data:image/") ||
    url.startsWith("blob:https://gemini.google.com/") ||
    url.startsWith("blob:https://chatgpt.com/")
  ) return true;
  try {
    const h = new URL(url).hostname;
    if (/(^|\.)(gemini\.google\.com|googleusercontent\.com|google\.com|gstatic\.com|chatgpt\.com|oaiusercontent\.com|oaistatic\.com)$/i.test(h)) return true;
  } catch (_) {}
  return typeof item.referrer === "string" && (
    item.referrer.startsWith("https://gemini.google.com/") ||
    item.referrer.startsWith("https://chatgpt.com/")
  );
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
    const finish = (v) => { chrome.downloads.onChanged.removeListener(onChanged); clearTimeout(timer); resolve(v); };
    const onChanged = (d) => {
      if (d.id !== id || !d.state) return;
      if (d.state.current === "complete") {
        chrome.downloads.search({ id }, (items) => finish(items && items[0] ? { ok: true, path: items[0].filename, mime: items[0].mime } : { ok: false, error: "下载完成但查不到文件" }));
      } else if (d.state.current === "interrupted") finish({ ok: false, error: `下载中断：${(d.error && d.error.current) || ""}` });
    };
    const timer = setTimeout(() => finish({ ok: false, error: "下载超时" }), timeoutMs);
    chrome.downloads.onChanged.addListener(onChanged);
    chrome.downloads.search({ id }, (items) => { // 可能已经下完或中断
      const it = items && items[0];
      if (it && it.state === "complete") finish({ ok: true, path: it.filename, mime: it.mime });
      else if (it && it.state === "interrupted") finish({ ok: false, error: `下载中断：${it.error || ""}` });
    });
  });
}

chrome.downloads.onCreated.addListener(async (item) => {
  if (!pendingCapture) return;
  const url = item.finalUrl || item.url || "";
  if (!isAllowedDownload(item, url)) return;
  const { resolve, timer, referrer } = pendingCapture;
  pendingCapture = null;
  clearTimeout(timer);
  const host = describeUrl(url);
  try {
    if (url.startsWith("data:")) {
      dropDownload(item.id);
      return resolve({ success: true, url, host });
    }
    // blob: 地址点完可能立刻作废，页面里再读会 Failed to fetch，所以直接让 Chrome 下完
    let fetchError = url.startsWith("blob:") ? "blob 地址只能落盘" : "";
    if (!fetchError) {
      chrome.downloads.pause(item.id, () => void chrome.runtime.lastError);
      try {
        const response = await fetch(url, { credentials: "include", referrer: referrer || "https://gemini.google.com/" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const type = response.headers.get("content-type") || "";
        if (!type.startsWith("image/")) throw new Error(`不是图片: ${type}`);
        const res = await toDataUrl(response);
        dropDownload(item.id);
        return resolve({ success: true, host, via: "fetch", ...res });
      } catch (e) {
        fetchError = String((e && e.message) || e);
        chrome.downloads.resume(item.id, () => void chrome.runtime.lastError);
      }
    }
    const done = await waitDownloadDone(item.id, 90000);
    if (done.ok) {
      chrome.downloads.erase({ id: item.id }, () => void chrome.runtime.lastError);  // 只清下载记录，文件留给本地服务读
      return resolve({ success: true, host, via: "file", local_path: done.path, fetchError });
    }
    resolve({ success: false, host, error: `后台抓取失败（${fetchError}），落盘也失败（${done.error}）` });
  } catch (e) {
    resolve({ success: false, host, error: `下载捕获异常：${String((e && e.message) || e)}` });
  }
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "CAPTURE_DOWNLOAD") {
    if (pendingCapture) {
      clearTimeout(pendingCapture.timer);
      pendingCapture.resolve({ success: false, error: "被新的捕获请求替换" });
    }
    new Promise((resolve) => {
      const capture = { resolve, timer: null, referrer: request.referrer || "https://gemini.google.com/" };
      capture.timer = setTimeout(() => {
        if (pendingCapture === capture) pendingCapture = null;
        resolve({ success: false, error: "没有捕获到下载" });
      }, request.timeoutMs || 20000);
      pendingCapture = capture;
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
