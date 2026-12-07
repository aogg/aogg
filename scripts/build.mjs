#!/usr/bin/env node
/**
 * 构建编排（零依赖 Node >= 20）
 *
 * 读 profile.json + assets/data.json + profile.lock.json
 *   -> 合并 -> 内存生成全部 SVG 与 README 区域文本 -> 区域分类 -> 全量校验 -> 落盘
 *
 * 用法：
 *   node scripts/build.mjs            写入（默认）
 *   node scripts/build.mjs --check    只比对不写盘，有差异 exit 1
 *   node scripts/build.mjs --force    忽略无法识别的区域内容并覆盖（迁移 / 人工确认后使用）
 *   node scripts/build.mjs --prune    删除配置中已不存在的 group 区域
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadProfile, localesOf } from './lib/config.mjs';
import { loadData, mergeProfile } from './lib/merge.mjs';
import { THEMES, esc, bannerSvg, statsSvg, cardSvg, forkCardSvg, tabSvg } from './lib/svg.mjs';
import { bannerBody, statsBody, groupBody, cardAssets, regionSkeleton } from './lib/render.mjs';
import {
  parseReadme, applyPlan, classifyRegion, hashBody, loadLock, serializeLock,
  regionContent, ANCHOR,
} from './lib/regions.mjs';
import { validateAll } from './lib/validate.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const LOCK_FILE = `${ROOT}profile.lock.json`;
const args = new Set(process.argv.slice(2));
const MODE = {
  check: args.has('--check'),
  force: args.has('--force'),
  prune: args.has('--prune'),
};
const warnings = [];
const warn = (message) => warnings.push(message);

function fail(message) {
  throw new Error(message);
}

/** 读取一份 README（tabs 关闭时只要求默认语言的 README） */
function readReadme(cfg, locale) {
  const name = cfg.site.files[locale];
  const abs = `${ROOT}${name}`;
  if (!existsSync(abs)) {
    if (locale === cfg.site.defaultLocale) fail(`缺少 ${name}（默认语言的 README 必须存在）`);
    fail(`tabs 已开启但缺少 ${name}`);
  }
  return { file: name, abs, text: readFileSync(abs, 'utf8'), locale };
}

/** 生成全部内存产物：资产 + 每份 README 的区域正文 */
function generate(cfg, merged) {
  const locales = localesOf(cfg);
  const assets = new Map();
  const regionBodies = new Map();

  const put = (name, svg, mustContain) => {
    if (assets.has(name)) fail(`资产名重复: ${name}`);
    assets.set(name, { svg, mustContain });
  };

  for (const locale of locales) {
    for (const mode of ['dark', 'light']) {
      const t = THEMES[mode];
      const suffix = mode === 'dark' ? 'D' : 'L';
      put(`banner-${mode}.svg`, bannerSvg({ cfg, locale, data: merged.data, t, idSuffix: suffix }), [
        esc(cfg.site.user),
        esc(cfg.banner.tagline[locale] || ''),
      ]);
      put(`stats-${mode}.svg`, statsSvg({
        cfg, data: merged.data, count: merged.stats.count, starsTotal: merged.stats.starsTotal, t, idSuffix: suffix,
      }), ['公开仓库']);
      for (const item of merged.items) {
        if (item.hidden) continue;
        const pair = cardAssets(cfg, item, locale);
        const svg = item.card === 'fork'
          ? forkCardSvg({ item, locale, t, idSuffix: suffix })
          : cardSvg({ item, locale, t, idSuffix: suffix });
        put(mode === 'dark' ? pair.dark : pair.light, svg, [esc(item.name)]);
      }
      if (cfg.site.tabs) {
        for (const lang of ['zh', 'en']) {
          for (const state of ['active', 'link']) {
            put(`tabs/tab-${lang}-${state}-${mode}.svg`, tabSvg(lang, state, t), [lang === 'zh' ? '中文' : 'English']);
          }
        }
      }
    }

    const bodies = new Map();
    bodies.set('banner', bannerBody(cfg, locale));
    bodies.set('stats', statsBody(cfg));
    for (const group of merged.groups) bodies.set(`group:${group.id}`, groupBody(cfg, group, locale));
    regionBodies.set(locale, bodies);
  }

  return {
    assets,
    regionBodies,
    locales,
    order: ['banner', 'stats', ...merged.groups.map((g) => `group:${g.id}`)],
  };
}

