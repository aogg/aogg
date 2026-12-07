/**
 * 强校验：资产 ↔ README 双向对齐（任一失败由 build 汇总后 exit 1，尚未写盘）
 *
 * V1 每个可见项恰好 语言数×2 张卡且非空
 * V2 区域卡片 <a href> 的仓库必须与紧随其后的 srcset/src slug 一致
 * V3 区域内 src/srcset 指向的资产都存在
 * V4 锚点必须是绝对 URL；imageMode:relative 时图片必须 ./assets/ 开头
 * V5 卡片 SVG 内不得含 <a
 * V6 assets/cards/ 每个文件都被至少一份 README 引用（无孤儿）
 * V7 slug 全局唯一（大小写不敏感）、正则合法、不含 .. / /
 * V8 沿用 validateSvg（svg 起止 / xmlns / 标签配对 / 无 NaN·undefined·[object）
 * V9 双语时两种语言卡片套数一致
 */

import { validateSvg } from './svg.mjs';
import { SLUG_RE, localesOf } from './config.mjs';
import { cardAssets } from './render.mjs';
import { parseReadme, regionContent } from './regions.mjs';

const urlKey = (url) => String(url || '').trim().replace(/\/+$/, '').toLowerCase();

/** 从图片路径反推 slug（去掉 ./assets/cards/、fork- 前缀、-dark/-light 与非默认语言后缀） */
function slugFromImage(path, cfg, locale) {
  const m = String(path).match(/\/assets\/cards\/(?:fork-)?(.+?)-(dark|light)\.svg$/);
  if (!m) return null;
  let base = m[1];
  if (locale !== cfg.site.defaultLocale && base.endsWith(`-${locale}`)) base = base.slice(0, -(locale.length + 1));
  return base;
}

/**
 * @param {object} input
 * @param {object} input.cfg
 * @param {object} input.merged
 * @param {Map<string,{svg:string,mustContain:string[]}>} input.assets 生成的全部资产
 * @param {Array<{file:string,text:string,locale:string}>} input.readmes 生成后的 README 文本
 */
