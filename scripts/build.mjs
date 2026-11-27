#!/usr/bin/env node
/**
 * 读取 assets/data.json，生成全部手写 SVG 资产（零依赖 vanilla Node，>= 20）
 *
 * 输出：
 * - banner-{dark,light}.svg        顶部横幅：aogg 标语 + 24h 提交时钟环 + 贡献热力（GraphQL）/ 近30天活动条形图（降级）
 * - stats-{dark,light}.svg         统计条：公开仓库 / Star 总数 / Followers / 贡献
 * - cards/<repo>-{dark,light}.svg  「我的项目」项目卡片（整卡在 README 里包 <a>）
 * - cards/fork-<repo>-{dark,light}.svg  「Fork 后定制」次级小卡片
 * - tabs/tab-{zh,en}-{active,link}-{dark,light}.svg  中英 tab 切换小块（每个链接独立一张 SVG）
 *
 * 生成后对每张 SVG 做零依赖校验：XML 标签配对、必需内容存在、无 NaN/undefined。
 */

import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// ////////////////  校验参数  ////////////////

const ASSETS = fileURLToPath(new URL('../assets/', import.meta.url));
const DATA_FILE = `${ASSETS}data.json`;
if (!existsSync(DATA_FILE)) {
  console.error(`[build] ✗ 找不到 ${DATA_FILE}，请先运行 node scripts/fetch-data.mjs`);
  process.exit(1);
}
const data = JSON.parse(readFileSync(DATA_FILE, 'utf8'));

// ////////////////  准备数据：调色板与公共常量  ////////////////

const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace";

// 深浅两套主题（对齐 GitHub 深浅色板）
const THEMES = {
  dark: {
    panelBg: ['#1a2130', '#101620'],
    cardBg: ['#1c232c', '#161b22'],
    cardStroke: '#30363d',
    forkBg: ['#141a22', '#10151c'],
    forkStroke: '#262d36',
    titleGrad: ['#58a6ff', '#bc8cff'],
    text: '#e6edf3',
    muted: '#8b949e',
    faint: '#6e7681',
    ringBase: '#21262d',
    ringSeg: '#238636',
    cellEmpty: '#151b23',
    cells: ['#151b23', '#0e4429', '#006d32', '#26a641', '#39d353'],
    accent: '#58a6ff',
    accent2: '#bc8cff',
    gold: '#e3b341',
    green: '#3fb950',
    purple: '#bc8cff',
    divider: '#30363d',
    barFill: '#1f6feb',
    barTrack: '#1a2029',
    tabActiveBg: '#1f6feb',
    tabActiveText: '#ffffff',
    tabActiveStroke: '#388bfd',
    tabLinkText: '#8b949e',
    tabLinkStroke: '#30363d',
  },
  light: {
    panelBg: ['#ffffff', '#f6f8fa'],
    cardBg: ['#ffffff', '#f6f8fa'],
    cardStroke: '#d0d7de',
    forkBg: ['#ffffff', '#fafbfc'],
    forkStroke: '#d8dee4',
    titleGrad: ['#0969da', '#8250df'],
    text: '#1f2328',
    muted: '#57606a',
    faint: '#8c959f',
    ringBase: '#d8dee4',
    ringSeg: '#2da44e',
    cellEmpty: '#ebedf0',
    cells: ['#ebedf0', '#9be9a8', '#40c463', '#30a14e', '#216e39'],
    accent: '#0969da',
    accent2: '#8250df',
    gold: '#9a6700',
    green: '#1a7f37',
    purple: '#8250df',
    divider: '#d8dee4',
    barFill: '#0969da',
    barTrack: '#eaeef2',
    tabActiveBg: '#0969da',
    tabActiveText: '#ffffff',
    tabActiveStroke: '#0550ae',
    tabLinkText: '#57606a',
    tabLinkStroke: '#d0d7de',
  },
};