/**
 * 结构 / 顺序校验 + 区域分类；返回 { nextText, prune, insert }（不写盘）
 * @param {Array} adoptions 收集到的可采纳手写列表（供调用方写入 lock.overlays）
 */
function planReadme({ readme, cfg, bodies, order, lock, adoptions }) {
  const doc = parseReadme(readme.text);
  if (doc.errors.length > 0) {
    fail(`${readme.file} 标记区结构错误：\n${doc.errors.map((e) => `  ${readme.file}:${e}`).join('\n')}`);
  }
  const present = new Map(doc.regions.map((region) => [region.key, region]));
  const known = new Set(order);

  const prune = new Set();
  for (const region of doc.regions) {
    if (known.has(region.key)) continue;
    if (MODE.prune) {
      prune.add(region.key);
      continue;
    }
    fail(`${readme.file}:${region.start + 1} 存在配置中没有的标记区 ${region.key}；确认删除请加 --prune`);
  }

  const insert = [];
  for (const key of order) {
    if (present.has(key)) continue;
    if (key.startsWith('group:') && doc.anchorIndex >= 0) {
      insert.push({ key, body: bodies.get(key) });
      continue;
    }
    const reason = key.startsWith('group:')
      ? `配置有 group「${key.slice(6)}」但 README 没有对应标记区，且缺少 ${ANCHOR} 锚点`
      : `缺少标记区 ${key}`;
    fail(`${readme.file}: ${reason}\n可粘贴骨架：\n${regionSkeleton(cfg, key)}`);
  }

  const writeBodies = new Map();
  for (const key of order) {
    const region = present.get(key);
    const expected = bodies.get(key);
    if (!region) {
      if (!insert.some((entry) => entry.key === key)) writeBodies.set(key, expected);
      continue;
    }
    const lockHash = lock.regions[readme.file]?.[key];
    const result = classifyRegion(region, expected, lockHash, cfg.defaults.compat.adoptMarkdownList);
    if (result.kind === 'unknown') {
      if (!MODE.force) {
        fail(`${readme.file}:${region.start + 1} 标记区 ${key} 的内容与生成结果不一致，且不是可采纳的 markdown 列表。\n`
          + `  确认覆盖请加 --force（或把内容改回由构建生成的样式）`);
      }
      warnings.push(`${readme.file}:${region.start + 1} 标记区 ${key} 被 --force 强制覆盖`);
    }
    if (result.kind === 'adoptable') {
      adoptions.push({
        file: readme.file, key, items: result.items, line: region.start + 1, body: regionContent(region),
      });
    }
    writeBodies.set(key, expected);
  }

  return { doc, nextText: applyPlan(doc, { bodies: writeBodies, prune, insert }), prune, insert };
}

/** 资产写盘：cards 先写临时目录再整体替换 */
function writeAssets(cfg, assets) {
  const cardsTmp = `${ROOT}assets/.cards.tmp`;
  const cardsDir = `${ROOT}assets/cards`;
  rmSync(cardsTmp, { recursive: true, force: true });
  mkdirSync(cardsTmp, { recursive: true });

  for (const [name, asset] of assets) {
    if (name.startsWith('cards/')) {
      writeFileSync(`${cardsTmp}/${name.slice('cards/'.length)}`, asset.svg, 'utf8');
      continue;
    }
    if (name.startsWith('tabs/')) continue;
    writeAtomic(`${ROOT}assets/${name}`, asset.svg);
  }
  rmSync(cardsDir, { recursive: true, force: true });
  renameSync(cardsTmp, cardsDir);

  const tabsDir = `${ROOT}assets/tabs`;
  if (cfg.site.tabs) {
    const tabsTmp = `${ROOT}assets/.tabs.tmp`;
    rmSync(tabsTmp, { recursive: true, force: true });
    mkdirSync(tabsTmp, { recursive: true });
    for (const [name, asset] of assets) {
      if (name.startsWith('tabs/')) writeFileSync(`${tabsTmp}/${name.slice('tabs/'.length)}`, asset.svg, 'utf8');
    }
    rmSync(tabsDir, { recursive: true, force: true });
    renameSync(tabsTmp, tabsDir);
  } else if (existsSync(tabsDir)) {
    // tabs 关闭：整体删除陈旧 tab 资产
    rmSync(tabsDir, { recursive: true, force: true });
  }
}

