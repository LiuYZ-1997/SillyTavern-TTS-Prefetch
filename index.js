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
// 不改声线、模型、预设，不加标记；选项/变量沿用默认 TTS 现有正则清洗。
// 没有设置界面，扩展勾上即生效，取消勾选即恢复原样。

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
    let text = substitute(String(raw ?? ''));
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
    return text;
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
        return [{ text: job.segmentText, name: job.name, segmentType: job.segmentType }];
    }
    const sourceText = settings.narrate_translated_only
        ? (job?.extra?.display_text || job?.mes || '')
        : (job?.mes ?? '');
    const prepared = prepareFilteredText(sourceText, settings, deps);
    let processed = prepared;
    if (typeof deps.processText === 'function') {
        processed = await deps.processText(prepared);
    }
    const finalized = finalizeTtsText(processed, job?.name, {
        allowName2Display: Boolean(deps.allowName2Display),
    });
    if (!String(finalized).trim()) return [];
    return parseMessageSegments(finalized, Boolean(settings.multi_voice_enabled))
        .filter(segment => segment.text && String(segment.text).trim())
        .map(segment => ({ text: segment.text, name: job?.name, segmentType: segment.type }));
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

    function keyOf(providerId, item) {
        return [providerId, item.voiceId ?? '', item.voiceMapKey ?? '', item.text].join('\u0000');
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
        const limit = Math.min(queue.length, lookahead + 6);
        for (let index = 0; index < limit && index < queue.length; index++) {
            const job = queue[index];
            if (!job || (job.segmentText && job.segmentType)) continue;
            let pieces = [];
            try {
                pieces = await expandJob(job);
            } catch (error) {
                log('跳过无法预测的 job', error);
                continue;
            }
            const usable = (pieces || []).filter(piece => piece?.text && String(piece.text).trim());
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
                mes: job.mes,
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

    async function collectCandidates(request, epochAtStart, limit = lookahead) {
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
                if (item) candidates.push(item);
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

    /** 收集队列前面几段进待预合成队列并 pump（合并去重，不冲掉旧的）。 */
    async function enqueueCandidates(request, limit = lookahead) {
        const epochAtStart = epoch;
        const seq = ++collectSeq;
        const candidates = await collectCandidates(request, epochAtStart, limit);
        if (epoch !== epochAtStart || seq < desiredSeq) return candidates;
        desiredSeq = seq;
        const seen = new Set(desired.map(item => keyOf(request.providerId, item)));
        for (const item of candidates) {
            const key = keyOf(request.providerId, item);
            const existing = cache.get(key);
            if (existing && existing.epoch === epochAtStart) continue;
            if (!seen.has(key)) { desired.push(item); seen.add(key); }
        }
        desired = desired.slice(0, 16);
        desiredContext = {
            providerId: request.providerId,
            callOriginal: request.callOriginal,
            epoch: epochAtStart,
        };
        pump();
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
    async function onGenerate(request) {
        const epochAtStart = epoch;
        const current = {
            text: request.text,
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
            if (reason) log('清队列', reason);
        },
        get epoch() { return epoch; },
        get pendingCount() { return [...pending.values()].filter(e => e === epoch).length; },
        get cacheSize() { return cache.size; },
        get desiredCount() { return desired.length; },
    };
}

// ---------- 酒馆里初始化（Node 测试时跳过） ----------

const status = {
    wrappedProviders: 0,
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
        if (!ttsSettings.narrate_by_paragraphs) {
            // 整条读只有一次合成，没有段间可治，原样放行。
            return original.call(provider, text, voiceId, voiceMapKey);
        }
        return controller.onGenerate(buildRequest(provider, original, captured, ttsSettings, {
            text,
            voiceId,
            voiceMapKey,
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

    // 供应商模块：先读默认 TTS 源码发现它实际 import 的（TauriTavern 可能多加），
    // 再用已知名单兜底。任一模块 import 失败不影响其他。
    const indexUrl = new URL('../../tts/index.js', import.meta.url);
    const specifiers = new Set([
        './openai-compatible.js', './openai.js', './minimax.js', './volcengine.js',
        './elevenlabs.js', './edge.js', './novel.js', './azure.js', './kokoro.js',
        './gpt-sovits-v2.js', './gpt-sovits-adapter.js', './cosyvoice.js',
        './chatterbox.js', './electronhub.js', './chutes.js', './pollinations.js',
        './google-native.js', './google-translate.js', './tts-webui.js',
        './alltalk.js', './xtts.js', './vits.js', './gsvi.js', './sbvits2.js',
        './coqui.js', './silerotts.js', './speecht5.js', './grok.js', './mimo.js',
    ]);
    try {
        const response = await fetch(indexUrl);
        if (response.ok) {
            const source = await response.text();
            skipIndentedCode = /replace\(\s*\/\^\\s\{4\}\.\*\$\/gm/.test(source);
            for (const match of source.matchAll(/from\s+['"](\.\/[^'"]+\.js)['"]/g)) {
                specifiers.add(match[1]);
            }
        }
    } catch { /* 源码读不到就用已知名单 */ }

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
        `[TTS预备队伍] v2 已启用：包住 ${status.wrappedProviders} 个供应商，`
        + `worker ${status.workerCaptured ? '已抓' : '未抓'}，念当前段时并行预合成后 ${LOOKAHEAD} 段`,
    );
}

installEarlyCapture();
if (typeof document !== 'undefined') {
    init().catch(error => console.error('[TTS预备队伍] 初始化失败', error));
}
