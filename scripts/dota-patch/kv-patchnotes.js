#!/usr/bin/env node
// Deterministic Dota-style patch notes from KV changes between two git refs.
// Usage: node scripts/dota-patch/kv-patchnotes.js <repoDir> <fromRef> <toRef> [--out file.md]
// Only KV values are compared (comments and whitespace are ignored), so the
// output is the same every run. Lua/mechanics changes are not covered: write those by hand.
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');

const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 ? args.splice(outIdx, 2)[1] : null;
const [repo, from, to] = args;
if (!repo || !from || !to) {
  console.error('usage: kv-patchnotes.js <repoDir> <fromRef> <toRef> [--out file.md]');
  process.exit(2);
}

const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', maxBuffer: 1 << 28 });
const show = (ref, p) => { try { return git('show', `${ref}:${p}`); } catch (e) { return ''; } };

// ---- minimal KV parser: returns nested objects, comments stripped ----
function tokenize (text) {
  const toks = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '{' || c === '}') { toks.push(c); i++; continue; }
    if (c === '"') {
      let j = i + 1; let s = '';
      while (j < text.length && text[j] !== '"') { if (text[j] === '\\' && j + 1 < text.length) { s += text[j + 1]; j += 2; continue; } s += text[j++]; }
      toks.push({ s }); i = j + 1; continue;
    }
    if (/\s/.test(c)) { i++; continue; }
    let j = i; while (j < text.length && !/[\s{}"]/.test(text[j])) j++;
    if (text[i] === '#') { while (j < text.length && text[j] !== '\n') j++; i = j; continue; } // #base lines
    toks.push({ s: text.slice(i, j) }); i = j;
  }
  return toks;
}
function parse (text) {
  const toks = tokenize(text); let p = 0;
  function block () {
    const o = {};
    while (p < toks.length && toks[p] !== '}') {
      const k = toks[p++]; if (typeof k !== 'object') continue;
      const v = toks[p++];
      if (v === '{') { o[k.s] = block(); p++; } else if (v && typeof v === 'object') o[k.s] = v.s;
    }
    return o;
  }
  return block();
}
function flatten (o, prefix, out) {
  for (const k of Object.keys(o)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof o[k] === 'object') flatten(o[k], key, out); else out[key] = o[k];
  }
  return out;
}