function writeAtomic(file, content) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, file);
}

/** --check：比对磁盘与内存产物 */
function diffDisk(gen, readmes, lockText) {
  const diffs = [];
  const disk = new Set();
  const cardsDir = `${ROOT}assets/cards`;
  if (existsSync(cardsDir)) for (const f of readdirSync(cardsDir)) disk.add(`cards/${f}`);
  const tabsDir = `${ROOT}assets/tabs`;
  if (existsSync(tabsDir)) for (const f of readdirSync(tabsDir)) disk.add(`tabs/${f}`);
  for (const f of readdirSync(`${ROOT}assets`)) {
    if (/^(banner|stats)-(dark|light)\.svg$/.test(f)) disk.add(f);
  }
  for (const [name, asset] of gen.assets) {
    const file = `${ROOT}assets/${name}`;
    if (!existsSync(file)) diffs.push(`缺少资产 assets/${name}`);
    else if (readFileSync(file, 'utf8') !== asset.svg) diffs.push(`资产内容不一致 assets/${name}`);
  }
  for (const name of disk) if (!gen.assets.has(name)) diffs.push(`多余资产 assets/${name}`);
  for (const readme of readmes) {
    if (readFileSync(readme.abs, 'utf8') !== readme.nextText) diffs.push(`${readme.file} 需要重建`);
  }
  if (!existsSync(LOCK_FILE)) diffs.push('缺少 profile.lock.json');
  else if (readFileSync(LOCK_FILE, 'utf8') !== lockText) diffs.push('profile.lock.json 需要更新');
  return diffs;
}