const TAGLINE = '用 PHP 与 Docker 打造顺手的工具链';
const TAGLINE_SUB = '代理转发 · IDE 插件 · 开发环境 · 效率小工具';

const fmt = (n) => Number(n || 0).toLocaleString('en-US');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

// ////////////////  核心逻辑：文本换行 / 圆环扇区 / 校验  ////////////////

/**
 * 近似测宽换行：中日韩字符按 1 个字宽、ASCII 按 0.52 个字宽估算，
 * ASCII 单词内不断行（回退到最近的空格），超出 maxLines 时末行加省略号
 */
function wrapText(text, maxPx, fontSize, maxLines) {
  const widthOf = (ch) => (/[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/.test(ch) ? fontSize : fontSize * 0.52);
  const lines = [];
  let cur = '';
  let curW = 0;
  let lastSpace = -1;
  for (const ch of text) {
    const w = widthOf(ch);
    if (curW + w > maxPx && cur !== '') {
      // 单词内断行则回退到最近空格
      if (lastSpace > 0 && /[\w]/.test(cur[cur.length - 1]) === false) {
        lines.push(cur.slice(0, lastSpace).trimEnd());
        cur = cur.slice(lastSpace + 1) + ch;
      } else {
        lines.push(cur.trimEnd());
        cur = ch;
      }
      curW = [...cur].reduce((s, c) => s + widthOf(c), 0);
      lastSpace = -1;
      continue;
    }
    cur += ch;
    curW += w;
    if (ch === ' ') lastSpace = cur.length - 1;
  }
  if (cur.trim()) lines.push(cur.trimEnd());
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    kept[maxLines - 1] = kept[maxLines - 1].replace(/[\s.。,，、;；:：-]+$/, '') + '…';
    return kept;
  }
  return lines;
}

/** 单行截断（fork 小卡片用） */
function truncate(text, maxPx, fontSize) {
  const lines = wrapText(text, maxPx, fontSize, 1);
  return lines[0] || '';
}

/** 圆环上一段扇环路径（r0 内径 r1 外径，角度为度，0° 指向 12 点方向） */
function sectorPath(cx, cy, r0, r1, a0Deg, a1Deg) {
  const rad = (d) => ((d - 90) * Math.PI) / 180;
  const pt = (r, a) => `${(cx + r * Math.cos(rad(a))).toFixed(2)} ${(cy + r * Math.sin(rad(a))).toFixed(2)}`;
  const large = a1Deg - a0Deg > 180 ? 1 : 0;
  return `M${pt(r0, a0Deg)} L${pt(r1, a0Deg)} A${r1} ${r1} 0 ${large} 1 ${pt(r1, a1Deg)} L${pt(r0, a1Deg)} A${r0} ${r0} 0 ${large} 0 ${pt(r0, a0Deg)} Z`;
}

