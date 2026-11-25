// 后台代理：content script 在 https 页面里不能直接请求 http://127.0.0.1，统一走这里。

async function toDataUrl(response) {
  const type = response.headers.get("content-type") || "image/png";
  const bytes = new Uint8Array(await response.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return { dataUrl: `data:${type};base64,${btoa(binary)}`, size: bytes.length, type };
}

// 兜底取图：插件点 Gemini 自带的「下载」按钮时，截住这次下载，拿到地址后取消，不往下载文件夹里落文件。
let pendingCapture = null;
chrome.downloads.onCreated.addListener((item) => {
  if (!pendingCapture) return;
  const { resolve, timer } = pendingCapture;
  pendingCapture = null;
  clearTimeout(timer);
  const url = item.finalUrl || item.url;
  chrome.downloads.cancel(item.id, () => {
    void chrome.runtime.lastError;
    chrome.downloads.erase({ id: item.id }, () => void chrome.runtime.lastError);
  });
  resolve({ success: true, url, mime: item.mime || "", filename: item.filename || "" });
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "CAPTURE_DOWNLOAD") {
    if (pendingCapture) pendingCapture.resolve({ success: false, error: "被新的捕获请求替换" });
    new Promise((resolve) => {
      const timer = setTimeout(() => { pendingCapture = null; resolve({ success: false, error: "没有捕获到下载" }); }, request.timeoutMs || 20000);
      pendingCapture = { resolve, timer };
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
    // 带上 Google 登录 cookie 抓原图
    fetch(request.url, { credentials: "include", referrer: "https://gemini.google.com/" })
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
