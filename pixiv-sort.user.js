// ==UserScript==
// @name         pixiv 收藏排序
// @namespace    dsh.pixiv.sort
// @version      2.2.1
// @description  pixiv 标签搜索页按收藏数/浏览量排序，支持年龄、作品类型、AI 和数值筛选，以及原图下载
// @downloadURL  https://cdn.jsdelivr.net/gh/Arletaaa/pixiv-sort@main/pixiv-sort.user.js
// @updateURL    https://cdn.jsdelivr.net/gh/Arletaaa/pixiv-sort@main/pixiv-sort.user.js
// @match        https://www.pixiv.net/*
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @connect      i.pximg.net
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';
  if (document.getElementById('pxs-root')) return;

  /* ================= 配置 ================= */
  const CFG_KEY = 'pxs.cfg.v6';
  const COUNT_KEY = 'pxs.counts.v7';
  const LEGACY_COUNT_KEY = 'pxs.counts.v6';
  const COUNT_TTL = 7 * 864e5;   // 缓存有效期
  const COUNT_MAX = 5000;        // 缓存条数上限

  const DEF = {
    pageFrom: 1, pageTo: 1,
    interval: 500, pageSize: 24,
    sortKey: 'bookmark',        // 'bookmark' | 'view'
    minEnabled: false,
    minKey: 'bookmark',         // 'bookmark' | 'view'
    minValue: 0,
    age: 'all',
    types: [0, 1, 2],
    filterAI: true,             // true → ai_type=1
    saveMode: 'download',       // 'download' | 'dir'
    saveDir: 'pixiv',
    askPath: false,
    template: '{title}_{id}',
  };

  function readJson(k, dflt) {
    try { const v = JSON.parse(localStorage.getItem(k) || 'null'); return v == null ? dflt : v; }
    catch (e) { return dflt; }
  }
  const savedConfig = readJson(CFG_KEY, {});
  const cfg = Object.assign({}, DEF, savedConfig);
  const ages = { all: '全部', safe: '全年龄', r18: 'R-18' };
  const typeNames = ['插画', '漫画', '动图'];
  if (!Object.hasOwn(ages, savedConfig.age)) cfg.age = savedConfig.filterR18 ? 'safe' : 'all';
  delete cfg.filterR18;
  cfg.types = DEF.types.filter(id => Array.isArray(cfg.types) && cfg.types.includes(id));
  delete cfg.remember;
  delete cfg.recent;
  const persist = () => { try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) { log('设置未保存 ' + e.message); } };

  // 老配置只有 pages（单值），迁移成 1..N
  if (savedConfig.pages && savedConfig.pageFrom == null) {
    const n = Math.min(50, Math.max(1, Number(cfg.pages) || 1));
    cfg.pageFrom = 1;
    cfg.pageTo = n;
  }

  let counts = {};
  let cacheDB;
  const dirty = new Set();
  function persistCounts(clear = false) {
    if (!cacheDB) {
      try { localStorage.setItem(COUNT_KEY, JSON.stringify(counts)); }
      catch (e) { log('仅使用内存缓存 ' + e.message); }
      dirty.clear();
      return;
    }
    if (!dirty.size && !clear) return;
    const batch = [...dirty];
    dirty.clear();
    try {
      const tx = cacheDB.transaction('metrics','readwrite');
      const store = tx.objectStore('metrics');
      tx.onabort = () => {
        batch.forEach(id => dirty.add(id));
        log('缓存写入失败 ' + tx.error?.message);
      };
      if (clear) store.clear();
      for (const id of batch) {
        if (counts[id]) store.put(counts[id],id);
        else store.delete(id);
      }
    } catch (e) {
      batch.forEach(id => dirty.add(id));
      log('缓存写入失败 ' + e.message);
    }
  }

  async function initCache() {
    try {
      const data = await new Promise((resolve,reject) => {
        const req = indexedDB.open('pxs.metrics',1);
        req.onupgradeneeded = () => req.result.createObjectStore('metrics');
        req.onerror = req.onblocked = () => reject(new Error('无法打开缓存'));
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('metrics');
          const store = tx.objectStore('metrics');
          const keys = store.getAllKeys();
          const values = store.getAll();
          tx.onabort = () => reject(tx.error);
          tx.oncomplete = () => resolve({db, keys:keys.result, values:values.result});
        };
      });
      cacheDB = data.db;
      data.keys.forEach((id,i) => { counts[id] = data.values[i]; });
    } catch (e) {
      counts = readJson(COUNT_KEY,{});
      log('IndexedDB 不可用，使用本地存储');
    }
    if (!readJson('pxs.migrated.v7',false)) {
      for (const [id,row] of Object.entries(readJson(LEGACY_COUNT_KEY,{}))) {
        if (!counts[id] && (row?.b > 0 || row?.v > 0)) {
          counts[id] = {b:row.b || null,v:row.v || null,t:row.t};
          dirty.add(id);
        }
      }
      persistCounts();
      try { localStorage.setItem('pxs.migrated.v7','true'); }
      catch (e) { log('无法标记旧缓存迁移'); }
    }
    pruneCounts();
    updateCacheAdv();
  }

  const state = { items: [], shown: [], page: 1, keyword: null, running: false, dirHandle: null };

  /* ================= 工具 ================= */
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const fmt = n => n == null ? "—" : Number(n).toLocaleString('en-US');

  function toNum(v) {
    if (typeof v === 'string' && /^\d+$/.test(v)) v = Number(v);
    return Number.isSafeInteger(v) && v >= 0 ? v : null;
  }
  function delay() {
    const base = Math.max(0, cfg.interval);
    if (!base) return 0;
    return Math.round(base * (0.6 + Math.random() * 0.8));
  }
  function rangeText() {
    const base = Math.max(0, cfg.interval);
    if (!base) return '无间隔';
    return Math.round(base * 0.6) + '–' + Math.round(base * 1.4) + ' ms';
  }
  function filterText(options = cfg) {
    return ages[options.age] + ' · ' + (options.types.map(id => typeNames[id]).join('、') || '未选类型') +
      ' · ' + (options.filterAI ? '屏蔽 AI' : '含 AI');
  }
  function pageText() {
    return cfg.pageFrom === cfg.pageTo
      ? '第 ' + cfg.pageFrom + ' 页'
      : '第 ' + cfg.pageFrom + '–' + cfg.pageTo + ' 页';
  }
  const sortName = k => (k === 'view' ? '浏览量' : '收藏数');

  function currentKeyword() {
    const m = location.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]+)?\/)?tags\/([^/]+)/i);
    if (!m) return null;
    try { const k = decodeURIComponent(m[1]).trim(); return k || null; } catch (e) { return m[1]; }
  }

  /* ================= 缓存清理 ================= */
  function pruneCounts() {
    const now = Date.now();
    let removed = 0;
    for (const k of Object.keys(counts)) {
      const v = counts[k];
      if (!v || typeof v.t !== 'number' || now - v.t >= (v.ttl || COUNT_TTL)) { dirty.add(k); delete counts[k]; removed++; }
    }
    const keys = Object.keys(counts);
    if (keys.length > COUNT_MAX) {
      keys.sort((a, b) => (counts[a].t || 0) - (counts[b].t || 0));
      for (const k of keys.slice(0, keys.length - COUNT_MAX)) { dirty.add(k); delete counts[k]; removed++; }
    }
    if (removed) persistCounts();
    return { removed, left: Object.keys(counts).length };
  }

  /* ================= 数据取值 ================= */
  function dataOf(it) {
    return {
      b: it.__b ?? toNum(it.bookmarkCount ?? it.bookmarkData?.count),
      v: it.__v ?? toNum(it.viewCount),
    };
  }
  const metricOf = (it, key) => dataOf(it)[key === 'view' ? 'v' : 'b'];
  const filtering = () => cfg.minEnabled && cfg.minValue > 0;
  const missing = it => metricOf(it, cfg.sortKey) == null ||
    (filtering() && metricOf(it, cfg.minKey) == null);

  function mergeCache(it) {
    const row = counts[it.id];
    if (!row || Date.now() - row.t >= (row.ttl || COUNT_TTL)) return;
    const d = dataOf(it);
    it.__b = d.b ?? toNum(row.b);
    it.__v = d.v ?? toNum(row.v);
  }

  function updatePending() {
    const applied = state.applied;
    const changed = applied && filterText(applied) !== filterText(cfg);
    $('pxs-run').textContent = applied ? '重新抓取' : '开始抓取';
    $('pxs-pending').textContent = !cfg.types.length ? '未选择作品类型，暂不抓取' :
      changed ? '筛选条件已修改，重新抓取后生效' : '';
    $('pxs-pending').hidden = !$('pxs-pending').textContent;
  }

  function rebuild() {
    $('pxs-confirm').hidden = $('pxs-cancel').hidden = true;
    const score = it => metricOf(it, cfg.sortKey) ?? -1;
    updatePending();
    state.shown = state.items.filter(it => !filtering() ||
      (metricOf(it, cfg.minKey) ?? -1) >= cfg.minValue).sort((a, b) => score(b) - score(a));
    const n = state.items.filter(missing).length;
    el.fill.hidden = !n || state.running;
    el.fill.textContent = '补全数据 (' + n + ')';
    renderPage();
    setStatus(summary() + ' · ' + filterText(state.applied) + ' · 显示 ' + state.shown.length + '/' + state.items.length +
      (n ? ' · 缺数据 ' + n + ' 条，排序或筛选可能不完整' : ''));
  }

  function summary() {
    const parts = ['按' + sortName(cfg.sortKey)];
    if (cfg.minEnabled && cfg.minValue > 0) parts.push(sortName(cfg.minKey) + ' ≥ ' + fmt(cfg.minValue));
    return parts.join(' · ');
  }

  function renderPage() {
    const per = cfg.pageSize;
    const pages = Math.max(1, Math.ceil(state.shown.length / per));
    state.page = clamp(state.page, 1, pages);
    const slice = state.shown.slice((state.page - 1) * per, state.page * per);

    const frag = document.createDocumentFragment();
    for (const it of slice) frag.appendChild(makeCard(it));
    el.grid.innerHTML = '';
    el.grid.appendChild(frag);
    el.grid.scrollTop = 0;

    el.info.textContent = state.shown.length
      ? state.page + ' / ' + pages + ' · ' + state.shown.length + '/' + state.items.length + ' 条'
      : '—';
    el.prev.disabled = state.page <= 1;
    el.next.disabled = state.page >= pages;
  }

  function makeCard(it) {
    const card = document.createElement('a');
    card.className = 'pxs-card';
    card.href = '/artworks/' + it.id;
    card.target = '_blank';
    card.rel = 'noopener';

    const thumb = document.createElement('div');
    thumb.className = 'pxs-thumb';

    const ph = document.createElement('span');
    ph.className = 'pxs-ph';
    ph.textContent = 'IMAGE';
    thumb.appendChild(ph);

    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.src = it.url || it.thumb || '';
    img.addEventListener('load', () => img.classList.add('pxs-ready'));
    img.addEventListener('error', () => img.remove());
    if (img.complete && img.naturalWidth) img.classList.add('pxs-ready');
    thumb.appendChild(img);

    const d = dataOf(it);
    const isView = cfg.sortKey === 'view';
    const score = document.createElement('span');
    score.className = 'pxs-score';
    score.innerHTML = '<i>' + (isView ? '👁' : '♥') + '</i>' + fmt(isView ? d.v : d.b);
    thumb.appendChild(score);

    if (it.pageCount > 1) {
      const multi = document.createElement('span');
      multi.className = 'pxs-multi';
      multi.textContent = it.pageCount + 'P';
      thumb.appendChild(multi);
    }

    const type = toNum(it.illustType);
    if (type === 1 || type === 2) {
      const badge = document.createElement('span');
      badge.className = 'pxs-kind';
      badge.dataset.kind = type === 2 ? 'ugoira' : 'manga';
      badge.textContent = typeNames[type];
      thumb.appendChild(badge);
    }

    const dl = document.createElement('button');
    dl.className = 'pxs-dl';
    dl.type = 'button';
    dl.textContent = '⬇ 原图';
    dl.addEventListener('click', ev => { ev.preventDefault(); ev.stopPropagation(); startDownload(it, thumb, dl); });
    thumb.appendChild(dl);

    card.appendChild(thumb);

    const title = document.createElement('div');
    title.className = 'pxs-title';
    title.textContent = it.title || '(无标题)';
    title.title = it.title || '';
    card.appendChild(title);

    const user = document.createElement('div');
    user.className = 'pxs-user';
    user.textContent = it.userName || '';
    card.appendChild(user);

    return card;
  }

  const CSS = `
  #pxs-root{position:fixed;inset:0;pointer-events:none;z-index:2147483647;
    --ink:#101216;--muted:#6b7280;--line:#e8eaef;--soft:#f6f7f9;--accent:#0f62fe;--danger:#d93025;
    font:13px/1.55 "Avenir Next","Segoe UI Variable Text","SF Pro Text",-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;
    color:var(--ink);-webkit-font-smoothing:antialiased}
  #pxs-root *{box-sizing:border-box}
  #pxs-root button{font:inherit;cursor:pointer;color:inherit}
  #pxs-fab{pointer-events:auto;position:fixed;right:22px;bottom:22px;display:inline-flex;align-items:center;gap:9px;
    padding:11px 18px;background:#fff;border:1px solid var(--line);border-radius:999px;
    box-shadow:0 12px 32px -14px rgba(15,23,42,.3);letter-spacing:.02em;transition:.18s ease}
  #pxs-fab::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--accent)}
  #pxs-fab:hover{border-color:var(--accent);color:var(--accent);transform:translateY(-1px)}
  #pxs-panel{pointer-events:auto;position:fixed;right:22px;bottom:78px;width:min(var(--panel-w,min(1060px,92vw)),100vw - 34px);height:min(var(--panel-h,min(78vh,720px)),100vh - 90px);
    display:flex;flex-direction:column;background:#fff;border:1px solid var(--line);border-radius:18px;
    box-shadow:0 34px 80px -28px rgba(15,23,42,.38);overflow:hidden}
  #pxs-panel[hidden]{display:none}
  #pxs-root #pxs-resize{position:absolute;top:0;left:0;z-index:2;width:26px;height:26px;min-width:0;min-height:0;
    cursor:nwse-resize;touch-action:none;padding:0;border:none;background:transparent;color:var(--muted)}
  #pxs-resize::before,#pxs-resize::after{content:"";position:absolute;top:10px;left:4px;width:14px;height:2px;
    background:currentColor;transform:rotate(-45deg);border-radius:2px}
  #pxs-resize::after{width:20px;top:14px;left:5px}
  #pxs-root #pxs-resize:hover{color:var(--accent)}
  #pxs-panel[data-small="1"] #pxs-head{padding:9px 12px 9px 30px;gap:8px}
  #pxs-panel[data-small="1"] .pxs-brand{display:none}
  #pxs-panel[data-small="1"] #pxs-settings{position:absolute;inset:0 0 auto;z-index:3;max-height:90%;box-shadow:0 8px 24px #0002}
  #pxs-panel[data-small="1"] #pxs-sheet-close{display:block;position:sticky;top:0;z-index:1;flex:none}
  #pxs-panel[data-small="1"] #pxs-grid{padding:10px;gap:10px;grid-template-columns:repeat(auto-fill,minmax(140px,1fr))}
  #pxs-panel[data-small="1"] #pxs-statusbar{max-height:30%;overflow:auto;flex-shrink:0}
  #pxs-panel[data-small="1"] #pxs-controls{gap:10px;padding:0 0 10px}
  #pxs-head{display:flex;align-items:center;gap:16px;padding:14px 18px 14px 30px;border-bottom:1px solid var(--line)}
  .pxs-brand{font-size:11px;letter-spacing:.16em;color:var(--muted);white-space:nowrap}
  #pxs-kw{font-size:12px;padding:3px 10px;border:1px solid var(--line);border-radius:999px;background:var(--soft);
    max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .pxs-grow{flex:1}
  .pxs-btn{padding:7px 14px;border:1px solid var(--line);border-radius:9px;background:#fff;transition:.15s}
  .pxs-btn:hover{border-color:#c9ced8;background:#fbfbfc}
  .pxs-btn-primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600;letter-spacing:.02em}
  .pxs-btn-primary:hover{background:#0a55da;border-color:#0a55da;color:#fff}
  .pxs-btn:disabled{opacity:.5;cursor:default}
  .pxs-btn-sm{padding:4px 10px;font-size:11px;border-radius:7px}
  #pxs-close{width:32px;height:32px;border:1px solid transparent;border-radius:9px;background:transparent;color:var(--muted)}
  #pxs-close:hover{background:var(--soft);color:var(--ink)}
  #pxs-controls{display:flex;align-items:center;gap:16px;padding:10px 18px;border-bottom:1px solid var(--line);flex-wrap:wrap;font-size:12px;color:var(--muted)}
  #pxs-controls label{display:inline-flex;align-items:center;gap:7px}
  .pxs-num{width:58px;padding:5px 8px;border:1px solid var(--line);border-radius:8px;background:#fff;
    font:inherit;font-variant-numeric:tabular-nums;color:var(--ink);text-align:right}
  .pxs-num-wide{width:92px}
  .pxs-sel{padding:5px 8px;border:1px solid var(--line);border-radius:8px;background:#fff;font:inherit;color:var(--ink)}
  .pxs-num:focus,.pxs-sel:focus{outline:2px solid rgba(15,98,254,.18);border-color:var(--accent)}
  #pxs-jitter{color:#98a0ac;font-variant-numeric:tabular-nums}
  .pxs-sep{width:1px;height:18px;background:var(--line)}
  .pxs-check{display:inline-flex;align-items:center;gap:6px;cursor:pointer;user-select:none;color:var(--ink)}
  .pxs-check input{width:14px;height:14px;margin:0;accent-color:var(--accent)}
  #pxs-filters{display:flex;align-items:center;flex-wrap:wrap;gap:10px 24px;flex:1 0 100%;min-width:0;margin:0;padding:0;border:0}
  #pxs-filters:disabled{opacity:.65}
  .pxs-filter-group,.pxs-types,.pxs-ages{display:flex;align-items:center;gap:10px}
  .pxs-ages{background:var(--soft);border-radius:10px;padding:3px;gap:2px}
  .pxs-ages label{position:relative;cursor:pointer;flex:1}
  .pxs-ages input{position:absolute;inset:0;opacity:0;width:100%;height:100%;margin:0;cursor:pointer}
  .pxs-ages span{display:grid;place-items:center;min-height:30px;width:100%;padding:0 13px;border-radius:7px;white-space:nowrap;color:var(--ink)}
  .pxs-ages input:checked + span{background:var(--accent);color:white;font-weight:600}
  .pxs-ages input:focus-visible + span{outline:2px solid var(--ink);outline-offset:1px}
  .pxs-types{gap:4px}
  .pxs-types label{padding:0 8px;min-height:32px}
  #pxs-pending{font-weight:600;color:var(--ink)}
  .pxs-seg{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden}
  .pxs-seg button{padding:4px 14px;border:0;background:#fff;font-size:12px;color:var(--muted);transition:.15s}
  .pxs-seg button[data-on="1"]{background:var(--accent);color:#fff;font-weight:600}
  .pxs-seg button:not([data-on="1"]):hover{background:var(--soft);color:var(--ink)}
  #pxs-settings{display:none;flex-direction:column;gap:10px;padding:12px 18px;background:#fbfbfc;border-bottom:1px solid var(--line);max-height:280px;overflow:auto}
  #pxs-settings[data-open="1"]{display:flex}
  .pxs-row{display:flex;align-items:center;gap:18px;flex-wrap:wrap;font-size:12px;color:var(--muted)}
  .pxs-row label{display:inline-flex;align-items:center;gap:6px}
  #pxs-settings input[type=text]{width:190px;padding:5px 9px;border:1px solid var(--line);border-radius:8px;font:inherit;color:var(--ink)}
  .pxs-hint{font-size:11px;color:#9aa1ad}
  .pxs-guide{border:1px solid var(--line);border-radius:9px;background:#fff;padding:0 12px}
  .pxs-guide summary{padding:8px 0;font-size:12px;color:var(--ink);cursor:pointer;letter-spacing:.02em}
  .pxs-guide ol{margin:0 0 10px 18px;padding:0;font-size:12px;color:var(--muted);line-height:1.8}
  .pxs-guide code{background:var(--soft);border-radius:4px;padding:1px 5px;font-size:11px}
  #pxs-dirbox{display:inline-flex;align-items:center;gap:8px}
  #pxs-dirname{font-variant-numeric:tabular-nums}
  .pxs-badge{font-size:11px;padding:2px 9px;border-radius:999px;border:1px solid var(--line);background:#fff}
  .pxs-badge[data-state="ok"]{color:#0a7a45;border-color:#bfe6d1;background:#f1fbf5}
  .pxs-badge[data-state="warn"]{color:var(--danger);border-color:#f3c9c4;background:#fdf3f2}
  #pxs-statusbar{display:flex;align-items:center;gap:12px;padding:9px 18px;border-bottom:1px solid var(--line);font-size:12px;color:var(--muted)}
  #pxs-status{font-variant-numeric:tabular-nums}
  #pxs-fill{padding:4px 11px;border:1px solid rgba(15,98,254,.4);border-radius:999px;background:#f2f6ff;color:var(--accent);font-size:11px}
  #pxs-fill:hover{background:#e8efff}
  #pxs-dl{font-size:11px;color:var(--muted);font-variant-numeric:tabular-nums;padding:3px 10px;
    border:1px solid var(--line);border-radius:999px;background:#fff;cursor:pointer;transition:.15s}
  #pxs-dl:hover{color:var(--ink);border-color:#c9ced8}
  #pxs-dl[data-fail="1"]{color:var(--danger);border-color:#f3c9c4;background:#fdf3f2}
  #pxs-dl[data-busy="1"]::before{content:"●";margin-right:6px;color:var(--accent);animation:pxs-pulse 1s ease-in-out infinite}
  @keyframes pxs-pulse{0%,100%{opacity:.25}50%{opacity:1}}
  #pxs-grid{flex:1;overflow:auto;padding:16px 18px;display:grid;gap:16px;align-content:start;
    grid-template-columns:repeat(auto-fill,minmax(146px,1fr))}
  .pxs-card{display:block;text-decoration:none;color:inherit;transition:transform .18s ease}
  .pxs-card:hover{transform:translateY(-2px)}
  .pxs-thumb{position:relative;width:100%;padding-top:100%;border-radius:11px;overflow:hidden;background:var(--soft);border:1px solid var(--line)}
  .pxs-thumb img{position:absolute;left:0;top:0;width:100%!important;height:100%!important;object-fit:cover;
    display:block;opacity:0;transition:opacity .35s ease}
  .pxs-thumb img.pxs-ready{opacity:1}
  .pxs-ph{position:absolute;inset:0;display:grid;place-items:center;font-size:11px;color:#b9bfca;letter-spacing:.08em}
  .pxs-score{position:absolute;left:8px;top:8px;display:flex;align-items:center;gap:4px;padding:2px 8px;border-radius:6px;
    background:rgba(255,255,255,.94);font-size:11px;font-variant-numeric:tabular-nums;box-shadow:0 1px 4px rgba(15,23,42,.14)}
  .pxs-score i{font-style:normal;color:#e8456b}
  .pxs-multi{position:absolute;right:8px;top:8px;padding:2px 7px;border-radius:6px;background:rgba(16,18,22,.72);color:#fff;font-size:10px}
  .pxs-kind{position:absolute;left:8px;bottom:8px;padding:3px 6px;border-radius:6px;
    background:#1655a6;color:#fff;font-size:11px;font-weight:600;line-height:14px;box-shadow:0 1px 4px #0003;pointer-events:none}
  .pxs-kind[data-kind="ugoira"]{background:#7137b5}
  .pxs-dl{position:absolute;right:8px;bottom:8px;padding:4px 10px;border:1px solid var(--line);border-radius:7px;background:#fff;
    font-size:11px;opacity:0;transition:.15s ease;box-shadow:0 2px 10px rgba(15,23,42,.16)}
  .pxs-card:hover .pxs-dl{opacity:1}
  .pxs-dl:hover{background:var(--accent);border-color:var(--accent);color:#fff}
  .pxs-title{padding:9px 2px 0;font-size:12px;font-weight:600;line-height:1.45;letter-spacing:.01em;
    display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
  .pxs-user{padding:3px 2px 0;font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .pxs-picker{position:absolute;left:8px;right:8px;bottom:8px;padding:6px;border:1px solid var(--line);border-radius:8px;
    background:#fff;display:flex;flex-wrap:wrap;gap:4px;max-height:96px;overflow:auto;box-shadow:0 8px 24px -10px rgba(15,23,42,.3)}
  .pxs-picker button{padding:2px 8px;border:1px solid var(--line);border-radius:6px;background:#fff;font-size:11px}
  .pxs-picker button:hover{border-color:var(--accent);color:var(--accent)}
  #pxs-foot{display:flex;align-items:center;justify-content:center;gap:16px;padding:10px 18px;border-top:1px solid var(--line)}
  .pxs-pg{width:30px;height:30px;border:1px solid var(--line);border-radius:8px;background:#fff;display:grid;place-items:center;color:var(--ink)}
  .pxs-pg:not(:disabled):hover{border-color:var(--accent);color:var(--accent)}
  .pxs-pg:disabled{opacity:.32;cursor:default}
  #pxs-pageinfo{min-width:150px;text-align:center;font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
  #pxs-logbox{flex:none;overflow-wrap:anywhere;border-top:1px solid var(--line);max-height:132px;overflow:auto;background:#fcfcfd}
  #pxs-logbox summary{padding:6px 18px;font-size:11px;color:#98a0ac;cursor:pointer;letter-spacing:.06em}
  #pxs-log{margin:0;padding:0 18px 10px;font:11px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace;color:#8b939f;white-space:pre-wrap}
  #pxs-root [hidden]{display:none!important}
  #pxs-root button:disabled{opacity:.5;cursor:default}
  #pxs-root .pxs-btn-primary,#pxs-root .pxs-seg button[data-on="1"]{color:white}
  #pxs-root .pxs-dl:focus-visible{opacity:1}
  #pxs-statusbar{flex-wrap:wrap}
  #pxs-status{flex:1 1 140px;overflow-wrap:anywhere}
  #pxs-dirbox{flex-wrap:wrap}
  #pxs-grid,#pxs-settings,#pxs-logbox{overscroll-behavior:contain}
  #pxs-sheet-close{display:none}
  @media (hover:none),(pointer:coarse),(max-width:800px){
    #pxs-root .pxs-dl{opacity:1}
    #pxs-root button,#pxs-root select,#pxs-root label{min-height:44px}
    #pxs-root button{min-width:44px;touch-action:manipulation}
    #pxs-root input:not([type=checkbox],[type=radio]){font-size:16px;min-height:40px}
    .pxs-ages span{min-height:44px}
    #pxs-root .pxs-picker{max-height:90%}
  }
  @media (max-width:800px),(max-height:540px){
    #pxs-root #pxs-resize{display:none}
    html:has(#pxs-panel:not([hidden])),body:has(#pxs-panel:not([hidden])){overflow:hidden}
    #pxs-fab{bottom:calc(16px + env(safe-area-inset-bottom));right:16px}
    #pxs-root #pxs-panel{inset:0;width:100%;height:100vh;height:100dvh;border:none;border-radius:0;
      padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}
    #pxs-head,#pxs-controls,#pxs-statusbar,#pxs-foot{padding:5px 10px;gap:6px}
    #pxs-head .pxs-brand,#pxs-head .pxs-grow,#pxs-statusbar .pxs-grow,.pxs-sep{display:none}
    #pxs-kw{flex:1;min-width:0;max-width:none}
    #pxs-head .pxs-btn{padding:5px 9px}
    #pxs-settings{position:absolute;bottom:0;left:0;right:0;z-index:3;max-height:90%;padding:0 14px calc(14px + env(safe-area-inset-bottom));
      box-shadow:0 0 0 100vmax #08152b66;border-radius:18px 18px 0 0}
    #pxs-sheet-close{display:block;position:sticky;top:0;z-index:1;flex:none}
    #pxs-controls{padding:0 0 10px;gap:6px}
    #pxs-filters{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,270px),1fr));align-items:end;gap:10px}
    .pxs-filter-group{display:grid;gap:5px;min-width:0}
    .pxs-types label{flex:1;justify-content:center;padding:0 3px}
    .pxs-ages span{padding:0 4px}
    #pxs-filters .pxs-check input{width:17px;height:17px}
    #pxs-controls label,.pxs-row label,.pxs-row{gap:6px;flex-wrap:wrap;max-width:100%}
    #pxs-settings input[type=text]{max-width:100%}
    #pxs-grid{min-height:0;grid-template-columns:repeat(auto-fill,minmax(min(42%,150px),1fr));padding:10px;gap:12px}
    #pxs-foot{gap:8px}
    #pxs-statusbar{max-height:30%;overflow:auto;flex-shrink:0}
    #pxs-logbox summary{padding:6px 12px}
  }
  @media (prefers-color-scheme:dark){
    #pxs-panel,#pxs-fab{color-scheme:light;background:#171a20;color:#edf1f8;--ink:#edf1f8;--muted:#b3bbcb;--line:#373d49;--soft:#242935;--accent:#356fec}
    #pxs-root :is(.pxs-btn:not(.pxs-btn-primary),.pxs-num,.pxs-sel,.pxs-guide,.pxs-badge,.pxs-pg,.pxs-dl,.pxs-picker,.pxs-picker button,.pxs-seg button:not([data-on="1"]),#pxs-settings,#pxs-settings input,#pxs-logbox,#pxs-kw,#pxs-fill){background:#222834;color:#e0e7f3}
    #pxs-root .pxs-title{color:var(--ink)}
  }
  `;

  /* ================= DOM ================= */
  const root = document.createElement('div');
  root.id = 'pxs-root';
  root.innerHTML = '<style>' + CSS + '</style>' +
    '<button id="pxs-fab">收藏/浏览排序</button>' +
    '<section id="pxs-panel" hidden>' +
      '<button id="pxs-resize" aria-label="调整窗口大小" title="拖动调整大小，双击恢复默认大小"></button>' +
      '<header id="pxs-head">' +
        '<span class="pxs-brand">PIXIV · 收藏/浏览排序</span>' +
        '<span id="pxs-kw">—</span>' +
        '<span class="pxs-grow"></span>' +
        '<button id="pxs-run" class="pxs-btn pxs-btn-primary">开始抓取</button>' +
        '<button id="pxs-cfg" class="pxs-btn">设置</button>' +
        '<button id="pxs-close" title="关闭">✕</button>' +
      '</header>' +
      '<div id="pxs-controls">' +
        '<label>基础间隔 <input id="pxs-interval" class="pxs-num" type="number" min="0" step="50"> ms</label>' +
        '<span id="pxs-jitter">—</span>' +
        '<label>抓取范围 第 <input id="pxs-from" class="pxs-num" type="number" min="1" max="50"> 页 — 第 <input id="pxs-to" class="pxs-num" type="number" min="1" max="50"> 页</label>' +
        '<label>每页显示 <select id="pxs-size" class="pxs-sel"><option value="12">12</option><option value="24">24</option><option value="48">48</option></select></label>' +
        '<fieldset id="pxs-filters" aria-label="作品筛选">' +
          '<div class="pxs-filter-group" role="radiogroup" aria-label="年龄"><span>年龄</span><div class="pxs-ages">' +
            Object.entries(ages).map(([key,name]) =>
              '<label><input type="radio" name="pxs-age" id="pxs-age-' + key + '" value="' + key + '"><span>' + name + '</span></label>').join('') +
          '</div></div>' +
          '<div class="pxs-filter-group" role="group" aria-label="作品类型"><span>作品类型</span><div class="pxs-types">' +
            typeNames.map((name,id) =>
              '<label class="pxs-check"><input type="checkbox" id="pxs-type-' + id + '" value="' + id + '">' + name + '</label>').join('') +
          '</div></div>' +
          '<label class="pxs-check"><input id="pxs-f-ai" type="checkbox"> 屏蔽 AI 作品</label>' +
        '</fieldset>' +
      '</div>' +
      '<div id="pxs-settings"><button id="pxs-sheet-close" class="pxs-btn pxs-btn-primary">完成设置</button>' +
        '<details class="pxs-guide">' +
          '<summary>使用指引</summary>' +
          '<ol>' +
            '<li>在标签搜索页打开（如 <code>/tags/初音ミク/artworks</code>），点右下角「收藏排序」。</li>' +
            '<li>年龄、作品类型和 AI 条件在点击「开始抓取」或「重新抓取」时生效。类型留空时不发起请求。</li>' +
            '<li>「设置 → 排序依据」切换收藏数 / 浏览量，切换即时重排，不重新请求。</li>' +
            '<li>若角标显示 —，说明接口没返回数值：点状态栏右侧「补全数据」，逐条补一次（缓存最长 7 天）。</li>' +
            '<li>下载原图：鼠标悬停缩略图，点「⬇ 原图」；多页作品会先让你选 p0…pN。</li>' +
            '<li>要存到固定文件夹：设置 → 指定文件夹 → 选择文件夹（浏览器重启后需点一次「重新授权」）。</li>' +
          '</ol>' +
        '</details>' +
        '<div class="pxs-row">' +
          '<span>排序依据</span>' +
          '<span class="pxs-seg">' +
            '<button id="pxs-sort-b" data-on="1" type="button">收藏数</button>' +
            '<button id="pxs-sort-v" data-on="0" type="button">浏览量</button>' +
          '</span>' +
          '<span class="pxs-hint">切换后立即重排，不重新抓取</span>' +
        '</div>' +
        '<div class="pxs-row">' +
          '<label><input id="pxs-min-on" type="checkbox"> 只显示达到阈值</label>' +
          '<select id="pxs-min-key" class="pxs-sel">' +
            '<option value="bookmark">收藏数</option>' +
            '<option value="view">浏览量</option>' +
          '</select>' +
          '<span>≥</span>' +
          '<input id="pxs-min-val" class="pxs-num pxs-num-wide" type="number" min="0" step="100" value="0">' +
          '<span class="pxs-hint">缺失阈值数据的作品暂不显示，需先点「补全数据」</span>' +
        '</div>' +
        '<div class="pxs-row">' +
          '<span>保存位置</span>' +
          '<label><input type="radio" name="pxs-sm" value="download"> 浏览器下载目录</label>' +
          '<label><input type="radio" name="pxs-sm" value="dir"> 指定文件夹（绝对路径）</label>' +
        '</div>' +
        '<div class="pxs-row"><div id="pxs-dirbox">' +
          '<button id="pxs-pick" class="pxs-btn pxs-btn-sm">选择文件夹…</button>' +
          '<button id="pxs-auth" class="pxs-btn pxs-btn-sm" hidden>重新授权</button>' +
          '<span id="pxs-dirname" class="pxs-hint">未选择</span>' +
          '<span id="pxs-dirbadge" class="pxs-badge" data-state="warn">未选择</span>' +
        '</div></div>' +
        '<div class="pxs-row" id="pxs-dlrow">' +
          '<label>子目录 <input id="pxs-dir" type="text" placeholder="pixiv"></label>' +
          '<label><input id="pxs-ask" type="checkbox"> 每次询问保存位置</label>' +
          '<span class="pxs-hint">仅「浏览器下载目录」模式生效</span>' +
        '</div>' +
        '<div class="pxs-row">' +
          '<label>文件名 <input id="pxs-tpl" type="text" placeholder="{title}_{id}"></label>' +
          '<span class="pxs-hint">可用占位：{title} {id} {page}</span>' +
        '</div>' +
        '<div class="pxs-row">' +
          '<span>本地缓存</span>' +
          '<span id="pxs-cacheadv" class="pxs-hint">—</span>' +
          '<button id="pxs-refresh" class="pxs-btn">刷新全部数据</button><button id="pxs-clearcache" class="pxs-btn pxs-btn-sm">清除缓存</button>' +
          '<span class="pxs-hint">只存作品 ID 与数值，最长 7 天过期</span>' +
        '</div>' +
        '<details id="pxs-logbox"><summary>日志</summary><pre id="pxs-log"></pre></details>' +
      '</div>' +
      '<div id="pxs-statusbar"><div id="pxs-status"><span id="pxs-message" role="status">就绪</span><div id="pxs-pending" role="status" hidden></div></div><span class="pxs-grow"></span>' +
        '<button id="pxs-dl" hidden title="全部结束后点击清零"></button><button id="pxs-dlstop" class="pxs-btn" hidden>取消排队</button><button id="pxs-retry" class="pxs-btn" hidden>重试失败项</button>' +
        '<button class="pxs-btn" id="pxs-pause" hidden>暂停</button><button class="pxs-btn" id="pxs-stop" hidden>停止</button>' +
        '<button id="pxs-resume" class="pxs-btn" hidden>继续抓取</button><button id="pxs-confirm" class="pxs-btn" hidden>确认补全</button><button id="pxs-cancel" class="pxs-btn" hidden>取消</button><button id="pxs-fill" hidden>补全数据</button></div>' +
      '<div id="pxs-manual" style="max-height:15%;overflow:auto;overflow-wrap:anywhere"></div>' +
      '<div id="pxs-grid"></div>' +
      '<footer id="pxs-foot">' +
        '<button id="pxs-prev" class="pxs-pg">‹</button>' +
        '<span id="pxs-pageinfo">—</span>' +
        '<button id="pxs-next" class="pxs-pg">›</button>' +
      '</footer>' +
    '</section>';
  document.body.appendChild(root);

  const $ = id => root.querySelector('#' + id);
  const el = {
    fab: $('pxs-fab'), panel: $('pxs-panel'), kw: $('pxs-kw'), status: $('pxs-message'),
    grid: $('pxs-grid'), info: $('pxs-pageinfo'), prev: $('pxs-prev'), next: $('pxs-next'),
    log: $('pxs-log'), fill: $('pxs-fill'), jitter: $('pxs-jitter'),
  };

  function log(msg) {
    el.log.textContent += '[' + new Date().toLocaleTimeString() + '] ' + msg + '\n';
    if (el.log.textContent.length > 24000) el.log.textContent = el.log.textContent.slice(-18000);
    const box = $('pxs-logbox');
    box.scrollTop = box.scrollHeight;
  }
  const setStatus = t => { el.status.textContent = t; };

  /* ================= 下载计数 ================= */
  const dlStat = { done: 0, submitted: 0, fail: 0, cancelled: 0, total: 0 };
  const failed = [];
  const pending = new Set();
  function renderDl() {
    const chip = $('pxs-dl');
    if (!chip) return;
    if (!dlStat.total) { chip.hidden = true; return; }
    chip.hidden = false;
    chip.dataset.fail = dlStat.fail ? '1' : '0';
    const left = dlStat.total - dlStat.done - dlStat.submitted - dlStat.fail - dlStat.cancelled;
    chip.dataset.busy = left ? '1' : '0';
    chip.textContent = [['已保存',dlStat.done],['已提交',dlStat.submitted],['等待手动保存',dlStat.fail],
      ['已取消',dlStat.cancelled],['处理中',left]].filter(pair=>pair[1]).map(pair=>pair.join(' ')).join(' · ');
    $('pxs-dlstop').hidden = !pending.size;
    $('pxs-retry').hidden = !failed.length;
  }

  const updateCacheAdv = () => { $('pxs-cacheadv').textContent = '已缓存 ' + Object.keys(counts).length + ' 条'; };

  /* ================= 网络 ================= */
  function csrfToken() {
    const m = document.querySelector('meta[name="csrf-token"]');
    return (m && m.content) || '';
  }
  async function getJson(url, signal) {
    const headers = { Accept: 'application/json' };
    const tk = csrfToken();
    if (tk) headers['x-csrf-token'] = tk;
    const res = await fetch(url, { credentials: 'include', headers, cache: 'no-store', signal: signal || AbortSignal.timeout(20000) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* 非 JSON，通常是被重定向到登录/错误页 */ }
    return { status: res.status, json, retry: res.headers.get('Retry-After') };
  }

  // 筛选是服务端参数：先清掉继承来的 mode / ai_type，再按开关重新写入
  function searchSources(types) {
    if (types.length === 3) return [{ path:'artworks', type:'all', key:'illustManga' }];
    const sources = [];
    const illust = types.includes(0), animation = types.includes(2);
    if (illust || animation) {
      sources.push({ path:'illustrations', key:'illust',
        type:illust && animation ? 'illust_and_ugoira' : illust ? 'illust' : 'ugoira' });
    }
    if (types.includes(1)) sources.push({ path:'manga', key:'manga' });
    return sources;
  }
  function searchUrl(kw, p, options, source) {
    const qs = new URLSearchParams(options.search);
    qs.delete('p');
    qs.delete('mode');
    qs.delete('ai_type');
    qs.set('word', kw);
    qs.set('p', String(p));
    if (!qs.has('order')) qs.set('order', 'date_d');
    if (!qs.has('s_mode')) qs.set('s_mode', 's_tag');
    qs.delete('type');
    if (source.type) qs.set('type', source.type);
    qs.set('mode', options.age);
    if (options.filterAI) qs.set('ai_type', '1');   // 1 = 非 AI 生成
    return '/ajax/search/' + source.path + '/' + encodeURIComponent(kw) + '?' + qs.toString();
  }

  let active;
  let cooldownUntil = 0;
  function busy(job) {
    active = job;
    showResume();
    state.running = !!job;
    for (const id of ['run','interval','from','to','filters','clearcache','refresh']) {
      $('pxs-' + id).disabled = !!job;
    }
    $('pxs-pause').hidden = $('pxs-stop').hidden = !job;
    $('pxs-pause').textContent = '暂停';
    $('pxs-confirm').hidden = $('pxs-cancel').hidden = true;
    el.fill.hidden = true;
  }

  function check(job) {
    if (active !== job || job.url !== location.href || job.signal.aborted) {
      throw new DOMException('已停止', 'AbortError');
    }
  }
  async function wait(job, ms = 0) {
    const end = Date.now() + ms;
    while (job.paused || Date.now() < end) {
      check(job);
      await sleep(job.paused ? 150 : Math.min(150, end - Date.now()));
    }
    check(job);
  }
  function pause(job, message) {
    job.paused = true;
    $('pxs-pause').textContent = '继续';
    setStatus(message);
  }
  async function request(job, url) {
    for (let attempt = 0; attempt < 3; attempt++) {
      await wait(job);
      const controller = new AbortController();
      const abort = () => controller.abort();
      job.signal.addEventListener('abort', abort);
      const timer = setTimeout(abort, 20000);
      let response;
      try {
        response = await getJson(url, controller.signal);
      } catch (error) {
        check(job);
        log('请求未完成 ' + error.message);
      } finally {
        clearTimeout(timer);
        job.signal.removeEventListener('abort', abort);
      }
      await wait(job);
      if (response) {
        const { status, json, retry } = response;
        if (status === 200 && json?.body && !json.error) return json.body;
        if (status === 401 || status === 403 || (status === 200 && !json)) {
          throw Object.assign(new Error('请检查登录和访问权限 HTTP ' + status), { fatal: true });
        }
        if (status === 429) {
          const ms = retry && (/^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now());
          const cooldown = ms > 0 ? ms : 30000 * (attempt + 1);
          job.until = cooldownUntil = Date.now() + cooldown;
          pause(job, '请求受限，' + Math.ceil(cooldown / 1000) + ' 秒后可继续');
          await wait(job);
          continue;
        }
        if (status < 500) throw new Error(json?.message || '无有效数据 HTTP ' + status);
      }
      if (attempt < 2) await wait(job, 1000 * 2 ** attempt);
    }
    throw new Error('多次请求失败');
  }

  async function execute(work) {
    if (active || !currentKeyword()) return;
    if (cooldownUntil > Date.now()) return setStatus("请求受限，请稍后再试");
    const controller = new AbortController();
    const job = { controller, signal: controller.signal, url: location.href, kw: currentKeyword(),
      options: { ...cfg, search: location.search } };
    busy(job);
    let message = '';
    try {
      await cacheReady;
      check(job);
      await work(job);
      if (job.failures) message = job.failures + ' 条更新失败，已保留可用数据';
    } catch (e) {
      message = e.name === 'AbortError' ? '已停止' : '任务中断 ' + e.message;
    } finally {
      if (active === job) {
        busy(null);
        state.page = 1;
        rebuild();
        if (message) setStatus(message + ' · ' + el.status.textContent);
      }
    }
  }

  // 仅在当前标签页会话内恢复抓取进度，不保存登录信息。
  const checkpointKey = 'pxs.progress';
  function checkpoint(next, finished = []) {
    try {
      if (!next) sessionStorage.removeItem(checkpointKey);
      else {
        const items = state.items.map(({id,title,userName,url,pageCount,bookmarkCount,viewCount,createDate,illustType}) =>
          ({id,title,userName,url,pageCount,bookmarkCount,viewCount,createDate,illustType}));
        sessionStorage.setItem(checkpointKey,JSON.stringify({key:queryKey(),next,items,finished}));
      }
    } catch (e) { log('无法保存进度 ' + e.message); }
    showResume();
  }
  function queryKey() {
    return JSON.stringify([location.href,cfg.pageFrom,cfg.pageTo,cfg.filterAI,cfg.age,cfg.types]);
  }
  function showResume() {
    if (active) { $('pxs-resume').hidden = true; return; }
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem(checkpointKey)); }
    catch (e) { log('进度不可用'); }
    const button = $('pxs-resume');
    button.hidden = !!active || saved?.key !== queryKey() || !Array.isArray(saved?.items);
    if (!button.hidden) {
      button.textContent = '从第 ' + saved.next + ' 页继续';
      button.onclick = () => run(saved);
    }
  }

  function run(saved) {
    if (active) return;
    if (!cfg.types.length) {
      updatePending();
      return;
    }
    $('pxs-settings').dataset.open = '0';
    readRange();
    return execute(async job => {
      state.keyword = job.kw;
      state.applied = job.options;
      state.items = saved?.items || [];
      state.items.forEach(mergeCache);
      rebuild();
      const seen = new Set(state.items.map(it => String(it.id)));
      if (!saved) checkpoint(null);
      const { pageFrom, pageTo } = job.options;
      const sources = searchSources(job.options.types).filter(s => !saved?.finished?.includes(s.path));
      const finished = new Set(saved?.finished);
      let requested = false;
      for (let p = saved?.next || pageFrom; p <= pageTo; p++) {
        for (const source of sources) {
          if (finished.has(source.path)) continue;
          if (requested) await wait(job, delay());
          requested = true;
          setStatus('抓取第 ' + p + '/' + pageTo + ' 页 · ' + state.items.length + ' 条');
          const body = await request(job, searchUrl(job.kw, p, job.options, source));
          check(job);
          const result = body[source.key];
          if (!Array.isArray(result?.data)) throw new Error('搜索结果格式异常');
          for (const it of result.data) {
            if (!/^\d+$/.test(it?.id) || seen.has(String(it.id))) continue;
            const type = toNum(it.illustType);
            if (type != null && !job.options.types.includes(type)) continue;
            seen.add(String(it.id));
            mergeCache(it);
            state.items.push(it);
          }
          if (!result.data.length || p >= result.lastPage) finished.add(source.path);
        }
        if (sources.every(s => finished.has(s.path))) break;
        if (p < pageTo) checkpoint(p + 1, [...finished]);
      }
      checkpoint(null);
    });
  }

  function fillData(force = false) {
    const list = state.items.filter(it => force === true || missing(it));
    if (!list.length || active) return;
    const route = location.href;
    $('pxs-settings').dataset.open = '0';
    el.fill.hidden = true;
    $('pxs-confirm').hidden = $('pxs-cancel').hidden = false;
    $('pxs-confirm').textContent = force === true ? '确认刷新' : '确认补全';
    setStatus('请求 ' + list.length + ' 个作品详情，间隔合计约 ' +
      Math.round((list.length - 1) * cfg.interval / 1000) + ' 秒');
    $('pxs-cancel').onclick = () => rebuild();
    $('pxs-confirm').onclick = () => {
      if (location.href !== route || active) return;
      startFill(list);
    };
  }
  function startFill(list) {
    return execute(async job => {
      let consecutive = 0;
      const start = Date.now();
      try {
        for (const [i, it] of list.entries()) {
          if (i) await wait(job, delay());
          const eta = i ? Math.ceil((Date.now() - start) * (list.length - i) / i / 1000) : null;
          setStatus('补全 ' + i + '/' + list.length + (eta ? ' · 约剩 ' + eta + ' 秒' : ''));
          try {
            const body = await request(job, '/ajax/illust/' + it.id + '?lang=zh');
            check(job);
            const { b, v } = dataOf(body);
            if (b == null && v == null) throw new Error('缺少有效数值');
            it.__b = b ?? dataOf(it).b;
            it.__v = v ?? dataOf(it).v;
            const days = (Date.now() - Date.parse(body.createDate || it.createDate)) / 864e5;
            const ttl = (days < 1 ? 1 : days < 7 ? 6 : days < 30 ? 24 : 168) * 3600000;
            dirty.add(String(it.id));
            counts[it.id] = { b, v, ttl, t: Date.now() };
            if (missing(it)) throw new Error('缺少所需字段');
            consecutive = 0;
          } catch (e) {
            check(job);
            if (e.fatal) throw e;
            job.failures = (job.failures || 0) + 1;
            log(it.id + ' 补全失败 ' + e.message);
            if (++consecutive >= 3 && i + 1 < list.length) {
              pause(job, '连续失败三次，已暂停');
              consecutive = 0;
              await wait(job);
            }
          }
          if (i % 50 === 49) persistCounts();
        }
      } finally {
        pruneCounts();
        persistCounts();
        updateCacheAdv();
      }
    });
  }

  /* ================= 目录授权 ================= */
  const IDB_STORE = 'handles';
  const DIR_KEY = 'saveDirHandle';
  const IDB_NAME = 'pxs.fs.v7';
  const IDB_LEGACY = ['pxs.fs.v6', 'pxs.fs.v4'];

  function idb() {
    try { return indexedDB; } catch (e) { return window.indexedDB; }
  }
  function openDB(name) {
    return new Promise((resolve, reject) => {
      const rq = idb().open(name || IDB_NAME, 1);
      rq.onupgradeneeded = () => { if (!rq.result.objectStoreNames.contains(IDB_STORE)) rq.result.createObjectStore(IDB_STORE); };
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error || new Error('IndexedDB 打开失败'));
    });
  }
  async function idbSet(k, v, name) {
    const db = await openDB(name);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(v, k);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  async function idbGet(k, name) {
    const db = await openDB(name);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const rq = tx.objectStore(IDB_STORE).get(k);
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
    });
  }

  const dirBadge = $('pxs-dirbadge');
  const dirName = $('pxs-dirname');
  function setDirBadge(s, handle) {
    dirBadge.dataset.state = s === 'ok' ? 'ok' : 'warn';
    dirBadge.textContent = s === 'ok' ? '已授权' : (s === 'none' ? '未选择' : '需重新授权');
    if (handle) dirName.textContent = handle.name || '(文件夹)';
    $('pxs-auth').hidden = !handle || s === 'ok';
    $('pxs-pick').textContent = handle ? '更换文件夹…' : '选择文件夹…';
  }

  async function pickDir() {
    const w = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
    const fn = (w && w.showDirectoryPicker) || window.showDirectoryPicker;
    if (typeof fn !== 'function') throw new Error('当前浏览器不支持目录授权');
    const handle = await fn.call(w, { id: 'pxs-save-dir', mode: 'readwrite' });
    try { await idbSet(DIR_KEY, handle); } catch (e) { log('目录句柄保存失败：' + e.message); }
    return handle;
  }

  async function ensureDirPermission(handle) {
    const opts = { mode: 'readwrite' };
    if ((await handle.queryPermission(opts)) === 'granted') return true;
    const r = await handle.requestPermission(opts);
    return r === 'granted';
  }

  async function writeToDir(handle, name, blob) {
    const parts = String(name).split('/').filter(Boolean);
    const fname = parts.pop();
    let dir = handle;
    for (const p of parts) dir = await dir.getDirectoryHandle(p, { create: true });
    const fh = await dir.getFileHandle(fname, { create: true });
    const w = await fh.createWritable();
    await w.write(blob);
    await w.close();
  }

  /* ================= 原图下载 ================= */
  let dlChain = Promise.resolve();
  function queueSave(url, name) {
    const item = {url,name};
    pending.add(item);
    dlStat.total++;
    renderDl();
    dlChain = dlChain.then(async () => {
      if (!pending.has(item)) return;
      await sleep(800 + Math.random() * 800);
      if (!pending.delete(item)) return;
      renderDl();
      try {
        const result = await saveImage(url, name);
        dlStat[result]++;
      } catch (e) {
        failed.push(item);
        dlStat.fail++;
        log(e.message);
      } finally {
        renderDl();
      }
    });
    return dlChain;
  }

  function pageUrl(original, page) {
    return original.replace(/_p(\d+)(\.[a-z0-9]+)$/i, (m, n, ext) => '_p' + page + ext);
  }
  function fileName(it, url, page) {
    const m = url.match(/\.([a-z0-9]+)(?:\?.*)?$/i);
    const ext = m ? m[1] : 'jpg';
    let base = String(cfg.template || '{title}_{id}')
      .replace(/\{title\}/g, it.title || 'untitled')
      .replace(/\{id\}/g, it.id || '')
      .replace(/\{page\}/g, String(page));
    base = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || String(it.id);
    return base + '_p' + page + '.' + ext;
  }

  function fetchBlob(url) {
    return new Promise((resolve, reject) => {
      if (!canRequest) return reject(new Error('不支持跨域下载'));
      GM_xmlhttpRequest({
        timeout: 30000, ontimeout: () => reject(new Error('下载超时')),
        method: 'GET', url: url, responseType: 'blob',
        headers: { Referer: 'https://www.pixiv.net/' },
        onload: r => (r.status === 200 ? resolve(r.response) : reject(new Error('HTTP ' + r.status))),
        onerror: () => reject(new Error('GM 网络错误')),
      });
    });
  }

  function anchorSave(blob, name) {
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10000);
  }

  function gmDownload(url, rel) {
    return new Promise((resolve, reject) => {
      if (!canDownload) return reject(new Error('不支持下载接口'));
      GM_download({
        url: url, name: rel, saveAs: !!cfg.askPath,
        headers: { Referer: 'https://www.pixiv.net/' },
        onload: () => resolve(),
        onabort: () => reject(new DOMException('下载已中止','AbortError')),
        onerror: () => reject(new Error('GM_download 失败')),
        ontimeout: () => reject(new Error('GM_download 超时')),
      });
    });
  }

  async function saveImage(url, name) {
    if (cfg.saveMode === 'dir') {
      if (!state.dirHandle) {
        log('未选择保存文件夹 → 本次回退到 浏览器下载目录');
        setStatus('未选择保存文件夹（设置 → 选择文件夹）');
      } else {
        try {
          if (!(await ensureDirPermission(state.dirHandle))) throw new Error('目录未授权');
          const blob = await fetchBlob(url);
          await writeToDir(state.dirHandle, name, blob);
          log('已保存到文件夹：' + name);
          return 'done';
        } catch (e) {
          log('写入文件夹失败：' + e.message + ' → 回退下载目录');
        }
      }
    }

    const dir = String(cfg.saveDir || '').trim().replace(/^[\\/]+|[\\/]+$/g, '');
    const rel = dir ? dir + '/' + name : name;
    try {
      await gmDownload(url, rel);
      log('已下载：' + rel);
      return 'done';
    } catch (e) {
      if (e.name === 'AbortError') return 'cancelled';
    }
    try {
      const blob = await fetchBlob(url);
      if (!('download' in document.createElement('a'))) throw new Error('不支持直接保存');
      anchorSave(blob, name);
      log('已提交浏览器保存：' + name);
      return 'submitted';
    } catch (e) {
      log('下载失败：' + e.message);
      const link = document.createElement('a');
      link.href = url;
      link.style.display = 'block';
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = '打开原图手动保存 ' + name;
      $('pxs-manual').append(link);
      throw new Error('未能保存原图');
    }
  }

  async function startDownload(it, thumb, btn) {
    if (btn.disabled) return;
    if (cooldownUntil > Date.now()) return setStatus('请求受限，请稍后再试');
    btn.disabled = true;
    btn.textContent = '…';
    try {
      log('查询原图地址 ' + it.id);
      const r = await getJson('/ajax/illust/' + it.id + '?lang=zh');
      const body = r.status === 200 && !r.json?.error && r.json?.body;
      if (!body || !body.urls || !body.urls.original) {
        throw new Error(r.status === 404 ? '作品不存在或已删除' : '拿不到原图地址（可能受限）');
      }
      const pages = body.pageCount || it.pageCount || 1;
      if (pages > 1) {
        showPicker(it, body.urls.original, pages, thumb);
        btn.textContent = '⬇ 原图';
        return;
      }
      await queueSave(pageUrl(body.urls.original, 0), fileName(it, body.urls.original, 0));
      btn.textContent = '⬇ 原图';
    } catch (e) {
      log('下载失败：' + e.message);
      btn.textContent = '✕ 失败';
      setTimeout(() => { btn.textContent = '⬇ 原图'; }, 2500);
    } finally {
      btn.disabled = false;
    }
  }

  function showPicker(it, original, pages, thumb) {
    if (thumb.querySelector('.pxs-picker')) return;
    const box = document.createElement('div');
    box.className = 'pxs-picker';
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '关闭';
    close.onclick = ev => { ev.preventDefault(); ev.stopPropagation(); box.remove(); };
    box.appendChild(close);
    const n = pages;
    for (let i = 0; i < n; i++) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = 'p' + i;
      b.addEventListener('click', ev => {
        ev.preventDefault(); ev.stopPropagation();
        box.remove();
        queueSave(pageUrl(original, i), fileName(it, original, i));
      });
      box.appendChild(b);
    }
    thumb.appendChild(box);
  }

  /* ================= 事件 ================= */
  function renderSortUI() {
    $('pxs-sort-b').dataset.on = cfg.sortKey === 'bookmark' ? '1' : '0';
    $('pxs-sort-v').dataset.on = cfg.sortKey === 'view' ? '1' : '0';
    $('pxs-min-key').value = cfg.minKey;
    $('pxs-min-on').checked = !!cfg.minEnabled;
    $('pxs-min-val').value = cfg.minValue;
  }

  const canRequest = typeof GM_xmlhttpRequest === 'function';
  const canDownload = typeof GM_download === 'function';
  const canPick = canRequest && typeof window.showDirectoryPicker === 'function';
  if (!canPick) {
    cfg.saveMode = 'download';
    root.querySelector('input[value="dir"]').parentElement.hidden = true;
    $('pxs-dirbox').parentElement.hidden = true;
  }
  $('pxs-dlrow').hidden = !canDownload;
  const compact = matchMedia('(max-width:800px),(max-height:540px)');
  const grip = $('pxs-resize');
  let drag;
  function setSize(w, h) {
    el.panel.style.setProperty('--panel-w', clamp(w, 420, innerWidth - 34) + 'px');
    el.panel.style.setProperty('--panel-h', clamp(h, 360, innerHeight - 90) + 'px');
  }
  grip.onpointerdown = e => {
    if (e.button !== 0 || drag || compact.matches) return;
    grip.setPointerCapture(e.pointerId);
    drag = { id:e.pointerId, x:e.clientX, y:e.clientY, w:el.panel.offsetWidth, h:el.panel.offsetHeight };
    e.preventDefault();
  };
  grip.onpointermove = e => {
    if (drag?.id === e.pointerId) setSize(drag.w + drag.x - e.clientX, drag.h + drag.y - e.clientY);
  };
  grip.onlostpointercapture = () => { drag = null; };
  grip.ondblclick = () => {
    el.panel.style.removeProperty('--panel-w');
    el.panel.style.removeProperty('--panel-h');
  };
  grip.onkeydown = e => {
    const delta = {ArrowLeft:[20,0],ArrowRight:[-20,0],ArrowUp:[0,20],ArrowDown:[0,-20]}[e.key];
    if (!delta) return;
    e.preventDefault();
    setSize(el.panel.offsetWidth + delta[0], el.panel.offsetHeight + delta[1]);
  };
  function layout() {
    if (el.panel.hidden) return;
    const small = !compact.matches && (el.panel.offsetWidth < 820 || el.panel.offsetHeight < 490);
    el.panel.dataset.small = small ? '1' : '0';
    const controls = $('pxs-controls');
    const settings = $('pxs-settings');
    const inSettings = compact.matches || small;
    if (inSettings && controls.parentElement !== settings) $('pxs-sheet-close').after(controls);
    if (!inSettings && controls.parentElement === settings) settings.before(controls);
  }
  compact.addEventListener('change', layout);
  new ResizeObserver(layout).observe(el.panel);
  $('pxs-sheet-close').onclick = () => { $('pxs-settings').dataset.open = '0'; };

  function renderSaveMode() {
    const isDir = cfg.saveMode === 'dir';
    $('pxs-dirbox').style.opacity = isDir ? '1' : '.45';
    $('pxs-dirbox').style.pointerEvents = isDir ? 'auto' : 'none';
    $('pxs-dlrow').style.opacity = isDir ? '.45' : '1';
    $('pxs-dlrow').style.pointerEvents = isDir ? 'none' : 'auto';
    root.querySelectorAll('input[name="pxs-sm"]').forEach(r => { r.checked = r.value === cfg.saveMode; });
  }

  function readRange() {
    let a = clamp(Math.trunc(Number($('pxs-from').value)) || 1, 1, 50);
    let b = clamp(Math.trunc(Number($('pxs-to').value)) || a, 1, 50);
    if (b < a) { const t = a; a = b; b = t; }
    $('pxs-from').value = a;
    $('pxs-to').value = b;
    cfg.pageFrom = a;
    cfg.pageTo = b;
    showResume();
    persist();
  }

  $('pxs-interval').value = cfg.interval;
  $('pxs-from').value = cfg.pageFrom;
  $('pxs-to').value = cfg.pageTo;
  $('pxs-size').value = String(cfg.pageSize);
  $('pxs-dir').value = cfg.saveDir;
  $('pxs-ask').checked = !!cfg.askPath;
  $('pxs-tpl').value = cfg.template;
  $('pxs-age-' + cfg.age).checked = true;
  const typeInputs = [...root.querySelectorAll('.pxs-types input')];
  for (const input of typeInputs) input.checked = cfg.types.includes(Number(input.value));
  $('pxs-f-ai').checked = !!cfg.filterAI;
  el.jitter.textContent = '实际 ' + rangeText();
  renderSortUI();
  renderSaveMode();

  $('pxs-interval').addEventListener('change', e => {
    cfg.interval = clamp(Number(e.target.value) || 0, 0, 60000);
    persist();
    el.jitter.textContent = '实际 ' + rangeText();
  });
  $('pxs-from').addEventListener('change', readRange);
  $('pxs-to').addEventListener('change', readRange);
  $('pxs-size').addEventListener('change', e => { cfg.pageSize = Number(e.target.value) || 24; persist(); state.page = 1; renderPage(); });
  $('pxs-dir').addEventListener('change', e => { cfg.saveDir = e.target.value; persist(); });
  $('pxs-ask').addEventListener('change', e => { cfg.askPath = e.target.checked; persist(); });
  $('pxs-tpl').addEventListener('change', e => { cfg.template = e.target.value; persist(); });

  for (const [id, key] of [['pxs-sort-b','bookmark'], ['pxs-sort-v','view']]) {
    $(id).addEventListener('click', () => {
      cfg.sortKey = key;
      persist();
      renderSortUI();
      state.page = 1;
      if (!active) rebuild();
    });
  }
  $('pxs-pause').onclick = () => {
    if (!active) return;
    if (active.until > Date.now()) return setStatus('请再等待 ' + Math.ceil((active.until - Date.now()) / 1000) + ' 秒');
    if (!active.paused) return pause(active, '已暂停');
    active.paused = false;
    $('pxs-pause').textContent = '暂停';
    setStatus('继续中…');
  };
  $('pxs-stop').onclick = () => active?.controller.abort();
  $('pxs-refresh').onclick = () => fillData(true);
  $('pxs-min-on').addEventListener('change', e => {
    cfg.minEnabled = e.target.checked;
    persist();
    if (!active && state.items.length) { state.page = 1; rebuild(); }
  });
  $('pxs-min-key').addEventListener('change', e => {
    cfg.minKey = e.target.value;
    persist();
    if (!active && state.items.length) { state.page = 1; rebuild(); }
  });
  $('pxs-min-val').addEventListener('change', e => {
    cfg.minValue = Math.max(0, Number(e.target.value) || 0);
    persist();
    if (!active && state.items.length) { state.page = 1; rebuild(); }
  });

  $('pxs-filters').addEventListener('change', e => {
    if (typeInputs.includes(e.target)) {
      cfg.types = typeInputs.filter(input => input.checked).map(input => Number(input.value));
    }
    cfg.age = root.querySelector('input[name="pxs-age"]:checked').value;
    cfg.filterAI = $('pxs-f-ai').checked;
    showResume();
    persist();
    log('筛选已改为：' + filterText() + '（需重新抓取生效）');
    updatePending();
  });

  root.querySelectorAll('input[name="pxs-sm"]').forEach(r => {
    r.addEventListener('change', () => {
      if (!r.checked) return;
      cfg.saveMode = r.value;
      persist();
      renderSaveMode();
    });
  });

  $('pxs-pick').addEventListener('click', async () => {
    try {
      const handle = await pickDir();
      state.dirHandle = handle;
      cfg.saveMode = 'dir';
      persist();
      renderSaveMode();
      setDirBadge('ok', handle);
      log('已选择文件夹：' + (handle.name || '(未命名)'));
    } catch (e) {
      log('选择文件夹失败：' + e.message);
    }
  });

  $('pxs-auth').addEventListener('click', async () => {
    if (!state.dirHandle) return;
    try {
      const r = await state.dirHandle.requestPermission({ mode: 'readwrite' });
      setDirBadge(r === 'granted' ? 'ok' : 'prompt', state.dirHandle);
      log('重新授权：' + r);
    } catch (e) {
      log('授权失败：' + e.message);
    }
  });

  $('pxs-clearcache').addEventListener('click', async () => {
    await cacheReady;
    const n = Object.keys(counts).length;
    counts = {};
    persistCounts(true);
    updateCacheAdv();
    log('已清除缓存（' + n + ' 条）');
    setStatus('本地缓存已清除');
  });

  $('pxs-dl').addEventListener('click', () => {
    if ($('pxs-dl').dataset.busy === '1') return;
    for (const k of Object.keys(dlStat)) dlStat[k] = 0;
    failed.length = 0;
    $('pxs-manual').replaceChildren();
    $('pxs-retry').hidden = true;
    renderDl();
  });
  $('pxs-dlstop').addEventListener('click', () => {
    dlStat.cancelled += pending.size;
    pending.clear();
    renderDl();
  });
  $('pxs-retry').addEventListener('click', () => {
    dlStat.total -= failed.length;
    dlStat.fail = 0;
    $('pxs-manual').replaceChildren();
    for (const item of failed.splice(0)) queueSave(item.url,item.name);
    renderDl();
  });

  $('pxs-cfg').addEventListener('click', () => {
    const s = $('pxs-settings');
    s.dataset.open = s.dataset.open === '1' ? '0' : '1';
  });
  $('pxs-run').addEventListener('click', () => run());
  el.fill.addEventListener('click', fillData);
  el.prev.addEventListener('click', () => { state.page--; renderPage(); });
  el.next.addEventListener('click', () => { state.page++; renderPage(); });

  function togglePanel(open) {
    el.panel.hidden = open === undefined ? !el.panel.hidden : !open;
    $('pxs-settings').dataset.open = '0';
    if (!el.panel.hidden) { syncKeyword(); layout(); }
  }
  el.fab.addEventListener('click', () => togglePanel());
  $('pxs-close').addEventListener('click', () => togglePanel(false));
  document.addEventListener('keydown', e => { if (e.key === 'Escape') togglePanel(false); });

  function syncKeyword() {
    const kw = currentKeyword();
    el.kw.textContent = kw ? '「' + kw + '」' : '非搜索页';
    el.fab.style.display = kw ? '' : 'none';
    if (!kw && !el.panel.hidden) setStatus('当前不是 /tags/关键词 搜索页');
    return kw;
  }

  if ('remember' in savedConfig || 'recent' in savedConfig) persist();
  const cacheReady = initCache();
  showResume();

  /* 恢复上次授权的文件夹（含旧版数据库迁移） */
  (async () => {
    try {
      if (!canPick) return;
      let h = await idbGet(DIR_KEY);
      if (!h) {
        for (const legacy of IDB_LEGACY) {
          try {
            const old = await idbGet(DIR_KEY, legacy);
            if (old) { await idbSet(DIR_KEY, old); h = old; log('已沿用旧版文件夹授权'); break; }
          } catch (e) { /* 旧库不存在，跳过 */ }
        }
      }
      if (!h) { setDirBadge('none'); }
      else {
        state.dirHandle = h;
        const p = await h.queryPermission({ mode: 'readwrite' });
        setDirBadge(p === 'granted' ? 'ok' : 'prompt', h);
        log('已恢复文件夹授权（' + (h.name || '未命名') + '），状态：' + p);
      }
    } catch (e) {
      setDirBadge('none');
      log('恢复目录授权失败：' + e.message);
    }
  })();

  // SPA 路由切换：清数据、更新关键词
  let lastHref = location.href;
  function syncRoute() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    active?.controller.abort();
    busy(null);
    state.keyword = syncKeyword();
    state.applied = undefined;
    state.items = [];
    state.page = 1;
    rebuild();
    if (!state.keyword) togglePanel(false);
    setStatus('页面已切换，请重新抓取');
  }
  window.addEventListener('popstate', syncRoute);
  window.navigation?.addEventListener('currententrychange', syncRoute);
  setInterval(syncRoute, 1200);

  syncKeyword();
  updatePending();
  log('v2.2.1 已加载 · 关键词：' + (currentKeyword() || '(无)') + ' · ' + pageText() + ' · ' + filterText());
  log('首次使用：设置 → 使用指引；缺数值时点「补全数据」。');

})();
