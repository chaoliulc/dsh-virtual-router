// @ts-nocheck
// 设置面板（客户端 bundle），注册到 settings.section，经 HTTP RPC 调主进程
window.__ModuleLoader__.load({
    id: 'dsh-virtual-router',
    factory: (require) => {
        var module = { exports: {} };
        var exports = module.exports;
        Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
        const React = require('react');
        const { useState, useEffect, useCallback } = React;
        const name = 'dsh-virtual-router';
        // slots 是必需（注册设置分区）；locale / connection 为可选，用 ctx.get() 判空，
        // 避免任一服务缺失导致整个客户端插件不激活。
        const inject = ['slots'];
        const RPC_CHANNEL = '/virtual-router';
        const CSS_ID = 'dsh-virtual-router-style';
        // 颜色/圆角/字体全部走宿主主题令牌（--dsw-alias-* 等），随明暗主题自动切换；
        // 每个 var() 带 fallback，避免令牌缺失时无样式。
        const CSS = `
      .dshvr-root {
        display: flex; flex-direction: column; min-height: 0; box-sizing: border-box;
        font-size: 13px; padding: 16px 18px 24px;
        max-width: 920px;
        color: var(--dsw-alias-label-primary, #e8e8e8);
        font-family: var(--dsw-font-family, inherit);
        line-height: 1.55;
      }

      /* ── 区块：卡片化分组 ── */
      .dshvr-section {
        margin-bottom: 18px; padding: 14px 16px;
        border-radius: var(--dsw-radius-sm, 8px);
        border: 1px solid var(--dsw-alias-border-l2, #2c2c2c);
        background: var(--dsw-alias-bg-layer-2, #1c1c1c);
      }
      .dshvr-title {
        font-size: 13px; font-weight: 600; margin: 0 0 12px;
        color: var(--dsw-alias-label-primary, #fff);
        display: flex; align-items: center; gap: 8px;
      }
      .dshvr-title::before {
        content: ''; width: 3px; height: 13px; border-radius: 2px;
        background: var(--dsw-alias-link, #4c9aff); flex: 0 0 auto;
      }
      .dshvr-sub {
        font-size: 13px; font-weight: 600; margin: 0 0 8px;
        color: var(--dsw-alias-label-primary, #eee);
        display: flex; align-items: center; gap: 8px;
      }
      .dshvr-muted { color: var(--dsw-alias-label-tertiary, #8b8b8b); line-height: 1.55; font-size: 12px; }
      .dshvr-hint { color: var(--dsw-alias-label-tertiary, #8b8b8b); font-size: 11px; line-height: 1.6; margin: 2px 0 10px; }

      /* ── 按钮 ── */
      .dshvr-btn {
        min-height: 30px; padding: 5px 12px; font-size: 12px; cursor: pointer;
        border-radius: var(--dsw-radius-xs, 4px);
        border: 1px solid var(--dsw-alias-border-l3, #444);
        background: var(--dsw-alias-bg-layer-3, #333);
        color: var(--dsw-alias-label-primary, #fff);
        font-family: inherit; font-weight: 500;
        white-space: nowrap; flex: 0 0 auto;
        transition: background 120ms ease, border-color 120ms ease;
      }
      .dshvr-btn:hover:not(:disabled) {
        background: var(--dsw-alias-interactive-bg-hover, #444);
        border-color: var(--dsw-alias-border-l4, #555);
      }
      .dshvr-btn:disabled { opacity: 0.45; cursor: not-allowed; }
      .dshvr-mini { min-height: 24px; padding: 2px 8px; font-size: 11px; }
      /* 主按钮：强调保存类操作 */
      .dshvr-btn-primary {
        background: var(--dsw-alias-link, #4c9aff);
        border-color: var(--dsw-alias-link, #4c9aff);
        color: var(--dsw-alias-label-on-color, #fff);
      }
      .dshvr-btn-primary:hover:not(:disabled) {
        background: var(--dsw-alias-link, #4c9aff);
        filter: brightness(1.1);
      }

      /* ── 输入 ── */
      .dshvr-field { display: flex; align-items: center; gap: 12px; margin: 0 0 10px; }
      .dshvr-field > label {
        font-size: 12px; white-space: nowrap; flex: 0 0 150px;
        color: var(--dsw-alias-label-secondary, #bbb);
      }
      .dshvr-field > .dshvr-input { flex: 1 1 auto; max-width: 260px; }
      .dshvr-input {
        width: 100%; min-width: 0; padding: 6px 9px; box-sizing: border-box; font-size: 12px;
        border-radius: var(--dsw-radius-xs, 4px);
        border: 1px solid var(--dsw-alias-border-l3, #444);
        background: var(--dsw-alias-bg-base, #222);
        color: var(--dsw-alias-label-primary, #fff);
        font-family: inherit;
        transition: border-color 120ms ease;
      }
      .dshvr-input:focus {
        outline: none;
        border-color: var(--dsw-alias-link, #4c9aff);
      }
      .dshvr-input::placeholder { color: var(--dsw-alias-label-tertiary, #777); }
      /* 让输入框在 flex 行内可收缩，避免把相邻按钮挤成竖排文字 */
      .dshvr-row > .dshvr-input { flex: 1 1 auto; width: auto; }

      /* ── 复选行 ── */
      .dshvr-check-row {
        display: flex; align-items: center; gap: 8px;
        padding: 8px 10px; margin: 0 0 6px;
        border-radius: var(--dsw-radius-xs, 4px);
        background: var(--dsw-alias-bg-base, #222);
        border: 1px solid var(--dsw-alias-border-l2, #2c2c2c);
        cursor: pointer;
      }
      .dshvr-check-row:hover { border-color: var(--dsw-alias-border-l3, #444); }
      .dshvr-check-row > label { font-size: 12px; cursor: pointer; flex: 1 1 auto; }

      .dshvr-cool { color: var(--dsw-alias-state-warn-primary, #e6a23c); font-size: 11px; font-weight: 500; }
      .dshvr-coolpool {
        border: 1px solid var(--dsw-alias-border-l2, #2c2c2c);
        background: var(--dsw-alias-bg-base, #1a1a1a);
        border-radius: var(--dsw-radius-xs, 4px);
        padding: 9px 11px; margin: 0 0 6px;
        border-left: 2px solid var(--dsw-alias-state-warn-primary, #e6a23c);
      }
      .dshvr-coolpool-head { display: flex; align-items: center; gap: 8px; }
      .dshvr-coolpool-model {
        font-family: var(--dsh-font-family-code-default, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
        font-size: 12px; overflow-wrap: anywhere; flex: 1 1 auto;
        color: var(--dsw-alias-label-primary, #ddd);
      }
      .dshvr-coolpool-remain {
        color: var(--dsw-alias-state-warn-primary, #e6a23c);
        font-size: 11px; font-weight: 600; white-space: nowrap; flex: 0 0 auto;
        font-variant-numeric: tabular-nums;
      }
      .dshvr-coolpool-reason {
        color: var(--dsw-alias-label-tertiary, #999);
        font-size: 11px; margin-top: 4px; line-height: 1.55; overflow-wrap: anywhere;
      }

      /* ── 状态徽标 ── */
      .dshvr-kind {
        font-size: 10px; font-weight: 600; padding: 2px 7px;
        border-radius: 999px; letter-spacing: 0.2px;
        background: var(--dsw-alias-bg-layer-3, #333);
        color: var(--dsw-alias-label-secondary, #aaa);
        flex: 0 0 auto;
      }
      .dshvr-kind.bench {
        background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff7875) 18%, transparent);
        color: var(--dsw-alias-state-error-primary, #ff7875);
      }
      .dshvr-kind.throttle {
        background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e6a23c) 18%, transparent);
        color: var(--dsw-alias-state-warn-primary, #e6a23c);
      }

      .dshvr-disabled { opacity: 0.45; }
      .dshvr-row { display: flex; gap: 8px; align-items: center; margin: 8px 0 0; flex-wrap: wrap; }
      .dshvr-row label { font-size: 12px; white-space: nowrap; }

      /* ── 分段控件（策略切换）── */
      .dshvr-tabs {
        display: inline-flex; flex-wrap: wrap; gap: 2px; margin: 0 0 10px;
        padding: 3px; border-radius: 999px;
        background: var(--dsw-alias-bg-base, #1a1a1a);
        border: 1px solid var(--dsw-alias-border-l2, #2c2c2c);
      }
      .dshvr-tab {
        padding: 5px 14px; border-radius: 999px; font-size: 12px; cursor: pointer;
        border: 1px solid transparent; background: transparent;
        color: var(--dsw-alias-label-tertiary, #999);
        font-family: inherit; font-weight: 500;
        transition: background 120ms ease, color 120ms ease;
      }
      .dshvr-tab:hover:not(:disabled):not(.active) {
        color: var(--dsw-alias-label-primary, #ddd);
        background: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,0.06));
      }
      .dshvr-tab.active {
        background: var(--dsw-alias-bg-layer-3, #333);
        border-color: var(--dsw-alias-border-l3, #444);
        color: var(--dsw-alias-link, #8ab4ff);
        box-shadow: var(--dsw-shadow-lv1, 0 1px 2px rgba(0,0,0,0.12));
      }
      .dshvr-tab-n { opacity: 0.55; margin-left: 5px; font-size: 11px; font-variant-numeric: tabular-nums; }

      .dshvr-scroll { max-height: 300px; overflow-y: auto; padding-right: 4px; }
      .dshvr-scroll::-webkit-scrollbar { width: 8px; }
      .dshvr-scroll::-webkit-scrollbar-thumb {
        background: var(--dsw-alias-scrollbar-bg-l1, #3a3a3a);
        border-radius: 999px;
      }
      .dshvr-scroll::-webkit-scrollbar-thumb:hover { background: var(--dsw-alias-scrollbar-hover-l1, #4a4a4a); }

      /* ── 模型行 ── */
      .dshvr-model {
        display: flex; align-items: center; gap: 9px; padding: 7px 10px; margin: 0 0 4px;
        border-radius: var(--dsw-radius-xs, 4px);
        border: 1px solid var(--dsw-alias-border-l2, #2c2c2c);
        background: var(--dsw-alias-bg-base, #1a1a1a);
        transition: border-color 120ms ease;
      }
      .dshvr-model:hover { border-color: var(--dsw-alias-border-l3, #444); }
      .dshvr-check {
        width: 15px; height: 15px; cursor: pointer; flex: 0 0 auto; margin: 0;
        accent-color: var(--dsw-alias-link, #4c9aff);
      }
      .dshvr-mname {
        flex: 1 1 auto; font-size: 12px; overflow-wrap: anywhere;
        font-family: var(--dsh-font-family-code-default, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
        color: var(--dsw-alias-label-primary, #ddd);
      }
      .dshvr-tag {
        font-size: 10px; font-weight: 500; padding: 2px 7px;
        border-radius: 999px;
        background: color-mix(in srgb, var(--dsw-alias-link, #4c9aff) 15%, transparent);
        color: var(--dsw-alias-link, #8ab4ff);
        flex: 0 0 auto;
      }
      .dshvr-chain-item {
        display: flex; align-items: center; gap: 7px; padding: 6px 10px; margin: 0 0 4px;
        border-radius: var(--dsw-radius-xs, 4px);
        border: 1px solid var(--dsw-alias-border-l2, #2c2c2c);
        background: var(--dsw-alias-bg-base, #1a1a1a);
      }
      .dshvr-chain-item:hover { border-color: var(--dsw-alias-border-l3, #444); }
      .dshvr-idx {
        width: 22px; text-align: center; font-size: 11px; flex: 0 0 auto;
        color: var(--dsw-alias-label-tertiary, #777);
        font-variant-numeric: tabular-nums;
      }
      .dshvr-warn { color: var(--dsw-alias-state-warn-primary, #e6a23c); font-size: 12px; }
      .dshvr-err { color: var(--dsw-alias-state-error-primary, #ff7875); font-size: 12px; }

      /* ── 当前模型高亮卡 ── */
      .dshvr-cur {
        padding: 11px 13px; margin-bottom: 12px;
        border-radius: var(--dsw-radius-sm, 8px);
        background: color-mix(in srgb, var(--dsw-alias-link, #4c9aff) 8%, transparent);
        border: 1px solid color-mix(in srgb, var(--dsw-alias-link, #4c9aff) 30%, transparent);
      }
      .dshvr-cur-model {
        font-size: 13px; font-weight: 600; overflow-wrap: anywhere;
        color: var(--dsw-alias-link, #9cc3ff);
        font-family: var(--dsh-font-family-code-default, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
        margin: 3px 0;
      }

      /* ── 统计概览卡片 ── */
      .dshvr-stats {
        display: grid; gap: 8px; margin: 0 0 14px;
        grid-template-columns: repeat(3, minmax(0, 1fr));
      }
      .dshvr-stat {
        padding: 10px 12px; border-radius: var(--dsw-radius-sm, 8px);
        background: var(--dsw-alias-bg-base, #1a1a1a);
        border: 1px solid var(--dsw-alias-border-l2, #2c2c2c);
      }
      .dshvr-stat-label {
        font-size: 11px; color: var(--dsw-alias-label-tertiary, #8a8a8a);
        margin-bottom: 5px; white-space: nowrap;
      }
      .dshvr-stat-value {
        font-size: 18px; font-weight: 650; line-height: 1.2;
        color: var(--dsw-alias-label-primary, #eee);
        font-variant-numeric: tabular-nums;
        overflow-wrap: anywhere;
      }
      .dshvr-stat-value.accent { color: var(--dsw-alias-link, #8ab4ff); }
      .dshvr-stat-value.ok { color: var(--dsw-alias-state-success-primary, #4ed17e); }
      .dshvr-stat-value.fail { color: var(--dsw-alias-state-error-primary, #ff7875); }
      .dshvr-stat-sub { font-size: 10px; color: var(--dsw-alias-label-tertiary, #777); margin-top: 3px; }

      /* ── 表格 ── */
      .dshvr-th, .dshvr-td {
        display: grid; grid-template-columns: minmax(0,1fr) 56px 56px 84px 84px 66px;
        gap: 8px; align-items: center; padding: 7px 8px; font-size: 12px;
      }
      .dshvr-th {
        font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-tertiary, #8a8a8a);
        background: var(--dsw-alias-bg-base, #1a1a1a);
        border-bottom: 1px solid var(--dsw-alias-border-l2, #333);
        border-radius: var(--dsw-radius-xs, 4px) var(--dsw-radius-xs, 4px) 0 0;
        position: sticky; top: 0; z-index: 1;
      }
      .dshvr-th-sort { cursor: pointer; user-select: none; white-space: nowrap; }
      .dshvr-th-sort:hover { color: var(--dsw-alias-label-primary, #ccc); }
      .dshvr-th-sort.active { color: var(--dsw-alias-link, #8ab4ff); }
      .dshvr-range { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 12px; align-items: center; }
      .dshvr-td { border-bottom: 1px solid var(--dsw-alias-border-l1, #242424); }
      .dshvr-td:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,0.03)); }
      .dshvr-mfull {
        overflow-wrap: anywhere; white-space: normal; line-height: 1.4;
        font-family: var(--dsh-font-family-code-default, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
        font-size: 11.5px;
      }
      .dshvr-num { text-align: right; font-variant-numeric: tabular-nums; }
      .dshvr-tbl { max-height: 360px; overflow-y: auto; border-radius: var(--dsw-radius-xs, 4px); }
      .dshvr-tbl::-webkit-scrollbar { width: 8px; }
      .dshvr-tbl::-webkit-scrollbar-thumb {
        background: var(--dsw-alias-scrollbar-bg-l1, #3a3a3a); border-radius: 999px;
      }
    `;
        function injectCss() {
            if (typeof document === 'undefined')
                return;
            if (document.getElementById(CSS_ID))
                return;
            const style = document.createElement('style');
            style.id = CSS_ID;
            style.textContent = CSS;
            document.head.appendChild(style);
        }
        function getService(ctx, name) {
            try {
                return typeof ctx.get === 'function' ? ctx.get(name) : undefined;
            }
            catch (e) {
                return undefined;
            }
        }
        async function callRpc(ctx, endpoint, payload) {
            const response = await fetch(RPC_CHANNEL + '/' + endpoint, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload ?? null),
            });
            const text = await response.text();
            if (!response.ok) {
                let detail = '';
                try {
                    const errJson = JSON.parse(text);
                    detail = errJson && errJson.error && errJson.error.message ? ' ' + errJson.error.message : '';
                }
                catch (_) { }
                throw new Error('HTTP ' + response.status + detail);
            }
            let data;
            try {
                data = JSON.parse(text);
            }
            catch (e) {
                throw new Error('返回非 JSON（HTTP ' + response.status + '）');
            }
            if (data && data.ok)
                return data.value;
            throw new Error((data && data.error && data.error.message) || 'HTTP ' + response.status);
        }
        function fmtMs(ms) {
            const total = Math.max(0, Math.round(ms / 1000));
            if (total < 60)
                return total + 's';
            const m = Math.floor(total / 60);
            const s = total % 60;
            return s === 0 ? m + 'm' : m + 'm' + s + 's';
        }
        function fmtAgo(ts) {
            if (!ts)
                return '—';
            const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
            if (s < 60)
                return s + 's 前';
            const m = Math.floor(s / 60);
            if (m < 60)
                return m + 'm 前';
            return Math.floor(m / 60) + 'h 前';
        }
        // 降级策略：与后端 state.strategy 取值一致
        const STRATEGIES = [
            { id: 'seq', label: '顺序', desc: '严格按「降级顺序」从上到下尝试（默认）' },
            { id: 'availability', label: '可用性', desc: '优先失败次数少、当前未冷却的模型' },
            { id: 'round-robin', label: '轮询', desc: '每次请求从上一次成功的下一个开始，分散负载' },
            { id: 'random', label: '随机', desc: '在可用模型之间随机挑选' },
        ];
        const el = React.createElement;
        function VirtualRouterPanel(props) {
            const ctx = props.ctx;
            const [state, setState] = useState({ loading: true, data: null, error: null });
            const [busy, setBusy] = useState('');
            const [chain, setChain] = useState([]); // 本地编辑中的降级顺序
            const [activeProvider, setActiveProvider] = useState('');
            const [dirty, setDirty] = useState(false);
            const adopt = useCallback(function (next, syncChain) {
                setState({ loading: false, data: next, error: null });
                if (syncChain) {
                    const saved = (next && next.runtimeConfig && next.runtimeConfig.seqChain) || [];
                    setChain(saved.slice());
                    setDirty(false);
                }
            }, []);
            const load = useCallback(function () {
                let active = true;
                setState(function (old) { return Object.assign({}, old, { loading: true }); });
                callRpc(ctx, 'getState')
                    .then(function (data) { if (active)
                    adopt(data, true); })
                    .catch(function (error) { if (active)
                    setState({ loading: false, data: null, error: String(error && error.message || error) }); });
                return function () { active = false; };
            }, [ctx, adopt]);
            useEffect(function () { return load(); }, [load]);
            // 首次进入设置页自动重新扫描一次，避免 provider / 模型列表不全
            useEffect(function () {
                doRpc('rescan', null, true);
            }, []);
            // 冷却池剩余时间每秒倒计时刷新（仅在冷却池非空时启动，避免空池无谓重渲染）
            const [coolTick, setCoolTick] = useState(0);
            const hasCooling = !!state.data && Array.isArray(state.data.cooling) && state.data.cooling.length > 0;
            useEffect(function () {
                if (!hasCooling)
                    return undefined;
                const t = setInterval(function () { setCoolTick(function (v) { return v + 1; }); }, 1000);
                return function () { clearInterval(t); };
            }, [hasCooling]);
            const data = state.data;
            function doRpc(endpoint, payload, syncChain) {
                setBusy(endpoint);
                callRpc(ctx, endpoint, payload)
                    .then(function (next) { adopt(next, !!syncChain); })
                    .catch(function (error) { setState(function (old) { return Object.assign({}, old, { loading: false, error: String(error && error.message || error) }); }); })
                    .finally(function () { setBusy(''); });
            }
            if (state.error && !data) {
                return el('div', { className: 'dshvr-root' }, el('h3', { className: 'dshvr-title' }, '虚拟路由'), el('div', { className: 'dshvr-muted' }, state.error), el('button', { className: 'dshvr-btn', onClick: load }, '重试'));
            }
            if (!data) {
                return el('div', { className: 'dshvr-root' }, el('div', { className: 'dshvr-muted' }, '读取中…'));
            }
            const disabledSet = new Set(data.runtimeConfig.disabledModels || []);
            // coolTick 每秒触发重渲染，让前端按 coolUntil - Date.now() 真实倒计时
            void coolTick;
            const coolingUntilMap = new Map((data.cooling || []).map(function (c) { return [c.modelId, c.coolUntil]; }));
            const extraList = data.runtimeConfig.extraModels || [];
            const extraSet = new Set(extraList);
            // 合并「扫描结果 + 手动追加」，按 provider 分组
            const allModels = [];
            (data.pool || []).forEach(function (id) { if (allModels.indexOf(id) < 0)
                allModels.push(id); });
            extraList.forEach(function (id) { if (allModels.indexOf(id) < 0)
                allModels.push(id); });
            const groups = new Map();
            allModels.forEach(function (full) {
                const i = full.indexOf('/');
                const provider = i > 0 ? full.slice(0, i) : '(unknown)';
                if (!groups.has(provider))
                    groups.set(provider, []);
                groups.get(provider).push(full);
            });
            const providers = Array.from(groups.keys()).sort();
            const currentProvider = (activeProvider && groups.has(activeProvider))
                ? activeProvider
                : (providers.length > 0 ? providers[0] : '');
            const chainSet = new Set(chain);
            // 兼容旧值（failover-seq）→ 回落到 seq
            const curStrategy = STRATEGIES.some(function (s) { return s.id === data.runtimeConfig.strategy; })
                ? data.runtimeConfig.strategy
                : 'seq';
            const strategyMeta = STRATEGIES.filter(function (s) { return s.id === curStrategy; })[0] || STRATEGIES[0];
            function shortName(full) {
                const i = full.indexOf('/');
                return i > 0 ? full.slice(i + 1) : full;
            }
            function toggleInChain(full) {
                setChain(function (prev) {
                    const idx = prev.indexOf(full);
                    return idx >= 0 ? prev.slice(0, idx).concat(prev.slice(idx + 1)) : prev.concat([full]);
                });
                setDirty(true);
            }
            function moveInChain(index, delta) {
                setChain(function (prev) {
                    const target = index + delta;
                    if (target < 0 || target >= prev.length)
                        return prev;
                    const next = prev.slice();
                    const tmp = next[index];
                    next[index] = next[target];
                    next[target] = tmp;
                    return next;
                });
                setDirty(true);
            }
            function removeFromChain(index) {
                setChain(function (prev) { return prev.filter(function (_, i) { return i !== index; }); });
                setDirty(true);
            }
            function selectAllInProvider() {
                const ids = groups.get(currentProvider) || [];
                setChain(function (prev) {
                    const next = prev.slice();
                    ids.forEach(function (id) { if (next.indexOf(id) < 0)
                        next.push(id); });
                    return next;
                });
                setDirty(true);
            }
            function clearAllInProvider() {
                const ids = new Set(groups.get(currentProvider) || []);
                setChain(function (prev) { return prev.filter(function (id) { return !ids.has(id); }); });
                setDirty(true);
            }
            const modelRows = (groups.get(currentProvider) || []).map(function (full) {
                const disabled = disabledSet.has(full);
                const coolUntil = coolingUntilMap.get(full);
                const picked = chainSet.has(full);
                const isExtra = extraSet.has(full);
                return el('div', { className: 'dshvr-model' + (disabled ? ' dshvr-disabled' : ''), key: full }, el('input', {
                    type: 'checkbox',
                    className: 'dshvr-check',
                    checked: picked,
                    title: picked ? '从降级链移除' : '加入降级链',
                    onChange: function () { toggleInChain(full); },
                }), el('span', { className: 'dshvr-mname', title: full }, shortName(full)), isExtra ? el('span', { className: 'dshvr-tag' }, '手动') : null, coolUntil ? el('span', { className: 'dshvr-cool' }, '冷却 ' + fmtMs(Math.max(0, coolUntil - Date.now()))) : null, isExtra ? el('button', {
                    className: 'dshvr-btn dshvr-mini',
                    disabled: busy === 'removeExtraModel',
                    title: '删除该手动追加的模型',
                    onClick: function () { doRpc('removeExtraModel', { fullId: full }); },
                }, '删除') : null, el('button', {
                    className: 'dshvr-btn dshvr-mini',
                    disabled: busy === 'toggleModel',
                    title: disabled ? '恢复该模型' : '禁用该模型（不参与降级）',
                    onClick: function () { doRpc('toggleModel', { modelId: full }); },
                }, disabled ? '启用' : '禁用'));
            });
            const providerTabs = providers.map(function (p) {
                return el('button', {
                    key: p,
                    className: 'dshvr-tab' + (p === currentProvider ? ' active' : ''),
                    onClick: function () { setActiveProvider(p); },
                }, p, el('span', { className: 'dshvr-tab-n' }, String((groups.get(p) || []).length)));
            });
            const chainRows = chain.map(function (full, index) {
                return el('div', { className: 'dshvr-chain-item', key: full + '@' + index }, el('span', { className: 'dshvr-idx' }, String(index + 1)), el('span', { className: 'dshvr-mname', title: full }, full), el('button', { className: 'dshvr-btn dshvr-mini', disabled: index === 0, title: '上移', onClick: function () { moveInChain(index, -1); } }, '↑'), el('button', { className: 'dshvr-btn dshvr-mini', disabled: index === chain.length - 1, title: '下移', onClick: function () { moveInChain(index, 1); } }, '↓'), el('button', { className: 'dshvr-btn dshvr-mini', title: '移除', onClick: function () { removeFromChain(index); } }, '✕'));
            });
            // 冷却池：模型 + 剩余恢复时间 + 进池原因
            const KIND_LABEL = { bench: '额度/鉴权', throttle: '限流', transient: '抖动', 'no-failover': '请求错误' };
            function reasonText(c) {
                const r = c.reason;
                if (!r)
                    return '未知原因';
                const parts = [];
                parts.push(KIND_LABEL[r.kind] || r.kind || '未知');
                if (r.recoveryAt) {
                    const d = new Date(r.recoveryAt);
                    const pad = function (n) { return n < 10 ? '0' + n : String(n); };
                    parts.push('预计 ' + (d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ' 恢复');
                }
                if (r.code)
                    parts.push('code=' + r.code);
                if (r.msg)
                    parts.push(r.msg.length > 80 ? r.msg.slice(0, 80) + '…' : r.msg);
                if (r.at)
                    parts.push(fmtAgo(r.at));
                return parts.join(' · ');
            }
            const nowMs = Date.now();
            const coolPoolRows = (data.cooling || []).map(function (c) {
                return el('div', { className: 'dshvr-coolpool', key: c.modelId }, el('div', { className: 'dshvr-coolpool-head' }, el('span', {
                    className: 'dshvr-kind' + (c.reason && (c.reason.kind === 'bench' || c.reason.kind === 'throttle') ? ' ' + c.reason.kind : ''),
                }, c.reason ? (KIND_LABEL[c.reason.kind] || c.reason.kind) : '冷却'), el('span', { className: 'dshvr-coolpool-model', title: c.modelId }, c.modelId), el('span', { className: 'dshvr-coolpool-remain' }, '剩余 ' + fmtMs(Math.max(0, c.coolUntil - nowMs)))), el('div', { className: 'dshvr-coolpool-reason', title: c.reason ? (c.reason.code || '') + ' ' + (c.reason.msg || '') : '' }, reasonText(c)));
            });
            return el('div', { className: 'dshvr-root' }, 
            // ① 参数：高频调整项，放在最前方便于找到
            el('div', { className: 'dshvr-section' }, el('h3', { className: 'dshvr-title' }, '参数'), el('div', { className: 'dshvr-field' }, el('label', null, '最大尝试模型数'), el('input', { id: 'dshvr-maxtry', className: 'dshvr-input', type: 'number', min: '1', max: '50', step: '1', defaultValue: String(data.runtimeConfig.maxTry), key: 'mt-' + data.runtimeConfig.maxTry })), el('div', { className: 'dshvr-hint' }, '一次请求最多尝试几个模型；链很长时可适当调大。'), el('label', { className: 'dshvr-check-row', htmlFor: 'dshvr-cooldead' }, el('input', {
                id: 'dshvr-cooldead',
                type: 'checkbox',
                className: 'dshvr-check',
                // 勾选/取消立即保存，不需要再点「保存参数」。
                // 用 checked（受控）而非 defaultChecked，保证与后端状态一致。
                checked: !!data.runtimeConfig.coolDeadModels,
                disabled: busy === 'setConfig',
                onChange: function (ev) {
                    const next = !!(ev && ev.target && ev.target.checked);
                    doRpc('setConfig', { coolDeadModels: next });
                },
            }), el('span', null, '模型不存在时自动加入冷却池')), el('div', { className: 'dshvr-hint' }, '上游返回“model not found”这类永久性错误时，把该模型冷却 6 小时，避免每次白白占一次尝试机会。'), el('div', { className: 'dshvr-field' }, el('label', null, '冷却毫秒（额度/鉴权）'), el('input', { id: 'dshvr-cooldown', className: 'dshvr-input', type: 'number', min: '1000', step: '1000', defaultValue: String(data.runtimeConfig.cooldownMs), key: 'cd-' + data.runtimeConfig.cooldownMs })), el('div', { className: 'dshvr-field' }, el('label', null, '限流冷却毫秒'), el('input', { id: 'dshvr-rlcm', className: 'dshvr-input', type: 'number', min: '1000', step: '1000', defaultValue: String(data.runtimeConfig.rateLimitCooldownMs), key: 'rl-' + data.runtimeConfig.rateLimitCooldownMs })), el('div', { className: 'dshvr-row' }, el('button', {
                className: 'dshvr-btn dshvr-btn-primary',
                disabled: busy === 'setConfig',
                onClick: function () {
                    const cd = document.getElementById('dshvr-cooldown');
                    const rl = document.getElementById('dshvr-rlcm');
                    const mt = document.getElementById('dshvr-maxtry');
                    if (cd && rl && mt) {
                        const cdv = Number(cd.value), rlv = Number(rl.value), mtv = Number(mt.value);
                        // 前端预校验：空值/非法值不发送，避免被后端回退为旧值
                        if (!Number.isFinite(cdv) || cdv <= 0 || !Number.isFinite(rlv) || rlv <= 0 ||
                            !Number.isFinite(mtv) || mtv < 1 || mtv > 50) {
                            setState(function (old) { return Object.assign({}, old, { error: '参数无效：冷却毫秒需 >0，最大尝试模型数需在 1~50 之间' }); });
                            return;
                        }
                        doRpc('setConfig', {
                            cooldownMs: cdv,
                            rateLimitCooldownMs: rlv,
                            maxTry: Math.floor(mtv),
                        });
                    }
                },
            }, '保存参数'))), 
            // ② 模型池：按 provider 分组，默认选中第一个
            el('div', { className: 'dshvr-section' }, el('h3', { className: 'dshvr-title' }, '模型池'), el('div', { className: 'dshvr-muted' }, allModels.length === 0
                ? '未扫描到模型：可点「重新扫描」，或在下方手动追加'
                : ('共 ' + allModels.length + ' 个模型 · ' + providers.length + ' 个 provider')), el('div', { className: 'dshvr-tabs' }, providerTabs.length ? providerTabs : el('span', { className: 'dshvr-muted' }, '无 provider')), el('div', { className: 'dshvr-sub' }, el('span', null, currentProvider || '—'), el('button', {
                className: 'dshvr-btn dshvr-mini',
                disabled: busy === 'rescan',
                onClick: function () { doRpc('rescan'); },
            }, busy === 'rescan' ? '扫描中…' : '重新扫描')), el('div', { className: 'dshvr-row' }, el('button', {
                className: 'dshvr-btn dshvr-mini',
                disabled: modelRows.length === 0,
                onClick: selectAllInProvider,
            }, '全选'), el('button', {
                className: 'dshvr-btn dshvr-mini',
                disabled: modelRows.length === 0,
                onClick: clearAllInProvider,
            }, '全不选'), el('span', { className: 'dshvr-muted' }, '已选 ' + (groups.get(currentProvider) || []).filter(function (id) { return chainSet.has(id); }).length
                + ' / ' + modelRows.length)), el('div', { className: 'dshvr-scroll' }, modelRows.length ? modelRows : el('div', { className: 'dshvr-muted' }, '该 provider 下暂无模型')), 
            // 手动追加外部模型（格式：provider/model）
            el('div', { className: 'dshvr-row' }, el('input', {
                id: 'dshvr-extra-model',
                className: 'dshvr-input',
                style: { flex: '1 1 auto' },
                placeholder: '手动追加外部模型，格式 provider/model',
            }), el('button', {
                className: 'dshvr-btn dshvr-mini',
                disabled: busy === 'addExtraModel',
                onClick: function () {
                    const inp = document.getElementById('dshvr-extra-model');
                    const v = inp ? String(inp.value || '').trim() : '';
                    if (v) {
                        if (v.indexOf('/') <= 0) {
                            setState(function (old) { return Object.assign({}, old, { error: '格式应为 provider/model' }); });
                            return;
                        }
                        doRpc('addExtraModel', { fullId: v });
                        if (inp)
                            inp.value = '';
                    }
                },
            }, '追加')), el('div', { className: 'dshvr-row' }, el('button', {
                className: 'dshvr-btn',
                disabled: busy === 'resetCool' || (data.cooling || []).length === 0,
                onClick: function () { doRpc('resetCool'); },
            }, (data.cooling || []).length > 0 ? ('一键解冻冷却（' + data.cooling.length + '）') : '当前无冷却'))), 
            // 冷却池：当前处于冷却中的模型、剩余恢复时间与原因
            el('div', { className: 'dshvr-section' }, el('h3', { className: 'dshvr-title' }, '冷却池' + ((data.cooling || []).length ? '（' + data.cooling.length + '）' : '')), el('div', { className: 'dshvr-muted' }, '因额度/鉴权/限流失败而暂时禁用的模型；到期自动恢复，也可手动一键解冻。'), el('div', { className: 'dshvr-scroll' }, coolPoolRows.length ? coolPoolRows : el('div', { className: 'dshvr-muted', style: { padding: '6px 2px' } }, '冷却池为空'))), 
            // ② 降级顺序：策略 + 勾选即加入，可排序
            el('div', { className: 'dshvr-section' }, el('h3', { className: 'dshvr-title' }, '降级规则'), el('div', { className: 'dshvr-muted' }, '选择降级策略，点击立即生效：'), el('div', { className: 'dshvr-tabs' }, STRATEGIES.map(function (s) {
                return el('button', {
                    key: s.id,
                    className: 'dshvr-tab' + (s.id === curStrategy ? ' active' : ''),
                    disabled: busy === 'setConfig',
                    onClick: function () { if (s.id !== curStrategy)
                        doRpc('setConfig', { strategy: s.id }); },
                }, s.label);
            })), el('div', { className: 'dshvr-muted' }, '当前策略：' + strategyMeta.desc), el('div', { className: 'dshvr-muted', style: { fontSize: '11px', marginTop: '6px', lineHeight: '1.7' } }, '失败判定：额度/鉴权（QUOTA、AUTH、密钥无效…）→ 长冷却；', '限流/并发（RATE_LIMIT、too many requests…）→ 短冷却；', '网络/超时/5xx/空响应 → 只换下一个，不冷却也不降权；', '上下文超限等请求性问题 → 不换模型直接报错。'), el('h3', { className: 'dshvr-title', style: { marginTop: '12px' } }, '降级顺序'), el('div', { className: 'dshvr-muted' }, '勾选上方模型加入链路；顺序即尝试顺序，可上下调整或移除。'), chainRows.length
                ? el('div', { className: 'dshvr-scroll' }, chainRows)
                : el('div', { className: 'dshvr-muted' }, '（空）未勾选时回退使用整个模型池的扫描顺序。'), el('div', { className: 'dshvr-row' }, el('button', {
                className: 'dshvr-btn',
                disabled: busy === 'updateChain' || !dirty,
                onClick: function () { doRpc('updateChain', { chain: chain }, true); },
            }, busy === 'updateChain' ? '保存中…' : '保存顺序'), dirty
                ? el('span', { className: 'dshvr-warn' }, '有未保存的修改')
                : el('span', { className: 'dshvr-muted' }, '已保存'))), state.error ? el('div', { className: 'dshvr-err' }, state.error) : null);
        }
        // ───────── 用量统计页面 ─────────
        function fmtNum(n) {
            const v = Math.round(Number(n) || 0);
            return v.toLocaleString('en-US');
        }
        // 时间范围选项：默认最近 30 天
        const RANGE_OPTIONS = [
            { id: 7, label: '近 7 天' },
            { id: 30, label: '近 30 天' },
            { id: 90, label: '近 90 天' },
            { id: 'all', label: '全部' },
        ];
        // 可排序的列
        const SORT_COLS = [
            { id: 'ok', label: '成功' },
            { id: 'fail', label: '失败' },
            { id: 'inputTokens', label: '输入 tok' },
            { id: 'outputTokens', label: '输出 tok' },
        ];
        function UsagePanel(props) {
            const ctx = props.ctx;
            const [state, setState] = useState({ loading: true, data: null, error: null });
            const [busy, setBusy] = useState('');
            const [days, setDays] = useState(30); // 时间筛选，默认最新 30 天
            const [sortKey, setSortKey] = useState(''); // 排序列：'' 表示默认（最近调用）
            const [sortDesc, setSortDesc] = useState(true); // 降序
            const load = useCallback(function (rangeDays) {
                let active = true;
                const d = rangeDays === undefined ? days : rangeDays;
                callRpc(ctx, 'getUsage', { days: d })
                    .then(function (data) { if (active)
                    setState({ loading: false, data: data, error: null }); })
                    .catch(function (e) { if (active)
                    setState({ loading: false, data: null, error: String(e && e.message || e) }); });
                return function () { active = false; };
            }, [ctx, days]);
            useEffect(function () { return load(days); }, [load, days]);
            useEffect(function () {
                const t = setInterval(function () { load(days); }, 10000);
                return function () { clearInterval(t); };
            }, [load, days]);
            function pickRange(v) {
                setDays(v);
            }
            function toggleSort(key) {
                if (sortKey === key) {
                    setSortDesc(function (prev) { return !prev; });
                }
                else {
                    setSortKey(key);
                    setSortDesc(true);
                }
            }
            if (state.error && !state.data) {
                return el('div', { className: 'dshvr-root' }, el('h3', { className: 'dshvr-title' }, '用量统计'), el('div', { className: 'dshvr-err' }, state.error), el('button', { className: 'dshvr-btn', onClick: function () { load(days); } }, '重试'));
            }
            if (!state.data) {
                return el('div', { className: 'dshvr-root' }, el('div', { className: 'dshvr-muted' }, '读取中…'));
            }
            const d = state.data;
            const cols = SORT_COLS;
            // 表格列数：模型 + 排序列
            const gridCols = 'minmax(0,1fr) 56px 56px 84px 84px';
            // 排序
            const sortedRows = d.rows.slice();
            if (sortKey) {
                sortedRows.sort(function (a, b) {
                    const va = Number(a[sortKey]) || 0;
                    const vb = Number(b[sortKey]) || 0;
                    return sortDesc ? vb - va : va - vb;
                });
            }
            const rows = sortedRows.map(function (r) {
                return el('div', { className: 'dshvr-td', key: r.model, style: { gridTemplateColumns: gridCols } }, el('span', { className: 'dshvr-mfull', title: r.model }, r.model), el('span', { className: 'dshvr-num' }, String(r.ok)), el('span', { className: 'dshvr-num' }, String(r.fail)), el('span', { className: 'dshvr-num' }, fmtNum(r.inputTokens)), el('span', { className: 'dshvr-num' }, fmtNum(r.outputTokens)));
            });
            function thCell(col) {
                const active = sortKey === col.id;
                return el('span', {
                    key: col.id,
                    className: 'dshvr-num dshvr-th-sort' + (active ? ' active' : ''),
                    title: '点击按' + col.label + '排序',
                    onClick: function () { toggleSort(col.id); },
                }, col.label + (active ? (sortDesc ? ' ↓' : ' ↑') : ''));
            }
            // 成功率
            const totalOk = d.totals.ok ?? 0;
            const totalFail = d.totals.fail ?? 0;
            const totalCalls = totalOk + totalFail;
            const successRate = totalCalls > 0 ? Math.round((totalOk / totalCalls) * 100) : null;
            function statCard(label, value, sub, tone) {
                return el('div', { className: 'dshvr-stat' }, el('div', { className: 'dshvr-stat-label' }, label), el('div', { className: 'dshvr-stat-value' + (tone ? ' ' + tone : '') }, value), sub ? el('div', { className: 'dshvr-stat-sub' }, sub) : null);
            }
            return el('div', { className: 'dshvr-root' }, el('div', { className: 'dshvr-section' }, el('h3', { className: 'dshvr-title' }, '用量统计'), 
            // 时间筛选（默认近 30 天）
            el('div', { className: 'dshvr-range' }, el('div', { className: 'dshvr-tabs', style: { margin: 0 } }, RANGE_OPTIONS.map(function (opt) {
                const active = days === opt.id;
                return el('button', {
                    key: String(opt.id),
                    className: 'dshvr-tab' + (active ? ' active' : ''),
                    onClick: function () { if (!active)
                        pickRange(opt.id); },
                }, opt.label);
            })), el('button', { className: 'dshvr-btn dshvr-mini', disabled: busy === 'getUsage', onClick: function () { load(days); } }, '刷新')), 
            // 概览卡片（3 列 × 2 行，信息密度更高）
            el('div', { className: 'dshvr-stats' }, statCard('成功', String(totalOk), totalCalls > 0 ? ('共 ' + totalCalls + ' 次调用') : null, 'ok'), statCard('失败', String(totalFail), totalFail > 0 ? (successRate === null ? null : '成功率 ' + successRate + '%') : null, 'fail'), statCard('成功率', successRate === null ? '—' : successRate + '%', totalCalls > 0 ? (totalCalls + ' 次调用') : '暂无调用', 'accent'), statCard('输入 tokens', fmtNum(d.totals.inputTokens), d.totals.attempts ? (d.totals.attempts + ' 次尝试') : null), statCard('输出 tokens', fmtNum(d.totals.outputTokens), totalCalls > 0 ? ('平均 ' + fmtNum(Math.round((d.totals.outputTokens || 0) / totalCalls)) + ' / 次') : null), statCard('涉及模型', String(d.totals.models ?? d.rows.length), '当前时间范围', 'accent')), el('div', { className: 'dshvr-cur' }, el('div', { className: 'dshvr-stat-label' }, '当前实际使用的模型'), el('div', { className: 'dshvr-cur-model' }, d.current ? d.current.model : '（本次运行还没有成功调用）'), d.current ? el('div', { className: 'dshvr-stat-sub' }, '最近调用：' + fmtAgo(d.current.at)) : null)), el('div', { className: 'dshvr-section' }, el('div', { className: 'dshvr-th', style: { gridTemplateColumns: gridCols } }, el('span', null, '模型'), cols.map(function (c) { return thCell(c); })), el('div', { className: 'dshvr-tbl' }, rows.length ? rows : el('div', { className: 'dshvr-muted', style: { padding: '14px 8px' } }, '该时间范围内还没有调用记录'))));
        }
        // 合并入口：一个「虚拟路由」设置分区，内部两个 tab（路由配置 / 用量统计）
        const PANEL_TABS = [
            { id: 'config', label: '路由配置' },
            { id: 'usage', label: '用量统计' },
        ];
        function VirtualRouterSection(props) {
            const ctx = props.ctx;
            const [tab, setTab] = useState('config');
            return el('div', null, el('div', { style: { paddingBottom: '0' } }, el('div', { className: 'dshvr-tabs' }, PANEL_TABS.map(function (t) {
                return el('button', {
                    key: t.id,
                    className: 'dshvr-tab' + (t.id === tab ? ' active' : ''),
                    onClick: function () { setTab(t.id); },
                }, t.label);
            }))), tab === 'usage'
                ? el(UsagePanel, { ctx: ctx })
                : el(VirtualRouterPanel, { ctx: ctx }));
        }
        function apply(ctx) {
            injectCss();
            // 注册 locale（可选：用 ctx.get 判空）
            try {
                const locale = getService(ctx, 'locale');
                if (locale && typeof locale.register === 'function') {
                    ctx.effect(() => locale.register('dsh-virtual-router', {
                        zh: { nav: '虚拟路由', intro: '自动降级路由与用量统计' },
                        en: { nav: 'Virtual Router', intro: 'Auto failover routing & usage' },
                    }), 'dsh-virtual-router: locale');
                }
            }
            catch (error) {
                console.warn('[dsh-virtual-router] locale 注册失败:', error);
            }
            // 注册到设置页面 settings.section（单一入口，tab 内部分区）
            try {
                ctx.slots.inject('settings.section', function* () {
                    yield ctx.slots.register({
                        name: 'settings.section',
                        id: 'virtual-router',
                        order: 50,
                        label: () => '虚拟路由',
                        inject: () => ({ ctx: ctx }),
                    }, function VirtualRouterSettingsSection(props) {
                        return el(VirtualRouterSection, { ctx: props.ctx || ctx });
                    });
                });
            }
            catch (error) {
                console.warn('[dsh-virtual-router] settings.section 注册失败:', error);
            }
        }
        exports.name = name;
        exports.inject = inject;
        exports.apply = apply;
        return module.exports;
    },
});
