// ChatGPT (chatgpt.com) 站点适配器。
window.GWB_PROVIDER = {
  id: "chatgpt",
  title: "ChatGPT Web Bridge",
  referrer: "https://chatgpt.com/",
  postJobDelayMs: 5000,
  chatScopeSelector: "[data-message-author-role], article[data-testid^='conversation-turn-'], #gwb-hud",
  userMessageSelector: "[data-message-author-role='user']",
  requireIdleBeforeImage: true,   // ChatGPT 生图从模糊渐进变清晰，必须等停止生成且不再模糊后再取图
  imageStableMs: 3000,

  homeUrl(temporary = false) {
    return temporary ? "https://chatgpt.com/?temporary-chat=true" : "https://chatgpt.com/";
  },

  isBlankChat(ctx) {
    return !ctx.responses().length && !/\/c\/[0-9a-z-]+/i.test(location.pathname);
  },

  tempButton(ctx) {
    return ctx.q(ctx.S.tempChat, document, ctx.outsideChat) || ctx.byText(ctx.S.tempChatText, document, ctx.outsideChat);
  },

  tempState(ctx) {
    const params = new URLSearchParams(location.search);
    const byUrl = params.get("temporary-chat") === "true";
    const btn = this.tempButton(ctx);
    const byBtn = !!btn && (
      btn.getAttribute("aria-pressed") === "true" ||
      btn.getAttribute("aria-checked") === "true" ||
      /turn off temporary|关闭临时|退出临时/i.test(`${btn.getAttribute("aria-label") || ""} ${btn.textContent || ""}`)
    );
    const byText = ctx.S.tempActiveText.test(document.body.innerText.slice(0, 12000));
    return {
      active: byUrl || byBtn || byText,
      detail: `按钮 ${btn ? ctx.describe(btn) : "无"}，地址 ${location.pathname}${location.search}`
    };
  },

  tempActive(ctx) {
    return this.tempState(ctx).active;
  },

  checkChallenge(ctx) {
    if (document.querySelector("iframe[src*='challenges.cloudflare.com'], #cf-turnstile, #challenge-form")) {
      return "检测到 Cloudflare 人机验证，请手动完成后恢复队列";
    }
    if (!ctx.editor() && ctx.S.challengeText && ctx.S.challengeText.test(document.body.innerText.slice(0, 8000))) {
      return "页面提示需要验证或登录，请手动处理后恢复队列";
    }
    return null;
  },

  async navigateFresh(job, tries, phase, temporary, why, signal, ctx) {
    ctx.checkAborted(signal);
    ctx.log(`${why}，打开新的 ChatGPT ${temporary ? "临时" : ""}对话页（第 ${tries} 次）`);
    ctx.setPending({ job_id: job.job_id, label: job.label, phase, tries });
    await ctx.flushLogs();
    location.assign(this.homeUrl(temporary));
    await ctx.sleep(60000, signal);
  },

  async openFreshChat(job, tries, signal, ctx) {
    const challenge = this.checkChallenge(ctx);
    if (challenge) throw Object.assign(new Error(challenge), { code: "challenge", retryable: true });

    // 页面还停在临时聊天地址（旧版默认或手动打开），而本任务要普通对话：先跳回普通首页
    const inTempUrl = new URLSearchParams(location.search).get("temporary-chat") === "true";
    if (!job.temporary_chat && inTempUrl) {
      if (tries < 3) return this.navigateFresh(job, tries + 1, "opening", false, "当前是临时聊天页，本任务用普通对话", signal, ctx);
      ctx.log("⚠ 退不出临时聊天页，继续当前页面执行");
    }

    if (this.isBlankChat(ctx) && (job.temporary_chat ? this.tempActive(ctx) : !inTempUrl)) {
      ctx.log(job.temporary_chat ? "已在空白临时对话中" : "已在空白新对话中");
      return;
    }

    if (job.temporary_chat) {
      if (this.isBlankChat(ctx)) {
        const tbtn = this.tempButton(ctx);
        if (tbtn) {
          ctx.log(`点击「临时聊天」${ctx.describe(tbtn)}`);
          ctx.setPending({ job_id: job.job_id, label: job.label, phase: "temp_clicked", tries });
          await ctx.flushLogs();
          ctx.realClick(tbtn);
          if (await ctx.waitFor(() => this.tempActive(ctx), 4000, 300, signal)) {
            ctx.log("已开启 ChatGPT 临时对话");
            return;
          }
        }
      }
      if (tries < 3) {
        return this.navigateFresh(job, tries + 1, "temp_clicked", true, "切换到全新临时对话", signal, ctx);
      }
      if (ctx.cfg.strictTemporary) throw Object.assign(new Error("未能进入 ChatGPT 临时对话"), { code: "temporary_chat", retryable: false });
      ctx.log("⚠ 未能确认进入临时对话，继续当前页面执行");
      return;
    }

    // 普通新对话
    const btn = ctx.q(ctx.S.newChat, document, ctx.outsideChat) || ctx.byText(ctx.S.newChatText, document, ctx.outsideChat);
    if (btn) {
      ctx.log("点击「新聊天」");
      await ctx.flushLogs();
      ctx.realClick(btn);
      await ctx.waitFor(() => this.isBlankChat(ctx), 6000, 300, signal);
    }
    if (!this.isBlankChat(ctx) && tries < 3) {
      return this.navigateFresh(job, tries + 1, "opening", false, "切换到全新对话", signal, ctx);
    }
  },

  async prepareBeforeSend(job, signal, ctx) {
    // 尽量自动启用「创建图片」工具，失败不阻断（提示词本身也能触发画图）
    try {
      const area = ctx.inputArea();
      if (ctx.S.createImageActive && ctx.q(ctx.S.createImageActive, area)) return;
      const toolsBtn = ctx.S.toolsButton && ctx.q(ctx.S.toolsButton, area);
      if (!toolsBtn) return;
      ctx.realClick(toolsBtn);
      const item = await ctx.waitFor(() => {
        for (const menu of document.querySelectorAll("[role='menu'], [role='listbox'], [data-radix-popper-content-wrapper]")) {
          const hit = ctx.byText(ctx.S.createImageText, menu);
          if (hit) return hit;
        }
        return null;
      }, 1500, 200, signal);
      if (item) {
        ctx.realClick(item);
        await ctx.sleep(400, signal);
        ctx.log("已启用 ChatGPT「创建图片」工具");
      } else {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      }
    } catch (e) {
      if (signal && signal.aborted) throw e;
    }
  },

  writePrompt(ed, text, ctx) {
    ed.focus();
    if (ed instanceof HTMLTextAreaElement) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ed, text);
      ed.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      return ctx.norm(ed.value);
    }
    // ProseMirror 富文本编辑器：优先 execCommand，不行再走 ClipboardEvent 粘贴，最后回退 DOM 替换
    document.execCommand("selectAll", false, null);
    document.execCommand("delete", false, null);
    document.execCommand("insertText", false, text);
    if (ctx.norm(ed.innerText).length < text.length * 0.8) {
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      ed.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    }
    if (ctx.norm(ed.innerText).length < text.length * 0.8) {
      const p = document.createElement("p");
      p.textContent = text;
      ed.replaceChildren(p);
      ed.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    }
    return ctx.norm(ed.innerText);
  },

  isGenerating(ctx) {
    return !!ctx.q(ctx.S.stopButton) || !!document.querySelector(".result-streaming");
  },

  isImageBusy(last, ctx) {
    if (!last) return false;
    const text = ctx.norm(last.innerText);
    if (ctx.S.imageBusyText && ctx.S.imageBusyText.test(text)) return true;
    if (ctx.qAll(ctx.S.uploadBusy, last).some(ctx.visible)) return true;
    const imgs = ctx.candidateImages(last);
    if (imgs.some((img) => {
      try { return /blur\(/i.test(getComputedStyle(img).filter || ""); } catch (_) { return false; }
    })) return true;
    return false;
  },

  upgradeUrl(src) {
    return src;
  },

  grabAttempts(img, src, ctx) {
    const attempts = [];
    attempts.push(["官方下载按钮", (signal) => ctx.grabViaDownloadButton(img, signal)]);
    if (src.startsWith("https://chatgpt.com/")) {
      attempts.push(["页面同源读取", async () => ({ dataUrl: await ctx.blobToDataUrl(src) })]);
    }
    if (src.startsWith("https://")) {
      attempts.push(["后台直取原图", () => ctx.fetchViaBg(src)]);
    } else if (src.startsWith("blob:")) {
      attempts.push(["页面 blob", async () => ({ dataUrl: await ctx.blobToDataUrl(src) })]);
    }
    return attempts;
  },

  diagnoseExtras(r, add, ctx) {
    const nc = ctx.probe(ctx.S.newChat, document, ctx.outsideChat);
    const ncText = !nc.ok && ctx.byText(ctx.S.newChatText, document, ctx.outsideChat);
    add("newChat", "新对话按钮", nc.ok ? nc : ncText ? { ok: true, element: ctx.describe(ncText), note: "文字匹配" } : { ok: false, note: "未找到（将通过跳转首页新开对话）" }, false);
    add("tempActive", "当前是否临时对话", { ok: this.tempActive(ctx), note: this.tempActive(ctx) ? "是（ChatGPT 默认用普通对话，任务指定 temporary_chat=true 时才开临时）" : "否（ChatGPT 默认普通对话，属正常）" }, false);
    const tools = ctx.S.toolsButton ? ctx.probe(ctx.S.toolsButton, ctx.inputArea()) : { ok: false };
    add("toolsButton", "工具/加号按钮", tools.ok ? tools : { ok: false, note: "未找到（可选）" }, false);
    const ch = this.checkChallenge(ctx);
    add("challenge", "人机验证/登录检查", ch ? { ok: false, note: ch } : { ok: true, note: "正常" }, true);
  }
};