/** 24h 提交时钟环：24 个扇环，半径随该时段提交数缩放，峰值时段高亮 */
function ringSvg(hist, peakHour, t, cx, cy) {
  const rIn = 40;
  const rOut = 72;
  const max = Math.max(...hist, 1);
  let segs = '';
  for (let h = 0; h < 24; h++) {
    const v = hist[h] || 0;
    if (v <= 0) continue;
    const ratio = v / max;
    const r = rIn + (rOut - rIn) * (0.15 + 0.85 * ratio);
    const a0 = h * 15 + 1.2;
    const a1 = (h + 1) * 15 - 1.2;
    const isPeak = peakHour !== null && h === peakHour;
    segs += `<path d="${sectorPath(cx, cy, rIn, r, a0, a1)}" fill="${isPeak ? t.accent : t.ringSeg}" opacity="${isPeak ? 1 : 0.62}"/>`;
  }
  const tick = (x, y, label, anchor = 'middle') => `<text x="${x}" y="${y}" font-family="${MONO}" font-size="10.5" fill="${t.faint}" text-anchor="${anchor}">${label}</text>`;
  const centerMain = peakHour === null ? '暂无公开提交' : `${String(peakHour).padStart(2, '0')}:00`;
  const centerFont = peakHour === null ? 13 : 21;
  return [
    `<circle cx="${cx}" cy="${cy}" r="${rIn + 1}" fill="none" stroke="${t.ringBase}" stroke-width="1"/>`,
    `<circle cx="${cx}" cy="${cy}" r="${rOut + 14}" fill="none" stroke="${t.ringBase}" stroke-width="1" stroke-dasharray="2 5" opacity="0.7"/>`,
    segs,
    tick(cx, cy - rOut - 20, '00'),
    tick(cx + rOut + 22, cy + 4, '06'),
    tick(cx, cy + rOut + 30, '12'),
    tick(cx - rOut - 22, cy + 4, '18'),
    `<text x="${cx}" y="${cy - 2}" font-family="${FONT}" font-size="${centerFont}" font-weight="700" fill="${t.text}" text-anchor="middle">${centerMain}</text>`,
    `<text x="${cx}" y="${cy + 16}" font-family="${FONT}" font-size="8.5" font-weight="600" fill="${t.faint}" text-anchor="middle" letter-spacing="0.8">最活跃时段 · UTC+8</text>`,
  ].join('\n');
}

/** 贡献热力格（GraphQL 日历，53 周 × 7 天） */
function calendarGridSvg(weeks, t) {
  const x0 = 70;
  const y0 = 246;
  const step = 14;
  const cell = 11;
  let cells = '';
  let minDate = '';
  let maxDate = '';
  let monthLabels = '';
  let prevMonth = -1;
  weeks.forEach((week, wi) => {
    week.forEach((d, di) => {
      if (!d) return;
      if (!minDate) minDate = d.date;
      maxDate = d.date;
      const fill = t.cells[d.level] || t.cells[0];
      const delay = (1.1 + wi * 0.016).toFixed(3);
      cells += `<rect class="hc" x="${x0 + wi * step}" y="${y0 + di * step}" width="${cell}" height="${cell}" rx="2.5" fill="${fill}" style="animation-delay:${delay}s"/>`;
    });
    // 月份标签：每月第一条列上方
    const first = week.find((d) => d);
    if (first) {
      const m = Number(first.date.slice(5, 7));
      if (m !== prevMonth) {
        monthLabels += `<text x="${x0 + wi * step}" y="${y0 - 8}" font-family="${FONT}" font-size="10" fill="${t.faint}">${m}月</text>`;
        prevMonth = m;
      }
    }
  });
  const wd = [[1, '一'], [3, '三'], [5, '五']]
    .map(([row, label]) => `<text x="${x0 - 10}" y="${y0 + row * step + 9}" font-family="${FONT}" font-size="9" fill="${t.faint}" text-anchor="end">${label}</text>`)
    .join('');
  return { cells, minDate, maxDate, monthLabels, wd, x0, y0 };
}

/** 近 30 天活动条形图（REST 降级模式，同样是真实数据） */
function barsSvg(bars30, t) {
  const x0 = 70;
  const width = 740;
  const baseline = 340;
  const maxH = 92;
  const slot = width / bars30.length;
  const barW = 15;
  const maxCommits = Math.max(...bars30.map((b) => b.commits), 1);
  let bars = '';
  let labels = '';
  bars30.forEach((b, i) => {
    const h = b.commits <= 0 ? 2 : Math.max(4, Math.round((b.commits / maxCommits) * maxH));
    const x = x0 + i * slot + (slot - barW) / 2;
    const y = baseline - h;
    bars += `<rect class="hc" x="${x.toFixed(1)}" y="${y}" width="${barW}" height="${h}" rx="3" fill="${b.commits <= 0 ? t.barTrack : t.barFill}" style="animation-delay:${(1.1 + i * 0.03).toFixed(3)}s"/>`;
    if (i % 5 === 4 || i === bars30.length - 1) {
      labels += `<text x="${(x + barW / 2).toFixed(1)}" y="${baseline + 22}" font-family="${MONO}" font-size="10" fill="${t.faint}" text-anchor="middle">${b.date.slice(5)}</text>`;
    }
  });
  return { bars, labels, baseline, minDate: bars30[0].date, maxDate: bars30[bars30.length - 1].date };
}

