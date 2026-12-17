// TTS 预备队伍 v2：给默认 TTS 按段朗读加预备队伍，治段间等待。
//
// v1 是在门口拦 fetch、自己猜段落：猜不准缓存就白预合成，
// 而且没躲开默认 TTS 播放器约一秒一次的轮询，真机还是要等。
// v2 改成接在默认 TTS 的合成入口上：
//   1. 包住各供应商类的 generateTts，当前段一开始合成，
//      就从默认 TTS 的实时队列里读后面几段，并行预合成（共 4 路）；
//   2. 把队列里还没处理的原始行提前转成片段，省掉 worker
//      「先转换、下一轮才合成」的那一整轮等待；
//   3. 音频一进播放队列就叫醒 worker，不等一秒轮询；
//   4. 每段只合成一次，轮到时用缓存音频；预合成失败轮到时重试，
//      不停队列；桥回非 audio/* 类型时纠正，防默认 TTS 抛错停住；
//   5. 点停止/切聊天/划消息后，未播的预合成音频按代次丢弃，不串段；
//   6. 预取是全局调度：收集到的待预合成段落排队等路数，任何一路
//      合成完成就补填下一段。v2.0.0 每批只试填一次，第二轮首段
//      收集时路数被上一轮预合成占满就整批放弃，第二段只能等轮到
//      它才开始合成，首段结束就停一截；v2.0.1 修这个。
//   7. 队列一有新消息就提前预合成（不等首段正式合成才启动）：
//      每轮前三段停、第四段才接上，就是管线慢三段填满；
//      提前启动 + 往后排 6 段，首段播放时后面已经备好。
// 不改声线、模型、预设，不加标记。
// v2.1.0：内置挡标签，不再只靠用户正则。按段朗读时 selection /
// UpdateVariable / logic_check 等块会被拆到不同段落，用户正则
// /<selection>[\s\S]*?<\/selection>/ 匹配不到孤立的 </selection>
// 和变量尾巴，v2.0.2 真机因此多念两截标签、多合成约两成。
// 现在：成对块、孤立开/闭标签、跨段未闭合块（队列扫描带状态）
// 一律不合成；缓存键按归一文本+角色名，预合成与正式调用声线
// ID 写法不同也命中，每段只合成一次。
// 没有设置界面，扩展勾上即生效，取消勾选即恢复原样。
// v2.1.1：供应商发现先解析家里实际入口 index-zh2.js 并 import 它
// 实际引用的 *-zh2.js；普通环境仍兼容 index.js/非 zh2。同一供应商
// 的 zh2 与非 zh2 只 import 一份（优先 zh2），防 TDZ/重复类/重复合成。
// v2.1.0 只读 index.js 并 import 非 zh2 名单，家里真机包住 0 个供应商。
// v2.1.2：修 2026-12-16 道渊真机合成 2.20 倍重复。根因是展开整条/
// 剩余文本 job 时没按段拆，压成一整段 blob，与正式逐段调用缓存键
// 对不上；开标签段被正式调用先吃掉后选项行漏念；裸占位符词
// StatusPlaceHolderImpl（21 字）没挡；缓存键带供应商实例 ID，
// 预合成与正式调用实例不同就重复合成。现在：整条 job 按 '\n'
// 逐行展开并带跨行挡标签状态（借鉴 Gemini 版逐行清洗机制）；
// 正式调用跨段记住未闭合块；缓存键只按声线+文本；队列收集串行化
// 防并发展开重复段落，候选一收集到就增量 pump 不等整批。

const CONCURRENCY = 4; // 同时合成路数
const LOOKAHEAD = 6;   // 往后排队预合成的段数（路数仍 4，多的排队等补填）
const MAX_CACHE = 24;
const DEFAULT_VOICE_MARKER = '[Default Voice]';
const DISABLED_VOICE_MARKER = 'disabled';

// ---------- 文本清洗：与默认 TTS processTtsQueue 完全一致 ----------
// 预取文本必须和默认 TTS 真正发给 generateTts 的文本一字不差，缓存才能命中。

export function escapeRegex(string) {
    return String(string).replace(/[/\-\\^$*+?.()|[\]{}]/g, '\\$&');
}

export function regexFromString(input) {
    try {
        const m = String(input).match(/(\/?)(.+)\1([a-z]*)/i);
        if (!m) return undefined;
        if (m[3] && !/^(?!.*?(.).*?\1)[gmixXsuUAJ]+$/.test(m[3])) {
            return new RegExp(input);
        }
        return new RegExp(m[2], m[3]);
    } catch {
        return undefined;
    }
}

// ---------- 内置挡标签 ----------
// 这些块永远不该念：选项、变量更新、审理/思考、状态占位符。
export const SKIP_BLOCK_TAGS = [
    'selection', 'UpdateVariable', 'logic_check', 'Analyze', 'Analysis',
    'think', 'thinking', 'reasoning', 'status', 'options', 'JSONPatch',
    'StatusPlaceHolderImpl',
];
const SKIP_OPEN_RE = new RegExp(`<(${SKIP_BLOCK_TAGS.join('|')})\\b[^>]*>`, 'i');

/**
 * 去掉不该念的标签块，支持跨段状态：state.inside 是上一段打开
 * 还没闭合的块名（按段拆开时开标签、内容、闭标签在不同段）。
 * 返回 { text, inside }，inside 传给下一段继续。
 */
