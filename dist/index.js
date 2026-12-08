// @ts-nocheck
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Schema from "@deepseek-ai/schemastery";
import { RPC_CHANNEL } from "./shared.js";
export const name = "dsh-virtual-router";
// llm：注册降级适配器。
// 注意：不要注入 connection —— 它由 dsh-web-app 子树提供，根作用域插件注入不到，
// 会让插件永久 PENDING 或回调永不触发。webServer 可选，缺失时跳过面板路由。
export const inject = ["llm"];
/** 对外暴露的虚拟模型 full id（README 约定） */
export const VIRTUAL_MODEL_ID = "virtual-router/auto";
/** 本适配器占用的 provider 路由 */
export const PROVIDER_ID = "virtual-router";
/** 拿不到上游上下文容量时的保守兜底（32K） */
export const DEFAULT_CONTEXT_WINDOW = 32768;
/** 虚拟模型对外声明的推理档位（从弱到强），是各上游 provider 词汇的超集。 */
export const VIRTUAL_REASONING_EFFORTS = [
    { id: "off", name: "Off" },
    { id: "minimal", name: "Minimal" },
    { id: "low", name: "Low" },
    { id: "medium", name: "Medium" },
    { id: "high", name: "High" },
    { id: "xhigh", name: "Extra High" },
    { id: "max", name: "Max" },
];
/** 档位强度排序（虚拟模型的统一词汇） */
const EFFORT_RANK = new Map(VIRTUAL_REASONING_EFFORTS.map((e, i) => [e.id, i]));
/** 上游能力探测失败后的退避时间（毫秒） */
const CAPS_RETRY_MS = 60 * 1000;
export const Config = Schema.object({
    enabled: Schema.boolean().default(true),
    modelChain: Schema.array(String).default([]),
    cooldownMs: Schema.number()
        .min(1000)
        .max(7 * 86400000)
        .default(600000),
    rateLimitCooldownMs: Schema.number().min(1000).max(86400000).default(60000),
    deadModelCooldownMs: Schema.number()
        .min(60000)
        .max(7 * 86400000)
        .default(6 * 3600 * 1000),
    maxTry: Schema.number().min(1).max(50).default(3),
    triggerCodes: Schema.array(String).default(["402", "429"]),
    coolDeadModels: Schema.boolean().default(false),
});
/** 插件数据目录：与其它 DSH 插件保持一致，放在 ~/.dsh/<插件id>/ 下（卸载重装不会丢） */
function stateDir() {
    const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
    return path.join(home, name);
}
function statePath() {
    return path.join(stateDir(), "state.json");
}
function dayKey(ts) {
    const d = new Date(typeof ts === "number" ? ts : Date.now());
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${dd}`;
}
function splitModelId(fullId) {
    const i = typeof fullId === "string" ? fullId.indexOf("/") : -1;
    if (i <= 0 || i === fullId.length - 1)
        return { provider: "", model: "" };
    return { provider: fullId.slice(0, i), model: fullId.slice(i + 1) };
}
/** 请求本身有问题，换模型也没用：直接抛给上层 */
const NO_FAILOVER_CODES = new Set([
    "CONTEXT_WINDOW_EXCEEDED",
    "IMAGE_OFFLOAD_REQUIRED",
]);
/** 额度/鉴权类硬伤：长时间冷却 */
const BENCH_CODES = new Set([
    "AUTH",
    "INVALID_CREDENTIAL",
    "MISSING_CREDENTIAL",
    "QUOTA",
    "ACCOUNT_QUOTA",
    "NO_ADAPTER",
]);
/** 抖动类：只换下一个，不冷却、不计失败 */
const TRANSIENT_CODES = new Set([
    "SERVER",
    "TIMEOUT",
    "TRANSPORT",
    "EMPTY_RESPONSE",
]);
/** 「模型不存在/已下架」类：该模型永久不可用，是否进冷却池由 coolDeadModels 决定。 */
const DEAD_MODEL_CODES = new Set([
    "MODEL_UNSUPPORTED",
    "UNKNOWN_MODEL",
    "NO_ADAPTER",
    "HTTP_404",
    "404",
]);
const DEAD_MODEL_TEXT = [
    /model\s+not\s+found/i,
    /model[_\s-]*(not[_\s-]*found|unavailable|does[_\s]*not[_\s]*exist)/i,
    /no\s+such\s+model/i,
    /unknown\s+model/i,
    /模型不存在/,
    /模型(已)?(下架|删除|不可用)/,
];
export function isDeadModelError(code, message) {
    const text = typeof message === "string" ? message : "";
    if (DEAD_MODEL_CODES.has(code))
        return true;
    return DEAD_MODEL_TEXT.some((re) => re.test(text));
}
const QUOTA_TEXT = [
    /余额不足/,
    /额度(不足|已用尽|用完)/,
    /配额(不足|已用尽)/,
    /充值/,
    /欠费/,
    /insufficient[\s_-]*(quota|balance|credits?)/i,
    /quota[\s_-]*(exceeded|exhausted|reached)/i,
    /balance[\s_-]*(exhausted|depleted|insufficient)/i,
    /credit[\s_-]*(exhausted|insufficient)/i,
    // 「免费额度用尽」类：如 OpenCode 的
    // "Free usage limit reached ... subscribe to ... Go to keep going"
    /free[\s_-]*(usage|quota|tier)[\s_-]*(limit|quota)[\s_-]*(reached|exceeded|exhausted)/i,
    /usage[\s_-]*limit[\s_-]*(reached|exceeded|hit)/i,
    /usage[\s_-]*(quota|limit)[\s_-]*(reached|exceeded|exhausted)/i,
    /(subscribe|upgrade)[\s\S]{0,40}(to[\s_-]*)?(keep[\s_-]*going|continue|unlock)/i,
    /额度[已用尽用完]+.*(恢复|重试|retry)/i,
];
const AUTH_TEXT = [
    /unauthori[sz]ed/i,
    /invalid[\s_-]*(api[\s_-]*)?key/i,
    /incorrect[\s_-]*api[\s_-]*key/i,
    /authentication/i,
    /鉴权失败/,
    /密钥(无效|错误|过期)/,
    /未登录/,
];
// 账号级服务停用/风控：整个账号的所有模型不可用，带恢复时间，需长冷却避免白撞
const ACCOUNT_UNAVAILABLE_TEXT = [
    /所有账号(均|都|亦|也)?(不可用|无法使用|已被限制|被停用)/,
    /账号(暂时)?无法使用/,
    /暂时无法使用相关服务/,
    /服务额度/,
    /账号.*(冻结|停用|惩罚|异常)/i,
];
const THROTTLE_TEXT = [
    /rate[\s_-]*limit/i,
    /too[\s_-]*many[\s_-]*requests?/i,
    /concurren(t|cy)[\s_-]*(request|limit|connection)/i,
    /too[\s_-]*many[\s_-]*concurrent/i,
    /maximum[\s_-]*concurren/i,
    /同时(请求|运行|执行)/,
    /并发(限制|超限|过多|数[量已])/,
    /已达(到)?(最大)?并发/,
    /限流/,
    // 通用 provider 上报的失败（如 "provider error"）：按限流处理，避免反复白撞
    /provider[\s_-]*error/i,
];
/** 配额/限流提示词：与「明确恢复时间」联合判定，命中则走长冷却。 */
const LIMIT_HINT_TEXT = [
    ...THROTTLE_TEXT,
    /quota/i,
    /usage[\s_-]*limit/i,
    /free[\s_-]*(model|tier|usage)/i,
    /limit[\s_-]*(reached|exceeded|hit)/i,
    /exhausted/i,
    /subscribe/i,
    /upgrade/i,
    /egress/i,
    /proxy/i,
    /额度/,
    /配额/,
    /限流/,
    /并发/,
];
// provider 明确上报失败（无具体错误码）时，视为限流而非瞬时抖动
const PROVIDER_FAIL_CODES = new Set([
    "PROVIDER_ERROR",
    "provider error",
    "PROVIDER_FAILED",
    "UPSTREAM_ERROR",
]);
/** 解析错误消息中的绝对恢复时间（ISO 8601 / (UTC+08:00) / 无时区按 UTC）；失败返回 null。 */
export function parseRecoveryAt(text) {
    if (typeof text !== "string")
        return null;
    // ISO 8601 交给 Date.parse，时区偏移必须生效（否则冷却整体偏移数小时）
    const iso = text.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/i);
    if (iso) {
        const t = Date.parse(iso[0]);
        if (!Number.isNaN(t))
            return t;
    }
    const m = text.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:\s*\(UTC([+\-])(\d{1,2})(?::?(\d{2}))?\))?/i);
    if (!m)
        return null;
    const y = +m[1];
    const mo = +m[2];
    const d = +m[3];
    const h = +m[4];
    const mi = +m[5];
    const s = +(m[6] || 0);
    if (y < 2000 ||
        mo < 1 ||
        mo > 12 ||
        d < 1 ||
        d > 31 ||
        h > 23 ||
        mi > 59 ||
        s > 59)
        return null;
    const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
    if (Number.isNaN(date.getTime()))
        return null;
    if (m[7]) {
        // UTC = 该字面时间 - 时区偏移
        const sign = m[7] === "+" ? -1 : 1;
        const offH = +(m[8] || 0);
        const offM = +(m[9] || 0);
        date.setUTCHours(date.getUTCHours() + sign * offH);
        date.setUTCMinutes(date.getUTCMinutes() + sign * offM);
    }
    return date.getTime();
}
/** 生成可定位的失败说明：上游常只回 "provider error"，需补上模型标识与可操作建议。 */
function describeFailure(fullId, code, rawMsg, status) {
    const http = Number.isFinite(status) ? ` HTTP ${status}` : "";
    const tag = `${code || "ERROR"}${http}`;
    const hasRealMessage = typeof rawMsg === "string" &&
        rawMsg !== "" &&
        !/^(provider\s*error|unknown\s*error|error|failed)$/i.test(rawMsg);
    if (hasRealMessage) {
        return `${rawMsg}（${fullId} · ${tag}）`;
    }
    return (`${fullId} 返回 ${tag}，但上游未提供具体原因；` +
        "可在「设置 → 虚拟路由 → 冷却池」查看该模型状态，或调整降级顺序换用其它模型");
}
/** 把失败码写入 Error 的 code 与自有 failure 属性（宿主只信任自有 failure 对象）。 */
function withFailure(err, code, message, status, rawMessage) {
    const failure = { code, message };
    if (Number.isFinite(status))
        failure.status = status;
    // rawMessage 保留上游原文：分类只读它，避免展示文案误触发关键词规则
    if (typeof rawMessage === "string")
        failure.rawMessage = rawMessage;
    err.code = code;
    err.failure = failure;
    if (Number.isFinite(status))
        err.status = status;
    return err;
}
/** 递归删除值为 undefined 的键：宿主对 chunk 做无损 JSON 校验，undefined 键会导致校验失败。 */
function stripUndefined(value) {
    if (Array.isArray(value))
        return value.map(stripUndefined);
    if (value === null || typeof value !== "object")
        return value;
    const out = {};
    for (const key of Object.keys(value)) {
        const v = value[key];
        if (v === undefined)
            continue;
        out[key] = stripUndefined(v);
    }
    return out;
}
function truncate(text, max) {
    const s = typeof text === "string" ? text : String(text ?? "");
    return s.length > max ? s.slice(0, max) + "…" : s;
}
/** 取失败原因里用于分类的原文（优先 rawMessage，回落到 message） */
function classifyTextOf(err) {
    const f = err && err.failure;
    if (f && typeof f.rawMessage === "string" && f.rawMessage !== "")
        return f.rawMessage;
    return typeof err?.message === "string" ? err.message : "";
}
/** 把虚拟模型档位翻译成目标模型档位（按强度就近）；各 provider 词汇不同，透传会报错。 */
function mapReasoningEffort(requested, upstreamIds) {
    if (typeof requested !== "string" || requested === "")
        return undefined;
    // 目标模型不支持推理或能力未知：丢弃字段，避免上游报错
    if (upstreamIds === null)
        return undefined;
    if (!(upstreamIds instanceof Set) || upstreamIds.size === 0)
        return undefined;
    if (upstreamIds.has(requested))
        return requested;
    const wantRank = EFFORT_RANK.has(requested)
        ? EFFORT_RANK.get(requested)
        : EFFORT_RANK.get("medium");
    let best;
    let bestDist = Infinity;
    for (const id of upstreamIds) {
        // 未知 id（provider 私有词汇）跳过，避免选出无法比较强弱的值
        if (!EFFORT_RANK.has(id))
            continue;
        const rank = EFFORT_RANK.get(id);
        const dist = Math.abs(rank - wantRank);
        // 距离相同（如 minimal 到 off / low 等距）时偏向更弱的档位：
        // 结果与上游声明顺序无关（确定性），且不会凭空放大 token 消耗。
        if (dist < bestDist ||
            (dist === bestDist && best !== undefined && rank < EFFORT_RANK.get(best))) {
            bestDist = dist;
            best = id;
        }
    }
    // 目标模型全是不认识的私有词汇时，挑第一个，至少把「要思考」的意图传下去
    return best ?? upstreamIds.values().next().value;
}
/** 归一一次失败 → 'no-failover' | 'bench' | 'throttle' | 'transient'。 */
export function classifyFailure(code, message) {
    const text = typeof message === "string" ? message : "";
    if (NO_FAILOVER_CODES.has(code))
        return "no-failover";
    if (BENCH_CODES.has(code))
        return "bench";
    if (QUOTA_TEXT.some((re) => re.test(text)))
        return "bench";
    if (AUTH_TEXT.some((re) => re.test(text)))
        return "bench";
    // 账号级服务停用（如「所有账号均不可用，预计 X 恢复」）：按硬伤长冷却，避免白撞
    if (ACCOUNT_UNAVAILABLE_TEXT.some((re) => re.test(text)))
        return "bench";
    // 上游给出绝对恢复时间时说明不是短期抖动，按长冷却处理（优先于限流短冷却）
    const hasExplicitRecovery = /\d{4}[\/-]\d{1,2}[\/-]\d{1,2}[T ]\d{1,2}:\d{2}/.test(text);
    if (hasExplicitRecovery &&
        (LIMIT_HINT_TEXT.some((re) => re.test(text)) || /429/.test(code))) {
        return "bench";
    }
    // 账号级长时限流（消息里带「解禁 / 恢复时间 / 具体日期」）按硬伤处理，避免每分钟白撞
    if (/限流|rate[\s_-]*limit/i.test(text) &&
        /解禁|恢复|稍后再试|try[\s_-]*again[\s_-]*later|\d{4}[\/-]\d{1,2}[\/-]\d{1,2}/i.test(text))
        return "bench";
    if (code === "RATE_LIMIT" || THROTTLE_TEXT.some((re) => re.test(text)))
        return "throttle";
    // provider 明确上报失败（无具体限流码），也按限流短冷却处理，避免白撞
    if (PROVIDER_FAIL_CODES.has(code))
        return "throttle";
    if (TRANSIENT_CODES.has(code))
        return "transient";
    // 未知错误按抖动处理：换下一个但不拉黑，避免误伤
    return "transient";
}
export function apply(ctx, config) {
    const llm = ctx.llm;
    const logger = ctx.logger ?? console;
    // Cordis 已用 Config schema 校验并填充默认值；这里的兜底只防直接调用 apply 的场景
    const cfg = {
        ...Config({}),
        ...(config && typeof config === "object" ? config : {}),
    };
    // 配置显式禁用时不注册任何能力（适配器 / HTTP 路由 / 状态加载）
    if (cfg.enabled === false) {
        logger.info("[virtual-router] 插件在配置中被禁用（enabled=false），跳过注册");
        return;
    }
    // 运行时状态：在 apply 内创建，避免模块级进程副作用（HMR 卸载后可干净重建）
    const state = {
        pool: [],
        disabledModels: [],
        cooling: new Map(),
        seqChain: [],
        cooldownMs: 600000,
        rateLimitCooldownMs: 60000, // 限流类失败的短冷却
        // 「模型不存在/已下架」的冷却时长（默认 6 小时，避免频繁重试死模型）
        deadModelCooldownMs: 6 * 3600 * 1000,
        // 是否把「模型不存在」的模型加入冷却池（持久化；未设置时回落到配置默认值）
        coolDeadModels: null,
        maxTry: 3,
        extraModels: [],
        strategy: "seq", // seq | availability | round-robin | random
        failures: new Map(), // fullId -> 连续失败次数（供 availability 策略排序）
        rrCursor: 0, // round-robin 游标
        // 各上游模型声明的上下文容量（fullId -> contextWindow），用于推导虚拟模型的保守容量
        contextWindow: new Map(),
        // 各上游模型声明的推理档位 id 集合（fullId -> Set<string> | null）；
        // null 表示该模型不支持推理档位。用于把虚拟模型的档位翻译成上游词汇。
        reasoningEfforts: new Map(),
        // 用量统计：fullId -> { totals, daily: {'YYYY-MM-DD': {...}}, lastAt }
        usage: new Map(),
        current: null, // { model, at } 最近一次成功的模型
        coolReason: new Map(), // fullId -> failure kind 原因（如 "RATE_LIMIT", "AUTH" 等）
        transientFails: new Map(), // fullId -> 最近 transient 失败时间戳数组（用于连续失败熔断）
    };
    const triggerCodes = Array.isArray(cfg.triggerCodes) ? cfg.triggerCodes : [];
    /** 死模型进冷却池开关：状态文件（面板保存）优先于 cordis 配置。 */
    function coolDeadModels() {
        if (typeof state.coolDeadModels === "boolean")
            return state.coolDeadModels;
        return cfg.coolDeadModels === true;
    }
    // 探测失败的模型 → 失败时间戳（退避，避免每次都撞不可用的 provider）
    const capsFailedAt = new Map();
    // 先用配置播种，再由持久化文件覆盖（UI 编辑优先）
    if (Array.isArray(cfg.modelChain) && cfg.modelChain.length > 0)
        state.seqChain = [...cfg.modelChain];
    if (Number.isFinite(cfg.cooldownMs))
        state.cooldownMs = cfg.cooldownMs;
    if (Number.isFinite(cfg.rateLimitCooldownMs))
        state.rateLimitCooldownMs = cfg.rateLimitCooldownMs;
    if (Number.isFinite(cfg.deadModelCooldownMs))
        state.deadModelCooldownMs = cfg.deadModelCooldownMs;
    if (Number.isFinite(cfg.maxTry))
        state.maxTry = cfg.maxTry;
    // 必须在 loadState 之前定义（TDZ）
    const USAGE_FIELDS = [
        "attempts",
        "ok",
        "fail",
        "inputTokens",
        "outputTokens",
    ];
    function loadState() {
        try {
            const data = JSON.parse(fs.readFileSync(statePath(), "utf8"));
            if (Array.isArray(data.seqChain))
                state.seqChain = data.seqChain.filter((s) => typeof s === "string");
            if (Number.isFinite(data.cooldownMs))
                state.cooldownMs = data.cooldownMs;
            if (Number.isFinite(data.rateLimitCooldownMs))
                state.rateLimitCooldownMs = data.rateLimitCooldownMs;
            if (Number.isFinite(data.maxTry))
                state.maxTry = data.maxTry;
            if (typeof data.strategy === "string")
                state.strategy = data.strategy;
            if (typeof data.coolDeadModels === "boolean")
                state.coolDeadModels = data.coolDeadModels;
            if (data.current && typeof data.current.model === "string")
                state.current = data.current;
            if (Array.isArray(data.usage)) {
                for (const entry of data.usage) {
                    const id = Array.isArray(entry) ? entry[0] : undefined;
                    const u = Array.isArray(entry) ? entry[1] : undefined;
                    if (typeof id === "string" && u && typeof u === "object") {
                        state.usage.set(id, reviveUsage(u));
                    }
                }
            }
            if (Array.isArray(data.extraModels))
                state.extraModels = data.extraModels.filter((s) => typeof s === "string");
            if (Array.isArray(data.disabledModels))
                state.disabledModels = data.disabledModels.filter((s) => typeof s === "string");
            if (Array.isArray(data.cooling)) {
                const now = Date.now();
                for (const entry of data.cooling) {
                    const id = Array.isArray(entry) ? entry[0] : undefined;
                    const v = Array.isArray(entry) ? entry[1] : undefined;
                    if (typeof id !== "string")
                        continue;
                    // 兼容旧格式：[id, until]；新格式：[id, { until, reason }]
                    if (Number.isFinite(v) && v > now) {
                        state.cooling.set(id, v);
                    }
                    else if (v &&
                        typeof v === "object" &&
                        Number.isFinite(v.until) &&
                        v.until > now) {
                        state.cooling.set(id, v.until);
                        if (v.reason && typeof v.reason === "object")
                            state.coolReason.set(id, v.reason);
                    }
                }
            }
            if (Array.isArray(data.coolReason)) {
                for (const entry of data.coolReason) {
                    const id = Array.isArray(entry) ? entry[0] : undefined;
                    const r = Array.isArray(entry) ? entry[1] : undefined;
                    if (typeof id === "string" &&
                        r &&
                        typeof r === "object" &&
                        state.cooling.has(id)) {
                        state.coolReason.set(id, {
                            kind: typeof r.kind === "string" ? r.kind : "bench",
                            code: typeof r.code === "string" ? r.code : "",
                            msg: typeof r.msg === "string" ? r.msg : "",
                            at: Number.isFinite(r.at) ? r.at : Date.now(),
                        });
                    }
                }
            }
        }
        catch (e) {
            logger.warn(`[virtual-router] 读取状态失败（将使用默认值）：${e?.message ?? e}`);
        }
    }
    /** 用量 daily 分桶保留天数：超过则裁剪，避免状态文件无限增长 */
    const DAILY_KEEP_DAYS = 90;
    /** 裁剪 usage 里过期的 daily 分桶；并删除长期无活动的模型条目，避免文件无限膨胀 */
    function pruneUsageDaily() {
        const cutoff = dayKey(Date.now() - DAILY_KEEP_DAYS * 86400000);
        const cutoffTs = Date.now() - DAILY_KEEP_DAYS * 86400000;
        for (const [id, u] of state.usage.entries()) {
            if (!u.daily)
                u.daily = {};
            for (const day of Object.keys(u.daily)) {
                if (day < cutoff)
                    delete u.daily[day];
            }
            if (Object.keys(u.daily).length === 0 &&
                (!u.lastAt || u.lastAt < cutoffTs)) {
                state.usage.delete(id);
            }
        }
    }
    /** 清理已过期的冷却条目（含失效的失败计数），避免 Map 与状态文件长期膨胀 */
    function pruneExpiredCooling() {
        const now = Date.now();
        for (const [id, until] of state.cooling.entries()) {
            if (until <= now) {
                state.cooling.delete(id);
                state.coolReason.delete(id);
                // 冷却结束说明模型已恢复，清零失败计数，让 availability 策略不再惩罚它
                state.failures.delete(id);
                state.transientFails.delete(id);
            }
        }
    }
    function buildStatePayload() {
        return {
            seqChain: state.seqChain,
            cooldownMs: state.cooldownMs,
            rateLimitCooldownMs: state.rateLimitCooldownMs,
            maxTry: state.maxTry,
            extraModels: state.extraModels,
            disabledModels: state.disabledModels,
            strategy: state.strategy,
            // null 表示「未显式设置」，读取时回落到配置默认值
            coolDeadModels: state.coolDeadModels,
            current: state.current,
            usage: [...state.usage.entries()],
            cooling: [...state.cooling.entries()].map(([id, until]) => {
                const reason = state.coolReason.get(id);
                return reason ? [id, { until, reason }] : [id, until];
            }),
            coolReason: [...state.coolReason.entries()],
        };
    }
    /** 原子写盘：先写临时文件再 rename，避免进程中途被杀导致 JSON 损坏。 */
    function writeStateFile() {
        pruneUsageDaily();
        pruneExpiredCooling();
        const target = statePath();
        const tmp = `${target}.${process.pid}.tmp`;
        try {
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(tmp, JSON.stringify(buildStatePayload(), null, 2), "utf8");
            fs.renameSync(tmp, target);
        }
        catch (e) {
            try {
                fs.rmSync(tmp, { force: true });
            }
            catch (_) {
                /* ignore */
            }
            logger.warn(`[virtual-router] 保存状态失败：${e?.message ?? e}`);
        }
    }
    /** 将状态写盘（防抖，500ms 合并高频调用） */
    let saveTimer = null;
    let savePending = false;
    function saveState() {
        savePending = true;
        if (saveTimer)
            return;
        saveTimer = setTimeout(() => {
            saveTimer = null;
            if (!savePending)
                return;
            savePending = false;
            writeStateFile();
        }, 500);
    }
    /** 立即落盘（用于配置修改等低频操作，保证即时生效） */
    function saveStateNow() {
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
        }
        savePending = false;
        writeStateFile();
    }
    // 插件卸载/进程退出时立即 flush 防抖中的状态，避免丢失最近 500ms 的用量与冷却记录
    try {
        if (typeof ctx.effect === "function") {
            ctx.effect(() => () => {
                if (saveTimer) {
                    clearTimeout(saveTimer);
                    saveTimer = null;
                }
                if (savePending)
                    saveStateNow();
            });
        }
    }
    catch (e) {
        logger.warn(`[virtual-router] 注册 dispose flush 失败：${e?.message ?? e}`);
    }
    loadState();
    /** 扫描宿主已注册的其它 provider 的可选模型，生成 provider/model 列表 */
    async function scanLocalModels() {
        const out = [];
        try {
            const providers = llm.listProviders?.() ?? [];
            for (const p of providers) {
                const providerId = typeof p === "string" ? p : p?.id;
                if (!providerId || providerId === PROVIDER_ID)
                    continue;
                try {
                    const models = await llm.listModels(providerId);
                    for (const m of models ?? []) {
                        const mid = m?.id;
                        if (mid) {
                            const full = `${providerId}/${mid}`;
                            if (!out.includes(full))
                                out.push(full);
                            // listModels 不保证带容量，能力以 resolveModelInfo 为准（见 refreshUpstreamCaps）
                        }
                    }
                }
                catch (_) {
                    /* 单个 provider 失败不影响其它 */
                }
            }
        }
        catch (_) {
            /* llm 不可用 */
        }
        return out;
    }
    /** 刷新上游能力缓存（contextWindow 与档位集合）；单个失败则保留旧值。 */
    async function refreshUpstreamCaps(ids) {
        if (typeof llm.resolveModelInfo !== "function")
            return [];
        const probed = [];
        for (const full of ids) {
            const { provider, model } = splitModelId(full);
            if (!provider || provider === PROVIDER_ID)
                continue;
            try {
                const info = await llm.resolveModelInfo(provider, model);
                const w = info?.context?.contextWindow;
                if (Number.isFinite(w) && w > 0)
                    state.contextWindow.set(full, w);
                const efforts = info?.reasoning?.efforts;
                if (Array.isArray(efforts)) {
                    const ids = efforts
                        .map((e) => (typeof e === "string" ? e : e?.id))
                        .filter((s) => typeof s === "string");
                    state.reasoningEfforts.set(full, new Set(ids));
                }
                else {
                    // 显式 undefined 表示「不支持推理档位」
                    state.reasoningEfforts.set(full, null);
                }
                probed.push(full);
            }
            catch (_) {
                /* 单个模型失败忽略，保持「能力未知」 */
            }
        }
        return probed;
    }
    /** 确保候选模型能力已探测（带缓存与失败退避）；冷启动首请求依赖它拿到档位词汇。 */
    async function ensureCaps(ids, signal) {
        const now = Date.now();
        const missing = ids.filter((id) => {
            const at = capsFailedAt.get(id);
            // 成功的不重复探测；失败的按退避期重试，避免每次请求都撞不可用的 provider
            return (!state.reasoningEfforts.has(id) &&
                !(at !== undefined && now - at < CAPS_RETRY_MS));
        });
        if (missing.length === 0)
            return;
        const probed = await refreshUpstreamCaps(missing);
        if (signal?.aborted)
            return;
        for (const id of missing) {
            if (probed.includes(id))
                capsFailedAt.delete(id);
            else
                capsFailedAt.set(id, Date.now());
        }
    }
    function emptyUsageBucket() {
        return { attempts: 0, ok: 0, fail: 0, inputTokens: 0, outputTokens: 0 };
    }
    /** 把持久化数据规整成标准结构（缺字段补 0，脏值归零） */
    function reviveUsage(u) {
        const num = (v) => (Number.isFinite(v) ? v : 0);
        const totals = emptyUsageBucket();
        if (u.totals && typeof u.totals === "object") {
            for (const k of USAGE_FIELDS)
                totals[k] = num(u.totals[k]);
        }
        const daily = {};
        if (u.daily && typeof u.daily === "object") {
            for (const [day, b] of Object.entries(u.daily)) {
                if (!b || typeof b !== "object")
                    continue;
                const bb = emptyUsageBucket();
                for (const k of USAGE_FIELDS)
                    bb[k] = num(b[k]);
                daily[day] = bb;
            }
        }
        return { totals, daily, lastAt: num(u.lastAt) };
    }
    /** 取（或创建）某模型的用量记录 */
    function usageOf(fullId) {
        let u = state.usage.get(fullId);
        if (!u) {
            u = { totals: emptyUsageBucket(), daily: {}, lastAt: 0 };
            state.usage.set(fullId, u);
        }
        return u;
    }
    /** 在 totals 与当天 daily 分桶上同时累加 */
    function bumpUsage(u, patch) {
        const day = dayKey(Date.now());
        if (!u.daily[day])
            u.daily[day] = emptyUsageBucket();
        for (const k of USAGE_FIELDS) {
            if (Number.isFinite(patch[k])) {
                u.totals[k] += patch[k];
                u.daily[day][k] += patch[k];
            }
        }
    }
    /** 按失败类型打冷却（bench/throttle 才冷却），返回最终分类。 */
    function markFailureCooling(fullId, code, msg) {
        let kind = classifyFailure(code, msg);
        if (kind !== "no-failover" && triggerCodes.includes(code))
            kind = "bench";
        if (kind !== "bench" && kind !== "throttle")
            return kind;
        state.failures.set(fullId, (state.failures.get(fullId) || 0) + 1);
        let coolUntil = Date.now() +
            (kind === "throttle" ? state.rateLimitCooldownMs : state.cooldownMs);
        const recoveryAt = parseRecoveryAt(msg);
        if (recoveryAt && recoveryAt > Date.now()) {
            coolUntil = recoveryAt;
            logger.warn(`[virtual-router] ${fullId} 检测到预计恢复时间 ${new Date(recoveryAt).toISOString()}，冷却至该时刻`);
        }
        state.cooling.set(fullId, coolUntil);
        state.coolReason.set(fullId, {
            kind,
            code: code || "",
            msg: msg || "",
            at: Date.now(),
            recoveryAt,
        });
        logger.warn(`[virtual-router] ${fullId} 判定为 ${kind}，冷却至 ${new Date(coolUntil).toISOString()}`);
        return kind;
    }
    /** 原始候选表（已排除禁用项与自身 provider）；不做冷却过滤与策略重排。 */
    function candidateModels() {
        const base = state.seqChain.length > 0
            ? state.seqChain
            : [...state.pool, ...state.extraModels];
        const list = [];
        for (const id of base) {
            const { provider } = splitModelId(id);
            if (!provider || provider === PROVIDER_ID)
                continue;
            if (state.disabledModels.includes(id))
                continue;
            if (!list.includes(id))
                list.push(id);
        }
        return list;
    }
    /** 依据当前策略生成候选尝试顺序（已排除禁用项、冷却中模型与自身 provider） */
    function buildOrder() {
        const list = candidateModels();
        const now = Date.now();
        const ready = [];
        for (const id of list) {
            const until = state.cooling.get(id);
            if (until && until > now)
                continue;
            else
                ready.push(id);
        }
        if (ready.length === 0)
            return [];
        let ordered;
        switch (state.strategy) {
            case "availability": {
                const idx = (id) => list.indexOf(id);
                const fails = (id) => state.failures.get(id) || 0;
                ordered = ready
                    .slice()
                    .sort((a, b) => fails(a) - fails(b) || idx(a) - idx(b));
                break;
            }
            case "random": {
                const shuffled = ready.slice();
                for (let i = shuffled.length - 1; i > 0; i--) {
                    const j = Math.floor(Math.random() * (i + 1));
                    const t = shuffled[i];
                    shuffled[i] = shuffled[j];
                    shuffled[j] = t;
                }
                ordered = shuffled;
                break;
            }
            case "round-robin": {
                // 游标只在这里读取；推进由成功分支统一负责，避免两处维护导致轮转不均
                const n = ready.length;
                const start = ((state.rrCursor % n) + n) % n;
                ordered = ready.slice(start).concat(ready.slice(0, start));
                break;
            }
            case "seq":
            default:
                ordered = ready;
        }
        // 粘性：当前模型仍可用时保持不切换，直到它不可用才按策略轮换
        const cur = state.current && state.current.model;
        if (cur && ordered.includes(cur)) {
            return [cur].concat(ordered.filter((id) => id !== cur));
        }
        return ordered;
    }
    /** 虚拟模型元信息；宿主 normalizeModelInfo 校验 provider/id 一致、name 非空。 */
    function virtualModelInfo(provider, model) {
        return {
            provider,
            id: model,
            name: "Virtual Router Auto",
            description: "虚拟降级路由：按策略自动切换到可用模型",
            // 声明纯文本，宿主会把图片块降级成占位文本
            inputModalities: ["text"],
            // 必需字段：token-meter / compaction-basic 依赖它做自动压缩
            context: { contextWindow: conservativeContextWindow() },
            // 统一档位词汇，具体调用时由 mapReasoningEffort 翻译
            reasoning: { efforts: VIRTUAL_REASONING_EFFORTS },
        };
    }
    /** 链路里最保守（最小）的上下文容量；取不到时用 32K 兜底 */
    function conservativeContextWindow() {
        let min = Infinity;
        for (const id of candidateModels()) {
            const w = state.contextWindow.get(id);
            if (Number.isFinite(w) && w > 0 && w < min)
                min = w;
        }
        return min === Infinity ? DEFAULT_CONTEXT_WINDOW : min;
    }
    const fallbackAdapter = {
        providerInfo(provider) {
            return {
                id: provider,
                name: "Virtual Router Auto",
                description: "自动降级路由：按顺序尝试候选模型，额度耗尽自动切换下一个",
            };
        },
        providerRetryPolicy() {
            // 本适配器已实现降级链；叠加宿主默认重试（maxRetries=5）会把一次请求放大成「候选数 × 6 次」
            return { mode: "normal", maxRetries: 0, retryableCodes: ["RATE_LIMIT"] };
        },
        // 宿主要求同步返回元信息；能力探测交给 prepareCall / stream 异步补齐
        async resolveModel(provider, model) {
            // candidateModels 而非 buildOrder：后者过滤冷却池，全冷却时返回空会让元信息降级成 32K
            const candidates = candidateModels();
            if (candidates.some((id) => !state.reasoningEfforts.has(id))) {
                void ensureCaps(candidates);
            }
            return virtualModelInfo(provider, model);
        },
        // 宿主会 await 本方法：在此补齐能力缓存，避免冷启动时 reasoningEffort 被静默丢弃
        async prepareCall(provider, model, signal) {
            await ensureCaps(candidateModels(), signal);
            return {
                model: virtualModelInfo(provider, model),
                stream: (options) => fallbackAdapter.stream(options),
            };
        },
        imageRequestPricing() {
            return undefined;
        },
        async listModels(provider) {
            return [
                {
                    provider,
                    id: "auto",
                    name: "Virtual Router Auto",
                    inputModalities: ["text"],
                },
            ];
        },
        async *stream(opts) {
            const order = buildOrder();
            if (order.length === 0) {
                const allCooling = state.seqChain.length > 0 ||
                    state.pool.length > 0 ||
                    state.extraModels.length > 0;
                throw new Error(allCooling
                    ? "[virtual-router] 所有候选模型都在冷却中，请稍后再试或在面板中一键解冻"
                    : "[virtual-router] 没有可用的候选模型（模型池为空、全部禁用或未配置降级链）");
            }
            // stream() 可能被绕过 prepareCall 的路径直接调用（测试、HMR 竞态），需兜底补齐能力缓存
            if (opts.reasoningEffort !== undefined) {
                await ensureCaps(order);
            }
            let lastErr = null;
            let tried = 0;
            // 每次尝试的结果（供全部失败时汇总）
            const attemptLog = [];
            for (const fullId of order) {
                if (tried >= state.maxTry) {
                    logger.warn(`[virtual-router] 已达最大重试 ${state.maxTry} 次，停止降级`);
                    break;
                }
                tried += 1;
                const { provider, model } = splitModelId(fullId);
                const u = usageOf(fullId);
                bumpUsage(u, { attempts: 1 });
                let contentProduced = false;
                let outcome = "ok";
                // usage 是累计快照（非增量），按差值累加避免重复计数
                let prevIn = 0;
                let prevOut = 0;
                try {
                    logger.info(`[virtual-router] 尝试 ${fullId}（策略 ${state.strategy}）`);
                    // 虚拟档位必须翻译成目标模型词汇再下发
                    const mappedEffort = mapReasoningEffort(opts.reasoningEffort, state.reasoningEfforts.get(fullId));
                    const forwarded = { ...opts, provider, model };
                    if (mappedEffort === undefined)
                        delete forwarded.reasoningEffort;
                    else
                        forwarded.reasoningEffort = mappedEffort;
                    const inner = llm.stream(forwarded);
                    for await (const chunk of inner) {
                        if (!chunk || typeof chunk !== "object") {
                            yield chunk;
                            continue;
                        }
                        if (chunk.type === "usage" && chunk.usage) {
                            const curIn = Number.isFinite(chunk.usage.inputTokens)
                                ? chunk.usage.inputTokens
                                : prevIn;
                            const curOut = Number.isFinite(chunk.usage.outputTokens)
                                ? chunk.usage.outputTokens
                                : prevOut;
                            const dIn = curIn - prevIn;
                            const dOut = curOut - prevOut;
                            if (dIn > 0 || dOut > 0) {
                                bumpUsage(u, {
                                    inputTokens: Math.max(0, dIn),
                                    outputTokens: Math.max(0, dOut),
                                });
                            }
                            prevIn = Math.max(prevIn, curIn);
                            prevOut = Math.max(prevOut, curOut);
                        }
                        // 错误可能以 finish{kind:'error'} 带内返回（如账号被限流）
                        if (chunk.type === "finish") {
                            const reason = chunk.reason || {};
                            if (reason.kind === "error") {
                                // 结构化事实在 reason.failure 上（reason.error 仅作早期写法兜底）
                                const f = reason.failure || reason.error || {};
                                const code = String(f.code || "ERROR");
                                const rawMsg = typeof f.message === "string" ? f.message.trim() : "";
                                if (!contentProduced) {
                                    // 未产出内容 → 转成异常交由失败分类，可切换下一个模型
                                    const desc = describeFailure(fullId, code, rawMsg, f.status);
                                    throw withFailure(new Error(desc), code, desc, f.status, rawMsg);
                                }
                                // 已产出内容：无法中途换模型，原样转发错误，但记录失败并冷却该模型
                                outcome = "fail";
                                bumpUsage(u, { fail: 1 });
                                u.lastAt = Date.now();
                                markFailureCooling(fullId, code, rawMsg);
                                attemptLog.push({
                                    id: fullId,
                                    code: code || "ERROR",
                                    msg: rawMsg,
                                });
                                // 补模型标识便于定位；stripUndefined 防止 undefined 键触发宿主无损 JSON 校验
                                yield stripUndefined({
                                    ...chunk,
                                    reason: {
                                        ...reason,
                                        failure: {
                                            ...f,
                                            code,
                                            message: describeFailure(fullId, code, rawMsg, f.status),
                                        },
                                    },
                                });
                                break;
                            }
                            if (reason.kind === "aborted") {
                                // 调用方取消：不计成功也不计失败
                                outcome = "neutral";
                                yield chunk;
                                break;
                            }
                            // replayState 是上游适配器私有元数据，跨 provider 透传会判定失配
                            const forwardedFinish = { ...chunk };
                            delete forwardedFinish.replayState;
                            yield stripUndefined(forwardedFinish);
                            continue;
                        }
                        // block-start 只是分片边界不算已产出（上游常先发它再报错）；真实文本/思考/工具调用才算
                        if (chunk.type === "text-delta" ||
                            chunk.type === "reasoning-delta") {
                            if (typeof chunk.text === "string" && chunk.text.trim() !== "")
                                contentProduced = true;
                        }
                        else if (chunk.type === "tool-call-delta") {
                            contentProduced = true;
                        }
                        else if (chunk.type === "block-end") {
                            const block = chunk.block;
                            if (block &&
                                (block.type === "tool-call" ||
                                    ((block.type === "text" || block.type === "reasoning") &&
                                        typeof block.text === "string" &&
                                        block.text.trim() !== ""))) {
                                contentProduced = true;
                            }
                        }
                        yield chunk;
                    }
                    if (outcome === "fail") {
                        saveState();
                        return;
                    }
                    if (outcome === "neutral")
                        return;
                    // 成功：清零失败计数、记录当前模型与用量
                    state.failures.delete(fullId);
                    state.coolReason.delete(fullId);
                    state.transientFails.delete(fullId);
                    bumpUsage(u, { ok: 1 });
                    u.lastAt = Date.now();
                    state.current = { model: fullId, at: u.lastAt };
                    if (state.strategy === "round-robin") {
                        // 基于原始候选表推进（buildOrder 返回的是已旋转的数组，索引恒为 0）
                        const list = candidateModels();
                        const idx = list.indexOf(fullId);
                        if (idx >= 0 && list.length > 0) {
                            state.rrCursor = (idx + 1) % list.length;
                        }
                    }
                    saveState();
                    return;
                }
                catch (e) {
                    lastErr = e;
                    const code = String(e?.code ?? "");
                    // 分类用上游原文：e.message 可能已被 describeFailure() 补充过定位文案
                    const msg = classifyTextOf(e);
                    logger.warn(`[virtual-router] ${fullId} 失败 code=${code} msg=${msg}`);
                    attemptLog.push({ id: fullId, code: code || "ERROR", msg });
                    bumpUsage(u, { fail: 1 });
                    u.lastAt = Date.now();
                    // 已产出内容后不能中途换模型：记录/冷却后直接抛出
                    if (contentProduced) {
                        markFailureCooling(fullId, code, msg);
                        saveState();
                        throw e;
                    }
                    let kind = classifyFailure(code, msg);
                    // 配置里的 triggerCodes 作为额外的「拉黑」码
                    if (kind !== "no-failover" && triggerCodes.includes(code))
                        kind = "bench";
                    if (kind === "no-failover") {
                        // 请求本身的问题（上下文超限等）：换模型无意义，直接抛
                        throw e;
                    }
                    // 模型不存在/已下架：换下一个有效；开启 coolDeadModels 时冷却它，避免白占尝试名额
                    if (coolDeadModels() && isDeadModelError(code, msg)) {
                        const coolUntil = Date.now() + state.deadModelCooldownMs;
                        state.cooling.set(fullId, coolUntil);
                        state.coolReason.set(fullId, {
                            kind: "bench",
                            code: code || "MODEL_NOT_FOUND",
                            msg: msg || "模型不存在或已下架",
                            at: Date.now(),
                            recoveryAt: null,
                        });
                        logger.warn(`[virtual-router] ${fullId} 模型不存在（${code}），已加入冷却池 ${Math.round(state.deadModelCooldownMs / 60000)} 分钟`);
                        saveState();
                        continue;
                    }
                    if (kind === "transient") {
                        // 抖动仅换下一个；连续 3 次视为熔断，升级为限流冷却
                        const nowT = Date.now();
                        const windowMs = 5 * 60 * 1000;
                        let recent = (state.transientFails.get(fullId) || []).filter((t) => nowT - t < windowMs);
                        recent.push(nowT);
                        if (recent.length > 3)
                            recent = recent.slice(-3); // 只保留最近 3 次
                        state.transientFails.set(fullId, recent);
                        if (recent.length >= 3) {
                            state.transientFails.delete(fullId);
                            state.failures.set(fullId, (state.failures.get(fullId) || 0) + 1);
                            const coolMs = state.rateLimitCooldownMs;
                            state.cooling.set(fullId, nowT + coolMs);
                            state.coolReason.set(fullId, {
                                kind: "throttle",
                                code: code || "",
                                msg: msg
                                    ? msg + `（${recent.length} 次连续失败熔断）`
                                    : `${recent.length} 次连续失败熔断`,
                                at: nowT,
                            });
                            saveState();
                            logger.warn(`[virtual-router] ${fullId} 连续 ${recent.length} 次抖动，熔断进入冷却 ${Math.round(coolMs / 1000)}s`);
                            continue;
                        }
                        logger.info(`[virtual-router] ${fullId} 判定为抖动，跳过冷却继续下一个`);
                        continue;
                    }
                    // bench / throttle：计入失败次数并冷却（含恢复时间解析）
                    markFailureCooling(fullId, code, msg);
                    saveState();
                    continue;
                }
            }
            // 全部候选都失败时汇总整条链路，只抛最后一个错误会让用户误判故障原因
            if (tried > 1) {
                const summary = attemptLog
                    .map((it) => `${it.id}: ${it.code}${it.msg ? " · " + truncate(it.msg, 60) : ""}`)
                    .join("；");
                const allMsg = `所有候选模型均失败（共尝试 ${tried} 个）—— ${summary}`;
                const last = lastErr && lastErr.failure ? lastErr.failure : { code: "ERROR" };
                throw withFailure(new Error(allMsg), String(last.code || "ERROR"), allMsg, Number.isFinite(last.status) ? last.status : undefined, classifyTextOf(lastErr));
            }
            throw lastErr ?? new Error("[virtual-router] 所有候选模型均不可用");
        },
    };
    llm.registerAdapter([PROVIDER_ID], fallbackAdapter);
    logger.info(`[virtual-router] 适配器已注册，虚拟模型 ${VIRTUAL_MODEL_ID}`);
    // 后台扫描，不阻塞 apply
    scanLocalModels()
        .then(async (list) => {
        state.pool = list;
        logger.info(`[virtual-router] 扫描到本地模型：${list.join(", ") || "无"}`);
        // 能力查询需要额外一次 resolveModelInfo 往返，放在扫描之后异步补齐
        const ids = [...list, ...state.seqChain, ...state.extraModels];
        for (const id of ids)
            capsFailedAt.delete(id);
        await refreshUpstreamCaps(ids);
    })
        .catch((e) => logger.warn(`[virtual-router] 扫描失败：${e?.message ?? e}`));
    const ok = (value) => ({ ok: true, value });
    const fail = (code, message) => ({ ok: false, error: { code, message } });
    /** 用量快照；days 为统计天数或 'all'（默认 30 天）。 */
    function usageSnapshot(opts) {
        const days = opts && opts.days !== undefined ? opts.days : 30;
        let sinceDay = null;
        if (days !== "all") {
            const n = Number.isFinite(Number(days)) && Number(days) > 0
                ? Math.floor(Number(days))
                : 30;
            const d = new Date();
            d.setHours(0, 0, 0, 0);
            d.setDate(d.getDate() - (n - 1));
            sinceDay = dayKey(d.getTime());
        }
        const rows = [];
        let totalIn = 0;
        let totalOut = 0;
        let totalOk = 0;
        let totalFail = 0;
        let totalAttempts = 0;
        for (const [model, u] of state.usage.entries()) {
            let agg = null;
            if (sinceDay === null) {
                agg = u.totals;
            }
            else {
                agg = emptyUsageBucket();
                for (const [day, b] of Object.entries(u.daily || {})) {
                    if (day >= sinceDay) {
                        for (const k of USAGE_FIELDS)
                            agg[k] += b[k] || 0;
                    }
                }
                if (agg.attempts === 0 &&
                    agg.ok === 0 &&
                    agg.fail === 0 &&
                    agg.inputTokens === 0 &&
                    agg.outputTokens === 0) {
                    continue;
                }
            }
            totalIn += agg.inputTokens;
            totalOut += agg.outputTokens;
            totalOk += agg.ok;
            totalFail += agg.fail;
            totalAttempts += agg.attempts;
            rows.push({
                model,
                attempts: agg.attempts,
                ok: agg.ok,
                fail: agg.fail,
                inputTokens: agg.inputTokens,
                outputTokens: agg.outputTokens,
                lastAt: u.lastAt,
            });
        }
        rows.sort((a, b) => b.lastAt - a.lastAt);
        return {
            current: state.current,
            range: { days: sinceDay === null ? "all" : Number(days) },
            totals: {
                inputTokens: totalIn,
                outputTokens: totalOut,
                ok: totalOk,
                fail: totalFail,
                models: rows.length,
                attempts: totalAttempts,
            },
            rows,
        };
    }
    const getSnapshot = () => {
        const cooling = [];
        const now = Date.now();
        for (const [modelId, coolUntil] of state.cooling.entries()) {
            if (coolUntil > now) {
                const reason = state.coolReason.get(modelId);
                cooling.push({
                    modelId,
                    coolUntil,
                    reason: reason
                        ? {
                            kind: reason.kind,
                            code: reason.code,
                            msg: reason.msg,
                            at: reason.at,
                            recoveryAt: reason.recoveryAt || null,
                        }
                        : null,
                });
            }
        }
        cooling.sort((a, b) => a.coolUntil - b.coolUntil);
        return {
            runtimeConfig: {
                strategy: state.strategy,
                seqChain: state.seqChain,
                cooldownMs: state.cooldownMs,
                rateLimitCooldownMs: state.rateLimitCooldownMs,
                maxTry: state.maxTry,
                extraModels: state.extraModels,
                disabledModels: state.disabledModels,
                coolDeadModels: coolDeadModels(),
            },
            pool: state.pool,
            cooling,
        };
    };
    const dispatch = async (endpoint, payload) => {
        switch (endpoint) {
            case "getState":
                return ok(getSnapshot());
            case "getUsage":
                return ok(usageSnapshot({ days: payload?.days }));
            case "rescan": {
                state.pool = await scanLocalModels();
                const ids = [...state.pool, ...state.seqChain, ...state.extraModels];
                for (const id of ids)
                    capsFailedAt.delete(id);
                await refreshUpstreamCaps(ids);
                saveStateNow();
                return ok(getSnapshot());
            }
            case "updateChain": {
                state.seqChain = Array.isArray(payload?.chain)
                    ? payload.chain.filter((s) => typeof s === "string" && s.trim())
                    : [];
                for (const id of state.seqChain)
                    capsFailedAt.delete(id);
                await refreshUpstreamCaps(state.seqChain);
                state.rrCursor = 0;
                saveStateNow();
                return ok(getSnapshot());
            }
            case "setConfig": {
                const clampMs = (v, def, max) => Number.isFinite(v) && v > 0 && v <= max ? Math.floor(v) : def;
                if (payload &&
                    Object.prototype.hasOwnProperty.call(payload, "cooldownMs")) {
                    state.cooldownMs = clampMs(payload.cooldownMs, state.cooldownMs, 7 * 86400000);
                }
                if (payload &&
                    Object.prototype.hasOwnProperty.call(payload, "rateLimitCooldownMs")) {
                    state.rateLimitCooldownMs = clampMs(payload.rateLimitCooldownMs, state.rateLimitCooldownMs, 86400000);
                }
                if (payload &&
                    Object.prototype.hasOwnProperty.call(payload, "maxTry")) {
                    const mt = Number(payload.maxTry);
                    if (Number.isFinite(mt) && mt >= 1 && mt <= 50)
                        state.maxTry = Math.floor(mt);
                }
                if (payload &&
                    Object.prototype.hasOwnProperty.call(payload, "coolDeadModels")) {
                    state.coolDeadModels = payload.coolDeadModels === true;
                }
                if (typeof payload?.strategy === "string" &&
                    ["seq", "availability", "round-robin", "random"].includes(payload.strategy)) {
                    state.strategy = payload.strategy;
                    state.rrCursor = 0;
                }
                saveStateNow();
                return ok(getSnapshot());
            }
            case "addExtraModel": {
                const fullId = typeof payload?.fullId === "string" ? payload.fullId.trim() : "";
                if (fullId &&
                    fullId.includes("/") &&
                    !state.extraModels.includes(fullId)) {
                    state.extraModels.push(fullId);
                    saveStateNow();
                }
                return ok(getSnapshot());
            }
            case "removeExtraModel": {
                const fullId = typeof payload?.fullId === "string" ? payload.fullId.trim() : "";
                const idx = state.extraModels.indexOf(fullId);
                if (idx >= 0) {
                    state.extraModels.splice(idx, 1);
                    // 若被删除的模型正是「当前实际使用的模型」，清空以免 UI 展示已不存在的模型
                    if (state.current && state.current.model === fullId)
                        state.current = null;
                    saveStateNow();
                }
                return ok(getSnapshot());
            }
            case "resetCool":
                state.cooling.clear();
                state.coolReason.clear();
                state.transientFails.clear();
                saveStateNow();
                return ok(getSnapshot());
            case "toggleModel":
                if (typeof payload?.modelId === "string") {
                    const idx = state.disabledModels.indexOf(payload.modelId);
                    if (idx >= 0) {
                        state.disabledModels.splice(idx, 1);
                    }
                    else {
                        state.disabledModels.push(payload.modelId);
                        // 禁用当前正在使用的模型时清空 current，避免 UI 展示已被禁用的模型
                        if (state.current && state.current.model === payload.modelId)
                            state.current = null;
                    }
                }
                saveStateNow();
                return ok(getSnapshot());
            default:
                return fail("unknown-endpoint", `unknown endpoint "${endpoint}"`);
        }
    };
    // 注册 HTTP 路由：<RPC_CHANNEL>/<endpoint>（webServer 为根作用域可见服务）。
    // 安全：仅接受 JSON POST，body 上限 1MB；并做同源校验，阻止外部页面跨站调用。
    // 不用 connection 通道：根作用域插件注入不到 dsh-web-app 子作用域提供的服务。
    const MAX_BODY_BYTES = 1024 * 1024;
    const CHANNEL_PREFIX = new RegExp("^" + RPC_CHANNEL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/?");
    /** 同源校验，防止任意网页跨站修改配置（CSRF）；无 Origin 的非浏览器客户端放行。 */
    function isSameOriginRequest(req) {
        const site = String(req.headers?.["sec-fetch-site"] || "");
        if (site === "cross-site")
            return false;
        const origin = String(req.headers?.origin || "");
        if (origin === "")
            return true;
        try {
            const o = new URL(origin);
            const host = String(req.headers?.host || "");
            if (host !== "" && o.host === host)
                return true;
            const localHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
            return localHosts.has(o.hostname);
        }
        catch {
            return false;
        }
    }
    const webServer = ctx.get?.("webServer");
    if (webServer) {
        try {
            ctx.effect(() => webServer.register({
                kind: "prefix",
                path: RPC_CHANNEL,
                handler: (req, res) => {
                    const pathname = (() => {
                        try {
                            return new URL(req.url, "http://localhost").pathname;
                        }
                        catch (_) {
                            return "";
                        }
                    })();
                    const endpoint = pathname
                        .replace(CHANNEL_PREFIX, "")
                        .replace(/\/+$/, "");
                    const ct = String(req.headers?.["content-type"] || "");
                    if (req.method !== "POST" || !ct.includes("application/json")) {
                        res.writeHead(405, {
                            allow: "POST",
                            "content-type": "application/json; charset=utf-8",
                        });
                        res.end(JSON.stringify({
                            ok: false,
                            error: {
                                code: "method-not-allowed",
                                message: "POST application/json required",
                            },
                        }));
                        return;
                    }
                    if (!isSameOriginRequest(req)) {
                        res.writeHead(403, {
                            "content-type": "application/json; charset=utf-8",
                        });
                        res.end(JSON.stringify({
                            ok: false,
                            error: {
                                code: "forbidden",
                                message: "cross-site request rejected",
                            },
                        }));
                        return;
                    }
                    let body = "";
                    let tooLarge = false;
                    req.on("error", (err) => {
                        logger.warn(`[virtual-router] 请求流异常：${err?.message ?? err}`);
                    });
                    req.on("data", (chunk) => {
                        body += chunk;
                        if (body.length > MAX_BODY_BYTES && !tooLarge) {
                            tooLarge = true;
                            res.writeHead(413, {
                                "content-type": "application/json; charset=utf-8",
                            });
                            res.end(JSON.stringify({
                                ok: false,
                                error: {
                                    code: "payload-too-large",
                                    message: "body exceeds 1MB",
                                },
                            }));
                            req.destroy();
                        }
                    });
                    req.on("end", async () => {
                        if (tooLarge)
                            return;
                        try {
                            const payload = body ? JSON.parse(body) : null;
                            const result = await dispatch(endpoint, payload);
                            res.writeHead(200, {
                                "content-type": "application/json; charset=utf-8",
                                "cache-control": "no-store",
                            });
                            res.end(JSON.stringify(result));
                        }
                        catch (e) {
                            res.writeHead(500, {
                                "content-type": "application/json; charset=utf-8",
                            });
                            res.end(JSON.stringify({
                                ok: false,
                                error: {
                                    code: "handler-failed",
                                    message: String(e?.message ?? e),
                                },
                            }));
                        }
                    });
                },
            }), "dsh-virtual-router: http route");
            logger.info(`[virtual-router] HTTP 路由已注册：${RPC_CHANNEL}/*`);
        }
        catch (e) {
            logger.warn(`[virtual-router] HTTP 路由注册失败：${e?.message ?? e}`);
        }
    }
}