/** 合并采纳的 overlay，并把采纳区域的旧内容哈希写入内存 lock，避免二次采纳 */
function adoptOverlays(lock, adoptions) {
  const overlays = { ...lock.overlays };
  for (const adoption of adoptions) {
    const groupId = adoption.key.slice('group:'.length);
    const kept = (overlays[groupId] || []).slice();
    for (const item of adoption.items) {
      if (kept.some((entry) => String(entry.url || '').toLowerCase() === item.url.toLowerCase())) continue;
      kept.push({ name: item.name, url: item.url, desc: item.desc, stars: item.stars ?? 0 });
    }
    overlays[groupId] = kept;
    warnings.push(`${adoption.file}:${adoption.line} 采纳手写列表 ${adoption.key}（${adoption.items.length} 条），已写入 profile.lock.json 的 overlays.${groupId}`);
    const suggested = adoption.items.map((item) => {
      const repo = (item.url.match(/^https?:\/\/github\.com\/[^/]+\/([^/?#]+)/i) || [])[1] || item.name;
      return { repo, url: item.url };
    });
    warnings.push(`  建议迁移到 profile.json：${JSON.stringify(suggested)}`);
  }
  lock.overlays = overlays;
  for (const adoption of adoptions) {
    lock.regions[adoption.file] = lock.regions[adoption.file] || {};
    lock.regions[adoption.file][adoption.key] = hashBody(adoption.body);
  }
}

function main() {
  const cfg = loadProfile(ROOT);
  const lock = loadLock(LOCK_FILE, warn);
  const data = loadData(ROOT, warn);
  let merged = mergeProfile(cfg, data, lock, warn);

  const readmes = localesOf(cfg).map((locale) => readReadme(cfg, locale));
  const planAll = (generated, adoptions) => readmes.map((readme) => planReadme({
    readme,
    cfg,
    bodies: generated.regionBodies.get(readme.locale),
    order: generated.order,
    lock,
    adoptions,
  }));

  let generated = generate(cfg, merged);
  const adoptions = [];
  let plans = planAll(generated, adoptions);

  // 第一次发现可采纳的手写列表：写入 lock.overlays 后重新合并 / 生成
  if (adoptions.length > 0) {
    adoptOverlays(lock, adoptions);
    merged = mergeProfile(cfg, data, lock, warn);
    generated = generate(cfg, merged);
    const second = [];
    plans = planAll(generated, second);
    if (second.length > 0) {
      fail(`采纳后仍有区域被判定为手写列表（${second.map((a) => `${a.file} ${a.key}`).join(', ')}），请检查 profile.lock.json`);
    }
  }

  // 组装最终 README 文本并做二次结构 / 顺序校验
  const finalReadmes = readmes.map((readme, i) => {
    const nextText = plans[i].nextText;
    const check = parseReadme(nextText);
    if (check.errors.length > 0) {
      fail(`${readme.file} 重建后结构异常：\n${check.errors.map((e) => `  ${readme.file}:${e}`).join('\n')}`);
    }
    const lineOf = new Map(check.regions.map((region) => [region.key, region.start + 1]));
    const actual = check.regions.map((region) => region.key).filter((key) => generated.order.includes(key));
    const expected = generated.order.filter((key) => actual.includes(key));
    if (actual.join('|') !== expected.join('|')) {
      const actualText = actual.map((key) => `${readme.file}:${lineOf.get(key) ?? '?'} ${key}`).join(' -> ');
      fail(`${readme.file} 标记区顺序与 profile.json 不一致：\n  实际 ${actualText}\n  期望 ${expected.join(' -> ')}`);
    }
    return { ...readme, nextText };
  });

  // 全量校验（尚未写盘）
  const { errors, stats } = validateAll({
    cfg,
    merged,
    assets: generated.assets,
    readmes: finalReadmes.map(({ file, locale, nextText }) => ({ file, locale, text: nextText })),
  });
  if (errors.length > 0) {
    console.error(`[build] ✗ 校验失败（${errors.length} 项）：\n${errors.map((e) => `  - ${e}`).join('\n')}`);
    process.exit(1);
  }

  // lock：区域正文哈希（不含 HINT）+ overlay（配置里已出现的 URL 自动收敛清理）
  const configUrls = new Set(cfg.groups.flatMap((group) => group.items.map((item) => item.url.replace(/\/+$/, '').toLowerCase())));
  const cleanedOverlays = {};
  for (const [groupId, list] of Object.entries(lock.overlays)) {
    const kept = (Array.isArray(list) ? list : []).filter((entry) => !configUrls.has(String(entry.url || '').replace(/\/+$/, '').toLowerCase()));
    if (kept.length > 0) cleanedOverlays[groupId] = kept;
  }
  const nextLock = { version: 1, regions: {}, overlays: cleanedOverlays };
  for (const readme of finalReadmes) {
    const doc = parseReadme(readme.nextText);
    nextLock.regions[readme.file] = {};
    for (const region of doc.regions) {
      nextLock.regions[readme.file][region.key] = hashBody(regionContent(region));
    }
  }
  const lockText = serializeLock(nextLock, merged.groups.map((g) => g.id));

  if (MODE.check) {
    const diffs = diffDisk(generated, finalReadmes, lockText);
    if (diffs.length > 0) {
      console.error(`[build] ✗ --check 发现 ${diffs.length} 处差异：\n${diffs.map((d) => `  - ${d}`).join('\n')}`);
      process.exit(1);
    }
    console.log('[build] ✓ --check 通过：资产 / README / lock 均为最新');
    return;
  }

  writeAssets(cfg, generated.assets);
  for (const readme of finalReadmes) writeAtomic(readme.abs, readme.nextText);
  writeAtomic(LOCK_FILE, lockText);

  const cards = [...generated.assets.keys()].filter((name) => name.startsWith('cards/')).length;
  const tabs = [...generated.assets.keys()].filter((name) => name.startsWith('tabs/')).length;
  const contributions = data.contrib?.mode === 'graphql' ? 'GraphQL 贡献热力' : 'REST 近30天活动条形图（降级）';
  console.log(`[build] ✓ 资产 ${generated.assets.size} 张 · 语言 ${generated.locales.join('/')} · 可见条目 ${merged.stats.count}`);
  console.log(`[build]   banner ×2 · stats ×2 · 卡片 ×${cards} · tab ×${tabs}`);
  console.log(`[build]   README: ${finalReadmes.map((r) => r.file).join(', ')} · 区域 ${generated.order.length} 个/份`);
  console.log(`[build]   校验 V1-V9 全通过 · V2 核对 ${stats.anchors} 个卡片锚点（href ↔ srcset/src slug）· V6 无孤儿卡 · V7 slug ${stats.items} 个唯一`);
  console.log(`[build]   贡献区模式: ${contributions}`);
  if (warnings.length > 0) {
    console.log(`[build]   ⚠ ${warnings.length} 条警告：`);
    for (const message of warnings) console.log(`[build]     ${message}`);
  }
}

try {
  main();
} catch (error) {
  console.error(`[build] ✗ ${error.message}`);
  process.exit(1);
}