export function stripSkippedBlocks(text, state = {}) {
    let rest = String(text ?? '');
    // 增量校正/变量分析的纯文字尾巴，整段不念。
    rest = rest.replace(/This is an incremental repair turn[\s\S]*$/i, '');
    rest = rest.replace(/(?:^|\n)0\.\s*initialization[\s\S]*$/i, '');
    let inside = state.inside || null;
    let out = '';
    while (rest) {
        if (inside) {
            const closeRe = new RegExp(`</${inside}\\s*>`, 'i');
            const close = rest.match(closeRe);
            if (!close) { rest = ''; break; }
            rest = rest.slice(close.index + close[0].length);
            inside = null;
            continue;
        }
        const open = rest.match(SKIP_OPEN_RE);
        if (!open) { out += rest; break; }
        out += rest.slice(0, open.index);
        rest = rest.slice(open.index + open[0].length);
        if (!/\/\s*>$/.test(open[0])) inside = open[1];
    }
    // 孤立闭标签、占位符、其余标签本身不念（保留标签内正文，如 font 对话）。
    out = out.replace(new RegExp(`</(?:${SKIP_BLOCK_TAGS.join('|')})\\s*>`, 'gi'), '');
    out = out.replace(/<StatusPlaceHolderImpl\s*\/?>/gi, '');
    out = out.replace(/<[^>]+>/g, '');
    // 标签已被上游剥掉后剩下的裸占位符词（真机尾部合成恰好 21 字）不念。
    out = out.replace(/\bStatusPlaceHolderImpl\b/g, '');
    // 整段只剩裸标签名（如上游把 <> 剥掉的 selection）不念。
    if (new RegExp(`^(?:${SKIP_BLOCK_TAGS.join('|')})$`, 'i').test(out.trim())) out = '';
    // 变量块被拆散后剩下的纯 JSONPatch 行不念；已知四选项的纯文字行不念
    // （selection 标签已被上游剥掉时，选项行靠已知标签识别）。
    out = out.split('\n').filter(line =>
        !/^\s*\[?\s*\{\s*"op"\s*:/.test(line)
        && !/^\s*[1-4][.、]\s*(?:合理正常|快速推进|亲密|极致涩涩|也要涩涩)/.test(line)).join('\n');
    // 正文与四选项被压成一行时（blob 正式调用），选项尾巴整截截掉。
    const optionLabels = [...out.matchAll(/[1-4][.、]\s*(?:合理正常|快速推进|亲密\/涩涩|极致涩涩|也要涩涩)/g)];
    if (optionLabels.length >= 3) out = out.slice(0, optionLabels[0].index);
    return { text: out, inside };
}

export function stripTtsTags(text) {
    return stripSkippedBlocks(text).text;
}

export function joinQuotedBlocks(text, separator = ' ... ') {
    if (!text || typeof text !== 'string') return text;
    const pairs = [
        ['„', '“'], ['“', '”'], ['«', '»'], ['»', '«'],
        ['‘', '’'], ['‚', '‘'], ['「', '」'], ['『', '』'],
        ['"', '"'], ['＂', '＂'],
    ];
    const openToClose = Object.fromEntries(pairs);
    const segments = [];
    const stack = [];
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const top = stack[stack.length - 1];
        if (top && ch === top.expectedClose) {
            const finished = stack.pop();
            if (stack.length === 0) segments.push(text.slice(finished.start, i + 1));
            continue;
        }
        if (openToClose[ch]) stack.push({ opener: ch, expectedClose: openToClose[ch], start: i });
    }
    if (!segments.length) return text;
    return segments.join(separator);
}

export function parseMessageSegments(text, multiVoice) {
    if (!multiVoice) return [{ type: 'other', text }];
    const segments = [];
    const segmentRegex = /(\*[^*]*?\*)|(".*?")|(\u201C.*?\u201D)|(\u00AB.*?\u00BB)|(\u300C.*?\u300D)|(\u300E.*?\u300F)|(\uFF02.*?\uFF02)/gim;
    let lastIndex = 0;
    let match;
    while ((match = segmentRegex.exec(text)) !== null) {
        if (match.index > lastIndex) {
            const otherText = text.substring(lastIndex, match.index).trim();
            if (otherText) segments.push({ type: 'other', text: otherText });
        }
        let segmentType = 'other';
        if (match[1]) segmentType = 'action';
        else if (match[2] || match[3] || match[4] || match[5] || match[6] || match[7]) segmentType = 'dialogue';
        const content = match[0].slice(1, -1).trim();
        if (content) segments.push({ type: segmentType, text: content });
        lastIndex = match.index + match[0].length;
    }
    if (lastIndex < text.length) {
        const otherText = text.substring(lastIndex).trim();
        if (otherText) segments.push({ type: 'other', text: otherText });
    }
    if (segments.length === 0 && text.trim()) {
        segments.push({ type: 'other', text: text.trim() });
    }
    return segments;
}

export function prepareFilteredText(raw, settings = {}, deps = {}) {
    const substitute = deps.substituteParams || (value => value);
    let text = stripTtsTags(substitute(String(raw ?? '')));
    if (settings.skip_codeblocks) {
        if (deps.skipIndentedCode) text = text.replace(/^\s{4}.*$/gm, '').trim();
        text = text.replace(/```.*?```/gs, '').trim();
        text = text.replace(/~~~.*?~~~/gs, '').trim();
    }
    if (settings.skip_tags) {
        text = text.replace(/<.*?>[\s\S]*?<\/.*?>/g, '').trim();
    }
    if (!settings.pass_asterisks) {
        text = settings.narrate_dialogues_only
            ? text.replace(/\*[^*]*?(\*|$)/g, '').trim()
            : text.replaceAll('*', '').trim();
    }
    if (settings.apply_regex && settings.regex_pattern) {
        const regex = regexFromString(settings.regex_pattern);
        if (regex) text = text.replace(regex, '').replace(/\s+/g, ' ').trim();
    }
    if (settings.narrate_quoted_only) {
        text = joinQuotedBlocks(text, deps.separator || ' ... ');
    }
    text = text.replace(/!\[.*?]\([^)]*\)/g, '');
    return stripTtsTags(text);
}

export function finalizeTtsText(text, charName, opts = {}) {
    let out = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (charName && !opts.allowName2Display) {
        out = out.replace(new RegExp(`^${escapeRegex(charName)}:`, 'gm'), '');
    }
    return out;
}

export function voiceMapKeyFor(charName, segmentType, multiVoice) {
    if (!multiVoice || charName === DEFAULT_VOICE_MARKER) return charName;
    if (segmentType === 'dialogue') return `${charName} ("Quotes")`;
    if (segmentType === 'action') return `${charName} (*Text inside asterisks*)`;
    return `${charName} (Other text)`;
}

/**
 * 预测一个队列 job 将来会发给 generateTts 的文本（与默认 TTS 同一条流水线）。
 * 已带 segmentText 的 job 原样返回，默认 TTS 不会再清洗它。
 */