// ---- display names from English tooltips at toRef ----
const names = {};
for (const ref of [to]) {
  let files = [];
  try { files = git('ls-tree', '-r', '--name-only', ref, 'game/resource/English').split('\n').filter(f => f.endsWith('.txt')); } catch (e) {}
  for (const f of files) {
    const re = /"DOTA_Tooltip_[Aa]bility_([A-Za-z0-9_]+)"\s+"([^"]*)"/g; let m; const t = show(ref, f);
    while ((m = re.exec(t))) names['=' + m[1]] = m[2];
  }
}
// Valve names as fallback (dotabuff/d2vpkr abilities_english.txt, cached by --vanilla-names or scripts/cache/names/)
const path = require('path');
const vanillaNames = path.join(__dirname, '..', 'cache', 'names', 'abilities_english.txt');
if (fs.existsSync(vanillaNames)) {
  const re = /"DOTA_Tooltip_[Aa]bility_([A-Za-z0-9_]+)"\s+"([^"]*)"/g; let m; const t = fs.readFileSync(vanillaNames, 'utf8');
  while ((m = re.exec(t))) if (!names['=' + m[1]]) names['=' + m[1]] = m[2];
}
function displayName (ent) {
  let n = names['=' + ent];
  if (n && n.startsWith('#{')) n = names['=' + n.replace(/^#\{DOTA_Tooltip_[Aa]bility_|\}$/g, '')] || n;
  return n || ent;
}

// ---- labels and wording ----
const ACR = { hp: 'HP', str: 'STR', agi: 'AGI', int: 'INT', pct: '%', ms: 'MS', as: 'AS', aoe: 'AoE', xp: 'XP' };
const label = k => k.split('.').filter(x => x !== 'AbilityValues' && x !== 'AbilitySpecial' && x !== 'value')
  .join(' ').split(/[_ ]/).map(w => ACR[w] || (w[0] ? w[0].toUpperCase() + w.slice(1) : w)).join(' ').replace(/ %/g, ' %');
const fmt = v => v.trim().split(/\s+/).join('/');
const nums = v => v.trim().split(/\s+/).map(Number);
function verb (a, b) {
  const x = nums(a); const y = nums(b);
  if (x.some(isNaN) || y.some(isNaN)) return 'changed';
  const avg = l => l.reduce((s, n) => s + n, 0) / l.length;
  return avg(y) > avg(x) ? 'increased' : avg(y) < avg(x) ? 'reduced' : 'changed';
}
const COSMETIC = new Set(['FightRecapLevel', 'AbilityTextureName', 'Model', 'ItemQuality', 'ItemShopTags', 'ItemAliases']);

// ---- diff ----
const changed = git('diff', '--name-only', from, to, '--', 'game/scripts/npc').split('\n').filter(f => f.endsWith('.txt'));
const groups = {}; // group -> { title, lines:Set, other:Set }
function add (group, title, line, cosmetic) {
  const g = groups[group] = groups[group] || { title, lines: [], other: [] };
  const arr = cosmetic ? g.other : g.lines; if (!arr.includes(line)) arr.push(line);
}
for (const f of changed) {
  const a = parse(show(from, f)); const b = parse(show(to, f));
  const rootA = a[Object.keys(a)[0]] || {}; const rootB = b[Object.keys(b)[0]] || {};
  const isEntityFile = /\/(items|abilities|heroes|units)\//.test(f) || /^game\/scripts\/npc\/items\//.test(f);
  if (!isEntityFile) { // whole-file settings like neutral_items.txt
    const fa = flatten(rootA, '', {}); const fb = flatten(rootB, '', {});
    const title = f.split('/').pop().replace('.txt', '').split('_').map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
    for (const k of [...new Set([...Object.keys(fa), ...Object.keys(fb)])].sort()) {
      if (fa[k] === fb[k]) continue;
      const lab = label(k.split('.').filter(s => !/^(madstone_limits|neutral_tiers)$/.test(s)).map(s => /^\d+$/.test(s) ? `Tier_${s}` : s).join('.'));
      add(title, title, fa[k] === undefined ? `${lab}: now ${fmt(fb[k])}` : fb[k] === undefined ? `${lab}: removed (was ${fmt(fa[k])})` : `${lab} ${verb(fa[k], fb[k])} from ${fmt(fa[k])} to ${fmt(fb[k])}`);
    }
    continue;
  }
  for (const ent of [...new Set([...Object.keys(rootA), ...Object.keys(rootB)])]) {
    const ea = typeof rootA[ent] === 'object' ? flatten(rootA[ent], '', {}) : {};
    const eb = typeof rootB[ent] === 'object' ? flatten(rootB[ent], '', {}) : {};
    const base = ent.replace(/_\d+$/, '');
    const isRecipe = /^item_recipe_/.test(ent);
    const title = isRecipe ? `${displayName(base.replace('item_recipe_', 'item_'))} (recipe)` : displayName(base) === base ? displayName(ent) : displayName(base);
    for (const k of [...new Set([...Object.keys(ea), ...Object.keys(eb)])].sort()) {
      if (ea[k] === eb[k] || /\.(var_type|affected_by_aoe_increase|RequiresScepter|RequiresShard)$/.test(k)) continue;
      const lab = label(k); const cosmetic = COSMETIC.has(k.split('.').pop());
      const line = ea[k] === undefined ? `${lab}: now ${fmt(eb[k])}`
        : eb[k] === undefined ? `${lab} removed (was ${fmt(ea[k])})`
          : `${lab} ${verb(ea[k], eb[k])} from ${fmt(ea[k])} to ${fmt(eb[k])}`;
      add(base, title, line, cosmetic);
    }
  }
}

const out = [`# KV changes ${from}..${to}`, '', '_Generated by scripts/dota-patch/kv-patchnotes.js. KV values only; comments ignored; tiers _2.._5 merged when identical._', ''];
for (const g of Object.keys(groups).sort((x, y) => groups[x].title.localeCompare(groups[y].title))) {
  const { title, lines, other } = groups[g];
  if (!lines.length && !other.length) continue;
  out.push(`### ${title}`);
  for (const l of lines) out.push(`- ${l}`);
  for (const l of other) out.push(`- (no gameplay change) ${l}`);
  out.push('');
}
const text = out.join('\n');
if (outFile) fs.writeFileSync(outFile, text); else process.stdout.write(text);
