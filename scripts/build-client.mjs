/**
 * 把零依赖的 ESM 核心逻辑拼成单文件客户端 lib/client.js，
 * 外层包 window.__ModuleLoader__.load({ id, factory })（真实插件格式）。
 *
 * 为什么不用打包器：核心逻辑全部零依赖、纯 ESM，拼接可控且产物可审；
 * 客户端 UI 用纯 DOM，不 require 任何宿主组件。
 *
 * 拼接规则（所有源码进同一个 IIFE 作用域）：
 *  - 删除所有 import 行；
 *  - `import { a as b }` 生成别名绑定 `var b = a;`；
 *  - `import * as ns from './x.js'` 生成命名空间对象 `var ns = { ...x.js 的导出 }`；
 *  - 删除 export 关键字 / default 导出 / re-export。
 *
 * 运行：node scripts/build-client.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

const SOURCES = [
  ['lib/core/model.js',   'model'],
  ['lib/core/router.js',  'router'],
  ['lib/core/settings.js','settings'],
  ['lib/core/path.js',    'path'],
  ['lib/tools.js',        'tools'],
  ['lib/client-ui.js',    null],
];

/** 抽出一个文件顶层 export 的名字。 */
function exportedNames(src) {
  const names = [];
  const re = /^export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm;
  let m;
  while ((m = re.exec(src))) names.push(m[1]);
  return names;
}

/** 解析 import 行，产出别名绑定与命名空间绑定。 */
function bindings(src) {
  const out = [];
  const lines = src.split('\n');
  for (const line of lines) {
    const t = line.trim();
    if (!/^import\s/.test(t)) continue;
    // import * as ns from './x.js'
    let m = t.match(/^import\s+\*\s+as\s+([\w$]+)\s+from\s+['"]([^'"]+)['"]/);
    if (m) {
      const target = join(dirname('lib/'), m[2]).replace(/\\/g, '/');
      // m[2] 形如 './core/model.js' 或 './tools.js'，基于当前文件所在目录解析
      out.push({ kind: 'ns', name: m[1], file: m[2] });
      continue;
    }
    // import { a, b as c } from '...'
    m = t.match(/^import\s+\{([\s\S]*?)\}\s+from\s+['"][^'"]+['"]/);
    if (m) {
      for (const raw of m[1].split(',')) {
        const part = raw.trim();
        if (!part) continue;
        const as = part.match(/^([\w$]+)\s+as\s+([\w$]+)$/);
        if (as) out.push({ kind: 'alias', from: as[1], name: as[2] });
      }
    }
  }
  return out;
}

function strip(src) {
  return src
    .replace(/^import\s[^;]*?;\s*$/gm, '')                  // 单行 import
    .replace(/^export\s+default[\s\S]*$/gm, '')             // default 导出
    .replace(/^export\s+\*\s+as\s+\w+\s+from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^export\s+/gm, '');
}

// 目录 -> 导出名，供 namespace 绑定使用（用相对 lib/ 的路径做 key）
const byPath = {};
for (const [p] of SOURCES) byPath[p] = read(p);

function resolveNs(fromFile, rel) {
  // fromFile 例如 'lib/tools.js'，rel 例如 './core/model.js'
  const base = dirname(fromFile);
  const key = join(base, rel).replace(/\\/g, '/');
  const src = byPath[key] || byPath[rel.replace(/^\.\//, 'lib/')];
  if (!src) throw new Error('cannot resolve namespace target: ' + fromFile + ' -> ' + rel);
  return exportedNames(src);
}

const chunks = [];
const post = [];
for (const [p] of SOURCES) {
  const src = read(p);
  chunks.push(`// ---- ${p} ----\n` + strip(src));
  for (const b of bindings(src)) {
    if (b.kind === 'alias') {
      post.push(`  var ${b.name} = ${b.from};`);
    } else {
      const names = resolveNs(p, b.file);
      post.push(`  var ${b.name} = { ${names.join(', ')} };`);
    }
  }
}

const parts = chunks.join('\n\n');

const banner = `/**
 * dsh-conversation-teams · 客户端 bundle（由 scripts/build-client.mjs 生成，请勿手改）。
 * 加载格式对齐 DSH 真实插件：window.__ModuleLoader__.load({ id, factory })。
 * 同时暴露 window.DshConversationTeams.mount() 供独立挂载与验证。
 */
`;

const out = `${banner}(function (global) {
  'use strict';
  // 宿主 React：只有 __ModuleLoader__ 的 factory 能拿到，由它在加载时注入。
  var React = null;
${parts.split('\n').map((l) => '  ' + l).join('\n')}

  // ---- ESM 别名 / 命名空间绑定（由打包脚本生成）----
${[...new Set(post)].join('\n')}

  var api = { apply: apply, inject: inject, mount: mount };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof global !== 'undefined') {
    global.DshConversationTeams = api;
    if (global.__ModuleLoader__ && typeof global.__ModuleLoader__.load === 'function') {
      global.__ModuleLoader__.load({
        id: 'dsh-conversation-teams',
        factory: function (require) {
          // 真实宿主在这里传 require；拿不到 React 就退化成「无 UI 组件」，
          // 但工具与宿主侧逻辑不受影响（不会像之前那样整条 entry failed）。
          if (typeof require === 'function') {
            try { React = require('react'); } catch (error) { React = null; }
          }
          return api;
        }
      });
    }
  }
  return api;
})(typeof window !== 'undefined' ? window : globalThis);
`;

const version = JSON.parse(read('package.json')).version;
const stamped = out.replace(/__DSHCT_VERSION__/g, version);
writeFileSync(join(ROOT, 'lib/client.js'), stamped, 'utf8');
console.log('built lib/client.js:', stamped.length, 'chars', '(v' + version + ')');
console.log('bindings:', [...new Set(post)].length);
