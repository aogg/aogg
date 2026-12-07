/**
 * profile.json 读取 / 校验 / 归一化（零依赖 Node >= 20）
 *
 * 归一化后结构（供 merge / render 使用）：
 * {
 *   version, site{user,repo,branch,defaultLocale,files{zh,en},tabs,imageMode},
 *   banner{tagline{zh,en},sub{zh,en}}, stats{starsLabel},
 *   defaults{card,layout,showStars,compat{adoptMarkdownList}},
 *   groups[{id,title{zh,en},layout,card,order,items[{repo,url,name,slug,desc,card,showStars,hidden,order}]}]
 * }
 *
 * 规则：`_` 开头的键视为注释忽略；repo 必填（除非给 url）；slug 默认取 repo。
 */

import { readFileSync } from 'node:fs';

export const SLUG_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const GROUP_ID_RE = /^[A-Za-z0-9._-]{1,32}$/;
export const LOCALES = ['zh', 'en'];
const CARD_KINDS = ['main', 'fork'];
const LAYOUTS = ['cards', 'list'];
const SHOW_STARS = ['auto', true, false];

function fail(message) {
  throw new Error(`[config] profile.json ${message}`);
}

/** 递归剔除 `_` 开头的键（注释），非对象原样返回 */
function stripComments(value) {
  if (Array.isArray(value)) return value.map(stripComments);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (key.startsWith('_')) continue;
    out[key] = stripComments(val);
  }
  return out;
}

function asString(value, path, { allowEmpty = true } = {}) {
  if (value === undefined || value === null) {
    if (allowEmpty) return '';
    fail(`${path} 必填`);
  }
  if (typeof value !== 'string') fail(`${path} 必须是字符串`);
  return value;
}

function asLocaleMap(value, path) {
  if (value === undefined || value === null) return { zh: '', en: '' };
  if (typeof value !== 'object' || Array.isArray(value)) fail(`${path} 必须是 {zh,en} 对象`);
  const out = { zh: '', en: '' };
  for (const locale of LOCALES) out[locale] = asString(value[locale], `${path}.${locale}`);
  return out;
}

