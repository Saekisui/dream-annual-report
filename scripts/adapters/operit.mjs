// Operit2 的对话导出 → 统一格式（messages.jsonl）。
// 导出：Operit2 对话里选「导出」，得到一个 operit-chat.json（archiveType: "operit.chat"）。
// 跑法：node scripts/adapters/operit.mjs 路径/operit-chat.json [更多导出…] > <目录>/messages.jsonl
//
// · Operit2 记的是毫秒级绝对时刻，不像 ChatGPT 导出那样只有世界时，所以没有时区歧义；
//   这里统一渲染成 +08:00（设备日常所在的钟）。要换，加 --tz=+09:00（按分钟偏移解析，拿不到就按 +08:00）。
// · 一个导出文件 = 一个对话；chat 用导出里的 title，没有就用文件名。
// · 只收「说给人听的话」：markdown 部分按顺序拼起来；思考、工具调用、工具返回、状态、
//   系统摘要（sender=summary/system）全部扔掉。情绪卡片标签 <silent>…</silent> 剥掉；
//   剥完一个字不剩的（纯卡片）这条不计数。
// · 重生成过的旧回答（variants）不碰，只留 baseMessage 这条现在窗口里看得见的线。
// · model 是 app 里记的模型名，去掉 provider 前缀归一（deepseek/deepseek-v4-pro → deepseek-v4-pro）。
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

const args = process.argv.slice(2);
const files = args.filter((a) => !a.startsWith('--'));
const tzArg = args.find((a) => a.startsWith('--tz='))?.slice(5);
const TZ_OFFSET_MIN = parseOffset(tzArg);

function parseOffset(name) {
  if (!name) return 480; // 默认 +08:00
  const m = /^([+-])(\d{1,2}):?(\d{2})$/.exec(name);
  if (m) return (m[1] === '-' ? -1 : 1) * (parseInt(m[2], 10) * 60 + parseInt(m[3] || '0', 10));
  console.error('看不懂 --tz=' + name + '，先按 +08:00 来');
  return 480;
}

function isoAt(tsMs) {
  const d = new Date(tsMs + TZ_OFFSET_MIN * 60000);
  const p = (x) => String(x).padStart(2, '0');
  const abs = Math.abs(TZ_OFFSET_MIN);
  const sign = TZ_OFFSET_MIN >= 0 ? '+' : '-';
  const off = sign + p(Math.floor(abs / 60)) + ':' + p(abs % 60);
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + 'T' +
    p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds()) + off;
}

function normModel(name) {
  if (!name) return name;
  return name.split('/').pop();
}

