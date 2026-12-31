// Gemini (gemini.google.com) 站点适配器（默认站点）。
window.GWB_PROVIDER = {
  id: "gemini",
  title: "Gemini Web Bridge",
  referrer: "https://gemini.google.com/",
  postJobDelayMs: 2000,
  chatScopeSelector: "model-response, user-query, #gwb-hud",
  userMessageSelector: "user-query",
  // Nano Banana 3（2026-12）一次出多张、逐张渲染：必须等生成结束、占位消失，且图片集合 3 秒不变
  requireIdleBeforeImage: true,
  imageStableMs: 3000,

  homeUrl() {
    const m = location.pathname.match(/^(\/u\/\d+)\//);
    return `${location.origin}${m ? m[1] : ""}/app`;
  },

  hasDirtyComposer(ctx) {
    const previews = typeof ctx.previewCount === "function" ? ctx.previewCount() : 0;
    const ed = ctx.editor && ctx.editor();
    const txt = ed ? ctx.norm(ed.value ?? ed.innerText) : "";
    let dirtyFlag = false;
    try { dirtyFlag = sessionStorage.getItem("gwb_dirty") === "1"; } catch (_) {}
    return previews > 0 || txt.length > 0 || dirtyFlag;
  },

  isBlankChat(ctx) {
    return !ctx.responses().length && !/\/app\/[0-9a-z_-]{6,}/i.test(location.pathname) && !this.hasDirtyComposer(ctx);
  },

  tempButton(ctx) {
    return ctx.q(ctx.S.tempChat, document, ctx.outsideChat) || ctx.byText(ctx.S.tempChatText, document, ctx.outsideChat);
  },

  tempState(ctx) {
    const btn = this.tempButton(ctx);
    const holder = btn && btn.closest("[data-test-id*='temp-chat']");
    const els = [btn, holder].filter(Boolean);
    const btnLabel = btn ? `${btn.getAttribute("aria-label") || ""} ${btn.getAttribute("mattooltip") || ""}`.trim() : "";
    const explicitOn = els.some((el) =>
      el.getAttribute("aria-pressed") === "true" || el.getAttribute("aria-checked") === "true" ||
      /(^|\s)(active|selected|checked|is-on|toggled)(\s|$)/i.test(typeof el.className === "string" ? el.className : "") ||
      /关闭临时|退出临时|结束临时|turn off temporary|exit temporary|leave temporary/i.test(`${el.getAttribute("aria-label") || ""} ${el.getAttribute("mattooltip") || ""}`));
    const explicitOff = !explicitOn && !!btn && (
      els.some((el) => el.getAttribute("aria-pressed") === "false" || el.getAttribute("aria-checked") === "false") ||
      /^(开启|启动|打开)临时|^(turn on|start|enable) temporary/i.test(btnLabel)
    );
    let bannerMatch = false;
    if (!explicitOn && !explicitOff) {
      const mainScope = document.querySelector("[data-test-id='chat-container'], chat-window, main") || document.body;
      bannerMatch = ctx.S.tempActiveText.test((mainScope.innerText || "").slice(0, 12000));
    }
    const active = explicitOn || (!explicitOff && (/temp/i.test(location.search + location.hash) || bannerMatch));
    return { active, detail: `按钮 ${btn ? ctx.describe(btn) : "无"}${holder && holder !== btn ? ` 容器 ${ctx.describe(holder)}` : ""}，地址 ${location.pathname}${location.search}` };
  },

  tempActive(ctx) {
    return this.tempState(ctx).active;
  },

  async reloadToHome(job, tries, why, signal, ctx) {
    ctx.checkAborted(signal);
    ctx.log(`${why}，整页打开新对话页（第 ${tries} 次）`);
    ctx.setPending({ job_id: job.job_id, label: job.label, phase: "opening", tries });
    await ctx.flushLogs();
    location.assign(this.homeUrl());
    await ctx.sleep(60000, signal);
  },

  async closeOverlays(ctx, signal) {
    for (let i = 0; i < 3; i++) {
      const ov = ctx.q(ctx.S.overlay || [], document, (el) => !el.closest("#gwb-hud"));
      if (!ov) return;
      ctx.log(`关闭遮挡的编辑器/灯箱：${ctx.describe(ov)}`);
      const close = ctx.q(ctx.S.overlayCloseButton || [], ov);
      if (close) ctx.realClick(close);
      else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
      await ctx.sleep(800, signal);
    }
  },

  async clearDirtyComposer(ctx, signal) {
    try { sessionStorage.removeItem("gwb_dirty"); } catch (_) {}
    const area = ctx.inputArea ? ctx.inputArea() : document;
    const removeBtns = [...area.querySelectorAll("button[aria-label^='移除'], button[aria-label^='Remove'], [data-test-id='attachment-tile'] button[aria-label*='移除'], [data-test-id='attachment-tile'] button[aria-label*='Remove']")].filter(ctx.visible);
    for (const b of removeBtns) {
      ctx.realClick(b);
      await ctx.sleep(120, signal);
    }
    const ed = ctx.editor && ctx.editor();
    if (ed && ctx.norm(ed.value ?? ed.innerText).length > 0) {
      await this.clearEditorContent(ed, ctx, signal);
    }
  },

  async openFreshChat(job, tries, signal, ctx) {
    await this.closeOverlays(ctx, signal);
    if (!this.isBlankChat(ctx)) {
      const notWordmark = (el) => ctx.outsideChat(el) && !el.closest("[data-test-id='side-nav-sparkle-button']");
      const rawBtn = ctx.q(ctx.S.newChat, document, notWordmark) || ctx.byText(ctx.S.newChatText, document, notWordmark);
      const btn = (rawBtn && rawBtn.matches("a, button, [role='button']"))
        ? rawBtn
        : (rawBtn && rawBtn.querySelector("a, button, [role='button'], [tabindex='0']")) || rawBtn;
      if (btn) {
        try { sessionStorage.removeItem("gwb_dirty"); } catch (_) {}
        ctx.log(`点击「发起新对话」${ctx.describe(btn)}`);
        await ctx.flushLogs();
        ctx.realClick(btn);
        await ctx.waitFor(() => !ctx.responses().length && !/\/app\/[0-9a-z_-]{6,}/i.test(location.pathname), 2200, 200, signal);
      }
      if (!ctx.responses().length && !/\/app\/[0-9a-z_-]{6,}/i.test(location.pathname) && this.hasDirtyComposer(ctx)) {
        await this.clearDirtyComposer(ctx, signal);
      }
      if (!this.isBlankChat(ctx)) {
        if (tries < 3) return this.reloadToHome(job, tries + 1, btn ? "新对话未清空残留状态" : "边栏收起或未找到「发起新对话」按钮", signal, ctx);
        ctx.log("⚠ 打不开新对话，尝试就地清空输入区后继续");
        await this.clearDirtyComposer(ctx, signal);
      }
    }
    if (!job.temporary_chat) return;
    if (this.tempActive(ctx)) { ctx.log("已在临时对话中"); return; }
    // 临时对话按钮比输入框晚渲染，最多等 12 秒
    const tbtn = await ctx.waitFor(() => this.tempButton(ctx), 12000, 300, signal);
    if (!tbtn) {
      if (tries < 3) return this.reloadToHome(job, tries + 1, "新对话页没出现「临时对话」按钮", signal, ctx);
      const msg = "没找到「临时对话」按钮";
      if (ctx.cfg.strictTemporary) throw Object.assign(new Error(msg), { code: "temporary_chat", retryable: false });
      ctx.log(`⚠ ${msg}，改用普通新对话`);
      return;
    }
    ctx.log(`点击「临时对话」${ctx.describe(tbtn)}（页面可能整页刷新，刷新后自动续做）`);
    ctx.setPending({ job_id: job.job_id, label: job.label, phase: "temp_clicked", tries });
    await ctx.flushLogs();
    ctx.realClick(tbtn);
    const ok = await ctx.waitFor(() => this.tempActive(ctx), 5000, 300, signal);
    ctx.log(ok ? "已开启临时对话（页面未刷新）" : `点了临时对话，状态未确认：${this.tempState(ctx).detail}`);
  },

  async prepareBeforeSend() {},

  selectAllInEditor(ed) {
    ed.focus();
    try {
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(ed);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch (_) {}
  },

  async clearEditorContent(ed, ctx, signal) {
    if (ed instanceof HTMLTextAreaElement) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ed, "");
      ed.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward", data: null }));
      return;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!ctx.norm(ed.innerText).length) return;
      this.selectAllInEditor(ed);
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
      ed.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "deleteContentBackward" }));
      ed.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", code: "Backspace", keyCode: 8, which: 8, bubbles: true }));
      await ctx.sleep(70, signal);
    }
  },

  async writePrompt(ed, text, ctx, signal) {
    ed.focus();
    if (ed instanceof HTMLTextAreaElement) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ed, text);
      ed.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      return ctx.norm(ed.value);
    }
    const isLexical = ed.getAttribute("data-lexical-editor") === "true" || !!ed.querySelector("[data-lexical-text]");
    if (ctx.norm(ed.innerText).length > 0) {
      await this.clearEditorContent(ed, ctx, signal);
    }
    const matchesLen = () => {
      const n = ctx.norm(ed.innerText).length;
      return n >= text.length * 0.85 && n <= text.length * 1.18;
    };
    if (isLexical) {
      // Lexical 编辑器通过 ClipboardEvent('paste') 单事务异步刷新 DOM，禁止直接 replaceChildren 破坏其虚拟树
      this.selectAllInEditor(ed);
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      ed.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      if (await ctx.waitFor(matchesLen, 1200, 40, signal)) {
        return ctx.norm(ed.innerText);
      }
      await this.clearEditorContent(ed, ctx, signal);
      this.selectAllInEditor(ed);
      document.execCommand("insertText", false, text);
      await ctx.waitFor(matchesLen, 1200, 40, signal);
      return ctx.norm(ed.innerText);
    }
    this.selectAllInEditor(ed);
    document.execCommand("selectAll", false, null);
    document.execCommand("delete", false, null);
    const ok = document.execCommand("insertText", false, text);
    if (!ok || !(await ctx.waitFor(matchesLen, 600, 40, signal))) {
      const p = document.createElement("p");
      p.textContent = text;
      ed.replaceChildren(p);
      ed.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      await ctx.sleep(50, signal);
    }
    return ctx.norm(ed.value ?? ed.innerText);
  },

  isGenerating(ctx) {
    return !!ctx.q(ctx.S.stopButton);
  },

  // 回复里还有图片占位/加载圈。生成已结束但占位残留超过 25 秒则不再等（防止某个常驻元素误判卡死）
  isImageBusy(last, ctx) {
    const busy = !!last && ctx.qAll(ctx.S.imageLoading || [], last).some(ctx.visible);
    if (!busy || this.isGenerating(ctx)) { this._busySince = 0; return busy; }
    this._busySince = this._busySince || Date.now();
    if (Date.now() - this._busySince < 25000) return true;
    if (!this._busyWarned) { this._busyWarned = true; ctx.log("⚠ 图片占位 25 秒未消失，按已完成处理（若误判，请发诊断报告）"); }
    return false;
  },

  checkChallenge() {
    return null;
  },

  upgradeUrl(src) {
    // googleusercontent 图片地址末尾的 =s1024-xxx / =w800-h600 之类是缩放参数，换成 =s0 取原尺寸
    return /googleusercontent\.com/.test(src) ? src.replace(/=[swh]\d+[^/?#]*$/, "=s0") : src;
  },

  grabAttempts(img, src, ctx, job) {
    const grabMode = (job && job.metadata && job.metadata.grab_mode) || "";
    const dlAttempt = ["官方下载按钮", (signal) => ctx.grabViaDownloadButton(img, signal)];
    const pageAttempts = [];
    if (src.startsWith("blob:")) {
      pageAttempts.push(["页面 blob（预览尺寸）", async () => ({ dataUrl: await ctx.blobToDataUrl(src) })]);
    } else {
      const big = this.upgradeUrl(src);
      if (big !== src) pageAttempts.push(["原尺寸 =s0", () => ctx.fetchViaBg(big)]);
      pageAttempts.push(["页面显示图", () => ctx.fetchViaBg(src)]);
    }
    // 非透明白底工作流可指定 metadata.grab_mode="blob_first" 直接 0.1s 取 1248×832 原生预览，彻底避开后台窗口下载拦截与串图
    if (grabMode === "blob_first") {
      return [...pageAttempts, dlAttempt];
    }
    // 默认先走这张图自己的「下载完整尺寸」：Nano Banana 3 的透明背景只有下载文件才是带透明通道的 PNG
    return [dlAttempt, ...pageAttempts];
  },

  diagnoseExtras(r, add, ctx) {
    const nc = ctx.probe(ctx.S.newChat, document, ctx.outsideChat);
    const ncText = !nc.ok && ctx.byText(ctx.S.newChatText, document, ctx.outsideChat);
    add("newChat", "新对话按钮", nc.ok ? nc : ncText ? { ok: true, element: ctx.describe(ncText), note: "文字匹配" } : { ok: false }, true);
    const tc = ctx.probe(ctx.S.tempChat, document, ctx.outsideChat);
    const tcText = !tc.ok && ctx.byText(ctx.S.tempChatText, document, ctx.outsideChat);
    const inChat = ctx.responses().length > 0;
    add("tempChat", "临时对话按钮", tc.ok ? tc : tcText ? { ok: true, element: ctx.describe(tcText), note: "文字匹配" }
      : { ok: false, note: inChat ? "当前在对话页，该按钮只在空白新对话页出现；点「新对话」后再诊断一次" : "空白新对话页上也没找到" }, !inChat);
    add("tempActive", "当前是否临时对话", { ok: this.tempActive(ctx), note: this.tempActive(ctx) ? "是" : "否（仅提示）" }, false);
    const ov = ctx.q(ctx.S.overlay || [], document, (el) => !el.closest("#gwb-hud"));
    add("overlay", "编辑器/灯箱遮挡", { ok: !ov, note: ov ? `有：${ctx.describe(ov)}` : "无" }, false);
    if (/\/images(\/|$)/.test(location.pathname)) ctx.log("· 当前在「图片」画廊页（/images）；插件按 /app 对话页流程跑，请在 /app 对话页诊断");
  },

  // 诊断：最近一条回复里每张图的容器和它自己的下载按钮（多图并排时用来校对选择器）
  async diagnoseImages(r, add, last, ctx) {
    const imgs = [...last.querySelectorAll("img")].filter((i) => i.naturalWidth >= 256);
    r.hints.response_images = [];
    for (const im of imgs.slice(0, 10)) {
      const b = ctx.ownBox(im);
      ctx.hover(b); ctx.hover(im); await ctx.sleep(400);
      r.hints.response_images.push({
        img: ctx.describe(im), src: (im.currentSrc || im.src).slice(0, 80), box: ctx.describe(b),
        download: ctx.describe(ctx.q(ctx.S.downloadButton, b) || ctx.byText(ctx.S.downloadText, b)),
        more: ctx.describe(ctx.q(ctx.S.imageMoreButton || [], b)),
        box_buttons: [...b.querySelectorAll("button, [role='button']")].filter(ctx.visible).slice(0, 12).map(ctx.describe)
      });
    }
    const n = r.hints.response_images;
    if (n.length) add("perImageDownload", "每张图自己的下载按钮", { ok: n.every((x) => x.download || x.more),
      note: `${n.filter((x) => x.download).length}/${n.length} 张找到下载按钮，${n.filter((x) => !x.download && x.more).length} 张只有「更多」菜单` }, false);
  }
};
