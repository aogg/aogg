/**
 * profile.json × assets/data.json 合并（零依赖）
 *
 * 职责：
 * - 载入 data.json（缺失 / 损坏时全量降级：描述用配置或仓库名、Star 记 0、统计图为 0）
 * - 按 group/item 计算每条目的最终展示数据：描述、Star、卡片类型、slug、descSource/starsSource
 * - 合并 profile.lock.json 的 overlays（采纳自手写 markdown 列表的条目）
 * - 统计可见条目数与 Star 总数
 *
 * data.json 同时兼容两种形态：
 * - 旧：repos.main / repos.fork 数组
 * - 新：repos 为 { "<小写仓库名>": {name, stars, description, url} } 映射
 */

import { readFileSync, existsSync } from 'node:fs';
import { SLUG_RE, localesOf } from './config.mjs';

export function emptyData() {
  return {
    generatedAt: '',
    user: { login: '', publicRepos: 0, followers: 0 },
    repos: {},
    starsTotal: 0,
    missing: [],
    activity: { hourHistogram: new Array(24).fill(0), bars30: [], peakHourUtc8: null, publicEvents: 0, totalPushes: 0 },
    contrib: { mode: 'rest' },
  };
}

/** 载入 data.json；缺失或解析失败时降级并返回空数据 */
export function loadData(root, warn) {
  const file = `${root}assets/data.json`;
  if (!existsSync(file)) {
    warn(`找不到 assets/data.json，降级为纯配置模式（描述用配置/仓库名，Star 记 0）。可先运行 node scripts/fetch-data.mjs`);
    return emptyData();
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    warn(`assets/data.json 解析失败（${error.message}），降级为纯配置模式`);
    return emptyData();
  }
}

/** 把不同版本的 data.repos 统一成 小写仓库名 -> {name, stars, description} */
function repoIndex(data) {
  const map = new Map();
  const push = (entry, fallbackName) => {
    if (!entry || typeof entry !== 'object') return;
    const name = String(entry.name || fallbackName || '').trim();
    if (!name) return;
    map.set(name.toLowerCase(), {
      name,
      stars: Number(entry.stars || 0),
      description: String(entry.description || ''),
    });
  };
  const repos = data && data.repos;
  if (Array.isArray(repos)) {
    repos.forEach((entry) => push(entry));
  } else if (repos && typeof repos === 'object') {
    if (Array.isArray(repos.main) || Array.isArray(repos.fork)) {
      (repos.main || []).forEach((entry) => push(entry));
      (repos.fork || []).forEach((entry) => push(entry));
    } else {
      for (const [name, entry] of Object.entries(repos)) push(entry, name);
    }
  }
  return map;
}

/** 规范化 URL 用于去重 */
function urlKey(url) {
  return String(url || '').trim().replace(/\/+$/, '').toLowerCase();
}

/** 由 github 链接反推 repo（仅当 owner 与 site.user 一致时） */
function repoFromUrl(url, user) {
  const m = String(url || '').match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/?#]+)/i);
  if (!m) return '';
  if (m[1].toLowerCase() !== String(user).toLowerCase()) return '';
  return m[2];
}

/** 描述优先级：desc.<locale> -> API（默认语言）-> API（非默认语言，warning）-> name */
function resolveDescription(item, locale, api, cfg, warn) {
  const fromConfig = String(item.desc?.[locale] || '').trim();
  if (fromConfig) return { text: fromConfig, source: 'config' };
  const fromApi = String(api?.description || '').trim();
  if (fromApi) {
    if (locale !== cfg.site.defaultLocale) {
      warn(`[${locale}] ${item.slug} 没有 desc.${locale}，回退使用 GitHub API 描述`);
    }
    return { text: fromApi, source: 'api' };
  }
  return { text: item.name, source: 'name' };
}

/** showStars: auto/true 显示真实值，false 隐藏，数字覆盖显示值 */
function resolveStars(item, stars, apiPresent) {
  if (typeof item.showStars === 'number') return { show: true, value: item.showStars, source: 'config' };
  if (item.showStars === false) return { show: false, value: stars, source: apiPresent ? 'api' : 'fallback' };
  return { show: true, value: stars, source: apiPresent ? 'api' : 'fallback' };
}

/** 归一化 overlay 条目（来自 lock.overlays） */
function overlayItem(raw, group, index, cfg) {
  const url = String(raw.url || '').trim();
  const repo = String(raw.repo || '').trim() || repoFromUrl(url, cfg.site.user);
  const name = String(raw.name || '').trim() || repo || url.split('/').pop() || `adopted-${index + 1}`;
  let slug = String(raw.slug || '').trim() || repo;
  if (!slug || !SLUG_RE.test(slug)) {
    slug = (slug || name).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  }
  return {
    repo,
    url,
    name,
    slug,
    desc: { [cfg.site.defaultLocale]: String(raw.desc || '').trim() },
    card: null,
    showStars: 'auto',
    hidden: false,
    order: 10000 + index,
    fromOverlay: true,
  };
}

/**
 * 合并配置与数据
 * @returns {{groups:Array, items:Array, stats:{count:number,starsTotal:number}, data:object}}
 */
export function mergeProfile(cfg, data, lock, warn) {
  const index = repoIndex(data);
  const overlays = (lock && lock.overlays) || {};

  // 配置里已出现的 URL：overlay 与之重复时自动收敛（配置优先，overlay 随后清理）
  const configUrls = new Set();
  for (const group of cfg.groups) for (const item of group.items) configUrls.add(urlKey(item.url));

  const groups = cfg.groups.map((group) => {
    const merged = [];
    const pushItem = (item, sourceGroup) => {
      const api = item.repo ? index.get(item.repo.toLowerCase()) : undefined;
      const desc = {};
      const descSource = {};
      for (const locale of localesOf(cfg)) {
        const r = resolveDescription(item, locale, api, cfg, warn);
        desc[locale] = r.text;
        descSource[locale] = r.source;
      }
      const stars = api ? api.stars : 0;
      const starInfo = resolveStars(item, stars, Boolean(api));
      merged.push({
        groupId: sourceGroup.id,
        repo: item.repo,
        url: item.url,
        name: item.name,
        slug: item.slug,
        desc,
        descSource,
        stars: starInfo.value,
        starsSource: starInfo.source,
        showStars: starInfo.show,
        hidden: item.hidden,
        order: item.order,
        card: item.card || sourceGroup.card || 'main',
        fromOverlay: Boolean(item.fromOverlay),
      });
    };
    group.items.forEach((item) => pushItem(item, group));

    // overlays：只补配置里没有的 URL
    const seen = new Set(merged.map((item) => urlKey(item.url)));
    (Array.isArray(overlays[group.id]) ? overlays[group.id] : []).forEach((raw, i) => {
      const item = overlayItem(raw, group, i, cfg);
      const key = urlKey(item.url);
      if (!key || configUrls.has(key) || seen.has(key)) return;
      seen.add(key);
      pushItem(item, group);
    });

    return {
      id: group.id,
      title: group.title,
      layout: group.layout,
      card: group.card,
      order: group.order,
      items: merged,
    };
  });

  const items = groups.flatMap((g) => g.items);
  const visible = items.filter((item) => !item.hidden);
  const starsTotal = visible.reduce((sum, item) => sum + item.stars, 0);
  return { groups, items, stats: { count: visible.length, starsTotal }, data };
}