export async function expandTtsJob(job, settings = {}, deps = {}) {
    if (job?.segmentText && job?.segmentType) {
        const cleaned = finalizeTtsText(stripTtsTags(job.segmentText), job.name, {
            allowName2Display: Boolean(deps.allowName2Display),
        });
        if (!cleaned.trim()) return [];
        return [{ text: cleaned, name: job.name, segmentType: job.segmentType }];
    }
    const sourceText = settings.narrate_translated_only
        ? (job?.extra?.display_text || job?.mes || '')
        : (job?.mes ?? '');
    // 按段朗读时默认 TTS 按 '\n' 逐行拆段（借鉴 Gemini 版逐行清洗机制）：
    // 整条/剩余文本 job 必须同样逐行展开，带跨行挡标签状态。旧版整条
    // 清洗压成一整段 blob，与正式逐段调用缓存键对不上，真机重复合成
    // 约 2.20 倍、首个段间还要等 blob 合成。
    const rawLines = settings.narrate_by_paragraphs
        ? String(sourceText).split('\n').filter(line => line.length > 0)
        : [String(sourceText)];
    const pieces = [];
    let inside = null;
    for (const rawLine of rawLines) {
        const stripped = stripSkippedBlocks(rawLine, { inside });
        inside = stripped.inside;
        if (!stripped.text.trim()) continue;
        const prepared = prepareFilteredText(stripped.text, settings, deps);
        let processed = prepared;
        if (typeof deps.processText === 'function') {
            processed = await deps.processText(prepared);
        }
        const finalized = finalizeTtsText(processed, job?.name, {
            allowName2Display: Boolean(deps.allowName2Display),
        });
        if (!String(finalized).trim()) continue;
        for (const segment of parseMessageSegments(finalized, Boolean(settings.multi_voice_enabled))) {
            if (segment.text && String(segment.text).trim()) {
                pieces.push({ text: segment.text, name: job?.name, segmentType: segment.type });
            }
        }
    }
    return pieces;
}

// ---------- 实时队列捕获 ----------
// 默认 TTS 的队列是模块私有的，但它暴露了 globalThis.debugTtsPlayback，
// 会把实时队列对象传给 JSON.stringify。截住那次调用就能拿到真队列。

export function isTtsDebugSnapshot(value) {
    return Boolean(
        value
        && typeof value === 'object'
        && Array.isArray(value.ttsJobQueue)
        && Array.isArray(value.audioJobQueue)
        && Object.prototype.hasOwnProperty.call(value, 'currentTtsJob')
        && Object.prototype.hasOwnProperty.call(value, 'voiceMap')
        && value.ttsConfig,
    );
}

export function captureTtsState(env) {
    let captured = null;
    env.setStringify((value, replacer, space) => {
        if (isTtsDebugSnapshot(value)) {
            captured = value;
            return '{}'; // 只为拿队列，不真序列化整个队列（轮询时省开销）
        }
        return env.stringify(value, replacer, space);
    });
    env.setLog(() => {});
    try {
        env.debugFn();
    } catch {
        // 捕获后 JSON.stringify 可能因循环引用抛错，捕获到的队列保留。
    } finally {
        env.setStringify(env.stringify);
        env.setLog(env.log);
    }
    return captured;
}

export function captureBrowserTtsState() {
    const debugFn = globalThis.debugTtsPlayback;
    if (typeof debugFn !== 'function') return null;
    return captureTtsState({
        debugFn,
        stringify: JSON.stringify,
        setStringify(fn) { JSON.stringify = fn; },
        log: console.log,
        setLog(fn) { console.log = fn; },
    });
}

// ---------- 播放叫醒 ----------
// 默认 TTS worker 约一秒轮询一次：音频在轮询间隙进队列，就要干等到下一轮。
// 音频一进队列就叫醒 worker（或 ended 处理器），段间不再空等那一秒。

export function shouldKickPlayback(state) {
    const audio = state?.audio;
    if (!audio) return false;
    if (!state.queueLength) return false;
    if (state.userPaused) return false;
    if (!state.processorReady) return false;
    if (!audio.paused && !audio.ended) return false;
    return true;
}

export function shouldDropAudioJob(job, currentEpoch) {
    const epoch = job?.audioBlob?.__ttsPrefetchEpoch;
    return typeof epoch === 'number' && epoch !== currentEpoch;
}

export function armAudioQueue(queue, getEpoch, onAccepted) {
    if (!queue || queue.__ttsPrefetchArmed || typeof queue.push !== 'function') return;
    const original = queue.push;
    queue.push = function patchedPush(...items) {
        const kept = items.filter(item => !shouldDropAudioJob(item, getEpoch()));
        if (kept.length === 0) return this.length;
        const result = original.apply(this, kept);
        onAccepted?.();
        return result;
    };
    Object.defineProperty(queue, '__ttsPrefetchArmed', { value: true });
}

// ---------- 音频打包/回放 ----------
// 队列读响应体只读一次；预合成和正式调用要共享同一次合成，
// 所以缓存存字节，每次回放给一份新的 Response。

export function responseFromBlob(blob, type, epoch) {
    // 桥若回 octet-stream，默认 TTS 会抛错停队列；纠正成 audio/mpeg。
    const contentType = type && type.startsWith('audio/') ? type : 'audio/mpeg';
    const copy = blob.slice(0, blob.size, contentType);
    const response = new Response(copy, { headers: { 'Content-Type': contentType } });
    const read = response.blob.bind(response);
    response.blob = async () => {
        const out = await read();
        Object.defineProperty(out, '__ttsPrefetchEpoch', { value: epoch, enumerable: false });
        return out;
    };
    return response;
}

export function silentResponse(epoch) {
    // 44 字节 WAV 头 + 0 采样，默认 TTS 拿到 audio/* 正常入队播完。
    const bytes = new Uint8Array(44);
    const view = new DataView(bytes.buffer);
    const writeAscii = (offset, value) => {
        for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i);
    };
    writeAscii(0, 'RIFF'); view.setUint32(4, 36, true); writeAscii(8, 'WAVE');
    writeAscii(12, 'fmt '); view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, 8000, true); view.setUint32(28, 16000, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    writeAscii(36, 'data'); view.setUint32(40, 0, true);
    return responseFromBlob(new Blob([bytes], { type: 'audio/wav' }), 'audio/wav', epoch);
}

async function packScalar(result) {
    if (typeof result === 'string') return { kind: 'string', value: result };
    if (result && typeof result.blob === 'function') {
        const blob = await result.blob();
        const headerType = typeof result.headers?.get === 'function' ? result.headers.get('Content-Type') : '';
        const type = blob.type && blob.type.startsWith('audio/')
            ? blob.type
            : (headerType && headerType.startsWith('audio/') ? headerType : 'audio/mpeg');
        return { kind: 'blob', blob, type };
    }
    return { kind: 'raw', value: result };
}

async function packValue(result) {
    if (result && typeof result[Symbol.asyncIterator] === 'function') {
        const chunks = [];
        for await (const chunk of result) chunks.push(await packScalar(chunk));
        return { kind: 'chunks', chunks };
    }
    return packScalar(result);
}

