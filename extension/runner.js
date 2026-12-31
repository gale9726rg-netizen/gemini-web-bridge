(() => {
  if (window.__GWB_RUNNER__) return;
  window.__GWB_RUNNER__ = true;

  const S = window.GWB_SELECTORS;
  const P = window.GWB_PROVIDER;
  if (!S || !P) return;

  const VERSION = chrome.runtime.getManifest().version;
  // 默认选择器快照（覆盖时以它为底，正则序列化成 "/源码/标志"）
  const encodeSel = (v) => (v instanceof RegExp ? `/${v.source}/${v.flags}` : Array.isArray(v) ? [...v] : v);
  const decodeSel = (v) => {
    if (typeof v !== "string") return v;
    const m = v.match(/^\/(.*)\/([a-z]*)$/s);
    return m ? new RegExp(m[1], m[2]) : new RegExp(v, "i");
  };
  const DEFAULT_SEL = Object.fromEntries(Object.entries(S).map(([k, v]) => [k, encodeSel(v)]));
  let selectorsRev = null;
  const DEFAULTS = { bridgeUrl: "http://127.0.0.1:8765", bridgeToken: "", autoStart: false, strictTemporary: false };
  const RUN_FLAG = "gwb_running";           // sessionStorage：页面刷新后自动续跑
  const WORKER_KEY = "gwb_worker_id";       // sessionStorage：按标签页隔离的窗口标识（多账号并发隔离）
  const WORKER_ID = (() => {
    try {
      const saved = sessionStorage.getItem(WORKER_KEY);
      if (saved) return saved;
    } catch (_) {}
    const um = location.pathname.match(/^\/u\/(\d+)\//);
    const prefix = um ? `u${um[1]}` : P.id.slice(0, 3);
    const id = `${prefix}_${Math.random().toString(16).slice(2, 8)}`;
    try { sessionStorage.setItem(WORKER_KEY, id); } catch (_) {}
    return id;
  })();
  const abortErr = (signal) => (signal && signal.reason) || Object.assign(new Error("手动退回"), { code: "manual", retryable: true });
  const checkAborted = (signal) => { if (signal && signal.aborted) throw abortErr(signal); };
  function sleep(ms, signal) {
    if (signal && signal.aborted) return Promise.reject(abortErr(signal));
    return new Promise((resolve, reject) => {
      const onAbort = () => { clearTimeout(t); reject(abortErr(signal)); };
      const t = setTimeout(() => { if (signal) signal.removeEventListener("abort", onAbort); resolve(); }, ms);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  let cfg = { ...DEFAULTS };
  let running = false;
  let loopActive = false;
  let busy = false;
  let currentJob = null;
  let jobAbort = null;
  let currentStep = "";
  const logBuffer = [];
  const seenImages = new Set();

  // ------------------------------------------------------------ 通信
  function bg(message) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(message, (value) => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(value);
      });
    });
  }

  async function api(path, body) {
    const headers = cfg.bridgeToken ? { "X-Bridge-Token": cfg.bridgeToken } : {};
    const options = body === undefined ? { method: "GET", headers } : { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) };
    const res = await bg({ action: "BRIDGE_FETCH", url: cfg.bridgeUrl.replace(/\/$/, "") + path, options });
    if (!res || !res.success) throw new Error(`本地服务不可达：${res && res.error}`);
    if (res.status === 401) throw new Error("本地服务要求访问口令：在面板「口令」框填入与 GEMINI_BRIDGE_TOKEN 相同的值");
    if (!res.ok) throw new Error(`本地服务 HTTP ${res.status}：${JSON.stringify(res.data).slice(0, 200)}`);
    return res.data;
  }

  // ------------------------------------------------------------ HUD
  const hud = document.createElement("div");
  hud.id = "gwb-hud";
  hud.innerHTML = `
    <div class="gwb-head"><span class="gwb-head-left" title="窗口标识：${WORKER_ID}"><b>${P.title}</b><span class="gwb-head-badge"></span><span class="gwb-workers-badge"></span></span><span class="gwb-min" title="向下收起">▾</span></div>
    <div class="gwb-body">
      <div class="gwb-status">未启动</div>
      <div class="gwb-progress">
        <div class="gwb-progress-head">
          <span class="gwb-progress-text">任务进度：0 / 0（空闲）</span>
          <span class="gwb-progress-pct">0%</span>
        </div>
        <div class="gwb-progress-track">
          <div class="gwb-progress-fill"></div>
          <div class="gwb-progress-fail"></div>
        </div>
      </div>
      <div class="gwb-current"></div>
      <div class="gwb-log"></div>
      <div class="gwb-row">
        <button class="gwb-toggle">开始</button>
        <button class="gwb-skip" title="把当前任务退回队列">退回当前</button>
      </div>
      <div class="gwb-row">
        <button class="gwb-diag" title="逐项检测页面元素，报告存到本地并复制到剪贴板">诊断</button>
        <button class="gwb-copy" title="复制面板日志">复制日志</button>
        <button class="gwb-clear" title="清空当前面板日志并重新开始记录">清空日志</button>
      </div>
      <div class="gwb-row gwb-cfg">
        <input class="gwb-url" spellcheck="false"/>
        <input class="gwb-token" type="password" placeholder="口令（可选）" title="本地服务设置了 GEMINI_BRIDGE_TOKEN 时填同样的值" spellcheck="false" style="width:72px;flex:0 0 72px;background:#0b0c0e;color:#ddd;border:1px solid #444;border-radius:6px;padding:4px 6px;font-size:11px"/>
        <label title="打开页面时自动开始"><input type="checkbox" class="gwb-auto"/>自动</label>
      </div>
    </div>`;
  const style = document.createElement("style");
  style.textContent = `
    #gwb-hud{position:fixed;right:16px;bottom:16px;width:340px;z-index:2147483647;background:#16171b;color:#e8e8e8;border:1px solid #4c8bf5;border-radius:10px;font:12px/1.45 system-ui,Arial;box-shadow:0 8px 28px #0009}
    #gwb-hud .gwb-head{display:flex;justify-content:space-between;align-items:center;padding:8px 12px;cursor:move;color:#8ab4f8}
    #gwb-hud .gwb-head-left{display:flex;align-items:center;gap:6px;min-width:0}
    #gwb-hud .gwb-head-badge{font-size:11px;padding:1px 6px;border-radius:999px;background:#232834;color:#9ccc65;display:none}
    #gwb-hud .gwb-head-badge.gwb-show{display:inline-block}
    #gwb-hud .gwb-workers-badge{font-size:11px;padding:1px 6px;border-radius:999px;background:#1f2d3d;color:#64b5f6;display:none}
    #gwb-hud .gwb-workers-badge.gwb-show{display:inline-block}
    #gwb-hud .gwb-min{cursor:pointer;padding:0 4px}
    #gwb-hud .gwb-body{padding:0 12px 12px}
    #gwb-hud.gwb-collapsed .gwb-body{display:none}
    #gwb-hud .gwb-status{margin:2px 0 4px;font-weight:600}
    #gwb-hud .gwb-progress{margin:4px 0 6px}
    #gwb-hud .gwb-progress-head{display:flex;justify-content:space-between;align-items:center;font-size:11px;color:#b8c0cc;margin-bottom:4px}
    #gwb-hud .gwb-progress-pct{color:#8ab4f8;font-variant-numeric:tabular-nums}
    #gwb-hud .gwb-progress-track{display:flex;height:7px;background:#26272d;border-radius:999px;overflow:hidden;border:1px solid #32343d}
    #gwb-hud .gwb-progress-fill{height:100%;width:0%;background:#4c8bf5;transition:width .25s ease,background-color .25s ease}
    #gwb-hud .gwb-progress-fill.gwb-done{background:#66bb6a}
    #gwb-hud .gwb-progress-fail{height:100%;width:0%;background:#ef5350;transition:width .25s ease}
    #gwb-hud .gwb-current{color:#8ab4f8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:6px}
    #gwb-hud .gwb-log{height:150px;overflow:auto;background:#0b0c0e;padding:6px;border-radius:6px;font:11px/1.4 ui-monospace,monospace;color:#9ccc65;white-space:pre-wrap}
    #gwb-hud .gwb-row{display:flex;gap:6px;margin-top:8px;align-items:center}
    #gwb-hud button{flex:1;padding:6px;border:1px solid #555;background:#26272d;color:#fff;border-radius:6px;cursor:pointer;white-space:nowrap}
    #gwb-hud .gwb-url{flex:1;background:#0b0c0e;color:#ddd;border:1px solid #444;border-radius:6px;padding:4px 6px;font-size:11px}
    #gwb-hud label{white-space:nowrap;color:#aaa}`;
  document.documentElement.append(style);
  document.body.append(hud);
  const $ = (sel) => hud.querySelector(sel);
  const ui = {
    status: $(".gwb-status"),
    current: $(".gwb-current"),
    log: $(".gwb-log"),
    toggle: $(".gwb-toggle"),
    badge: $(".gwb-head-badge"),
    workersBadge: $(".gwb-workers-badge"),
    progText: $(".gwb-progress-text"),
    progPct: $(".gwb-progress-pct"),
    progFill: $(".gwb-progress-fill"),
    progFail: $(".gwb-progress-fail"),
  };

  // 面板日志、进度和未上传日志存在 sessionStorage（按标签页隔离），页面整页刷新后自动接上
  const LOG_KEY = "gwb_log", UNSENT_KEY = "gwb_unsent", PENDING_KEY = "gwb_pending", PROG_KEY = "gwb_progress";
  let logEpoch = 0;
  function renderProgress(prog, persist = true) {
    if (!prog || typeof prog.total !== "number") return;
    const total = Math.max(0, prog.total | 0);
    const done = Math.max(0, Math.min(total, prog.done | 0));
    const failed = Math.max(0, Math.min(total - done, prog.failed | 0));
    const remain = Math.max(0, total - done - failed);
    const donePct = total ? (done / total) * 100 : 0;
    const failPct = total ? (failed / total) * 100 : 0;
    const pctText = `${Math.round(donePct)}%`;
    ui.progFill.style.width = `${donePct.toFixed(1)}%`;
    ui.progFill.classList.toggle("gwb-done", total > 0 && done === total);
    ui.progFail.style.width = `${failPct.toFixed(1)}%`;
    ui.progPct.textContent = pctText;
    if (total === 0) {
      ui.progText.textContent = "任务进度：0 / 0（空闲）";
      ui.badge.classList.remove("gwb-show");
    } else {
      const parts = [`任务进度：已完成 ${done} / ${total}`];
      if (failed > 0) parts.push(`失败 ${failed}`);
      if (remain > 0) parts.push(`剩余 ${remain}`);
      else if (failed === 0) parts.push("全部完成");
      ui.progText.textContent = parts.join(" · ");
      ui.badge.textContent = `${done}/${total}`;
      ui.badge.classList.add("gwb-show");
    }
    if (persist) {
      try { sessionStorage.setItem(PROG_KEY, JSON.stringify({ total, done, failed, running: prog.running || 0, queued: prog.queued || 0 })); } catch (_) {}
    }
  }
  function syncStatusMeta(res) {
    if (!res) return;
    if (res.progress) renderProgress(res.progress);
    if (typeof res.active_workers === "number") {
      const n = Math.max(0, res.active_workers | 0);
      ui.workersBadge.textContent = `${n}并发`;
      ui.workersBadge.title = `当前站点在线 ${n} 个并发窗口（本窗口：${WORKER_ID}）`;
      ui.workersBadge.classList.toggle("gwb-show", n > 1);
    }
    if (typeof res.drift_alert === "string" && res.drift_alert !== lastDriftAlert) {
      lastDriftAlert = res.drift_alert;
      if (res.drift_alert) log(`⚠ ${res.drift_alert}`);
    }
  }
  let lastDriftAlert = "";
  const persistLog = () => {
    try {
      sessionStorage.setItem(LOG_KEY, ui.log.textContent);
      sessionStorage.setItem(UNSENT_KEY, JSON.stringify(logBuffer.slice(-300)));
    } catch (_) {}
  };
  function log(msg) {
    const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
    ui.log.textContent += (ui.log.textContent ? "\n" : "") + line;
    ui.log.textContent = ui.log.textContent.split("\n").slice(-200).join("\n");
    ui.log.scrollTop = ui.log.scrollHeight;
    console.log(`[GWB:${P.id}]`, msg);
    logBuffer.push(line);
    persistLog();
  }
  (() => { // 恢复刷新前的日志与进度
    const old = sessionStorage.getItem(LOG_KEY);
    if (old) { ui.log.textContent = old; ui.log.scrollTop = ui.log.scrollHeight; }
    try { logBuffer.push(...JSON.parse(sessionStorage.getItem(UNSENT_KEY) || "[]")); } catch (_) {}
    try { const savedProg = JSON.parse(sessionStorage.getItem(PROG_KEY) || "null"); if (savedProg) renderProgress(savedProg, false); } catch (_) {}
    if (old) log("—— 页面已刷新，日志已接上 ——");
  })();
  function clearLogs() {
    logEpoch += 1;
    logBuffer.length = 0;
    ui.log.textContent = "";
    try {
      sessionStorage.removeItem(LOG_KEY);
      sessionStorage.removeItem(UNSENT_KEY);
    } catch (_) {}
    log("日志已清空，重新开始记录");
  }
  async function flushLogs() {
    if (!logBuffer.length) return;
    const epoch = logEpoch;
    const lines = logBuffer.splice(0, logBuffer.length);
    try {
      const res = await api("/api/runner/log", { lines, version: VERSION, provider: P.id, worker_id: WORKER_ID });
      syncStatusMeta(res);
    } catch (_) {
      if (epoch === logEpoch) logBuffer.unshift(...lines.slice(-300));
    }
    if (epoch === logEpoch) persistLog();
  }
  setInterval(flushLogs, 3000);
  window.addEventListener("pagehide", persistLog);

  // 执行中的任务也记在 sessionStorage：开临时对话整页刷新后凭它续做同一个任务
  const getPending = () => { try { return JSON.parse(sessionStorage.getItem(PENDING_KEY) || "null"); } catch (_) { return null; } };
  const setPending = (v) => sessionStorage.setItem(PENDING_KEY, JSON.stringify({ ...v, provider: P.id, ts: Date.now() }));
  const clearPending = () => sessionStorage.removeItem(PENDING_KEY);
  const setStatus = (s) => { ui.status.textContent = s; };

  const minBtn = $(".gwb-min");
  minBtn.onclick = () => {
    const collapsed = hud.classList.toggle("gwb-collapsed");
    minBtn.textContent = collapsed ? "▴" : "▾";
    minBtn.title = collapsed ? "展开" : "向下收起";
    if (!collapsed) {
      const r = hud.getBoundingClientRect();
      if (r.top < 8) {
        hud.style.bottom = `${Math.max(8, window.innerHeight - r.height - 8)}px`;
        hud.style.top = "auto";
      }
    }
  };
  (() => { // 拖动（始终以 bottom 锚定，确保折叠时统一向下收起、展开时向上展开）
    const head = $(".gwb-head");
    head.onmousedown = (e) => {
      if (e.button !== 0 || e.target.closest(".gwb-min")) return;
      const r = hud.getBoundingClientRect();
      const dx = e.clientX - r.left;
      const dy = e.clientY - r.top;
      const move = (ev) => {
        const left = Math.max(0, Math.min(window.innerWidth - r.width, ev.clientX - dx));
        const top = Math.max(0, Math.min(window.innerHeight - r.height, ev.clientY - dy));
        const bottom = Math.max(0, window.innerHeight - (top + r.height));
        hud.style.left = `${left}px`;
        hud.style.bottom = `${bottom}px`;
        hud.style.right = "auto";
        hud.style.top = "auto";
      };
      const up = () => { document.removeEventListener("mousemove", move); document.removeEventListener("mouseup", up); };
      document.addEventListener("mousemove", move);
      document.addEventListener("mouseup", up);
    };
  })();

  // ------------------------------------------------------------ DOM 工具
  const norm = (s) => String(s || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  const visible = (el) => !!el && el.isConnected && (el.offsetParent !== null || el.getClientRects().length > 0);
  const enabled = (el) => el && !el.disabled && el.getAttribute("aria-disabled") !== "true";
  const outsideHud = (el) => !el.closest("#gwb-hud");
  const outsideChat = (el) => !el.closest(P.chatScopeSelector);

  function q(list, root = document, filter = () => true) {
    for (const sel of list || []) {
      try {
        for (const el of root.querySelectorAll(sel)) if (visible(el) && filter(el)) return el;
      } catch (_) {}
    }
    return null;
  }
  function qAll(list, root = document) {
    const out = new Set();
    for (const sel of list || []) {
      try { root.querySelectorAll(sel).forEach((el) => out.add(el)); } catch (_) {}
    }
    return [...out];
  }
  function byText(regex, root = document, filter = () => true) {
    if (!regex) return null;
    return [...root.querySelectorAll("button, a, [role='button'], [role='menuitem']")].find((el) => {
      const label = `${el.getAttribute("aria-label") || ""} ${el.getAttribute("mattooltip") || ""} ${el.textContent || ""}`.trim();
      return visible(el) && regex.test(label) && !el.closest("#gwb-hud") && filter(el);
    });
  }
  async function waitFor(fn, timeout, interval = 400, signal = null) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      checkAborted(signal);
      const v = fn();
      if (v) return v;
      await sleep(interval, signal);
    }
    return null;
  }
  function realClick(el) {
    el.scrollIntoView({ block: "center" });
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
    el.click();
  }

  const editor = () => q(S.editor, document, outsideChat);
  const inputArea = () => { const e = editor(); return e && (S.inputArea.map((s) => e.closest(s)).find(Boolean) || e.parentElement?.parentElement?.parentElement) || document.body; };
  function responses() {
    for (const sel of S.response || []) {
      try {
        const list = [...document.querySelectorAll(sel)].filter(outsideHud);
        if (list.length) return list;
      } catch (_) {}
    }
    return [];
  }
  const isGenerating = () => P.isGenerating(ctx);
  function sendButton() {
    return q(S.sendButton, document, enabled) ||
      [...document.querySelectorAll("button")].find((b) => visible(b) && enabled(b) && outsideChat(b) && S.sendButtonText.test(`${b.getAttribute("aria-label") || ""}`));
  }

  // ------------------------------------------------------------ 第 2 步：上传参考图
  function dataUrlToFile(ref) {
    const [head, b64] = ref.data_url.split(",");
    const mime = (head.match(/data:([^;]+)/) || [])[1] || ref.mime || "image/png";
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], ref.name || `ref.${mime.split("/")[1]}`, { type: mime, lastModified: Date.now() });
  }
  function previewCount() {
    const els = qAll(S.filePreview, inputArea()).filter((el) => outsideChat(el) && visible(el));
    // 去重嵌套：外层预览容器与内部 <img> 同时命中时只算 1 张
    return els.filter((el) => !els.some((other) => other !== el && other.contains(el))).length;
  }
  const uploadBusy = () => qAll(S.uploadBusy, inputArea()).some(visible);

  async function tryPaste(files) {
    const ed = editor(); if (!ed) return;
    ed.focus();
    const dt = new DataTransfer(); files.forEach((f) => dt.items.add(f));
    ed.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }
  async function tryDrop(files) {
    const target = inputArea();
    const dt = new DataTransfer(); files.forEach((f) => dt.items.add(f));
    for (const type of ["dragenter", "dragover", "drop"]) target.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
  }
  function pickFileInput() {
    const inputs = [...document.querySelectorAll("input[type='file']")].filter((i) => !i.disabled);
    return inputs.find((i) => !i.accept || /image|\*/i.test(i.accept)) || inputs[0] || null;
  }
  async function tryFileInput(files, signal) {
    let input = pickFileInput();
    if (!input) {
      const menu = q(S.uploadMenuButton); if (menu) { realClick(menu); await sleep(800, signal); }
      input = pickFileInput();
    }
    if (!input) return;
    const dt = new DataTransfer(); files.forEach((f) => dt.items.add(f));
    input.files = dt.files;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  }

  async function uploadReferences(job, signal) {
    const refs = job.references;
    if (!refs || !refs.length) return;
    const files = [];
    for (let i = 0; i < refs.length; i++) {
      checkAborted(signal);
      let ref = refs[i];
      if (!ref.data_url) {
        const idx = ref.index ?? i;
        ref = await api(`/api/runner/jobs/${encodeURIComponent(job.job_id)}/references/${idx}`);
      }
      files.push(dataUrlToFile(ref));
    }
    const before = previewCount();
    const want = before + files.length;
    for (const [name, method] of [["粘贴", tryPaste], ["文件选择", tryFileInput], ["拖放", tryDrop]]) {
      const added = Math.max(0, previewCount() - before);
      if (added >= files.length) break;
      const remaining = added > 0 ? files.slice(added) : files;
      await method(remaining, signal);
      const ok = await waitFor(() => previewCount() >= want, 8000, 400, signal);
      if (ok) { log(`参考图已通过「${name}」放入（${files.length} 张）`); break; }
      if (previewCount() > before + added) {
        log(`「${name}」已放入部分参考图（${previewCount() - before}/${files.length}），等待渲染完成`);
        if (await waitFor(() => previewCount() >= want || !uploadBusy(), 6000, 400, signal) && previewCount() >= want) break;
      }
    }
    if (previewCount() < want) throw Object.assign(new Error(`参考图上传失败（预览 ${previewCount() - before}/${files.length}）`), { code: "upload" });
    await waitFor(() => !uploadBusy(), 60000, 400, signal);
    await sleep(800, signal);
  }

  // ------------------------------------------------------------ 第 3 步：写入提示词并发送
  async function sendPrompt(job, signal) {
    const ed = await waitFor(editor, 30000, 400, signal);
    if (!ed) throw Object.assign(new Error(`没找到 ${P.title} 输入框`), { code: "editor" });
    await P.prepareBeforeSend(job, signal, ctx);
    const text = norm(job.prompt_single_line || job.prompt);
    const actual = await P.writePrompt(ed, text, ctx, signal);
    const ratio = actual.length / Math.max(1, text.length);
    if (ratio < 0.8 || ratio > 1.2 || !actual.startsWith(text.slice(0, 24))) {
      throw Object.assign(new Error(`提示词写入校验失败（${actual.length}/${text.length}）`), { code: "editor" });
    }
    log(`提示词已写入（${actual.length}/${text.length} 字）`);
    const btn = await waitFor(sendButton, 60000, 500, signal);
    if (!btn) throw Object.assign(new Error("发送按钮一直不可用（可能参考图仍在上传）"), { code: "send" });
    await sleep(500, signal);
    const before = responses().length;
    realClick(btn);
    const sent = await waitFor(() => responses().length > before || isGenerating(), 15000, 400, signal);
    if (!sent) {
      ed.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
      if (!(await waitFor(() => responses().length > before || isGenerating(), 10000, 400, signal))) {
        throw Object.assign(new Error("点击发送后没有反应"), { code: "send" });
      }
    }
  }

  // ------------------------------------------------------------ 第 4 步：等待并抓取生成图
  function candidateImages(resp) {
    const found = new Set();
    for (const sel of S.generatedImage) {
      resp.querySelectorAll(sel).forEach((img) => {
        const key = img.currentSrc || img.src;
        if (
          img.tagName === "IMG" && img.complete &&
          img.naturalWidth >= 256 && img.naturalHeight >= 256 &&
          key && !seenImages.has(key) &&
          (!P.userMessageSelector || !img.closest(P.userMessageSelector))
        ) found.add(img);
      });
      if (found.size) break;
    }
    return [...found];
  }

  // 用 MutationObserver 监听页面变化，有变化立刻检查；另有 2 秒兜底定时检查
  function waitForImages(baseline, timeoutSec, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) return reject(abortErr(signal));
      const t0 = Date.now();
      let finishedAt = 0, settled = false, checking = false, pendingAgain = false, stableTimer = null, lastKey = "";
      const done = (fn, v) => {
        if (settled) return; settled = true;
        observer.disconnect(); clearInterval(tick); clearTimeout(stableTimer);
        if (signal) signal.removeEventListener("abort", onAbort);
        fn(v);
      };
      const onAbort = () => done(reject, abortErr(signal));
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      const check = () => {
        if (settled) return;
        if (checking) { pendingAgain = true; return; }
        checking = true;
        try {
          if (signal && signal.aborted) return done(reject, abortErr(signal));
          if (!running) return done(reject, Object.assign(new Error("已手动停止"), { code: "stopped" }));
          const challenge = P.checkChallenge(ctx);
          if (challenge) return done(reject, Object.assign(new Error(challenge), { code: "challenge", retryable: true }));
          if (Date.now() - t0 > timeoutSec * 1000) return done(reject, Object.assign(new Error(`等待生成图超时（${timeoutSec}s）`), { code: "timeout" }));
          const elapsed = Math.round((Date.now() - t0) / 1000);
          setStatus(`${P.id === "chatgpt" ? "ChatGPT" : "Gemini"} 生图中… ${elapsed}s`);
          const fresh = responses().slice(baseline);
          const last = fresh[fresh.length - 1];
          if (!last) return;
          const text = norm(last.innerText);
          if (S.quotaText.test(text)) {
            const resetAt = window.GWB_parseQuotaReset(text);
            return done(reject, Object.assign(new Error(text.slice(0, 200)), { code: "quota", resetAt }));
          }
          const imgs = candidateImages(last);
          const busyRendering = P.requireIdleBeforeImage && (isGenerating() || P.isImageBusy(last, ctx));
          if (imgs.length) {
            if (busyRendering) {
              setStatus(`${P.id === "chatgpt" ? "ChatGPT" : "Gemini"} 渲染高清图中… ${elapsed}s`);
              if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; lastKey = ""; }
              return;
            }
            const key = imgs.map((i) => i.currentSrc || i.src).join("|");
            if (key !== lastKey) {
              lastKey = key;
              clearTimeout(stableTimer);
              stableTimer = setTimeout(() => {
                if (P.requireIdleBeforeImage && (isGenerating() || P.isImageBusy(last, ctx))) {
                  stableTimer = null; lastKey = ""; return;
                }
                const now = candidateImages(last);
                if (now.length) done(resolve, now);
                else { stableTimer = null; lastKey = ""; }
              }, P.imageStableMs || 2500);
            }
            return;
          }
          if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; lastKey = ""; }
          if (!isGenerating() && !P.isImageBusy(last, ctx)) {
            finishedAt = finishedAt || Date.now();
            if (Date.now() - finishedAt > 20000) {
              const code = S.refusalText.test(text) ? "refused" : "no_image";
              return done(reject, Object.assign(new Error(`回复结束但没有图片：${text.slice(0, 160) || "(空)"}`), { code }));
            }
          } else finishedAt = 0;
        } catch (e) {
          done(reject, e);
        } finally {
          checking = false;
          if (pendingAgain) { pendingAgain = false; setTimeout(check, 200); }
        }
      };
      let scheduled = false;
      const observer = new MutationObserver((muts) => {
        if (scheduled || muts.every((m) => m.target.closest && m.target.closest("#gwb-hud"))) return;
        scheduled = true;
        setTimeout(() => { scheduled = false; check(); }, 300);
      });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "aria-label", "class", "style"] });
      const tick = setInterval(check, 2000);
      check();
    });
  }

  async function blobToDataUrl(src) {
    const resp = await fetch(src, { credentials: "include" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const blob = await resp.blob();
    if (blob.type && !blob.type.startsWith("image/") && blob.type !== "application/octet-stream") {
      throw new Error(`返回非图片类型: ${blob.type}`);
    }
    if (blob.size < 1000) throw new Error(`图片内容过小（${blob.size} B）`);
    return await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(new Error("读取图片 Blob 失败"));
      fr.readAsDataURL(blob);
    });
  }

  async function imageSize(dataUrl) {
    try {
      const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
      const size = `${bmp.width}×${bmp.height}`; bmp.close?.(); return size;
    } catch (_) { return "?"; }
  }

  async function fetchViaBg(url) {
    const res = await bg({ action: "FETCH_IMAGE", url, referrer: P.referrer });
    if (res && res.success && res.size > 1000) return res;
    throw new Error((res && res.error) || "空响应");
  }

  const bigImages = (root) => [...root.querySelectorAll("img")].filter((i) => i.naturalWidth >= 256);
  // 只包含这一张大图的最外层容器：一次出多张并排时，下载按钮必须在这张图自己的容器里找，不能点到隔壁图的
  function ownBox(img) {
    const resp = img.closest("article") || img.closest(S.response.join(",")) || document.body;
    const named = S.imageContainer.map((sel) => img.closest(sel)).find((el) => el && resp.contains(el) && bigImages(el).length === 1);
    let box = img.parentElement;
    for (let el = img.parentElement, i = 0; el && el !== resp && i < 10; el = el.parentElement, i++) {
      if (bigImages(el).length > 1) break;
      box = el;
    }
    return named && named.contains(box) ? named : box;
  }
  function hover(el) {
    for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "mousemove"]) el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
  }

  async function grabViaDownloadButton(img, signal) {
    const box = ownBox(img);
    const triggerHover = () => { hover(box); hover(img); };
    img.scrollIntoView({ block: "center" });
    await sleep(250, signal);
    triggerHover();
    await sleep(600, signal);
    const resp = img.closest("article") || img.closest(S.response.join(","));
    // 回复里只有一张大图时才允许在整条回复里找按钮（旧版行为）；多张时只认这张图自己的容器
    const scope = resp && bigImages(resp).length <= 1 ? resp : box;
    const findBtn = () => q(S.downloadButton, box, enabled) || byText(S.downloadText, box, enabled) || q(S.downloadButton, scope, enabled) || byText(S.downloadText, scope, enabled);
    let btn = await waitFor(findBtn, 8000, 300, signal);
    let viaMenu = false;
    if (!btn && S.imageMoreButton) {
      // 新版下载可能收在图片的「更多」菜单里
      const more = q(S.imageMoreButton, box, enabled) || q(S.imageMoreButton, scope, enabled);
      if (more) {
        realClick(more);
        await sleep(500, signal);
        btn = await waitFor(() => [...document.querySelectorAll("[role='menuitem'], .mat-mdc-menu-item, [role='menu'] button")]
          .find((el) => visible(el) && !el.closest("#gwb-hud") && (S.downloadMenuText || S.downloadText).test(`${el.getAttribute("aria-label") || ""} ${el.textContent || ""}`)), 2500, 200, signal);
        viaMenu = !!btn;
        if (!btn) document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
      }
    }
    if (!btn) throw new Error("没找到这张图的下载按钮");
    if (viaMenu) log("下载项在图片的「更多」菜单里");
    // 先排队申请下载捕获槽，再点下载按钮：同 Profile 多窗口并发时不会互相顶掉或串图
    const slot = await bg({ action: "ACQUIRE_DOWNLOAD_SLOT", referrer: P.referrer });
    if (!slot || !slot.success || !slot.token) {
      throw new Error((slot && slot.error) || "获取下载捕获槽失败");
    }
    let waiting = false;
    try {
      checkAborted(signal);
      triggerHover();
      await sleep(150, signal);
      if (!viaMenu) btn = findBtn() || btn;
      realClick(btn);
      waiting = true;
      const res = await bg({ action: "WAIT_DOWNLOAD_RESULT", token: slot.token, timeoutMs: 12000 });
      if (!res || !res.success) throw new Error(`${(res && res.error) || "没有捕获到下载"}${res && res.host ? `（${res.host}）` : ""}`);
      if (res.local_path) {
        log(`官方下载已落到本机（来源 ${res.host}${res.fetchError ? `，${res.fetchError}` : ""}），交给本地服务读取`);
        return { localPath: res.local_path };
      }
      if (res.dataUrl) return res;
      if (res.url && res.url.startsWith("data:")) return { dataUrl: res.url };
      throw new Error(`下载地址无法读取（${res.host}）`);
    } finally {
      if (!waiting) bg({ action: "RELEASE_DOWNLOAD_SLOT", token: slot.token }).catch(() => {});
    }
  }

  async function grab(img, signal) {
    const src = img.currentSrc || img.src;
    if (src.startsWith("data:")) return { data_url: src };
    const attempts = P.grabAttempts(img, src, ctx, currentJob);
    for (const [name, fn] of attempts) {
      checkAborted(signal);
      try {
        const res = await fn(signal);
        if (res.localPath) return { local_path: res.localPath, method: name };
        const dims = await imageSize(res.dataUrl);
        log(`已取回图片 ${dims}，${Math.round((res.size || res.dataUrl.length * 0.75) / 1024)} KB（${name}）`);
        return { data_url: res.dataUrl, method: name, size: dims };
      } catch (e) {
        if (signal && signal.aborted) throw e;
        log(`取图「${name}」失败：${e.message}`);
      }
    }
    return { url: src };   // 最后兜底：交给本地服务去下载
  }

  // ------------------------------------------------------------ 选择器热更新
  async function loadSelectors() {
    let res;
    try { res = await api(`/api/selectors?provider=${encodeURIComponent(P.id)}`); }
    catch (e) { log(`选择器覆盖加载失败，使用默认：${e.message}`); return; }
    if (res.error) {
      if (selectorsRev !== res.rev) log(`选择器覆盖无效，已忽略：${res.error}`);
      selectorsRev = res.rev;
      return;
    }
    try {
      const over = res.overrides || {};
      const next = {};
      for (const [k, v] of Object.entries(DEFAULT_SEL)) {
        if (Array.isArray(v)) {
          const extra = Array.isArray(over[k]) ? over[k] : [];
          next[k] = [...new Set([...extra, ...v])];
        } else next[k] = decodeSel(over[k] !== undefined ? over[k] : v);
      }
      for (const [k, v] of Object.entries(over)) if (!(k in DEFAULT_SEL)) next[k] = Array.isArray(v) ? v : decodeSel(v);
      Object.assign(S, next);
      const n = Object.keys(over).length;
      if (selectorsRev !== null || n) log(n ? `已加载选择器覆盖 ${n} 项（${Object.keys(over).join(", ")}）` : "选择器覆盖已清空，使用默认");
    } catch (e) {
      log(`选择器正则解析失败，继续使用原配置：${e.message}`);
    }
    selectorsRev = res.rev;
  }

  // ------------------------------------------------------------ 失败现场 & 诊断
  const clip = (html, n) => (html || "").replace(/data:image\/[^"')\s]{200,}/g, "data:image/…(省略)").slice(0, n);
  function snapshot(err) {
    try {
      const area = editor() ? inputArea() : null;
      const resp = responses();
      return {
        provider: P.id, url: location.href, step: currentStep, code: err && err.code, message: err && err.message,
        version: VERSION, time: new Date().toISOString(),
        input_area_html: clip(area && area.outerHTML, 30000),
        last_response_html: clip(resp.length ? resp[resp.length - 1].outerHTML : "", 30000),
        last_response_text: resp.length ? norm(resp[resp.length - 1].innerText).slice(0, 2000) : "",
        log_tail: ui.log.textContent.split("\n").slice(-40)
      };
    } catch (e) { return { error: String(e) }; }
  }

  function describe(el) {
    if (!el) return null;
    const attrs = ["aria-label", "data-test-id", "data-testid", "mattooltip", "role", "type", "aria-pressed", "aria-checked"]
      .map((a) => el.getAttribute(a) ? `${a}="${el.getAttribute(a).slice(0, 60)}"` : "").filter(Boolean).join(" ");
    const cls = typeof el.className === "string" && el.className ? `.${el.className.trim().split(/\s+/).slice(0, 4).join(".")}` : "";
    return `<${el.tagName.toLowerCase()}${cls}${attrs ? " " + attrs : ""}>${el.tagName === "IMG" ? ` ${el.naturalWidth}×${el.naturalHeight}` : ""}`;
  }
  function probe(list, root = document, filter = () => true) {
    for (const [i, sel] of (list || []).entries()) {
      try {
        for (const el of root.querySelectorAll(sel)) if (visible(el) && filter(el)) return { ok: true, matched: sel, index: i, element: describe(el) };
      } catch (_) {}
    }
    return { ok: false };
  }

  // 传给各站点适配器的统一上下文
  const ctx = {
    S, get cfg() { return cfg; },
    norm, visible, enabled, outsideChat, q, qAll, byText, waitFor, realClick,
    editor, inputArea, responses, candidateImages, previewCount,
    log, sleep, flushLogs, setPending, checkAborted, describe, probe,
    blobToDataUrl, fetchViaBg, grabViaDownloadButton, ownBox, hover
  };

  async function diagnose(trigger = "manual", context = null) {
    log(trigger === "auto" ? `连续失败，自动诊断（${P.id}）…` : `开始诊断（${P.id}）…`);
    await loadSelectors();
    const r = { provider: P.id, trigger, context, worker_id: WORKER_ID, version: VERSION, url: location.href, time: new Date().toISOString(), lang: document.documentElement.lang, ua: navigator.userAgent, checks: {}, hints: {} };
    const add = (name, label, res, required) => {
      r.checks[name] = { label, required, ...res };
      log(`${res.ok ? "✔" : required ? "✘" : "·"} ${label}${res.ok ? `：${res.element || res.note || ""}${res.index ? `（第 ${res.index + 1} 候选）` : ""}` : res.note ? `：${res.note}` : "：未找到"}`);
    };
    try { const h = await api("/api/health"); add("bridge", "本地服务", { ok: true, note: `v${h.version}` }, true); }
    catch (e) { add("bridge", "本地服务", { ok: false, note: e.message }, true); }

    add("editor", "输入框", probe(S.editor, document, outsideChat), true);
    const send = probe(S.sendButton);
    add("sendButton", "发送按钮", send.ok ? send : { ok: false, note: "未找到（输入框为空时可能隐藏，属正常）" }, false);
    P.diagnoseExtras(r, add, ctx);
    add("inputArea", "输入区容器", editor() ? { ok: inputArea() !== document.body, element: describe(inputArea()) } : { ok: false }, true);
    add("uploadMenu", "上传按钮", probe(S.uploadMenuButton), false);
    const fileInputs = [...document.querySelectorAll("input[type='file']")];
    add("fileInput", "文件选择框", { ok: fileInputs.length > 0, note: fileInputs.length ? `${fileInputs.length} 个（accept=${fileInputs[0].accept || "*"}）` : "页面上暂无，点上传按钮后才出现属正常" }, false);
    const resp = responses();
    add("responses", "历史回复", { ok: resp.length > 0, note: `${resp.length} 条` }, false);
    if (resp.length) {
      const last = resp[resp.length - 1];
      const imgs = [...last.querySelectorAll("img")].filter((i) => i.naturalWidth >= 256);
      add("generatedImage", "最近回复里的生成图", imgs.length ? { ok: true, element: describe(imgs[0]), note: `${imgs.length} 张` } : { ok: false, note: "最近一条回复没有大图" }, false);
      if (imgs.length) {
        const img = imgs[0];
        const box = ownBox(img);
        box.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); await sleep(600);
        const dl = probe(S.downloadButton, last);
        add("downloadButton", "下载按钮", dl.ok ? dl : { ok: false, note: "悬停后未找到" }, false);
        r.hints.image_src = (img.currentSrc || img.src).slice(0, 160);
        r.hints.image_src_upgraded = P.upgradeUrl(img.currentSrc || img.src).slice(0, 160);
        if (P.diagnoseImages) { try { await P.diagnoseImages(r, add, last, ctx); } catch (e) { log(`逐图诊断出错：${e.message}`); } }
      }
    }
    const area = editor() ? inputArea() : document.body;
    r.hints.input_area_buttons = [...area.querySelectorAll("button, [role='button']")].filter(visible).slice(0, 40).map(describe);
    r.hints.top_buttons = [...document.querySelectorAll("button, a[role='button'], [role='button']")]
      .filter((b) => visible(b) && outsideChat(b) && !area.contains(b)).slice(0, 60).map(describe);
    r.hints.data_test_ids = [...new Set([...document.querySelectorAll("[data-test-id], [data-testid]")].map((e) => e.getAttribute("data-test-id") || e.getAttribute("data-testid")))].slice(0, 120);
    r.hints.custom_tags = [...new Set([...document.querySelectorAll("*")].map((e) => e.tagName.toLowerCase()).filter((t) => t.includes("-")))].slice(0, 120);
    r.hints.user_activation = navigator.userActivation ? { hasBeenActive: navigator.userActivation.hasBeenActive, isActive: navigator.userActivation.isActive } : null;
    const ncHost = document.querySelector("[data-test-id='new-chat-button']");
    if (ncHost) r.hints.new_chat_html = clip(ncHost.outerHTML, 2000);
    r.hints.input_area_html = clip(editor() ? inputArea().outerHTML : "", 20000);

    const failed = Object.entries(r.checks).filter(([, c]) => c.required && !c.ok).map(([, c]) => c.label);
    r.summary = failed.length ? `必需项未通过：${failed.join("、")}` : "必需项全部通过";
    log(`诊断结果：${r.summary}`);
    const text = JSON.stringify(r, null, 2);
    try { const res = await api("/api/runner/diagnostics", r); log(`诊断报告已保存：${res.path}`); } catch (e) { log(`报告保存失败：${e.message}`); }
    if (trigger !== "auto") { try { await navigator.clipboard.writeText(text); log("诊断报告已复制到剪贴板"); } catch (_) {} }
    return r;
  }

  // ------------------------------------------------------------ 主流程
  async function runJob(job, resume) {
    currentJob = job;
    jobAbort = new AbortController();
    const signal = jobAbort.signal;
    try {
      ui.current.textContent = `[${P.id}] ${job.label} · 第 ${job.attempt} 次 · 参考图 ${job.references.length} 张`;
      currentStep = "打开新对话"; setStatus("打开新对话");
      const challenge = P.checkChallenge(ctx);
      if (challenge) throw Object.assign(new Error(challenge), { code: "challenge", retryable: true });
      await waitFor(editor, 20000, 400, signal);
      if (resume) await sleep(1500, signal);
      if (resume && resume.phase === "temp_clicked" && P.isBlankChat(ctx)) {
        await waitFor(() => P.tempActive(ctx), 3000, 300, signal);
        const st = P.tempState(ctx);
        log(`页面刷新后续做任务 ${job.label}（${st.active ? "临时对话已确认" : `临时对话状态未确认：${st.detail}`}）`);
      } else {
        const tries = resume ? resume.tries || 0 : 0;
        log(resume ? `页面刷新后继续为任务 ${job.label} 打开新对话` : `领取任务 ${job.label}`);
        setPending({ job_id: job.job_id, label: job.label, phase: "opening", tries });
        await P.openFreshChat(job, tries, signal, ctx);
        await waitFor(editor, 20000, 400, signal);
      }
      setPending({ job_id: job.job_id, label: job.label, phase: "working" });
      currentStep = "上传参考图"; setStatus("上传参考图");
      await uploadReferences(job, signal);
      currentStep = "写入提示词"; setStatus("写入提示词");
      const baseline = responses().length;
      await sendPrompt(job, signal);
      currentStep = "等待生图"; setStatus("等待生图");
      const imgs = await waitForImages(baseline, job.timeout_sec || 240, signal);
      imgs.forEach((img) => seenImages.add(img.currentSrc || img.src));
      currentStep = "回传图片"; setStatus("回传图片");
      const images = [];
      const grabAll = async (list, step) => {
        if (list.length > 1) log(`${step ? `第 ${step} 轮修改` : "首轮"}共 ${list.length} 张图，逐张取回`);
        for (const img of list) {
          checkAborted(signal);
          if (P.closeOverlays) await P.closeOverlays(ctx, signal);
          images.push({ ...(await grab(img, signal)), step });
        }
      };
      // step_offset>0：多轮修图之前做到一半，这次用上一轮结果当参考图、从下一轮接着做
      const offset = job.step_offset || 0;
      const edits = Array.isArray(job.edits) ? job.edits : [];
      const total = offset + edits.length;
      if (offset) log(`接着上次的多轮修图：从第 ${offset} 轮继续（共 ${total} 轮）`);
      // 多轮任务每轮出图后立刻保存，后面失败也不丢已出的图，重试从下一轮接着做
      const savePartial = async () => {
        if (!images.length) return;
        const res = await api("/api/runner/partial", { job_id: job.job_id, images: images.splice(0), worker_id: WORKER_ID });
        if (res.saved_paths) log(`已先保存第 ${res.completed_step} 轮：${res.saved_paths.join(", ")}${res.saved_sizes ? `（${res.saved_sizes.join("；")}）` : ""}`);
      };
      await grabAll(imgs, offset);
      for (const [i, editText] of edits.entries()) {
        await savePartial();
        const step = offset + i + 1;
        checkAborted(signal);
        if (P.closeOverlays) await P.closeOverlays(ctx, signal);
        currentStep = `修改 ${step}/${total}`; setStatus(`多轮修图 ${step}/${total}`);
        log(`多轮修图 ${step}/${total}：${editText.slice(0, 60)}${editText.length > 60 ? "…" : ""}`);
        const base = responses().length;
        await sendPrompt({ ...job, prompt: editText, prompt_single_line: norm(editText) }, signal);
        currentStep = `等待修改 ${step} 出图`;
        const stepImgs = await waitForImages(base, job.timeout_sec || 240, signal);
        stepImgs.forEach((img) => seenImages.add(img.currentSrc || img.src));
        currentStep = `回传修改 ${step}`;
        await grabAll(stepImgs, step);
      }
      checkAborted(signal);
      await flushLogs();
      const res = await api("/api/runner/complete", { job_id: job.job_id, images, worker_id: WORKER_ID });
      syncStatusMeta(res);
      if (res.ignored) log(`⚠ 任务 ${job.label} 已被忽略（服务端状态：${res.status}）`);
      else log(`✔ 已保存：${(res.result_paths || []).join(", ")}${res.result_sizes ? `（${res.result_sizes.join("；")}）` : ""}`);
      clearPending();
      await flushLogs();
    } finally {
      jobAbort = null;
      currentJob = null;
    }
  }

  async function reportFail(job, err) {
    clearPending();
    try { sessionStorage.setItem("gwb_dirty", "1"); } catch (_) {}
    const code = err.code || "error";
    log(`✘ ${code}：${err.message}`);
    try {
      const body = { job_id: job.job_id, error: err.message, code, retryable: err.retryable !== false, step: currentStep, snapshot: snapshot(err), worker_id: WORKER_ID };
      if (err.resetAt) { body.pause_until = err.resetAt / 1000; log(`额度预计 ${new Date(err.resetAt).toLocaleString()} 恢复`); }
      const res = await api("/api/runner/fail", body);
      syncStatusMeta(res);
      if (res.paused) log(`${res.worker_paused ? "本窗口已暂停（不影响其他账号）" : "执行器已暂停"}：${res.pause_reason}`);
      if (res.snapshot_path) log(`现场已保存：${res.snapshot_path}`);
      if (res.run_diagnose) {
        // 连续因页面元素失败：就地跑一次诊断，把当时页面结构存下来，方便对照改选择器
        try { await diagnose("auto", { job_id: job.job_id, code, step: currentStep, fail_streak: res.fail_streak }); }
        catch (e) { log(`自动诊断出错：${e.message}`); }
      }
    } catch (e) { log(`回报失败也失败了：${e.message}`); }
    currentJob = null;
  }

  async function loop() {
    if (loopActive) return;
    loopActive = true;
    let idleNoted = false;
    try {
      while (running) {
        if (busy) { await sleep(500); continue; }
        busy = true;
        try {
          let task, resume = null;
          const pending = getPending();
          if (pending && pending.provider === P.id && Date.now() - pending.ts < 10 * 60000) {
            if ((pending.phase === "opening" || pending.phase === "temp_clicked") && (pending.tries || 0) <= 3) {
              task = await api(`/api/runner/resume/${encodeURIComponent(pending.job_id)}?provider=${encodeURIComponent(P.id)}&inline_refs=0&worker_id=${encodeURIComponent(WORKER_ID)}`);
              clearPending();
              syncStatusMeta(task);
              if (task.has_task) resume = { tries: pending.tries || 0, phase: pending.phase };
              else { log(`刷新前的任务 ${pending.label} 已不在执行中，领取新任务`); task = null; }
            } else {
              log(`任务 ${pending.label} 执行中页面被刷新，退回队列（不计失败次数）`);
              const failRes = await api("/api/runner/fail", { job_id: pending.job_id, error: "执行中页面被刷新", code: "interrupted", retryable: true, worker_id: WORKER_ID });
              syncStatusMeta(failRes);
              clearPending();
            }
          } else if (pending) clearPending();
          if (!task) task = await api(`/api/runner/next?provider=${encodeURIComponent(P.id)}&inline_refs=0&worker_id=${encodeURIComponent(WORKER_ID)}`);
          syncStatusMeta(task);
          if (task.selectors_rev !== undefined && task.selectors_rev !== selectorsRev) await loadSelectors();
          if (!task.has_task) {
            if (task.paused) {
              const until = task.paused_until ? `，预计 ${new Date(task.paused_until * 1000).toLocaleTimeString()} 恢复` : "";
              setStatus(`${task.worker_paused ? "本窗口已暂停" : "已暂停"}：${task.reason || ""}${until}`);
            } else {
              setStatus(`队列空闲（${P.id}），等待新任务…`);
              if (!idleNoted) log(`队列为空（${P.id}），继续监听`);
            }
            idleNoted = true;
            await sleep(5000);
            continue;
          }
          idleNoted = false;
          try { await runJob(task, resume); }
          catch (err) { await reportFail(task, err); await sleep(err.code === "quota" || err.code === "challenge" ? 3000 : 4000); }
          await sleep(P.postJobDelayMs || 2000);
        } catch (err) {
          setStatus("本地服务连接失败，重试中…");
          log(err.message);
          await sleep(8000);
        } finally { busy = false; }
      }
      setStatus("已停止");
    } finally {
      loopActive = false;
    }
  }

  function start() {
    if (running) return;
    running = true; sessionStorage.setItem(RUN_FLAG, "1");
    ui.toggle.textContent = "停止";
    api("/api/health").then((h) => log(`插件 v${VERSION} [${P.id}/${WORKER_ID}] 已连接本地服务 v${h.version}：${h.workspace}`)).catch((e) => log(e.message));
    loop();
  }
  function stop() {
    running = false; sessionStorage.removeItem(RUN_FLAG);
    ui.toggle.textContent = "开始";
    setStatus("停止中（当前任务结束后停止）");
  }

  ui.toggle.onclick = () => (running ? stop() : start());
  $(".gwb-diag").onclick = () => { if (busy && currentJob) return log("任务执行中，结束后再诊断"); diagnose().catch((e) => log(`诊断出错：${e.message}`)); };
  $(".gwb-copy").onclick = async () => {
    try { await navigator.clipboard.writeText(ui.log.textContent); log("日志已复制到剪贴板"); }
    catch (_) { log("复制失败，可直接发 bridge_workspace/logs/ 下的日志文件"); }
  };
  $(".gwb-clear").onclick = () => clearLogs();
  $(".gwb-skip").onclick = () => {
    if (!currentJob || !jobAbort) return log("当前没有任务");
    log(`正在退回当前任务 ${currentJob.label}…`);
    jobAbort.abort(Object.assign(new Error("手动退回"), { code: "manual", retryable: true }));
  };

  chrome.storage.local.get(DEFAULTS, (stored) => {
    cfg = { ...DEFAULTS, ...stored };
    $(".gwb-url").value = cfg.bridgeUrl;
    $(".gwb-auto").checked = cfg.autoStart;
    $(".gwb-token").value = cfg.bridgeToken || "";
    $(".gwb-token").onchange = (e) => { cfg.bridgeToken = e.target.value.trim(); chrome.storage.local.set({ bridgeToken: cfg.bridgeToken }); log(cfg.bridgeToken ? "已设置访问口令" : "已清除访问口令"); };
    $(".gwb-url").onchange = (e) => { cfg.bridgeUrl = e.target.value.trim(); chrome.storage.local.set({ bridgeUrl: cfg.bridgeUrl }); log(`服务地址：${cfg.bridgeUrl}`); };
    $(".gwb-auto").onchange = (e) => { cfg.autoStart = e.target.checked; chrome.storage.local.set({ autoStart: cfg.autoStart }); };
    loadSelectors();
    api(`/api/status?provider=${encodeURIComponent(P.id)}`).then((s) => syncStatusMeta(s)).catch(() => {});
    api(`/api/runner/selectors/defaults?provider=${encodeURIComponent(P.id)}`, DEFAULT_SEL).catch(() => {});
    const wanted = cfg.autoStart || sessionStorage.getItem(RUN_FLAG) === "1" || /[?&]bridge=1/.test(location.search);
    if (wanted) start();
  });
})();