/** SVG 校验：标签配对 + 必需内容 + 禁现 NaN/undefined */
function validateSvg(name, svg, mustContain = []) {
  if (!svg.startsWith('<svg') || !svg.endsWith('</svg>')) throw new Error(`${name}: 未以 <svg>/</svg> 结束`);
  if (!svg.includes('xmlns="http://www.w3.org/2000/svg"')) throw new Error(`${name}: 缺 xmlns`);
  for (const bad of ['NaN', 'undefined', '[object']) {
    if (svg.includes(bad)) throw new Error(`${name}: 出现 ${bad}`);
  }
  // 标签配对（忽略自闭合）
  const stack = [];
  const re = /<(\/)?([a-zA-Z][\w:-]*)(?:[^>"']|"[^"]*"|'[^']*')*?(\/)?>/g;
  let m;
  while ((m = re.exec(svg)) !== null) {
    const [, closing, tag, selfClose] = m;
    if (selfClose) continue;
    if (closing) {
      const top = stack.pop();
      if (top !== tag) throw new Error(`${name}: 标签不配对，期待 </${top}> 实际 </${tag}>`);
    } else {
      stack.push(tag);
    }
  }
  if (stack.length > 0) throw new Error(`${name}: 存在未闭合标签 ${stack.join(',')}`);
  for (const need of mustContain) {
    if (!svg.includes(need)) throw new Error(`${name}: 缺必需内容「${need}」`);
  }
}

/** 写入一张 SVG（先校验再落盘） */
function emit(name, svg, mustContain = []) {
  validateSvg(name, svg, mustContain);
  writeFileSync(`${ASSETS}${name}`, svg, 'utf8');
}

// ////////////////  SVG 模板  ////////////////

/** 公共动画样式 + 渐变定义 */
function headDefs(idSuffix, t) {
  return {
    style: `<style>
text{-webkit-font-smoothing:antialiased}
.fi{opacity:0;animation:fi .5s cubic-bezier(.22,1,.36,1) forwards}
@keyframes fi{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.hc{opacity:0;animation:hp .35s cubic-bezier(.34,1.4,.64,1) forwards;transform-origin:center;transform-box:fill-box}
@keyframes hp{from{opacity:0;transform:scale(.55)}to{opacity:1;transform:scale(1)}}
</style>`,
    titleGrad: `<linearGradient id="gt${idSuffix}" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${t.titleGrad[0]}"/><stop offset="1" stop-color="${t.titleGrad[1]}"/></linearGradient>`,
    panelGrad: `<linearGradient id="gp${idSuffix}" x1="0" y1="0" x2="0.9" y2="1"><stop offset="0" stop-color="${t.panelBg[0]}"/><stop offset="1" stop-color="${t.panelBg[1]}"/></linearGradient>`,
    cardGrad: `<linearGradient id="gc${idSuffix}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${t.cardBg[0]}"/><stop offset="1" stop-color="${t.cardBg[1]}"/></linearGradient>`,
    forkGrad: `<linearGradient id="gf${idSuffix}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${t.forkBg[0]}"/><stop offset="1" stop-color="${t.forkBg[1]}"/></linearGradient>`,
    barGrad: `<linearGradient id="gb${idSuffix}" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="${t.accent}"/><stop offset="1" stop-color="${t.accent2}"/></linearGradient>`,
  };
}

/** 顶部 banner：标语 + 24h 提交时钟环 + 贡献热力/活动条形图 */
function bannerSvg(t, idSuffix) {
  const D = headDefs(idSuffix, t);
  const a = data.activity || {};
  const hist = a.hourHistogram || new Array(24).fill(0);
  const contrib = data.contrib || { mode: 'rest' };
  const useCalendar = contrib.mode === 'graphql' && Array.isArray(contrib.weeks) && contrib.weeks.length > 0;

  // 中部数据区：贡献热力（GraphQL）或近 30 天活动条形图（REST 降级，同为真实数据）
  let midLabel = '';
  let midRight = '';
  let midSvg = '';
  let footLeft = '';
  if (useCalendar) {
    const g = calendarGridSvg(contrib.weeks, t);
    midLabel = `近一年贡献 · ${fmt(contrib.totalThisYear)} 次`;
    midRight = `最长连击 ${fmt(contrib.longestStreak || 0)} 天 · 活跃 ${fmt(contrib.activeDays || 0)} 天`;
    midSvg = `${g.monthLabels}${g.wd}${g.cells}`;
    footLeft = `${g.minDate} → ${g.maxDate}`;
  } else {
    const b = barsSvg(a.bars30 || [], t);
    midLabel = `近 30 天公开活动 · 提交 ${fmt(a.totalPushes || 0)} 次`;
    midRight = `公开事件 ${fmt(a.publicEvents || 0)} 条 / 90 天`;
    midSvg = `${b.bars}${b.labels}`;
    footLeft = `${b.minDate} → ${b.maxDate}`;
  }

  const genDate = (data.generatedAt || '').slice(0, 10);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="880" height="400" viewBox="0 0 880 400" fill="none" role="img" aria-label="${esc(`aogg — ${TAGLINE}`)}">
<defs>${D.panelGrad}${D.titleGrad}${D.barGrad}</defs>
${D.style}
<rect x="0.5" y="0.5" width="879" height="399" rx="12" fill="url(#gp${idSuffix})" stroke="${t.cardStroke}"/>

<g class="fi">
  <text x="48" y="98" font-family="${FONT}" font-size="46" font-weight="700" fill="url(#gt${idSuffix})">aogg</text>
  <text x="48" y="132" font-family="${FONT}" font-size="15" font-weight="600" fill="${t.text}">${esc(TAGLINE)}</text>
  <text x="48" y="156" font-family="${FONT}" font-size="12" fill="${t.muted}">${esc(TAGLINE_SUB)}</text>
</g>

<g class="fi" style="animation-delay:.35s">
  <text x="752" y="52" font-family="${FONT}" font-size="10.5" font-weight="600" fill="${t.faint}" text-anchor="middle" letter-spacing="1">提交时钟 · 近 90 天公开提交</text>
  ${ringSvg(hist, a.peakHourUtc8 ?? null, t, 752, 148)}
</g>

<g class="fi" style="animation-delay:.5s">
  <text x="70" y="226" font-family="${FONT}" font-size="12.5" font-weight="600" fill="${t.text}">${esc(midLabel)}</text>
  <text x="810" y="226" font-family="${FONT}" font-size="11" fill="${t.faint}" text-anchor="end">${esc(midRight)}</text>
  ${midSvg}
  <text x="70" y="386" font-family="${MONO}" font-size="11" fill="${t.faint}">${esc(footLeft)}</text>
  <text x="810" y="386" font-family="${MONO}" font-size="11" fill="${t.faint}" text-anchor="end">重建于 ${esc(genDate)} · GitHub API</text>
</g>
</svg>`;
}

/** 统计条：公开仓库 / Star 总数 / Followers / 贡献 */
function statsSvg(t, idSuffix) {
  const D = headDefs(idSuffix, t);
  const contrib = data.contrib || { mode: 'rest' };
  const metrics = [
    { value: fmt(data.user?.publicRepos), label: '公开仓库', color: t.accent },
    { value: fmt(data.starsTotal), label: 'Star · 精选 18 仓库', color: t.gold },
    { value: fmt(data.user?.followers), label: 'Followers', color: t.purple },
    contrib.mode === 'graphql'
      ? { value: fmt(contrib.totalThisYear), label: '近一年贡献', color: t.green }
      : { value: fmt(data.activity?.publicEvents || 0), label: '90 天公开活动', color: t.green },
  ];
  const cells = metrics.map((m, i) => {
    const cx = 110 + i * 220;
    return `<text x="${cx}" y="62" font-family="${FONT}" font-size="27" font-weight="700" fill="${m.color}" text-anchor="middle">${m.value}</text>
<text x="${cx}" y="88" font-family="${FONT}" font-size="12" fill="${t.muted}" text-anchor="middle">${esc(m.label)}</text>`;
  }).join('\n');
  const dividers = [220, 440, 660].map((x) => `<line x1="${x}" y1="26" x2="${x}" y2="94" stroke="${t.divider}" stroke-width="1"/>`).join('\n');
  const aria = `公开仓库 ${metrics[0].value} · Star ${metrics[1].value} · Followers ${metrics[2].value} · ${metrics[3].label} ${metrics[3].value}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="880" height="120" viewBox="0 0 880 120" fill="none" role="img" aria-label="${esc(aria)}">
<defs>${D.panelGrad}</defs>
${D.style}
<rect x="0.5" y="0.5" width="879" height="119" rx="12" fill="url(#gp${idSuffix})" stroke="${t.cardStroke}"/>
${dividers}
<g class="fi" style="animation-delay:.2s">
${cells}
</g>
</svg>`;
}

/** 「我的项目」项目卡片：名称 + Star + 两行描述（描述来自 API，缺省用兜底中文） */
function cardSvg(repo, t, idSuffix) {
  const D = headDefs(idSuffix, t);
  const descLines = wrapText(repo.description || repo.name, 262, 11.5, 2);
  const descSvg = descLines.map((line, i) => `<text x="20" y="${62 + i * 18}" font-family="${FONT}" font-size="11.5" fill="${t.muted}">${esc(line)}</text>`).join('\n');
  const aria = `${repo.name} — ${repo.description} · ★ ${repo.stars}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="116" viewBox="0 0 300 116" fill="none" role="img" aria-label="${esc(aria)}">
<defs>${D.cardGrad}${D.titleGrad}</defs>
${D.style}
<rect x="0.5" y="0.5" width="299" height="115" rx="10" fill="url(#gc${idSuffix})" stroke="${t.cardStroke}"/>
<text x="20" y="36" font-family="${FONT}" font-size="14.5" font-weight="600" fill="${t.text}">${esc(repo.name)}</text>
<text x="280" y="36" font-family="${FONT}" font-size="12.5" font-weight="600" fill="${t.gold}" text-anchor="end">★ ${fmt(repo.stars)}</text>
${descSvg}
<path d="M266 98 h13 m-5 -5 l5 5 -5 5" stroke="${t.accent}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
</svg>`;
}

/** 「Fork 后定制」次级小卡片：视觉弱于主项目区 */
function forkCardSvg(repo, t, idSuffix) {
  const D = headDefs(idSuffix, t);
  const desc = truncate(repo.description || repo.name, 258, 10.8);
  const aria = `Fork ${repo.name} — ${repo.description} · ★ ${repo.stars}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="78" viewBox="0 0 300 78" fill="none" role="img" aria-label="${esc(aria)}">
<defs>${D.forkGrad}</defs>
${D.style}
<rect x="0.5" y="0.5" width="299" height="77" rx="10" fill="url(#gf${idSuffix})" stroke="${t.forkStroke}"/>
<text x="20" y="31" font-family="${FONT}" font-size="13" font-weight="600" fill="${t.text}">${esc(repo.name)}</text>
<text x="224" y="31" font-family="${FONT}" font-size="11.5" font-weight="600" fill="${t.gold}" text-anchor="end">★ ${fmt(repo.stars)}</text>
<rect x="234" y="17" width="46" height="17" rx="8.5" fill="none" stroke="${t.forkStroke}"/>
<text x="257" y="29.5" font-family="${FONT}" font-size="9.5" font-weight="600" fill="${t.muted}" text-anchor="middle">Fork</text>
<text x="20" y="55" font-family="${FONT}" font-size="10.8" fill="${t.muted}">${esc(desc)}</text>
</svg>`;
}

/** tab 小块：state=active 当前语言高亮 / link 可点击切换（每个链接独立一张 SVG） */
function tabSvg(lang, state, t) {
  const label = lang === 'zh' ? '中文' : 'English';
  const active = state === 'active';
  const fill = active ? t.tabActiveBg : 'none';
  const stroke = active ? t.tabActiveStroke : t.tabLinkStroke;
  const color = active ? t.tabActiveText : t.tabLinkText;
  const weight = active ? 700 : 500;
  const aria = active ? `${label}（当前语言）` : label;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="84" height="32" viewBox="0 0 84 32" fill="none" role="img" aria-label="${esc(aria)}">
<rect x="0.5" y="0.5" width="83" height="31" rx="9" fill="${fill}" stroke="${stroke}"/>
<text x="42" y="21.5" font-family="${FONT}" font-size="13" font-weight="${weight}" fill="${color}" text-anchor="middle">${esc(label)}</text>
</svg>`;
}

// ////////////////  生成并落盘  ////////////////

// 先清空卡片与 tab 目录，避免改名后旧文件残留
for (const dir of ['cards', 'tabs']) {
  rmSync(`${ASSETS}${dir}`, { recursive: true, force: true });
  mkdirSync(`${ASSETS}${dir}`, { recursive: true });
}

const emitted = [];
for (const [mode, t] of [['dark', THEMES.dark], ['light', THEMES.light]]) {
  const sfx = mode === 'dark' ? 'D' : 'L';

  const b = bannerSvg(t, sfx);
  emit(`banner-${mode}.svg`, b, ['aogg', TAGLINE]);
  emitted.push(`banner-${mode}.svg`);

  const s = statsSvg(t, sfx);
  emit(`stats-${mode}.svg`, s, ['公开仓库']);
  emitted.push(`stats-${mode}.svg`);

  for (const repo of data.repos.main) {
    const name = `cards/${repo.name}-${mode}.svg`;
    emit(name, cardSvg(repo, t, sfx), [esc(repo.name)]);
    emitted.push(name);
  }
  for (const repo of data.repos.fork) {
    const name = `cards/fork-${repo.name}-${mode}.svg`;
    emit(name, forkCardSvg(repo, t, sfx), [esc(repo.name)]);
    emitted.push(name);
  }
  for (const lang of ['zh', 'en']) {
    for (const state of ['active', 'link']) {
      const name = `tabs/tab-${lang}-${state}-${mode}.svg`;
      const label = lang === 'zh' ? '中文' : 'English';
      emit(name, tabSvg(lang, state, t), [esc(label)]);
      emitted.push(name);
    }
  }
}

// ////////////////  返回整理：输出清单  ////////////////

const contribMode = data.contrib?.mode === 'graphql' ? 'GraphQL 贡献热力' : 'REST 近30天活动条形图（降级）';
console.log(`[build] ✓ 资产 ${emitted.length} 张全部通过校验`);
console.log(`[build]   banner ×2 · stats ×2 · 主项目卡片 ×${data.repos.main.length * 2} · fork 卡片 ×${data.repos.fork.length * 2} · tab ×8`);
console.log(`[build]   贡献区模式: ${contribMode}`);
emitted.forEach((f) => console.log(`[build]   - assets/${f}`));