export function validateAll({ cfg, merged, assets, readmes }) {
  const errors = [];
  const stats = { cards: 0, anchors: 0, assets: assets.size, locales: 0, items: 0 };
  const locales = localesOf(cfg);
  const visible = merged.items.filter((item) => !item.hidden);
  const itemByUrl = new Map(visible.map((item) => [urlKey(item.url), item]));
  stats.locales = locales.length;
  stats.items = visible.length;

  // ---- V1：卡片数量与非空 ----
  const expectedCards = visible.length * locales.length * 2;
  let cardCount = 0;
  for (const item of visible) {
    for (const locale of locales) {
      const pair = cardAssets(cfg, item, locale);
      for (const [theme, rel] of Object.entries(pair)) {
        const name = rel;
        const asset = assets.get(name);
        if (!asset || !asset.svg) errors.push(`V1: 缺少卡片资产 ${name}（${item.slug} / ${locale} / ${theme}）`);
        else if (asset.svg.length < 200) errors.push(`V1: 卡片资产 ${name} 内容为空`);
        if (asset) cardCount += 1;
      }
    }
  }
  const actualCards = [...assets.keys()].filter((name) => name.startsWith('cards/')).length;
  stats.cards = actualCards;
  if (actualCards !== expectedCards) errors.push(`V1: 生成卡片 ${actualCards} 张，应为 ${expectedCards} 张`);
  if (cardCount !== expectedCards) errors.push(`V1: 可见项 ${visible.length} 个 × 语言 ${locales.length} × 2 主题 = ${expectedCards}，实际 ${cardCount}`);

  // ---- V7：slug 唯一 / 合法 ----
  const slugSeen = new Map();
  for (const item of merged.items) {
    if (!SLUG_RE.test(item.slug) || item.slug.includes('..') || item.slug.includes('/')) {
      errors.push(`V7: slug 非法「${item.slug}」（${item.repo || item.url}）`);
    }
    const key = item.slug.toLowerCase();
    if (slugSeen.has(key)) errors.push(`V7: slug 重复「${item.slug}」（${slugSeen.get(key)} 与 ${item.repo || item.url}）`);
    else slugSeen.set(key, item.repo || item.url);
  }

  // ---- V8 + V5：逐张 SVG 校验 ----
  for (const [name, asset] of assets) {
    try {
      validateSvg(name, asset.svg, asset.mustContain || []);
    } catch (error) {
      errors.push(`V8: ${error.message}`);
    }
    if (name.startsWith('cards/') && /<a[\s>]/.test(asset.svg)) errors.push(`V5: 卡片 SVG 内出现 <a 标签（${name}）`);
  }

  // ---- V2 / V3 / V4：README 区域反向校验 ----
  const referenced = new Set();
  const anchorRe = /<a href="([^"]+)"><picture><source media="\(prefers-color-scheme: dark\)" srcset="([^"]+)"><img alt="[^"]*" src="([^"]+)"/g;
  for (const { file, text, locale } of readmes) {
    const doc = parseReadme(text);
    for (const region of doc.regions) {
      if (region.type !== 'group') continue;
      const body = regionContent(region);
      body.forEach((line, index) => {
        anchorRe.lastIndex = 0;
        const m = anchorRe.exec(line);
        if (!m) return;
        const where = `${file}:${region.start + 2 + index}`;
        const [, href, dark, light] = m;
        stats.anchors += 1;
        if (!/^https?:\/\//.test(href)) errors.push(`V4: ${where} 卡片链接不是绝对 URL「${href}」`);
        for (const [kind, path] of [['srcset', dark], ['src', light]]) {
          if (cfg.site.imageMode === 'relative') {
            if (!path.startsWith('./assets/')) errors.push(`V4: ${where} 图片（${kind}）未以 ./assets/ 开头「${path}」`);
          } else if (!/^https?:\/\//.test(path)) {
            errors.push(`V4: ${where} 图片（${kind}）不是绝对 URL「${path}」`);
          }
          const rel = path.replace(/^\.\/assets\//, '').replace(/^.*?\/assets\//, '');
          referenced.add(rel);
          if (!assets.has(rel)) errors.push(`V3: ${where} 图片（${kind}）资产不存在「${rel}」`);
        }

        const item = itemByUrl.get(urlKey(href));
        if (!item) {
          errors.push(`V2: ${where} 卡片链接在 profile.json 中找不到对应条目「${href}」`);
          return;
        }
        const expected = cardAssets(cfg, item, locale);
        if (expected.dark !== dark.replace(/^\.\/assets\//, '').replace(/^.*?\/assets\//, '')) {
          errors.push(`V2: ${where} ${item.slug} 链接与深色图不一致（期望 ${expected.dark}，实际 ${dark}）`);
        }
        if (expected.light !== light.replace(/^\.\/assets\//, '').replace(/^.*?\/assets\//, '')) {
          errors.push(`V2: ${where} ${item.slug} 链接与浅色图不一致（期望 ${expected.light}，实际 ${light}）`);
        }
        const darkSlug = slugFromImage(dark, cfg, locale);
        const lightSlug = slugFromImage(light, cfg, locale);
        if (darkSlug !== item.slug) errors.push(`V2: ${where} srcset slug「${darkSlug}」≠ 链接 slug「${item.slug}」`);
        if (lightSlug !== item.slug) errors.push(`V2: ${where} src slug「${lightSlug}」≠ 链接 slug「${item.slug}」`);
      });
    }
  }

  // ---- V6：cards 资产无孤儿 ----
  for (const name of assets.keys()) {
    if (!name.startsWith('cards/')) continue;
    if (!referenced.has(name)) errors.push(`V6: 卡片资产未被任何 README 引用（孤儿）: ${name}`);
  }

  // ---- V9：双语卡片套数一致 ----
  if (locales.length > 1) {
    const counts = new Map(locales.map((locale) => [locale, 0]));
    for (const item of visible) {
      for (const locale of locales) {
        if (assets.has(cardAssets(cfg, item, locale).dark)) counts.set(locale, counts.get(locale) + 2);
      }
    }
    const values = [...counts.values()];
    if (values.some((v) => v !== values[0])) {
      errors.push(`V9: 各语言卡片套数不一致 ${[...counts.entries()].map(([l, v]) => `${l}=${v}`).join(', ')}`);
    }
  }

  return { errors, stats };
}