// 卡片标签：带属性的才算卡片（避免吃掉聊天里讨论 <silent> 字样的正文）；
// 旧版本有被截断、没闭合的卡片，剥到消息结尾。
const SILENT_RE = /<silent\s[^>]*>[\s\S]*?(?:<\/silent>|$)/g;
const THINK_RE = /<think>[\s\S]*?<\/think>/g;
// Operit2 会把系统注入的附件文本（时间报、插件指令、上下文附件、工具说明）原样塞进
// 消息内容里，这些不是「说给人听的话」。按扫描结果分成两类：
// 成对标签整块剥掉；单标签（自闭合或只剩开标签）剥掉标签本身。
const PAIR_TAG_NAMES = ['attachment', 'workspace_attachment', 'link', 'content', 'tool', 'thinking', 'voice', 'qq-profile', 'qq-poke', 'conversation_history_summary', 'tool_result_description', 'proxy_message'];
const SELF_TAG_NAMES = ['proxy', 'proxy_sender', 'proxy_name', 'progress', 'file-diff', 'game', 'evt', 'post_id', 'comment_id', 'message_id', 'event_id', 'node-id', 'current_task', 'shortName', 'query', 'pluginId', 'pluginId最后一段', 'repo', 'skill_name', 'API_KEY', 'action', 'params_json', 'id', 'name', 'param', 'type', 'silen'];
const PAIR_RE = new RegExp('<(' + PAIR_TAG_NAMES.join('|') + ')\\b[^>]*>[\\s\\S]*?<\\/\\1>', 'g');
const SELF_RE = new RegExp('<(?:' + SELF_TAG_NAMES.join('|') + ')\\b[^>]*\\/?>', 'g');
// 工具调用块有好几代写法：<tool>、<tool_calls>、<tool_call>、<tool_result_xxx>，
// 有的没闭合（被截断），剥到消息尾；剩下的闭合标签残渣也清掉。
const TOOL_FALLBACK_RE = /<(tool\w*)\b[^>]*>[\s\S]*?(?:<\/\1>|$)|<(tool\w*)\b[^>]*$/g;
const TOOL_CLOSE_RE = /<\/tool\w*>/g;
// 早期版本把心情/状态读数渲染成卡片（status-card、color-card、success-card 等等，
// 类名多、且有的被截断没闭合）。共同特征：块内有 <metric 读数。剥到 </html> 或结尾。
// 例外：status-card-noop 是「场记板」提示条，只拆掉 html 壳，留里面那句人话。
// 还有更早的裸 <status-card>…</status-card>、<div class="…status-card…"> 写法，以及
// 连壳都没有、直接裸奔的 <metric>/<badge>，全是渲染读数，剥掉。
// 注意：聊天里出现过「仿真手机界面」的 html 道具（chat-header、msg user 那类），
// 那些没有 <metric>，是正文内容，原样保留。
const HTML_BLOCK_RE = /<html\b[^>]*>[\s\S]*?(?:<\/html>|$)/g;
const BARE_STATUS_RE = /<status-card\b[^>]*>[\s\S]*?(?:<\/status-card>|$)/g;
const DIV_STATUS_RE = /<div\b[^>]*class="[^"]*status-card[^"]*"[^>]*>[\s\S]*?(?:<\/div>|$)/g;
const BARE_METRIC_RE = /<metric\b[^>]*>\s*/g;
const BARE_BADGE_RE = /<badge\b[^>]*>[\s\S]*?(?:<\/badge>|$)/g;
// 带 <metric> 的读数卡整块剥掉；不带读数的卡（场记板、状态语）只拆 html 壳，留里面那句人话。
const stripMetricCards = (s) => s.replace(HTML_BLOCK_RE, (m) => {
  if (m.includes('<metric')) return '';
  return m.replace(/<\/?html\b[^>]*>/g, '');
});
const cleanInjected = (s) => s
  .replace(PAIR_RE, '')
  .replace(TOOL_FALLBACK_RE, '')
  .replace(TOOL_CLOSE_RE, '')
  .replace(SELF_RE, '')
  .replace(THINK_RE, '')
  .replace(BARE_STATUS_RE, '')
  .replace(SILENT_RE, '')
  .replace(BARE_METRIC_RE, '')
  .replace(BARE_BADGE_RE, '');
const stripDivCards = (s) => s.replace(DIV_STATUS_RE, (m) => {
  if (m.includes('<metric')) return '';
  return m.replace(/<\/?div\b[^>]*>/g, '');
});
const seen = new Set();
let total = 0;

if (files.length === 0) {
  console.error('用法：node scripts/adapters/operit.mjs 路径/operit-chat.json [更多导出…] > <目录>/messages.jsonl');
  process.exit(1);
}

for (const file of files) {
  const buf = readFileSync(file);
  const head = buf.slice(0, 8192).toString('utf8');
  const startMatch = /"messages"\s*:\s*\[/.exec(head);
  if (!startMatch) { console.error(file + ' 里没找到 messages 数组，跳过'); continue; }
  let pos = head.indexOf(startMatch[0]) + startMatch[0].length;
  // title 在文件末尾
  const tail = buf.slice(Math.max(buf.length - 4096, 0)).toString('utf8');
  const titleMatch = /"title"\s*:\s*"([^"]*)"/.exec(tail);
  const chat = (titleMatch && titleMatch[1]) || basename(file).replace(/\.[^.]+$/, '');
  const n = buf.length;
  while (pos < n) {
    while (pos < n) {
      const b = buf[pos];
      if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0x2c) pos++;
      else break;
    }
    if (pos >= n || buf[pos] === 0x5d) break; // ']' 数组结束
    if (buf[pos] !== 0x7b) { pos++; continue; } // '{'
    let depth = 0, inStr = false, esc = false;
    const objStart = pos;
    while (pos < n) {
      const b = buf[pos];
      if (inStr) {
        if (esc) esc = false;
        else if (b === 0x5c) esc = true;
        else if (b === 0x22) inStr = false;
      } else {
        if (b === 0x22) inStr = true;
        else if (b === 0x7b) depth++;
        else if (b === 0x7d) {
          depth--;
          if (depth === 0) { pos++; break; }
        }
      }
      pos++;
    }
    if (depth !== 0) { console.error('有消息对象没配对到结尾（位置 ' + objStart + '），后面的不转了'); break; }
    let obj;
    try { obj = JSON.parse(buf.slice(objStart, pos).toString('utf8')); }
    catch (e) { console.error('单条解析失败（位置 ' + objStart + '）：' + e.message); break; }
    const bm = obj.baseMessage || obj;
    const sender = bm.sender;
    if (sender === 'summary' || sender === 'system') continue;
    if (sender !== 'user' && sender !== 'ai') continue;
    const parts = (bm.parts || []).slice().sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
    // 先把整条消息的可见文本拼起来再统一清洗：块标签可能横跨多个 part。
    const raw = parts
      .filter((p) => p.kind === 'markdown' && typeof p.content === 'string')
      .map((p) => p.content)
      .join('\n');
    const text = stripDivCards(stripMetricCards(cleanInjected(raw))).trim();
    // 「久未回复」工作流自动塞进来的消息：以她的名义复读固定话术，不是对话。
    if (/很久没回我了/.test(text) && /不是催/.test(text)) continue;
    // 定时巡检的固定播报，也不是对话。
    if (/巡检报告：这一轮没有超时/.test(text)) continue;
    // 照护巡检的模板消息（带「执行要求」的注入件）。
    if (/执行要求/.test(text)) continue;
    if (!text) continue;
    const at = isoAt(Number(bm.timestamp) || 0);
    const line = { at, who: sender, text, chat };
    if (sender === 'ai' && bm.modelName) line.model = normModel(bm.modelName);
    const key = at + '\u0000' + sender + '\u0000' + text;
    if (seen.has(key)) continue;
    seen.add(key);
    console.log(JSON.stringify(line));
    total++;
  }
}
console.error('转了 ' + total + ' 句，时区按 UTC' + (TZ_OFFSET_MIN >= 0 ? '+' : '') + (TZ_OFFSET_MIN / 60));
