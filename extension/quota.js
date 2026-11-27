// 从 Gemini 的限额提示里读出「什么时候恢复」，返回毫秒时间戳；读不出返回 0。
// 时间按浏览器本地时区理解（Gemini 页面显示的就是本地时间）。
(function (root) {
  function parseQuotaReset(text, now) {
    const s = String(text || "").replace(/\u00a0/g, " ");
    const base = now instanceof Date ? new Date(now.getTime()) : new Date(now || Date.now());

    // 1) 相对时间：in/after/wait 3 hours / 45 minutes / 30 seconds / 3 小时后 / 2小时30分钟后
    let m = s.match(/(?:in|after|wait)\s+(?:about\s+)?(\d+)\s*(hours?|hrs?|h)\b(?:\s*(?:and\s*)?(\d+)\s*(?:minutes?|mins?|m)\b)?/i);
    if (m) return base.getTime() + (+m[1] * 60 + (+m[3] || 0)) * 60000;
    m = s.match(/(?:in|after|wait)\s+(?:about\s+)?(\d+)\s*(?:minutes?|mins?)\b/i);
    if (m) return base.getTime() + +m[1] * 60000;
    m = s.match(/(?:in|after|wait)\s+(?:about\s+)?(\d+)\s*(?:seconds?|secs?)\b/i);
    if (m) return base.getTime() + +m[1] * 1000;
    m = s.match(/(\d+)\s*(?:个)?\s*小时\s*(?:(\d+)\s*分(?:钟)?)?\s*(?:后|之后|以后)/);
    if (m) return base.getTime() + (+m[1] * 60 + (+m[2] || 0)) * 60000;
    m = s.match(/(\d+)\s*分(?:钟)?\s*(?:后|之后|以后)/);
    if (m) return base.getTime() + +m[1] * 60000;
    m = s.match(/(\d+)\s*秒(?:钟)?\s*(?:后|之后|以后)/);
    if (m) return base.getTime() + +m[1] * 1000;

    // 2) 绝对时间：resets 07:42 / at 7:42 PM / tomorrow at 9 AM / 明天 07:42 / 下午 3:05 重置
    const tomorrow = /tomorrow|明天|明日/i.test(s);
    m = s.match(/(上午|早上|凌晨|中午|下午|晚上)?\s*(\d{1,2})[:：](\d{2})\s*(am|pm|a\.m\.|p\.m\.)?/i);
    let h, min;
    if (m) {
      h = +m[2]; min = +m[3];
      const ap = (m[4] || "").toLowerCase().replace(/\./g, "");
      const cn = m[1] || "";
      if ((ap === "pm" || /下午|晚上/.test(cn)) && h < 12) h += 12;
      if (cn === "中午" && h < 11) h += 12;
      if ((ap === "am" || /凌晨|上午|早上/.test(cn)) && h === 12) h = 0;
    } else {
      m = s.match(/\b(\d{1,2})\s*(am|pm|a\.m\.|p\.m\.)/i);
      if (!m) return 0;
      h = +m[1] % 12; min = 0;
      if (/p/i.test(m[2])) h += 12;
    }
    if (h > 23 || min > 59) return 0;
    const t = new Date(base.getTime());
    t.setHours(h, min, 0, 0);
    if (tomorrow && t.getDate() === base.getDate()) t.setDate(t.getDate() + 1);
    if (t.getTime() <= base.getTime()) t.setDate(t.getDate() + 1);   // 已过的时刻 = 明天这个点
    return t.getTime();
  }
  root.GWB_parseQuotaReset = parseQuotaReset;
  if (typeof module !== "undefined") module.exports = { parseQuotaReset };
})(typeof window !== "undefined" ? window : globalThis);