function replayScalar(packed, epoch) {
    if (packed.kind === 'blob' && packed.blob) return responseFromBlob(packed.blob, packed.type, epoch);
    return packed.value;
}

export function replayPacked(packed, epoch) {
    if (!packed) throw new Error('TTS prefetch cache was empty');
    if (packed.kind === 'chunks') {
        const chunks = packed.chunks || [];
        return (async function* replayChunks() {
            for (const chunk of chunks) yield replayScalar(chunk, epoch);
        })();
    }
    return replayScalar(packed, epoch);
}

// ---------- 预取控制器 ----------

export function createController(options = {}) {
    const concurrency = options.concurrency ?? CONCURRENCY;
    const lookahead = options.lookahead ?? LOOKAHEAD;
    const log = (...args) => options.log?.(...args);
    const cache = new Map(); // key -> {promise, epoch, prefetched, resolved}
    const pending = new Map(); // promise -> epoch
    const voiceCache = new Map();
    let epoch = 1;
    // 待预合成段落（最新一批收集结果）+ 它所属的请求上下文。
    // 路数被占满时先排在这里，任何一路完成就 pump 补填，不整批放弃。
    let desired = [];
    let desiredContext = null;
    let desiredSeq = 0;
    let collectSeq = 0;
    let collectChain = Promise.resolve(); // 队列收集串行化，防并发展开重复段落
    // 正式调用跨段未闭合块：开标签段被正式调用先吃掉后，后面的选项/
    // 变量行到达时队列扫描状态已经丢了，靠这里继续挡。
    let insideBlock = null;
    let insideSuppressCount = 0;

    function keyOf(providerId, item) {
        // 预合成解析出的 voiceId 写法可能和正式调用不同（中文名 vs ID），
        // 按角色名（去掉多声线后缀）+ 归一文本命中，避免同段合成两次。
        // 不带供应商实例 ID：预合成用的实例（getVoice 时抓的）与正式
        // 调用实例可能不是同一个，带上就会同段合成两次（真机 2.20 倍
        // 的一条路）。同声线同文本的音频与实例无关。
        void providerId;
        const voiceKey = String(item.voiceMapKey ?? '')
            .replace(/\s*\((?:"Quotes"|\*Text inside asterisks\*|Other text)\)$/, '')
            .trim();
        const textKey = stripTtsTags(item.text).replace(/\s+/g, ' ').trim();
        return [voiceKey, textKey].join('\u0000');
    }

    function prune() {
        while (cache.size > MAX_CACHE) {
            let removed = false;
            for (const [key, entry] of cache) {
                if (entry.resolved) { cache.delete(key); removed = true; break; }
            }
            if (!removed) break;
        }
    }

    function startSynthesis(providerId, item, callOriginal, epochAtStart, prefetched, onDone) {
        const key = keyOf(providerId, item);
        const existing = cache.get(key);
        if (existing && existing.epoch === epochAtStart) {
            log(prefetched ? '已在预合成' : '命中预合成', item.text);
            // 命中已在合成/已合成的段时也要在它完成时补填待预合成段落，
            // 否则第二轮首段命中缓存、路数又被占满时，后面段落没人启动。
            if (onDone) existing.promise.then(onDone, onDone);
            return existing.promise;
        }
        log(prefetched ? '预合成' : '合成', item.text);
        const entry = { epoch: epochAtStart, prefetched, resolved: false, promise: null };
        const promise = Promise.resolve()
            .then(() => callOriginal(item.text, item.voiceId, item.voiceMapKey))
            .then(packValue);
        entry.promise = promise;
        cache.set(key, entry);
        pending.set(promise, epochAtStart);
        promise.then(
            () => { entry.resolved = true; pending.delete(promise); prune(); onDone?.(); },
            () => {
                pending.delete(promise);
                // 失败不留在缓存里毒害正式调用；轮到时重新合成。
                if (cache.get(key) === entry) cache.delete(key);
                onDone?.();
            },
        );
        promise.catch(() => {});
        prune();
        return promise;
    }

    /**
     * 把队列前面的原始行提前转成片段 job。
     * 默认 TTS worker 一轮只做「原始行 -> 片段」，下一轮才合成，
     * 每段白等一轮；提前转好，轮到时直接合成/播缓存。
     * 清洗后为空的行（选项/变量）直接移出队列，本来也不会出声。
     */
    async function promoteRawJobs(queue, expandJob) {
        if (!Array.isArray(queue) || typeof expandJob !== 'function') return;
        // 全队列扫描（上限 200）：标签块跨段时要带状态一路挡到底，
        // 只扫前面几段，后面的选项/变量尾巴轮到时又会被念。
        const limit = Math.min(queue.length, 200);
        // 开标签已被正式调用吃掉时，从正式调用的未闭合状态接着挡。
        let inside = insideBlock;
        for (let index = 0; index < limit && index < queue.length; index++) {
            const job = queue[index];
            if (!job) continue;
            // 跨段挡标签：上一段打开的块没闭合，这段先按状态过滤。
            const sourceField = job.segmentText && job.segmentType ? 'segmentText' : 'mes';
            if (typeof job[sourceField] === 'string') {
                const stripped = stripSkippedBlocks(job[sourceField], { inside });
                inside = stripped.inside;
                if (!stripped.text.trim()) {
                    queue.splice(index, 1);
                    index--;
                    continue;
                }
                job[sourceField] = stripped.text;
            }
            if (job.segmentText && job.segmentType) {
                job.segmentText = stripTtsTags(job.segmentText).replace(/\s+/g, ' ').trim();
                if (!job.segmentText) { queue.splice(index, 1); index--; }
                continue;
            }
            let pieces = [];
            try {
                pieces = await expandJob(job);
            } catch (error) {
                log('跳过无法预测的 job', error);
                continue;
            }
            const usable = (pieces || []).filter(piece => piece?.text && String(piece.text).trim());
            // await 期间 worker 可能已把这个 job 取走并换成它自己的片段；
            // 按身份重新定位，找不到就跳过，绝不按过期下标 splice 掉
            // 别的 job 或把同一段重复塞回队列。
            const at = queue.indexOf(job);
            if (at === -1) { index--; continue; }
            index = at;
            if (!usable.length) {
                queue.splice(index, 1);
                index--;
                continue;
            }
            if (usable.length === 1) {
                job.segmentType = usable[0].segmentType || 'other';
                job.segmentText = usable[0].text;
                continue;
            }
            const replacements = usable.map(piece => ({
                name: piece.name || job.name,
                segmentType: piece.segmentType || 'other',
                segmentText: piece.text,
                is_user: job.is_user,
                // mes 只留本段文本：留整条原文的话，片段字段一旦丢失
                // 又会被展开成整条 blob 重复合成。
                mes: piece.text,
                extra: job.extra,
                id: job.id ?? null,
                manual: Boolean(job.manual),
            }));
            queue.splice(index, 1, ...replacements);
            index += replacements.length - 1;
        }
    }

    async function resolveItemVoice(item, request) {
        if (item.voiceId != null && item.voiceId !== '') return item;
        const cacheKey = `${item.name ?? ''}\u0000${item.segmentType ?? 'other'}`;
        if (voiceCache.has(cacheKey)) {
            const cached = voiceCache.get(cacheKey);
            return cached ? { ...item, ...cached } : null;
        }
        let resolved = null;
        try {
            resolved = request.resolveVoice ? await request.resolveVoice(item) : null;
        } catch (error) {
            log('声线解析失败，用当前声线兜底', error);
        }
        if (!resolved || resolved.voiceId == null || resolved.voiceId === '') {
            // 解析不到就用当前段的声线兜底（通常是同一个角色），
            // 不要像旧版那样直接放弃预合成。提前预合成时没有当前段，
            // 兜底声线为空就跳过这一段，等正式合成时再处理。
            if (request.voiceId == null || request.voiceId === '') return null;
            resolved = { voiceId: request.voiceId, voiceMapKey: request.voiceMapKey ?? '' };
        }
        voiceCache.set(cacheKey, resolved);
        return { ...item, ...resolved };
    }

    async function collectCandidates(request, epochAtStart, limit = lookahead, onCandidate = null) {
        const queue = request.queue;
        if (!Array.isArray(queue) || !queue.length) return [];
        await promoteRawJobs(queue, request.expandJob);
        if (epoch !== epochAtStart) return [];
        const candidates = [];
        for (const job of queue) {
            if (candidates.length >= limit) break;
            let pieces = [];
            try {
                pieces = await request.expandJob(job);
            } catch {
                continue;
            }
            for (const piece of pieces || []) {
                if (candidates.length >= limit) break;
                if (!piece?.text || !String(piece.text).trim()) continue;
                const item = await resolveItemVoice(
                    { text: piece.text, name: piece.name, segmentType: piece.segmentType },
                    request,
                );
                if (epoch !== epochAtStart) return [];
                if (item) {
                    candidates.push(item);
                    // 一收集到就交给 pump 启动，不等整批收集完——
                    // 整批等待是首个段间空档的一部分。
                    onCandidate?.(item);
                }
            }
        }
        return candidates;
    }

    /**
     * 全局补填：路数有空就从待预合成段落里启动下一段。
     * 收集完成、任何一路合成完成/失败、命中缓存完成时都调用；
     * 路数被上一轮预合成占满时段落先排队等，不整批放弃。
     */
    function pump() {
        if (!desiredContext || desiredContext.epoch !== epoch) return;
        while (desired.length) {
            const activePending = [...pending.values()].filter(e => e === epoch).length;
            if (activePending >= concurrency) return;
            const item = desired.shift();
            const key = keyOf(desiredContext.providerId, item);
            const existing = cache.get(key);
            if (existing && existing.epoch === epoch) continue;
            startSynthesis(
                desiredContext.providerId, item, desiredContext.callOriginal, epoch, true, pump,
            );
        }
    }

    /** 收集队列前面几段进待预合成队列并 pump（合并去重，不冲掉旧的）。
     *  poll 与正式调用会同时触发收集，必须串行化：并发 promote 同一
     *  队列会按过期下标 splice，把同一段重复塞回队列重复合成。 */
    function enqueueCandidates(request, limit = lookahead) {
        const run = collectChain.then(() => enqueueCandidatesInner(request, limit));
        collectChain = run.catch(() => {});
        return run;
    }

    async function enqueueCandidatesInner(request, limit = lookahead) {
        const epochAtStart = epoch;
        const seq = ++collectSeq;
        if (seq < desiredSeq) return [];
        desiredSeq = seq;
        desiredContext = {
            providerId: request.providerId,
            callOriginal: request.callOriginal,
            epoch: epochAtStart,
        };
        const seen = new Set(desired.map(item => keyOf(request.providerId, item)));
        const candidates = await collectCandidates(request, epochAtStart, limit, (item) => {
            if (epoch !== epochAtStart) return;
            const key = keyOf(request.providerId, item);
            const existing = cache.get(key);
            if (existing && existing.epoch === epochAtStart) return;
            if (!seen.has(key)) {
                desired.push(item);
                seen.add(key);
                desired = desired.slice(0, 16);
                pump(); // 增量启动，不等整批
            }
        });
        if (epoch === epochAtStart) pump();
        return candidates;
    }

    /**
     * 队列一有新消息就提前预合成：含首段在内收 lookahead+1 段，
     * 不等首段正式合成才启动管线，治每轮前三段停、第四段才接上。
     */
    async function prefetchFromQueue(request) {
        if (!Array.isArray(request.queue) || !request.queue.length) return [];
        return enqueueCandidates(request, lookahead + 1);
    }

    /**
     * 默认 TTS 每次调用 generateTts 都走这里。
     * 当前段立刻开始合成（或命中预合成），后面几段同时并行预合成。
     */
    function looksLikeBlockContent(text, inside) {
        if (/^\s*\[?\s*\{\s*"op"\s*:/.test(text)) return true;
        if (inside === 'selection' && /^\s*[1-4][.、]/.test(text)) return true;
        if (/^\s*[1-4][.、]\s*(?:合理正常|快速推进|亲密|极致涩涩|也要涩涩)/.test(text)) return true;
        if (['logic_check', 'Analyze', 'Analysis', 'think', 'thinking', 'reasoning'].includes(inside)) return true;
        if (inside === 'UpdateVariable' && /^[\s\[\]{},:"0-9a-zA-Z_\/.-]+$/.test(text)) return true;
        return false;
    }

    async function onGenerate(request) {
        const epochAtStart = epoch;
        const rawText = String(request.text ?? '');
        let cleanedText;
        if (insideBlock) {
            // 上一段打开的块还没闭合：带状态清洗。闭标签在本段时，
            // 闭标签后的正文照常念；没闭合且本段像块内容就整段静音；
            // 不像块内容（闭标签丢了）就放行正文，不误吞。
            const stripped = stripSkippedBlocks(rawText, { inside: insideBlock });
            const plain = stripTtsTags(rawText).replace(/\s+/g, ' ').trim();
            if (stripped.inside && plain && !looksLikeBlockContent(plain, insideBlock)
                && insideSuppressCount < 30) {
                insideBlock = null;
                insideSuppressCount = 0;
                cleanedText = plain;
            } else {
                insideBlock = stripped.inside;
                insideSuppressCount = stripped.inside ? insideSuppressCount + 1 : 0;
                if (insideSuppressCount >= 30) { insideBlock = null; insideSuppressCount = 0; }
                cleanedText = stripped.text.replace(/\s+/g, ' ').trim();
            }
        } else {
            const stripped = stripSkippedBlocks(rawText);
            insideBlock = stripped.inside;
            insideSuppressCount = 0;
            cleanedText = stripped.text.replace(/\s+/g, ' ').trim();
        }
        if (!cleanedText) {
            // 纯标签段（孤立 </selection> 等）：不合成、不扣费，
            // 回一段静音让默认队列正常走完这一段。
            log('跳过纯标签段', request.text);
            // 静音段也触发收集，后面正文段提前预合成，段间不等。
            if (Array.isArray(request.queue) && request.queue.length) {
                enqueueCandidates(request).catch(error => log('预合成流水线失败', error));
            }
            return silentResponse(epochAtStart);
        }
        const current = {
            text: cleanedText,
            voiceId: request.voiceId,
            voiceMapKey: request.voiceMapKey ?? '',
        };
        const currentKey = keyOf(request.providerId, current);
        const existedBefore = cache.has(currentKey) && cache.get(currentKey).epoch === epochAtStart;
        desired = desired.filter(item => keyOf(request.providerId, item) !== currentKey);

        // 预备队伍：收集后面几段进全局待预合成队列，pump 填满路数；
        // 路数被占满时排队等，任何一路完成都会再 pump。
        enqueueCandidates(request).catch(error => log('预合成流水线失败', error));

        let packed;
        try {
            packed = await startSynthesis(
                request.providerId, current, request.callOriginal, epochAtStart, false, pump,
            );
        } catch (error) {
            if (!existedBefore || epoch !== epochAtStart) throw error;
            // 命中的是之前预合成失败的那次，正式轮到时重新合成一次，不停队列。
            log('预合成失败，正式重试', current.text);
            packed = await startSynthesis(
                request.providerId, current, request.callOriginal, epochAtStart, false, pump,
            );
        }
        // 当前段合成/命中完成后再 pump 一次：收集可能刚结束、
        // 或路数刚空出来，确保后面段落已经启动。
        pump();
        return replayPacked(packed, epochAtStart);
    }

    return {
        onGenerate,
        prefetchFromQueue,
        cancel(reason = '') {
            epoch += 1;
            cache.clear();
            voiceCache.clear();
            desired = [];
            desiredContext = null;
            insideBlock = null;
            insideSuppressCount = 0;
            if (reason) log('清队列', reason);
        },
        get epoch() { return epoch; },
        get pendingCount() { return [...pending.values()].filter(e => e === epoch).length; },
        get cacheSize() { return cache.size; },
        get desiredCount() { return desired.length; },
    };
}

// ---------- 供应商发现（zh2 入口优先，去重） ----------

export const KNOWN_PROVIDER_SPECIFIERS = [
    './openai-compatible.js', './openai.js', './minimax.js', './volcengine.js',
    './elevenlabs.js', './edge.js', './novel.js', './azure.js', './kokoro.js',
    './gpt-sovits-v2.js', './gpt-sovits-adapter.js', './cosyvoice.js',
    './chatterbox.js', './electronhub.js', './chutes.js', './pollinations.js',
    './google-native.js', './google-translate.js', './tts-webui.js',
    './alltalk.js', './xtts.js', './vits.js', './gsvi.js', './sbvits2.js',
    './coqui.js', './silerotts.js', './speecht5.js', './grok.js', './mimo.js',
];

/** 从 TTS 入口源码里解析它实际 import 的同目录 .js（from / 裸 import）。 */
export function parseProviderImports(source) {
    const specs = [];
    const seen = new Set();
    const re = /(?:from\s+|import\s+)['"](\.\/[^'"]+\.js)['"]/g;
    for (const match of String(source ?? '').matchAll(re)) {
        if (!seen.has(match[1])) { seen.add(match[1]); specs.push(match[1]); }
    }
    return specs;
}

/**
 * 同一供应商的 zh2 与非 zh2 只留一份，优先 *-zh2.js
 * （家里实际加载的是 zh2 那份类，包非 zh2 的类等于没包，
 * 两份都 import 还会 TDZ/重复类）。保持首次出现顺序。
 */
export function dedupeProviderSpecifiers(specifiers) {
    const byBase = new Map();
    for (const spec of specifiers || []) {
        const base = String(spec).replace(/-zh2(\.js)$/, '$1');
        const existing = byBase.get(base);
        if (!existing || (/-zh2\.js$/.test(spec) && !/-zh2\.js$/.test(existing))) {
            byBase.set(base, spec);
        }
    }
    const out = [];
    const emitted = new Set();
    for (const spec of specifiers || []) {
        const base = String(spec).replace(/-zh2(\.js)$/, '$1');
        if (emitted.has(base)) continue;
        emitted.add(base);
        out.push(byBase.get(base));
    }
    return out;
}

/**
 * 按实际入口决定要 import 的供应商：
 * - zh2 入口：只用它实际引用的 *-zh2.js（解析为空才把已知名单
 *   映射成 -zh2.js 兜底），绝不混入非 zh2。
 * - 普通入口：实际引用 + 已知名单兜底，去重（同名优先 zh2）。
 */
export function providerSpecifiersForEntry(source, { zh2Entry = false } = {}) {
    const parsed = parseProviderImports(source);
    if (zh2Entry) {
        if (parsed.length) return dedupeProviderSpecifiers(parsed);
        return KNOWN_PROVIDER_SPECIFIERS.map(spec => spec.replace(/\.js$/, '-zh2.js'));
    }
    return dedupeProviderSpecifiers([...parsed, ...KNOWN_PROVIDER_SPECIFIERS]);
}

// ---------- 酒馆里初始化（Node 测试时跳过） ----------

const status = {
    wrappedProviders: 0,
    ttsEntry: '',
    workerCaptured: false,
    queueCaptured: false,
    last: '—',
};
let workerTick = null;
let endedHandler = null;
let ttsAudio = null;
let skipIndentedCode = false;

const controller = createController({
    log: (...args) => {
        status.last = String(args[0] ?? '');
        console.info('[TTS预备队伍]', ...args);
    },
});

// 必须在默认 TTS init 之前装好：manifest loading_order=5，早于 TTS 的 10。
// 抓住它的一秒 worker 和 tts_audio 的 ended 处理器，音频进队列时立刻叫醒。
function installEarlyCapture() {
    if (typeof document === 'undefined') return;
    const originalSetInterval = globalThis.setInterval;
    if (typeof originalSetInterval === 'function' && !globalThis.__ttsPrefetchInterval) {
        globalThis.setInterval = function patchedSetInterval(fn, delay, ...args) {
            const id = originalSetInterval.call(this, fn, delay, ...args);
            try {
                const stack = new Error().stack || '';
                if (!workerTick && delay === 1000 && typeof fn === 'function'
                    && (stack.includes('tts/index') || stack.includes('tts\\index')) && !stack.includes('onPeriodic')
                    && !stack.includes('onGenerationStarted')) {
                    workerTick = () => fn(...args);
                    status.workerCaptured = true;
                }
            } catch { /* 抓不到 worker 还有 ended 兜底 */ }
            return id;
        };
        globalThis.__ttsPrefetchInterval = true;
    }
    const proto = globalThis.HTMLMediaElement?.prototype;
    if (proto && !proto.__ttsPrefetchCapture) {
        const originalAdd = proto.addEventListener;
        proto.addEventListener = function patchedAddEventListener(type, listener, options) {
            if (this?.id === 'tts_audio') {
                if (ttsAudio !== this) {
                    ttsAudio = this;
                    // 首段播完立刻叫醒 worker 看队列（延迟重试等默认
                    // ended 处理器把 processorReady 复位），不等一秒轮询。
                    originalAdd.call(this, 'ended', () => schedulePlaybackKick());
                }
                if (type === 'ended' && typeof listener === 'function') endedHandler = listener;
            }
            return originalAdd.call(this, type, listener, options);
        };
        const originalPlay = proto.play;
        if (typeof originalPlay === 'function') {
            proto.play = function patchedPlay(...args) {
                if (this?.id === 'tts_audio') ttsAudio = this;
                return originalPlay.apply(this, args);
            };
        }
        Object.defineProperty(proto, '__ttsPrefetchCapture', { value: true });
    }
}

function schedulePlaybackKick() {
    for (const delay of [0, 60, 250]) {
        setTimeout(runPlaybackKick, delay);
    }
}

function runPlaybackKick() {
    try {
        const captured = captureBrowserTtsState();
        const audio = ttsAudio || document.getElementById('tts_audio');
        if (!shouldKickPlayback({
            audio,
            queueLength: captured?.audioJobQueue?.length || 0,
            processorReady: Boolean(captured?.audioQueueProcessorReady),
            userPaused: Boolean(captured?.audioPaused),
        })) return;
        if (workerTick) workerTick();
        else if (endedHandler) endedHandler.call(audio, new Event('ended'));
    } catch (error) {
        console.info('[TTS预备队伍] 叫醒播放失败', error);
    }
}

function takeSnapshot() {
    try {
        const captured = captureBrowserTtsState();
        if (captured?.audioJobQueue) {
            status.queueCaptured = true;
            armAudioQueue(captured.audioJobQueue, () => controller.epoch, schedulePlaybackKick);
        }
        return captured;
    } catch (error) {
        console.info('[TTS预备队伍] 队列捕获失败', error);
        return null;
    }
}

const providerIds = new WeakMap();
let nextProviderId = 1;
function providerIdOf(provider) {
    if (!providerIds.has(provider)) providerIds.set(provider, nextProviderId++);
    return providerIds.get(provider);
}

async function init() {
    let scriptModule = {};
    let extensionsModule = {};
    let powerUserModule = {};
    try {
        scriptModule = await import(new URL('../../../../script.js', import.meta.url));
    } catch { /* 拿不到就用默认值，预取照常 */ }
    try {
        extensionsModule = await import(new URL('../../../extensions.js', import.meta.url));
    } catch { /* 同上 */ }
    try {
        powerUserModule = await import(new URL('../../../power-user.js', import.meta.url));
    } catch { /* 同上 */ }
    const { eventSource, event_types, substituteParams } = scriptModule;
    const extensionSettings = extensionsModule.extension_settings || {};

    // 等默认 TTS 初始化完再 import 供应商模块，太早会打断它的求值。
    const started = Date.now();
    while (!document.getElementById('tts_audio') && typeof globalThis.debugTtsPlayback !== 'function') {
        if (Date.now() - started > 15000) break;
        await new Promise(resolve => setTimeout(resolve, 50));
    }

    function isSystemProvider(provider) {
        return extensionSettings.tts?.currentProvider === 'System'
            || provider?.constructor?.name === 'SystemTtsProvider';
    }

    function calledFromPreview() {
        const stack = new Error().stack || '';
        return stack.includes('previewTtsVoice') || stack.includes('tts_preview');
    }

    let lastProvider = null; // {provider, original} 提前预合成要用实例
    function rememberProvider(provider, original) {
        if (provider && typeof original === 'function') lastProvider = { provider, original };
    }

    function buildRequest(provider, original, captured, ttsSettings, extra = {}) {
        return {
            providerId: providerIdOf(provider),
            queue: captured?.ttsJobQueue || [],
            callOriginal: (nextText, nextVoiceId, nextVoiceMapKey) => {
                // 同步段防递归：供应商内部若再调 this.generateTts，不绕回包装。
                provider.__ttsPrefetchBypass = true;
                try {
                    const pendingResult = original.call(provider, nextText, nextVoiceId, nextVoiceMapKey);
                    provider.__ttsPrefetchBypass = false;
                    return pendingResult;
                } finally {
                    provider.__ttsPrefetchBypass = false;
                }
            },
            expandJob: job => expandTtsJob(job, ttsSettings, {
                substituteParams,
                skipIndentedCode,
                separator: provider.separator || ' ... ',
                allowName2Display: Boolean(powerUserModule.power_user?.allow_name2_display),
                processText: typeof provider.processText === 'function'
                    ? value => provider.processText(value)
                    : undefined,
            }),
            resolveVoice: async (piece) => {
                if (typeof provider.getVoice !== 'function') return null;
                const voiceMap = captured?.voiceMap || {};
                const multiVoice = Boolean(ttsSettings.multi_voice_enabled);
                const key = voiceMapKeyFor(piece.name || '', piece.segmentType || 'other', multiVoice);
                let entry = voiceMap[key];
                if (entry === DEFAULT_VOICE_MARKER) entry = voiceMap[DEFAULT_VOICE_MARKER];
                if (!entry || entry === DISABLED_VOICE_MARKER) return null;
                const voice = await provider.getVoice(entry);
                if (!voice || voice.voice_id == null || voice.voice_id === '') return null;
                return { voiceId: voice.voice_id, voiceMapKey: key };
            },
            ...extra,
        };
    }

    async function handleGenerate(provider, original, text, voiceId, voiceMapKey) {
        rememberProvider(provider, original);
        if (isSystemProvider(provider) || calledFromPreview()) {
            return original.call(provider, text, voiceId, voiceMapKey);
        }
        const captured = takeSnapshot();
        const ttsSettings = extensionSettings.tts || {};
        // 整条读没有段间可治、不预取队列，但仍走挡标签清洗：
        // selection/UpdateVariable/占位符在整条形态下也不能漏念。
        return controller.onGenerate(buildRequest(provider, original, captured, ttsSettings, {
            text,
            voiceId,
            voiceMapKey,
            queue: ttsSettings.narrate_by_paragraphs ? (captured?.ttsJobQueue || []) : [],
        }));
    }

    // 队列轮询提前预合成：新消息一入队就启动首段起的预合成，
    // 不等 worker 转片段、首段正式合成才开始填管线。
    let pollCollecting = false;
    function pollQueueForPrefetch() {
        if (pollCollecting || !lastProvider) return;
        const ttsSettings = extensionSettings.tts || {};
        if (!ttsSettings.enabled || !ttsSettings.narrate_by_paragraphs) return;
        if (isSystemProvider(lastProvider.provider)) return;
        const captured = takeSnapshot();
        if (!captured?.ttsJobQueue?.length) return;
        pollCollecting = true;
        controller.prefetchFromQueue(
            buildRequest(lastProvider.provider, lastProvider.original, captured, ttsSettings),
        ).catch(error => console.info('[TTS预备队伍] 提前预合成失败', error))
            .finally(() => { pollCollecting = false; });
    }

    function wrapProviderClass(Provider) {
        if (typeof Provider !== 'function' || !Provider.prototype) return;
        const original = Provider.prototype.generateTts;
        if (typeof original !== 'function' || original.__ttsPrefetchWrapped) return;
        async function wrappedGenerateTts(text, voiceId, voiceMapKey) {
            if (this.__ttsPrefetchBypass) {
                return original.call(this, text, voiceId, voiceMapKey);
            }
            return handleGenerate(this, original, text, voiceId, voiceMapKey);
        }
        wrappedGenerateTts.__ttsPrefetchWrapped = true;
        Provider.prototype.generateTts = wrappedGenerateTts;
        // 提前预合成要供应商实例：getVoice/checkReady 在首段合成前就会被调，
        // 抓住实例后队列一有新消息就能启动预合成。
        for (const method of ['getVoice', 'fetchTtsVoiceObjects', 'checkReady']) {
            const originalMethod = Provider.prototype[method];
            if (typeof originalMethod !== 'function' || originalMethod.__ttsPrefetchCapture) continue;
            const wrappedMethod = function (...args) {
                rememberProvider(this, original);
                return originalMethod.apply(this, args);
            };
            wrappedMethod.__ttsPrefetchCapture = true;
            Provider.prototype[method] = wrappedMethod;
        }
        status.wrappedProviders += 1;
    }

    // 供应商模块：优先家里实际入口 index-zh2.js，import 它实际引用的
    // *-zh2.js；没有 zh2 入口才读普通 index.js + 已知名单兜底。
    // 同一供应商 zh2/非 zh2 只 import 一份，防 TDZ/重复类。
    // 任一模块 import 失败不影响其他。
    let indexUrl = new URL('../../tts/index.js', import.meta.url);
    let specifiers = providerSpecifiersForEntry('');
    for (const entryName of ['index-zh2.js', 'index.js']) {
        try {
            const candidate = new URL(`../../tts/${entryName}`, import.meta.url);
            const response = await fetch(candidate);
            if (!response.ok) continue;
            const source = await response.text();
            skipIndentedCode = /replace\(\s*\/\^\\s\{4\}\.\*\$\/gm/.test(source);
            indexUrl = candidate;
            specifiers = providerSpecifiersForEntry(source, { zh2Entry: entryName === 'index-zh2.js' });
            status.ttsEntry = entryName;
            break;
        } catch { /* 这个入口读不到，试下一个 */ }
    }

    for (const spec of specifiers) {
        try {
            const loaded = await import(new URL(spec, indexUrl.href));
            for (const value of Object.values(loaded)) {
                if (typeof value === 'function' && typeof value.prototype?.generateTts === 'function') {
                    wrapProviderClass(value);
                }
            }
        } catch { /* 这个供应商不存在或加载失败，跳过 */ }
    }

    // 停止/切聊天/划消息：丢掉未播的预合成，防串段和白扣费。
    if (eventSource && event_types) {
        for (const name of ['CHAT_CHANGED', 'MESSAGE_SWIPED', 'GROUP_UPDATED']) {
            if (event_types[name]) eventSource.on(event_types[name], () => controller.cancel(name));
        }
    }
    document.addEventListener('click', (event) => {
        const target = event.target;
        if (!(target instanceof Element)) return;
        if (target.closest('.mes_narrate') || target.closest('#ttsExtensionNarrateAll')) {
            // 点单条/全部朗读会 reset 队列重读，先丢旧预合成防串段。
            controller.cancel('narrate-one');
            return;
        }
        if (!target.closest('#ttsExtensionMenuItem')) return;
        const captured = captureBrowserTtsState();
        const busy = Boolean(captured && (
            captured.ttsJobQueue.length > 0
            || captured.audioJobQueue.length > 0
            || captured.currentTtsJob
            || captured.currentAudioJob
        ));
        if (!captured || busy) controller.cancel('stop');
    }, true);
    document.querySelector('#tts_provider')?.addEventListener('change', () => controller.cancel('provider'));
    setInterval(pollQueueForPrefetch, 250);

    globalThis.ttsPrefetchStatus = status;
    console.info(
        `[TTS预备队伍] v2.1.2 已启用（入口 ${status.ttsEntry || 'index.js'}）：包住 ${status.wrappedProviders} 个供应商，`
        + `worker ${status.workerCaptured ? '已抓' : '未抓'}，念当前段时并行预合成后 ${LOOKAHEAD} 段`,
    );
}

installEarlyCapture();
if (typeof document !== 'undefined') {
    init().catch(error => console.error('[TTS预备队伍] 初始化失败', error));
}
