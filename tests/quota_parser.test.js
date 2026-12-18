// node tests/quota_parser.test.js —— 额度恢复时间解析
const assert = require("assert");
const { parseQuotaReset } = require("../extension/quota.js");
const now = new Date(2026, 10, 25, 15, 0, 0);          // 本地时间 2026-11-25 15:00
const at = (d, h, m) => new Date(2026, 10, d, h, m, 0).getTime();
const cases = [
  ["You've reached your limit. Your limit resets 07:42.", at(26, 7, 42)],
  ["limit resets at 7:42 PM", at(25, 19, 42)],
  ["You can create more images tomorrow at 9:05 AM", at(26, 9, 5)],
  ["can create more images as soon as 8 pm", at(25, 20, 0)],
  ["Try again in 3 hours", now.getTime() + 3 * 3600e3],
  ["try again in 2 hours and 15 minutes", now.getTime() + 135 * 60e3],
  ["in 45 minutes", now.getTime() + 45 * 60e3],
  ["已达到限额，将于 07:42 重置", at(26, 7, 42)],
  ["额度将在下午 4:30 重置", at(25, 16, 30)],
  ["明天 08:00 后可以继续生成", at(26, 8, 0)],
  ["请在 2 小时 30 分钟后再试", now.getTime() + 150 * 60e3],
  ["请 40 分钟后再试", now.getTime() + 40 * 60e3],
  ["You've reached your image generation limit.", 0],
];
let failed = 0;
for (const [text, want] of cases) {
  const got = parseQuotaReset(text, now);
  if (got !== want) { failed++; console.log(`FAIL ${text}\n  want ${new Date(want)}\n  got  ${new Date(got)}`); }
}
assert.strictEqual(failed, 0);
console.log(`ok ${cases.length} cases`);
