#!/usr/bin/env node
/**
 * 拉取 GitHub 公开数据并写入 assets/data.json（零依赖 vanilla Node，>= 20）
 *
 * 数据来源：
 * - REST /users/<user>            → 公开仓库数 / follower 数 / 注册时间
 * - REST /users/<user>/repos      → 全部公开仓库的描述与 star 数
 * - REST /users/<user>/events     → 近 90 天公开事件（提交时钟 / 降级贡献条形图）
 * - GraphQL contributionsCollection → 近一年贡献日历（需要 token，可选）
 *
 * token 优先级：环境变量 GH_PAT > GITHUB_TOKEN > 匿名。
 * 降级策略：无 token 或 GraphQL 失败时，贡献日历降级为「近 30 天公开活动」条形图，
 * 主流程使用 REST 公开数据照常刷新 —— 整个流程不允许因缺 token 失败。
 * 代理：只读取环境变量 HTTPS_PROXY/HTTP_PROXY（本机执行用），脚本内不写死代理地址。
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import http from 'node:http';
import tls from 'node:tls';

const USER = 'aogg';
const OUT_DIR = fileURLToPath(new URL('../assets/', import.meta.url));
const OUT_FILE = `${OUT_DIR}data.json`;
const TZ8_MS = 8 * 60 * 60 * 1000; // UTC+8（提交时钟按北京时间展示）

// ////////////////  准备数据：仓库清单与兜底描述  ////////////////

// 「我的项目」11 个 —— 一个都不能丢
const MAIN_REPOS = [
  'docker-php-nginx',
  'dockerfiles',
  'phpstorm-plugin-get-set',
  'phpstorm-plugin-core-search',
  'copy-git-ignore',
  'sqlLogProxy',
  'tcp-proxy-base64',
  'composer-PHPUnit-ThinkPHP',
  'docker-finderweb',
  'proxy-cache',
  'php-ext-mysql-extend',
];

// 「fork 后定制」7 个
const FORK_REPOS = [
  'dsh-git-idea',
  'SNIProxy',
  'DSH-better-sidebar',
  'dsh-resume-on-restart',
  'dsh-im',
  'WebAI2API',
  'opencode-to-openai',
];

// API description 为空时使用的兜底中文描述（key 用小写仓库名匹配）
const FALLBACK_DESC = {
  'docker-php-nginx': '开箱即用的 PHP + Nginx Docker 开发环境',
  'dockerfiles': '常用服务的一揽子 Dockerfile 集合',
  'phpstorm-plugin-get-set': 'PhpStorm 插件：快速生成并跳转 getter / setter',
  'phpstorm-plugin-core-search': 'PhpStorm 插件：IDE 内快速检索框架核心源码',
  'copy-git-ignore': '一键复制常用 .gitignore 模板的小工具',
  'sqllogproxy': '记录并分析 SQL 流量的代理工具',
  'tcp-proxy-base64': '基于 Base64 编码的 TCP 隧道转发工具',
  'composer-phpunit-thinkphp': '让 ThinkPHP 项目通过 Composer 无缝运行 PHPUnit',
  'docker-finderweb': 'FinderWeb 文件管理的 Docker 化部署',
  'proxy-cache': '带缓存能力的通用代理组件',
  'php-ext-mysql-extend': 'PHP 扩展：在新版 PHP 上兼容旧版 mysql_* 函数',
  'dsh-git-idea': 'DSH 的 IntelliJ 平台 Git 增强插件（fork 定制）',
  'sniproxy': '按 SNI 域名分流转发的轻量代理（fork 定制）',
  'dsh-better-sidebar': 'DSH 侧边栏增强（fork 定制）',
  'dsh-resume-on-restart': 'DSH 重启后自动恢复会话（fork 定制）',
  'dsh-im': 'DSH 的 IM 消息通知渠道（fork 定制）',
  'webai2api': '网页版 AI 转 OpenAI 兼容 API（fork 定制）',
  'opencode-to-openai': 'OpenCode 转 OpenAI 兼容接口（fork 定制）',
};

// ////////////////  工具方法  ////////////////

/** 读取 token：GH_PAT > GITHUB_TOKEN > 空串（匿名） */
function getToken() {
  return (process.env.GH_PAT || process.env.GITHUB_TOKEN || '').trim();
}

/** 读取代理环境变量（仅环境变量，不写死地址） */
function getProxyUrl() {
  return (process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy || '').trim();
}

