(() => {
  if (window.__GWB_RUNNER__) return;
  window.__GWB_RUNNER__ = true;

  const S = window.GWB_SELECTORS;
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
  const DEFAULTS = { bridgeUrl: "http://127.0.0.1:8765", autoStart: false, strictTemporary: false };
  const RUN_FLAG = "gwb_running";           // sessionStorage：页面刷新后自动续跑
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
    const options = body === undefined ? { method: "GET" } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    const res = await bg({ action: "BRIDGE_FETCH", url: cfg.bridgeUrl.replace(/\/$/, "") + path, options });
    if (!res || !res.success) throw new Error(`本地服务不可达：${res && res.error}`);
    if (!res.ok) throw new Error(`本地服务 HTTP ${res.status}：${JSON.stringify(res.data).slice(0, 200)}`);
    return res.data;
  }

  // ------------------------------------------------------------ HUD
  const hud = document.createElement("div");
  hud.id = "gwb-hud";
  hud.innerHTML = `
    <div class="gwb-head"><b>Gemini Web Bridge</b><span class="gwb-min" title="折叠">—</span></div>
    <div class="gwb-body">
      <div class="gwb-status">未启动</div>
      <div class="gwb-current"></div>
      <div class="gwb-log"></div>
      <div class="gwb-row">
        <button class="gwb-toggle">开始</button>
        <button class="gwb-skip" title="把当前任务退回队列">退回当前</button>
      </div>
      <div class="gwb-row">
        <button class="gwb-diag" title="逐项检测页面元素，报告存到本地并复制到剪贴板">诊断</button>
        <button class="gwb-copy" title="复制面板日志">复制日志</button>
      </div>
      <div class="gwb-row gwb-cfg">
        <input class="gwb-url" spellcheck="false"/>
        <label title="打开 Gemini 时自动开始"><input type="checkbox" class="gwb-auto"/>自动</label>
      </div>
    </div>`;
  const style = document.createElement("style");
  style.textContent = `
    #gwb-hud{position:fixed;right:16px;bottom:16px;width:340px;z-index:2147483647;background:#16171b;color:#e8e8e8;border:1px solid #4c8bf5;border-radius:10px;font:12px/1.45 system-ui,Arial;box-shadow:0 8px 28px #0009}
    #gwb-hud .gwb-head{display:flex;justify-content:space-between;padding:8px 12px;cursor:move;color:#8ab4f8}
    #gwb-hud .gwb-min{cursor:pointer;padding:0 4px}
    #gwb-hud .gwb-body{padding:0 12px 12px}
    #gwb-hud.gwb-collapsed .gwb-body{display:none}
    #gwb-hud .gwb-status{margin:2px 0 4px;font-weight:600}
    #gwb-hud .gwb-current{color:#8ab4f8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:6px}
    #gwb-hud .gwb-log{height:150px;overflow:auto;background:#0b0c0e;padding:6px;border-radius:6px;font:11px/1.4 ui-monospace,monospace;color:#9ccc65;white-space:pre-wrap}
    #gwb-hud .gwb-row{display:flex;gap:6px;margin-top:8px;align-items:center}
    #gwb-hud button{flex:1;padding:6px;border:1px solid #555;background:#26272d;color:#fff;border-radius:6px;cursor:pointer}
    #gwb-hud .gwb-url{flex:1;background:#0b0c0e;color:#ddd;border:1px solid #444;border-radius:6px;padding:4px 6px;font-size:11px}
    #gwb-hud label{white-space:nowrap;color:#aaa}`;
  document.documentElement.append(style);
  document.body.append(hud);
  const $ = (sel) => hud.querySelector(sel);
  const ui = { status: $(".gwb-status"), current: $(".gwb-current"), log: $(".gwb-log"), toggle: $(".gwb-toggle") };

  // 面板日志和未上传的日志都存在 sessionStorage（按标签页隔离），Gemini 整页刷新后自动接上
  const LOG_KEY = "gwb_log", UNSENT_KEY = "gwb_unsent", PENDING_KEY = "gwb_pending";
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
    console.log("[GWB]", msg);
    logBuffer.push(line);
    persistLog();
  }
  (() => { // 恢复刷新前的日志
    const old = sessionStorage.getItem(LOG_KEY);
    if (old) { ui.log.textContent = old; ui.log.scrollTop = ui.log.scrollHeight; }
    try { logBuffer.push(...JSON.parse(sessionStorage.getItem(UNSENT_KEY) || "[]")); } catch (_) {}
    if (old) log("—— 页面已刷新，日志已接上 ——");
  })();
  // 面板日志同步写到本地 bridge_workspace/logs/，出问题直接把文件发过来即可
  async function flushLogs() {
    if (!logBuffer.length) return;
    const lines = logBuffer.splice(0, logBuffer.length);
    try { await api("/api/runner/log", { lines, version: VERSION }); }
    catch (_) { logBuffer.unshift(...lines.slice(-300)); }
    persistLog();
  }
  setInterval(flushLogs, 3000);
  window.addEventListener("pagehide", persistLog);

  // 执行中的任务也记在 sessionStorage：开临时对话导致整页刷新后，凭它续做同一个任务
  const getPending = () => { try { return JSON.parse(sessionStorage.getItem(PENDING_KEY) || "null"); } catch (_) { return null; } };
  const setPending = (v) => sessionStorage.setItem(PENDING_KEY, JSON.stringify({ ...v, ts: Date.now() }));
  const clearPending = () => sessionStorage.removeItem(PENDING_KEY);
  const setStatus = (s) => { ui.status.textContent = s; };

  $(".gwb-min").onclick = () => hud.classList.toggle("gwb-collapsed");
  (() => { // 拖动
    const head = $(".gwb-head");
    head.onmousedown = (e) => {
      const r = hud.getBoundingClientRect(); const dx = e.clientX - r.left; const dy = e.clientY - r.top;
      const move = (ev) => { hud.style.left = `${ev.clientX - dx}px`; hud.style.top = `${ev.clientY - dy}px`; hud.style.right = "auto"; hud.style.bottom = "auto"; };
      const up = () => { document.removeEventListener("mousemove", move); document.removeEventListener("mouseup", up); };
      document.addEventListener("mousemove", move); document.addEventListener("mouseup", up);
    };
  })();

  // ------------------------------------------------------------ DOM 工具
  const visible = (el) => !!el && el.isConnected && (el.offsetParent !== null || el.getClientRects().length > 0);
  const enabled = (el) => el && !el.disabled && el.getAttribute("aria-disabled") !== "true";
  const outsideChat = (el) => !el.closest("model-response, user-query, #gwb-hud");

  function q(list, root = document, filter = () => true) {
    for (const sel of list) {
      for (const el of root.querySelectorAll(sel)) if (visible(el) && filter(el)) return el;
    }
    return null;
  }
  function qAll(list, root = document) {
    const out = new Set();
    for (const sel of list) root.querySelectorAll(sel).forEach((el) => out.add(el));
    return [...out];
  }
  function byText(regex, root = document, filter = () => true) {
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
  const responses = () => qAll(S.response).filter(outsideHud);
  function outsideHud(el) { return !el.closest("#gwb-hud"); }
  const isGenerating = () => !!q(S.stopButton);
  function sendButton() {
    return q(S.sendButton, document, enabled) ||
      [...document.querySelectorAll("button")].find((b) => visible(b) && enabled(b) && outsideChat(b) && S.sendButtonText.test(`${b.getAttribute("aria-label") || ""}`));
  }

  // ------------------------------------------------------------ 第 1 步：新的（临时）对话
  // 顺序：先到空白的新对话页（点「发起新对话」，不行就整页跳到 /app）→ 等「临时对话」按钮出现 → 点它。
  // 点临时对话可能整页刷新：点之前在 sessionStorage 记 phase=temp_clicked，刷新后直接续做，不再点第二次（否则会切回普通对话）。
  const geminiHome = () => {
    const m = location.pathname.match(/^(\/u\/\d+)\//);
    return `${location.origin}${m ? m[1] : ""}/app`;
  };
  const isBlankChat = () => !responses().length && !/\/app\/[0-9a-z_-]{6,}/i.test(location.pathname);
  const tempButton = () => q(S.tempChat, document, outsideChat) || byText(S.tempChatText, document, outsideChat);

  function tempState() {
    const btn = tempButton();
    const holder = btn && btn.closest("[data-test-id*='temp-chat']");
    const els = [btn, holder].filter(Boolean);
    const on = els.some((el) =>
      el.getAttribute("aria-pressed") === "true" || el.getAttribute("aria-checked") === "true" ||
      /(^|\s)(active|selected|checked|is-on|toggled)(\s|$)/i.test(typeof el.className === "string" ? el.className : "") ||
      /关闭临时|退出临时|结束临时|turn off temporary|exit temporary|leave temporary/i.test(`${el.getAttribute("aria-label") || ""} ${el.getAttribute("mattooltip") || ""}`));
    const active = on || /temp/i.test(location.search + location.hash) || S.tempActiveText.test(document.body.innerText.slice(0, 20000));
    return { active, detail: `按钮 ${btn ? describe(btn) : "无"}${holder && holder !== btn ? ` 容器 ${describe(holder)}` : ""}，地址 ${location.pathname}${location.search}` };
  }
  const tempActive = () => tempState().active;

  async function reloadToHome(job, tries, why, signal) {
    checkAborted(signal);
    log(`${why}，整页打开新对话页（第 ${tries} 次）`);
    setPending({ job_id: job.job_id, label: job.label, phase: "opening", tries });
    await flushLogs();
    location.assign(geminiHome());
    await sleep(60000, signal);    // 页面即将刷新，刷新后由 loop 续做
  }

  async function openFreshChat(job, tries, signal) {
    if (!isBlankChat()) {
      const btn = q(S.newChat, document, outsideChat) || byText(S.newChatText, document, outsideChat);
      if (btn) { log("点击「发起新对话」"); await flushLogs(); realClick(btn); await waitFor(isBlankChat, 6000, 300, signal); }
      if (!isBlankChat()) {
        if (tries < 3) return reloadToHome(job, tries + 1, btn ? "点了新对话但页面没变空白" : "没找到「发起新对话」按钮", signal);
        log("⚠ 打不开新对话，继续在当前对话中执行");
      }
    }
    if (!job.temporary_chat) return;
    if (tempActive()) { log("已在临时对话中"); return; }
    // 临时对话按钮比输入框晚渲染，最多等 12 秒
    const tbtn = await waitFor(tempButton, 12000, 300, signal);
    if (!tbtn) {
      if (tries < 3) return reloadToHome(job, tries + 1, "新对话页没出现「临时对话」按钮", signal);
      const msg = "没找到「临时对话」按钮";
      if (cfg.strictTemporary) throw Object.assign(new Error(msg), { code: "temporary_chat", retryable: false });
      log(`⚠ ${msg}，改用普通新对话`);
      return;
    }
    log(`点击「临时对话」${describe(tbtn)}（页面可能整页刷新，刷新后自动续做）`);
    setPending({ job_id: job.job_id, label: job.label, phase: "temp_clicked", tries });
    await flushLogs();
    realClick(tbtn);
    const ok = await waitFor(tempActive, 5000, 300, signal);
    log(ok ? "已开启临时对话（页面未刷新）" : `点了临时对话，状态未确认：${tempState().detail}`);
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
  async function tryFileInput(files, signal) {
    let input = document.querySelector("input[type='file']");
    if (!input) {
      const menu = q(S.uploadMenuButton); if (menu) { realClick(menu); await sleep(800, signal); }
      input = document.querySelector("input[type='file']");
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
    // 等上传转圈结束、发送按钮可用
    await waitFor(() => !uploadBusy(), 60000, 400, signal);
    await sleep(800, signal);
  }

  // ------------------------------------------------------------ 第 3 步：写入提示词并发送
  const norm = (s) => String(s || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  function writePrompt(ed, text) {
    ed.focus();
    if (ed instanceof HTMLTextAreaElement) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ed, text);
      ed.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    } else {
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
      const ok = document.execCommand("insertText", false, text);
      if (!ok || norm(ed.innerText).length < text.length * 0.8) {
        const p = document.createElement("p"); p.textContent = text;
        ed.replaceChildren(p);
        ed.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      }
    }
    return norm(ed.value ?? ed.innerText);
  }

  async function sendPrompt(prompt, signal) {
    const ed = await waitFor(editor, 30000, 400, signal);
    if (!ed) throw Object.assign(new Error("没找到 Gemini 输入框"), { code: "editor" });
    const text = norm(prompt);
    const actual = writePrompt(ed, text);
    const ratio = actual.length / Math.max(1, text.length);
    if (ratio < 0.8 || !actual.startsWith(text.slice(0, 24))) {
      throw Object.assign(new Error(`提示词写入校验失败（${actual.length}/${text.length}）`), { code: "editor" });
    }
    log(`提示词已写入（${actual.length}/${text.length} 字）`);
    const btn = await waitFor(sendButton, 60000, 500, signal);
    if (!btn) throw Object.assign(new Error("发送按钮一直不可用（可能参考图仍在上传）"), { code: "send" });
    await sleep(500, signal);
    const before = responses().length;
    realClick(btn);
    // 确认真的发出去了：出现新回复或开始生成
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
        if (img.tagName === "IMG" && img.complete && img.naturalWidth >= 256 && img.naturalHeight >= 256 && key && !seenImages.has(key) && !img.closest("user-query")) found.add(img);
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
          if (Date.now() - t0 > timeoutSec * 1000) return done(reject, Object.assign(new Error(`等待生成图超时（${timeoutSec}s）`), { code: "timeout" }));
          setStatus(`Gemini 生图中… ${Math.round((Date.now() - t0) / 1000)}s`);
          const fresh = responses().slice(baseline);
          const last = fresh[fresh.length - 1];
          if (!last) return;
          const text = norm(last.innerText);
          if (S.quotaText.test(text)) {
            const resetAt = window.GWB_parseQuotaReset(text);
            return done(reject, Object.assign(new Error(text.slice(0, 200)), { code: "quota", resetAt }));
          }
          const imgs = candidateImages(last);
          if (imgs.length) {
            // 图片集合 2.5 秒内不再变化才算稳定（占位图会被高清图替换）
            const key = imgs.map((i) => i.currentSrc || i.src).join("|");
            if (key !== lastKey) {
              lastKey = key;
              clearTimeout(stableTimer);
              stableTimer = setTimeout(() => {
                const now = candidateImages(last);
                if (now.length) done(resolve, now);
                else { stableTimer = null; lastKey = ""; }
              }, 2500);
            }
            return;
          }
          if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; lastKey = ""; }
          if (!isGenerating()) {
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
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "aria-label", "class"] });
      const tick = setInterval(check, 2000);
      check();
    });
  }

  function upgradeUrl(src) {
    // googleusercontent 图片地址末尾的 =s1024-xxx / =w800-h600 之类是缩放参数，换成 =s0 取原尺寸
    return /googleusercontent\.com/.test(src) ? src.replace(/=[swh]\d+[^/?#]*$/, "=s0") : src;
  }

  async function blobToDataUrl(src) {
    const blob = await (await fetch(src)).blob();
    return await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
  }

  async function imageSize(dataUrl) {
    try {
      const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
      const size = `${bmp.width}×${bmp.height}`; bmp.close?.(); return size;
    } catch (_) { return "?"; }
  }

  async function fetchViaBg(url) {
    const res = await bg({ action: "FETCH_IMAGE", url });
    if (res && res.success && res.size > 1000) return res;
    throw new Error((res && res.error) || "空响应");
  }

  // 兜底：悬停图片 → 点 Gemini 自带的下载按钮 → 后台截住这次下载拿地址
  async function grabViaDownloadButton(img) {
    const box = S.imageContainer.map((sel) => img.closest(sel)).find(Boolean) || img.parentElement;
    for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "mousemove"]) {
      box.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      img.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
    }
    await sleep(600);
    const scope = img.closest(S.response.join(",")) || box;
    const btn = await waitFor(() => q(S.downloadButton, box) || q(S.downloadButton, scope) || byText(S.downloadText, scope), 4000, 300);
    if (!btn) throw new Error("没找到下载按钮");
    const captured = bg({ action: "CAPTURE_DOWNLOAD", timeoutMs: 30000 });
    await sleep(150);
    realClick(btn);
    const res = await captured;
    if (!res || !res.success) throw new Error(`${(res && res.error) || "没有捕获到下载"}${res && res.host ? `（${res.host}）` : ""}`);
    if (res.local_path) {
      log(`官方下载已落到本机（来源 ${res.host}${res.fetchError ? `，后台直取失败：${res.fetchError}` : ""}），交给本地服务读取`);
      return { localPath: res.local_path };
    }
    if (res.dataUrl) return res;
    if (res.url && res.url.startsWith("data:")) return { dataUrl: res.url };
    throw new Error(`下载地址无法读取（${res.host}）`);
  }

  async function grab(img) {
    const src = img.currentSrc || img.src;
    if (src.startsWith("data:")) return { data_url: src };
    const attempts = [];
    if (src.startsWith("blob:")) {
      // 页面上的 blob 是预览图（如 1126×928），完整尺寸要走官方下载按钮
      attempts.push(["官方下载按钮", () => grabViaDownloadButton(img)]);
      attempts.push(["页面 blob（预览尺寸）", async () => ({ dataUrl: await blobToDataUrl(src) })]);
    } else {
      const big = upgradeUrl(src);
      if (big !== src) attempts.push(["原尺寸 =s0", () => fetchViaBg(big)]);
      attempts.push(["官方下载按钮", () => grabViaDownloadButton(img)]);
      attempts.push(["页面显示图", () => fetchViaBg(src)]);
    }
    for (const [name, fn] of attempts) {
      try {
        const res = await fn();
        if (res.localPath) return { local_path: res.localPath, method: name };
        const dims = await imageSize(res.dataUrl);
        log(`已取回图片 ${dims}，${Math.round((res.size || res.dataUrl.length * 0.75) / 1024)} KB（${name}）`);
        return { data_url: res.dataUrl, method: name, size: dims };
      } catch (e) { log(`取图「${name}」失败：${e.message}`); }
    }
    return { url: src };   // 最后兜底：交给本地服务去下载
  }

  // ------------------------------------------------------------ 选择器热更新
  async function loadSelectors() {
    let res;
    try { res = await api("/api/selectors"); }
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
          next[k] = [...new Set([...extra, ...v])];        // 覆盖项排在前面，默认项继续兜底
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
        url: location.href, step: currentStep, code: err && err.code, message: err && err.message,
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
    const attrs = ["aria-label", "data-test-id", "mattooltip", "role", "type", "aria-pressed", "aria-checked"]
      .map((a) => el.getAttribute(a) ? `${a}="${el.getAttribute(a).slice(0, 60)}"` : "").filter(Boolean).join(" ");
    const cls = typeof el.className === "string" && el.className ? `.${el.className.trim().split(/\s+/).slice(0, 4).join(".")}` : "";
    return `<${el.tagName.toLowerCase()}${cls}${attrs ? " " + attrs : ""}>${el.tagName === "IMG" ? ` ${el.naturalWidth}×${el.naturalHeight}` : ""}`;
  }
  function probe(list, root = document, filter = () => true) {
    for (const [i, sel] of list.entries()) {
      for (const el of root.querySelectorAll(sel)) if (visible(el) && filter(el)) return { ok: true, matched: sel, index: i, element: describe(el) };
    }
    return { ok: false };
  }

  async function diagnose() {
    log("开始诊断…");
    await loadSelectors();
    const r = { version: VERSION, url: location.href, time: new Date().toISOString(), lang: document.documentElement.lang, ua: navigator.userAgent, checks: {}, hints: {} };
    const add = (name, label, res, required) => {
      r.checks[name] = { label, required, ...res };
      log(`${res.ok ? "✔" : required ? "✘" : "·"} ${label}${res.ok ? `：${res.element || res.note || ""}${res.index ? `（第 ${res.index + 1} 候选）` : ""}` : res.note ? `：${res.note}` : "：未找到"}`);
    };
    try { const h = await api("/api/health"); add("bridge", "本地服务", { ok: true, note: `v${h.version}` }, true); }
    catch (e) { add("bridge", "本地服务", { ok: false, note: e.message }, true); }

    add("editor", "输入框", probe(S.editor, document, outsideChat), true);
    const send = probe(S.sendButton);
    add("sendButton", "发送按钮", send.ok ? send : { ok: false, note: "未找到（输入框为空时可能隐藏，属正常）" }, false);
    const nc = probe(S.newChat); const ncText = !nc.ok && byText(S.newChatText);
    add("newChat", "新对话按钮", nc.ok ? nc : ncText ? { ok: true, element: describe(ncText), note: "文字匹配" } : { ok: false }, true);
    const tc = probe(S.tempChat); const tcText = !tc.ok && byText(S.tempChatText);
    const inChat = responses().length > 0;
    add("tempChat", "临时对话按钮", tc.ok ? tc : tcText ? { ok: true, element: describe(tcText), note: "文字匹配" }
      : { ok: false, note: inChat ? "当前在对话页，该按钮只在空白新对话页出现；点「新对话」后再诊断一次" : "空白新对话页上也没找到" }, !inChat);
    add("tempActive", "当前是否临时对话", { ok: tempActive(), note: tempActive() ? "是" : "否（仅提示）" }, false);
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
        const box = S.imageContainer.map((sel) => img.closest(sel)).find(Boolean) || img.parentElement;
        box.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); await sleep(600);
        const dl = probe(S.downloadButton, last);
        add("downloadButton", "下载按钮", dl.ok ? dl : { ok: false, note: "悬停后未找到" }, false);
        r.hints.image_src = (img.currentSrc || img.src).slice(0, 160);
        r.hints.image_src_upgraded = upgradeUrl(img.currentSrc || img.src).slice(0, 160);
      }
    }
    // 给改选择器用的线索：输入区附近所有按钮、页面上所有 data-test-id
    const area = editor() ? inputArea() : document.body;
    r.hints.input_area_buttons = [...area.querySelectorAll("button, [role='button']")].filter(visible).slice(0, 40).map(describe);
    r.hints.top_buttons = [...document.querySelectorAll("button, a[role='button'], [role='button']")]
      .filter((b) => visible(b) && outsideChat(b) && !area.contains(b)).slice(0, 60).map(describe);
    r.hints.data_test_ids = [...new Set([...document.querySelectorAll("[data-test-id]")].map((e) => e.getAttribute("data-test-id")))].slice(0, 120);
    r.hints.custom_tags = [...new Set([...document.querySelectorAll("*")].map((e) => e.tagName.toLowerCase()).filter((t) => t.includes("-")))].slice(0, 120);
    r.hints.input_area_html = clip(editor() ? inputArea().outerHTML : "", 20000);

    const failed = Object.entries(r.checks).filter(([, c]) => c.required && !c.ok).map(([, c]) => c.label);
    r.summary = failed.length ? `必需项未通过：${failed.join("、")}` : "必需项全部通过";
    log(`诊断结果：${r.summary}`);
    const text = JSON.stringify(r, null, 2);
    try { const res = await api("/api/runner/diagnostics", r); log(`诊断报告已保存：${res.path}`); } catch (e) { log(`报告保存失败：${e.message}`); }
    try { await navigator.clipboard.writeText(text); log("诊断报告已复制到剪贴板"); } catch (_) {}
    return r;
  }

  // ------------------------------------------------------------ 主流程
  async function runJob(job, resume) {
    currentJob = job;
    jobAbort = new AbortController();
    const signal = jobAbort.signal;
    try {
      ui.current.textContent = `${job.label} · 第 ${job.attempt} 次 · 参考图 ${job.references.length} 张`;
      currentStep = "打开新对话"; setStatus("打开新对话");
      await waitFor(editor, 20000, 400, signal);
      if (resume) await sleep(1500, signal);   // 等页面渲染完，再判断是不是空白页
      if (resume && resume.phase === "temp_clicked" && isBlankChat()) {
        // 点完临时对话后页面刷新了：这就是刚开好的临时对话，不再点按钮
        await waitFor(tempActive, 3000, 300, signal);
        const st = tempState();
        log(`页面刷新后续做任务 ${job.label}（${st.active ? "临时对话已确认" : `临时对话状态未确认：${st.detail}`}）`);
      } else {
        const tries = resume ? resume.tries || 0 : 0;
        log(resume ? `页面刷新后继续为任务 ${job.label} 打开新对话` : `领取任务 ${job.label}`);
        setPending({ job_id: job.job_id, label: job.label, phase: "opening", tries });
        await openFreshChat(job, tries, signal);
        await waitFor(editor, 20000, 400, signal);
      }
      setPending({ job_id: job.job_id, label: job.label, phase: "working" });
      currentStep = "上传参考图"; setStatus("上传参考图");
      await uploadReferences(job, signal);
      currentStep = "写入提示词"; setStatus("写入提示词");
      const baseline = responses().length;
      await sendPrompt(job.prompt_single_line || job.prompt, signal);
      currentStep = "Gemini 生图中…"; setStatus("Gemini 生图中…");
      const imgs = await waitForImages(baseline, job.timeout_sec || 240, signal);
      imgs.forEach((img) => seenImages.add(img.currentSrc || img.src));
      currentStep = "回传图片"; setStatus("回传图片");
      const images = [];
      for (const img of imgs) {
        checkAborted(signal);
        images.push(await grab(img));
      }
      checkAborted(signal);
      const res = await api("/api/runner/complete", { job_id: job.job_id, images });
      if (res.ignored) log(`⚠ 任务 ${job.label} 已被忽略（服务端状态：${res.status}）`);
      else log(`✔ 已保存：${(res.result_paths || []).join(", ")}${res.result_sizes ? `（${res.result_sizes.join("；")}）` : ""}`);
      clearPending();
    } finally {
      jobAbort = null;
      currentJob = null;
    }
  }

  async function reportFail(job, err) {
    clearPending();
    const code = err.code || "error";
    log(`✘ ${code}：${err.message}`);
    try {
      const body = { job_id: job.job_id, error: err.message, code, retryable: err.retryable !== false, step: currentStep, snapshot: snapshot(err) };
      if (err.resetAt) { body.pause_until = err.resetAt / 1000; log(`额度预计 ${new Date(err.resetAt).toLocaleString()} 恢复`); }
      const res = await api("/api/runner/fail", body);
      if (res.paused) log(`执行器已暂停：${res.pause_reason}`);
      if (res.snapshot_path) log(`现场已保存：${res.snapshot_path}`);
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
          if (pending && Date.now() - pending.ts < 10 * 60000) {
            if ((pending.phase === "opening" || pending.phase === "temp_clicked") && (pending.tries || 0) <= 3) {
              task = await api(`/api/runner/resume/${encodeURIComponent(pending.job_id)}?inline_refs=0`);
              clearPending();
              if (task.has_task) resume = { tries: pending.tries || 0, phase: pending.phase };
              else { log(`刷新前的任务 ${pending.label} 已不在执行中，领取新任务`); task = null; }
            } else {
              log(`任务 ${pending.label} 执行中页面被刷新，退回队列（不计失败次数）`);
              await api("/api/runner/fail", { job_id: pending.job_id, error: "执行中页面被刷新", code: "interrupted", retryable: true });
              clearPending();
            }
          } else if (pending) clearPending();
          if (!task) task = await api("/api/runner/next?inline_refs=0");
          if (task.selectors_rev !== undefined && task.selectors_rev !== selectorsRev) await loadSelectors();
          if (!task.has_task) {
            if (task.paused) {
              const until = task.paused_until ? `，预计 ${new Date(task.paused_until * 1000).toLocaleTimeString()} 恢复` : "";
              setStatus(`已暂停：${task.reason || ""}${until}`);
            } else {
              setStatus("队列空闲，等待新任务…");
              if (!idleNoted) log("队列为空，继续监听");
            }
            idleNoted = true;
            await sleep(5000);
            continue;
          }
          idleNoted = false;
          try { await runJob(task, resume); }
          catch (err) { await reportFail(task, err); await sleep(err.code === "quota" ? 3000 : 4000); }
          await sleep(2000);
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
    api("/api/health").then((h) => log(`插件 v${VERSION} 已连接本地服务 v${h.version}：${h.workspace}`)).catch((e) => log(e.message));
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
  $(".gwb-skip").onclick = () => {
    if (!currentJob || !jobAbort) return log("当前没有任务");
    log(`正在退回当前任务 ${currentJob.label}…`);
    jobAbort.abort(Object.assign(new Error("手动退回"), { code: "manual", retryable: true }));
  };

  chrome.storage.local.get(DEFAULTS, (stored) => {
    cfg = { ...DEFAULTS, ...stored };
    $(".gwb-url").value = cfg.bridgeUrl;
    $(".gwb-auto").checked = cfg.autoStart;
    $(".gwb-url").onchange = (e) => { cfg.bridgeUrl = e.target.value.trim(); chrome.storage.local.set({ bridgeUrl: cfg.bridgeUrl }); log(`服务地址：${cfg.bridgeUrl}`); };
    $(".gwb-auto").onchange = (e) => { cfg.autoStart = e.target.checked; chrome.storage.local.set({ autoStart: cfg.autoStart }); };
    loadSelectors();
    api("/api/runner/selectors/defaults", DEFAULT_SEL).catch(() => {});
    const wanted = cfg.autoStart || sessionStorage.getItem(RUN_FLAG) === "1" || /[?&]bridge=1/.test(location.search);
    if (wanted) start();
  });
})();