function asObject(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${path} 必须是对象`);
  return value;
}

function asArray(value, path) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(`${path} 必须是数组`);
  return value;
}

function asEnum(value, allowed, fallback, path) {
  if (value === undefined || value === null) return fallback;
  if (!allowed.includes(value)) fail(`${path} 只能是 ${allowed.join(' / ')}，实际 ${JSON.stringify(value)}`);
  return value;
}

/** 归一化单个 item（repo/url 至少一个） */
function normalizeItem(raw, { cfgUser, defaults, path, index }) {
  const src = asObject(raw, path);
  const repo = asString(src.repo, `${path}.repo`).trim();
  const url = asString(src.url, `${path}.url`).trim();
  if (!repo && !url) fail(`${path} 需要 repo 或 url`);
  const finalUrl = url || `https://github.com/${cfgUser}/${repo}`;
  const urlTail = finalUrl.replace(/[?#].*$/, '').replace(/\/+$/, '').split('/').pop() || '';
  const name = asString(src.name, `${path}.name`).trim() || repo || urlTail;
  const slug = asString(src.slug, `${path}.slug`).trim() || repo || urlTail;
  if (!name) fail(`${path} 缺少可用名称（repo/name/url 均为空）`);
  if (!slug) fail(`${path} 缺少可用 slug`);

  const showStars = src.showStars === undefined ? defaults.showStars : src.showStars;
  if (!SHOW_STARS.includes(showStars) && !(typeof showStars === 'number' && Number.isFinite(showStars) && showStars >= 0)) {
    fail(`${path}.showStars 只能是 auto / true / false / 非负数字`);
  }
  return {
    repo,
    url: finalUrl,
    name,
    slug,
    desc: asLocaleMap(src.desc, `${path}.desc`),
    // null = 跟随所在 group 的 card（group 也未设置时再落到 defaults.card）
    card: src.card === undefined ? null : asEnum(src.card, CARD_KINDS, null, `${path}.card`),
    showStars,
    hidden: src.hidden === true,
    order: typeof src.order === 'number' && Number.isFinite(src.order) ? src.order : index,
  };
}

/**
 * 读取并归一化 profile.json
 * @param {string} root 仓库根目录（带结尾斜杠）
 */
export function loadProfile(root) {
  const file = `${root}profile.json`;
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`[config] 读取 ${file} 失败: ${error.message}`);
    throw new Error(`[config] 无法读取 profile.json（${error.message}）`);
  }
  const rootObj = stripComments(asObject(raw, '根节点'));
  if (rootObj.version !== 1) fail(`version 目前只支持 1，实际 ${JSON.stringify(rootObj.version)}`);

  // ---- site ----
  const siteRaw = asObject(rootObj.site, 'site');
  const user = asString(siteRaw.user, 'site.user', { allowEmpty: false }).trim();
  const repo = asString(siteRaw.repo, 'site.repo', { allowEmpty: false }).trim();
  const branch = asString(siteRaw.branch, 'site.branch').trim() || 'main';
  const defaultLocale = asString(siteRaw.defaultLocale, 'site.defaultLocale').trim() || 'zh';
  if (!LOCALES.includes(defaultLocale)) fail(`site.defaultLocale 只能是 zh / en`);
  const filesRaw = siteRaw.files === undefined ? {} : asObject(siteRaw.files, 'site.files');
  const files = {
    zh: asString(filesRaw.zh, 'site.files.zh').trim() || 'README.md',
    en: asString(filesRaw.en, 'site.files.en').trim() || 'README_EN.md',
  };
  if (files.zh === files.en) fail('site.files.zh 与 site.files.en 不能相同');
  const tabs = siteRaw.tabs === true;
  const imageMode = asEnum(siteRaw.imageMode, ['relative', 'absolute'], 'relative', 'site.imageMode');
  const site = { user, repo, branch, defaultLocale, files, tabs, imageMode };

  // ---- banner / stats / defaults ----
  const bannerRaw = rootObj.banner === undefined ? {} : asObject(rootObj.banner, 'banner');
  const banner = {
    tagline: asLocaleMap(bannerRaw.tagline, 'banner.tagline'),
    sub: asLocaleMap(bannerRaw.sub, 'banner.sub'),
  };
  const statsRaw = rootObj.stats === undefined ? {} : asObject(rootObj.stats, 'stats');
  const stats = {
    starsLabel: asString(statsRaw.starsLabel, 'stats.starsLabel').trim() || 'Star · 精选 {count} 仓库',
  };
  const defaultsRaw = rootObj.defaults === undefined ? {} : asObject(rootObj.defaults, 'defaults');
  const compatRaw = defaultsRaw.compat === undefined ? {} : asObject(defaultsRaw.compat, 'defaults.compat');
  const defaults = {
    card: asEnum(defaultsRaw.card, CARD_KINDS, 'main', 'defaults.card'),
    layout: asEnum(defaultsRaw.layout, LAYOUTS, 'cards', 'defaults.layout'),
    showStars: asEnum(defaultsRaw.showStars, SHOW_STARS, 'auto', 'defaults.showStars'),
    compat: { adoptMarkdownList: compatRaw.adoptMarkdownList !== false },
  };

  // ---- groups ----
  const groupsRaw = asArray(rootObj.groups, 'groups');
  const seenIds = new Set();
  const groups = groupsRaw.map((rawGroup, gi) => {
    const path = `groups[${gi}]`;
    const g = asObject(rawGroup, path);
    const id = asString(g.id, `${path}.id`).trim();
    if (!id) fail(`${path}.id 必填`);
    if (!GROUP_ID_RE.test(id)) fail(`${path}.id 只能包含字母、数字、点、下划线、短横线`);
    if (seenIds.has(id)) fail(`group id 重复: ${id}`);
    seenIds.add(id);
    const items = asArray(g.items, `${path}.items`).map((rawItem, ii) =>
      normalizeItem(rawItem, { cfgUser: user, defaults, path: `${path}.items[${ii}]`, index: ii }));
    return {
      id,
      title: asLocaleMap(g.title, `${path}.title`),
      layout: asEnum(g.layout, LAYOUTS, defaults.layout, `${path}.layout`),
      card: asEnum(g.card, CARD_KINDS, defaults.card, `${path}.card`),
      order: typeof g.order === 'number' && Number.isFinite(g.order) ? g.order : gi,
      items,
    };
  });
  groups.sort((a, b) => a.order - b.order);
  groups.forEach((g) => g.items.sort((a, b) => a.order - b.order));

  return { version: 1, site, banner, stats, defaults, groups };
}

/** 本次构建启用的语言列表：tabs 关闭时只构建默认语言 */
export function localesOf(cfg) {
  if (!cfg.site.tabs) return [cfg.site.defaultLocale];
  return [cfg.site.defaultLocale, ...LOCALES.filter((l) => l !== cfg.site.defaultLocale)];
}

/** 所有条目（含 hidden），用于 slug 唯一性等全局校验 */
export function allItems(cfg) {
  return cfg.groups.flatMap((g) => g.items);
}

/** 可见条目（渲染卡片 / README / 统计） */
export function visibleItems(cfg) {
  return cfg.groups.flatMap((g) => g.items.filter((item) => !item.hidden));
}

/** 读取一份 README（不存在则返回空串，由调用方决定是否必须） */
export function readText(file) {
  return readFileSync(file, 'utf8');
}