/** 通过 HTTP 代理对目标发起 CONNECT 隧道，返回升级后的 TLS socket */
function tunnelThroughProxy(proxyUrl, targetHost) {
  return new Promise((resolve, reject) => {
    // 校验参数 -> 发起 CONNECT -> 升级 TLS -> 返回 socket
    const u = new URL(proxyUrl);
    const headers = {};
    if (u.username || u.password) {
      headers['Proxy-Authorization'] = 'Basic '
        + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
    }
    const req = http.request({
      host: u.hostname,
      port: Number(u.port) || 80,
      method: 'CONNECT',
      path: `${targetHost}:443`,
      headers,
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`代理 CONNECT 失败: HTTP ${res.statusCode}`));
        return;
      }
      const tlsSocket = tls.connect({ socket, servername: targetHost });
      tlsSocket.once('secureConnect', () => resolve(tlsSocket));
      tlsSocket.once('error', reject);
    });
    req.once('error', reject);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/**
 * 发起一次 HTTPS JSON 请求（自动走代理隧道 / 跟随重定向 / 5xx 重试）
 * 失败时抛错（含限流 403），由调用方决定是否降级
 */
async function httpsJson(url, opts = {}, attempt = 1) {
  // 校验参数 -> 建立连接（直连或代理隧道）-> 收响应 -> 整理返回
  const u = new URL(url);
  const proxy = getProxyUrl();
  const reqOpts = {
    method: opts.method || 'GET',
    headers: {
      'User-Agent': 'aogg-profile-svg/1.0 (+https://github.com/aogg)',
      'Accept': 'application/vnd.github+json',
      'Accept-Encoding': 'identity', // 避免 gzip，省掉解压依赖
      ...opts.headers,
    },
  };
  if (proxy && u.protocol === 'https:') {
    const sock = await tunnelThroughProxy(proxy, u.hostname);
    reqOpts.createConnection = () => sock;
  }
  const res = await new Promise((resolve, reject) => {
    const req = https.request(u, reqOpts, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });

  // 跟随重定向（最多 3 跳）
  if ((res.status === 301 || res.status === 302) && res.headers.location && attempt < 3) {
    return httpsJson(new URL(res.headers.location, url).toString(), opts, attempt + 1);
  }
  // 限流：明确报错，不打无意义重试
  if (res.status === 403 && Number(res.headers['x-ratelimit-remaining']) === 0) {
    const resetAt = res.headers['x-ratelimit-reset']
      ? new Date(Number(res.headers['x-ratelimit-reset']) * 1000).toISOString() : 'unknown';
    throw new Error(`GitHub API 限流（403 rate limit 用尽，重置于 ${resetAt}）`);
  }
  // 5xx 指数退避重试
  if (res.status >= 500 && attempt < 3) {
    await sleep(1200 * attempt);
    return httpsJson(url, opts, attempt + 1);
  }
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(`HTTP ${res.status} ${url} ${res.text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return JSON.parse(res.text);
}

/** 把任意时间折算成 UTC+8 的 YYYY-MM-DD 日期串 */
function bjDateStr(d) {
  return new Date(d.getTime() + TZ8_MS).toISOString().slice(0, 10);
}

// ////////////////  各数据源抓取  ////////////////

/** 抓用户公开信息：仓库数 / follower 数 / 注册时间 */
async function fetchUser() {
  const u = await httpsJson(`https://api.github.com/users/${USER}`);
  return {
    login: u.login,
    publicRepos: u.public_repos,
    followers: u.followers,
    createdAt: u.created_at,
  };
}

/** 翻页抓全部公开仓库，返回 name(小写) -> {stars, description} */
async function fetchAllRepos() {
  const map = {};
  for (let page = 1; page <= 5; page++) {
    const list = await httpsJson(`https://api.github.com/users/${USER}/repos?per_page=100&page=${page}`);
    if (!Array.isArray(list) || list.length === 0) break;
    for (const r of list) {
      map[String(r.name).toLowerCase()] = { stars: r.stargazers_count || 0, description: r.description || '' };
    }
    if (list.length < 100) break;
  }
  return map;
}

/** 抓近 90 天公开事件（最多 300 条），聚合出提交时钟与按天提交数 */
async function fetchActivity() {
  const events = [];
  for (let page = 1; page <= 3; page++) {
    const list = await httpsJson(`https://api.github.com/users/${USER}/events/public?per_page=100&page=${page}`);
    if (!Array.isArray(list) || list.length === 0) break;
    events.push(...list);
    if (list.length < 100) break;
  }

  // 聚合：按天提交数 + 按 UTC+8 小时提交数
  const pushByDay = {};
  const hourHistogram = new Array(24).fill(0);
  let totalPushes = 0;
  for (const ev of events) {
    if (ev.type !== 'PushEvent') continue;
    const count = ev.payload?.commits?.length || ev.payload?.size || 1;
    const t = new Date(ev.created_at);
    pushByDay[bjDateStr(t)] = (pushByDay[bjDateStr(t)] || 0) + count;
    hourHistogram[new Date(t.getTime() + TZ8_MS).getUTCHours()] += count;
    totalPushes += count;
  }

  // 近 30 天（含无提交日）条形图数据
  const bars = [];
  const now = new Date();
  for (let i = 29; i >= 0; i--) {
    const date = bjDateStr(new Date(now.getTime() - i * 86400000));
    bars.push({ date, commits: pushByDay[date] || 0 });
  }

  // 峰值时段（UTC+8）
  let peakHour = null;
  let peakVal = 0;
  hourHistogram.forEach((v, h) => { if (v > peakVal) { peakVal = v; peakHour = h; } });
  if (totalPushes === 0) peakHour = null;

  return {
    publicEvents: events.length,
    totalPushes,
    peakHourUtc8: peakHour,
    hourHistogram,
    bars30: bars,
  };
}

/** GraphQL 拉近一年贡献日历（需要 token）。任何失败都抛错，由上层降级 */
async function fetchContributionsCalendar(token) {
  const query = `query($login:String!){
    user(login:$login){
      contributionsCollection {
        contributionCalendar {
          totalContributions
          weeks { contributionDays { date contributionCount } }
        }
      }
    }
  }`;
  const res = await httpsJson('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables: { login: USER } }),
  });
  if (res.errors) throw new Error(`GraphQL 返回 errors: ${JSON.stringify(res.errors).slice(0, 300)}`);
  const cal = res.data?.user?.contributionsCollection?.contributionCalendar;
  if (!cal) throw new Error('GraphQL 未返回 contributionCalendar（token 权限可能不足）');

  const days = {};
  for (const w of cal.weeks) {
    for (const d of w.contributionDays) days[d.date] = d.contributionCount || 0;
  }
  return { days, total: cal.totalContributions };
}

// ////////////////  贡献日历整理（周分组 + 分级 + 连击）  ////////////////

/**
 * 把 {date: count} 整理为 GitHub 日历式周数组：
 * weeks: [[{date, count, level} * 7] * N]，以周日为每周起点，末尾对齐到 generatedAt
 * level 0-4：0=无，1-4 按非零提交数的四分位自适应分级
 */
function buildCalendarWeeks(daysByDate, endDateStr) {
  const dates = Object.keys(daysByDate).sort();
  if (dates.length === 0) return { weeks: [], levels: [] };

  // 四分位阈值（只在非零值上计算）
  const nonzero = dates.map((d) => daysByDate[d]).filter((v) => v > 0).sort((a, b) => a - b);
  const q = (p) => (nonzero.length ? nonzero[Math.min(nonzero.length - 1, Math.floor(p * nonzero.length))] : 1);
  const t1 = q(0.25); const t2 = q(0.5); const t3 = q(0.75);
  const levelOf = (c) => (c <= 0 ? 0 : c <= t1 ? 1 : c <= t2 ? 2 : c <= t3 ? 3 : 4);

  // 生成从「最近一个周日」往前推 52 周的日期序列（不足补齐，未来日期留空）
  const end = new Date(`${endDateStr}T00:00:00Z`);
  const start = new Date(end.getTime() - 363 * 86400000);
  start.setTime(start.getTime() - start.getUTCDay() * 86400000); // 对齐到周日

  const weeks = [];
  const todayStr = endDateStr;
  for (let w = 0; w < 53; w++) {
    const week = [];
    for (let d = 0; d < 7; d++) {
      const t = new Date(start.getTime() + (w * 7 + d) * 86400000);
      const date = t.toISOString().slice(0, 10);
      if (date > todayStr || date < dates[0]) { week.push(null); continue; }
      const count = daysByDate[date] || 0;
      week.push({ date, count, level: levelOf(count) });
    }
    weeks.push(week);
  }

  // 最长连击 / 有提交天数
  let streak = 0; let best = 0; let active = 0;
  for (const date of dates) {
    if ((daysByDate[date] || 0) > 0) { streak++; best = Math.max(best, streak); active++; } else streak = 0;
  }
  return { weeks, levels: [0, t1, t2, t3, nonzero[nonzero.length - 1] || 1], longestStreak: best, activeDays: active };
}

// ////////////////  主流程  ////////////////

async function main() {
  const token = getToken();
  const usingToken = token ? (process.env.GH_PAT ? 'GH_PAT' : 'GITHUB_TOKEN') : '匿名';
  console.log(`[fetch] token 模式: ${usingToken}${getProxyUrl() ? `，代理: ${getProxyUrl()}` : '，直连'}`);

  // ////////////////  准备数据（REST 主流程）  ////////////////
  console.log('[fetch] REST /users/aogg ...');
  const user = await fetchUser();
  console.log(`[fetch] 公开仓库 ${user.publicRepos}，followers ${user.followers}`);

  console.log('[fetch] REST /users/aogg/repos ...');
  const repoMap = await fetchAllRepos();
  console.log(`[fetch] 公开仓库列表拿到 ${Object.keys(repoMap).length} 个`);

  // 组装两个板块的卡片数据（缺的仓库单独补拉；仍缺则占位，链接绝不能丢）
  const missing = [];
  const buildRepos = async (names) => {
    const out = [];
    for (const name of names) {
      const hit = repoMap[String(name).toLowerCase()];
      if (hit) {
        out.push({
          name,
          url: `https://github.com/aogg/${name}`,
          stars: hit.stars,
          description: hit.description || FALLBACK_DESC[String(name).toLowerCase()] || name,
          descSource: hit.description ? 'api' : 'fallback',
        });
        continue;
      }
      console.warn(`[fetch] 列表页未找到 ${name}，单独补拉 /repos/aogg/${name} ...`);
      try {
        const r = await httpsJson(`https://api.github.com/repos/${USER}/${name}`);
        out.push({
          name,
          url: r.html_url || `https://github.com/aogg/${name}`,
          stars: r.stargazers_count || 0,
          description: r.description || FALLBACK_DESC[String(name).toLowerCase()] || name,
          descSource: r.description ? 'api' : 'fallback',
        });
      } catch (e) {
        console.warn(`[fetch] 补拉 ${name} 失败（${e.message}），使用兜底占位，卡片照常生成`);
        missing.push(name);
        out.push({
          name,
          url: `https://github.com/aogg/${name}`,
          stars: 0,
          description: FALLBACK_DESC[String(name).toLowerCase()] || name,
          descSource: 'fallback',
        });
      }
    }
    return out;
  };
  const mainRepos = await buildRepos(MAIN_REPOS);
  const forkRepos = await buildRepos(FORK_REPOS);
  const starsTotal = [...mainRepos, ...forkRepos].reduce((s, r) => s + r.stars, 0);

  console.log('[fetch] REST /users/aogg/events/public ...');
  const activity = await fetchActivity();
  console.log(`[fetch] 公开事件 ${activity.publicEvents} 条，提交 ${activity.totalPushes} 次，峰值时段 ${activity.peakHourUtc8 === null ? '无' : `${activity.peakHourUtc8}:00(UTC+8)`}`);

  // ////////////////  贡献日历（GraphQL 可选，失败降级）  ////////////////
  let contrib;
  if (token) {
    try {
      console.log('[fetch] GraphQL contributionsCollection ...');
      const cal = await fetchContributionsCalendar(token);
      const packed = buildCalendarWeeks(cal.days, bjDateStr(new Date()));
      contrib = {
        mode: 'graphql',
        totalThisYear: cal.total,
        longestStreak: packed.longestStreak,
        activeDays: packed.activeDays,
        weeks: packed.weeks,
        thresholds: packed.levels,
      };
      console.log(`[fetch] 贡献日历 OK：近一年 ${cal.total} 次，最长连击 ${packed.longestStreak} 天`);
    } catch (e) {
      // 降级不是失败：记录原因后改用 REST 公开活动条形图
      console.warn(`[fetch] GraphQL 贡献日历拉取失败，降级为「近 30 天公开活动」条形图。原因: ${e.message}`);
      contrib = { mode: 'rest', reason: e.message };
    }
  } else {
    console.warn('[fetch] 未配置 GH_PAT/GITHUB_TOKEN，跳过 GraphQL，贡献区降级为「近 30 天公开活动」条形图');
    contrib = { mode: 'rest', reason: 'no-token' };
  }

  // ////////////////  返回整理 & 落盘  ////////////////
  const data = {
    generatedAt: new Date().toISOString(),
    user,
    repos: { main: mainRepos, fork: forkRepos },
    starsTotal,
    missing,
    activity,
    contrib,
  };
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(OUT_FILE, JSON.stringify(data, null, 2) + '\n', 'utf8');
  console.log(`[fetch] ✓ 写入 ${OUT_FILE}`);
}

main().catch((e) => {
  console.error(`[fetch] ✗ 失败: ${e.message}`);
  process.exit(1);
});
