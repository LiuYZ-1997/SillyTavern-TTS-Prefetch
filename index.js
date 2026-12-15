// TTS 预备队伍：只做一件事——默认 TTS 按段朗读时，
// 在合成/播放当前段的同时，提前并行合成后面 3 段并缓存。
// 轮到下一段时默认 TTS 拿到的是已合成好的音频，不再等。
// 不改声线、模型、预设，不加标记，不读选项/变量（沿用默认 TTS 现有清洗与正则）。

const LOOKAHEAD = 3;
const MAX_CACHE = 12;
const CACHE_TTL_MS = 10 * 60 * 1000;

// 与默认 TTS processTtsQueue 完全一致的单段清洗，
// 保证预取文本和默认 TTS 真正发出的 input 一字不差，缓存才能命中。
export function cleanParagraph(text, settings = {}, substituteParams = null) {
    let out = String(text ?? '');
    if (typeof substituteParams === 'function') {
        try { out = substituteParams(out); } catch { /* 宏替换失败就用原文 */ }
    }
    if (settings.skip_codeblocks) {
        out = out.replace(/```.*?```/gs, '').trim();
        out = out.replace(/~~~.*?~~~/gs, '').trim();
    }
    if (settings.skip_tags) {
        out = out.replace(/<.*?>[\s\S]*?<\/.*?>/g, '').trim();
    }
    if (!settings.pass_asterisks) {
        out = settings.narrate_dialogues_only
            ? out.replace(/\*[^*]*?(\*|$)/g, '').trim()
            : out.replaceAll('*', '').trim();
    }
    if (settings.apply_regex && settings.regex_pattern) {
        const regex = regexFromString(settings.regex_pattern);
        if (regex) {
            out = out.replace(regex, '').replace(/\s+/g, ' ').trim();
        }
    }
    out = out.replace(/!\[.*?]\([^)]*\)/g, '');
    out = out.replace(/\s+/g, ' ').trim();
    return out;
}

export function regexFromString(pattern) {
    try {
        const match = String(pattern).match(/^\/(.+)\/([a-z]*)$/s);
        if (match) return new RegExp(match[1], match[2]);
        return new RegExp(pattern, 'g');
    } catch {
        return null;
    }
}

// 与默认 TTS processAndQueueTtsMessage 一致：按行分段，空行跳过。
export function buildParagraphList(mes, settings = {}, substituteParams = null) {
    if (!settings.narrate_by_paragraphs) {
        const whole = cleanParagraph(mes, settings, substituteParams);
        return whole ? [whole] : [];
    }
    const list = [];
    for (const line of String(mes ?? '').split('\n')) {
        if (line.length === 0) continue;
        const cleaned = cleanParagraph(line, settings, substituteParams);
        if (cleaned) list.push(cleaned);
    }
    return list;
}

function isTtsSpeechRequest(url, body) {
    if (!body || typeof body.input !== 'string' || !body.input) return false;
    return url.includes('generate-voice') || url.includes('/audio/speech');
}

function cacheKey(url, body) {
    return [url, body.voice ?? '', body.model ?? '', body.input].join('\n');
}

/**
 * 创建预取器。fetchImpl 为原始 fetch；getParagraphs() 返回当前消息清洗后的段落数组。
 * 返回包装后的 fetch，签名与原生一致，非 TTS 请求原样透传。
 */
export function findParagraphIndex(paragraphs, input, cursor = -1) {
    if (!Array.isArray(paragraphs) || !input) return -1;
    const order = [];
    for (let i = cursor + 1; i < paragraphs.length; i++) order.push(i);
    for (let i = 0; i <= Math.min(cursor, paragraphs.length - 1); i++) order.push(i);
    // 精确匹配优先；从游标之后找，重复段落/重播都能定位到正确位置。
    for (const i of order) if (paragraphs[i] === input) return i;
    const cleanedInput = cleanParagraph(input, {});
    for (const i of order) if (cleanParagraph(paragraphs[i], {}) === cleanedInput) return i;
    // 首段常被默认 TTS 额外处理（去角色名前缀等）导致与段落表差几个字，
    // 用包含关系兜底，避免第一段定位失败、整条预取链没启动。
    for (const i of order) {
        const p = paragraphs[i];
        if (p.length >= 4 && cleanedInput.length >= 4 && (p.includes(cleanedInput) || cleanedInput.includes(p))) return i;
    }
    return -1;
}

export function createPrefetcher({ fetchImpl, getParagraphs, lookahead = LOOKAHEAD, log = () => {} }) {
    const cache = new Map(); // key -> {promise, controller, time, prefetched}
    let generation = 0;
    let cursor = -1;
    let paragraphsSignature = null;

    function prune() {
        const now = Date.now();
        for (const [key, entry] of cache) {
            if (now - entry.time > CACHE_TTL_MS) cache.delete(key);
        }
        while (cache.size > MAX_CACHE) {
            cache.delete(cache.keys().next().value);
        }
    }

    function startSynthesis(url, init, body, prefetched) {
        const controller = new AbortController();
        const gen = generation;
        const promise = (async () => {
            // 关键：请求体必须换成这一段的 body。v1.0.0 漏了这一步，
            // 后面 3 段的预合成全在合成当前段，缓存里存的都是当前段音频，
            // 轮到后面几段就把当前段重复读出来。
            const response = await fetchImpl(url, {
                ...init,
                body: JSON.stringify(body),
                signal: controller.signal,
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const buffer = await response.arrayBuffer();
            const rawType = response.headers?.get?.('content-type') || '';
            return {
                buffer,
                // 默认 TTS 要求 blob 类型是 audio/*，桥若回 octet-stream 要纠正，
                // 否则命中缓存的那段会抛错、队列停住。
                contentType: rawType.startsWith('audio/') ? rawType : 'audio/mpeg',
                generation: gen,
            };
        })();
        // 预取失败不许变成未处理拒绝；真正轮到时再走正常请求。
        promise.catch(() => {});
        const entry = { promise, controller, time: Date.now(), prefetched };
        cache.set(cacheKey(url, body), entry);
        prune();
        return entry;
    }

    function prefetchAhead(url, init, body) {
        let paragraphs = [];
        try { paragraphs = getParagraphs() || []; } catch { paragraphs = []; }
        if (paragraphs.length < 2) return;
        const signature = paragraphs.join('\n');
        if (signature !== paragraphsSignature) {
            paragraphsSignature = signature;
            cursor = -1;
        }
        const index = findParagraphIndex(paragraphs, body.input, cursor);
        if (index < 0) return;
        cursor = index;
        for (let i = index + 1; i <= Math.min(index + lookahead, paragraphs.length - 1); i++) {
            const nextBody = { ...body, input: paragraphs[i] };
            const key = cacheKey(url, nextBody);
            if (cache.has(key)) continue;
            log(`预合成第 ${i + 1}/${paragraphs.length} 段`);
            startSynthesis(url, init, nextBody, true);
        }
    }

    async function wrappedFetch(input, init = {}) {
        const url = typeof input === 'string' ? input : (input?.url ?? String(input));
        let body = null;
        if (init?.body && typeof init.body === 'string') {
            try { body = JSON.parse(init.body); } catch { body = null; }
        }
        if (!isTtsSpeechRequest(url, body)) {
            return fetchImpl(input, init);
        }

        const key = cacheKey(url, body);
        const hit = cache.get(key);
        // 先把后面几段的预合成发出去，再处理当前段，两边并行。
        prefetchAhead(url, { ...init, body: JSON.stringify(body) }, body);

        if (hit) {
            try {
                const { buffer, contentType } = await hit.promise;
                log(hit.prefetched ? '命中预合成，秒播' : '命中缓存，秒播');
                return new Response(buffer.slice(0), {
                    status: 200,
                    headers: { 'Content-Type': contentType },
                });
            } catch {
                cache.delete(key); // 预合成失败，落回正常请求
            }
        }

        const response = await fetchImpl(input, init);
        if (response.ok) {
            const rawType = response.headers?.get?.('content-type') || '';
            if (!rawType.startsWith('audio/')) {
                // 桥回 octet-stream 时默认 TTS 会抛错停队列；缓冲后纠正类型再给它。
                const buffer = await response.arrayBuffer();
                cache.set(key, {
                    promise: Promise.resolve({ buffer, contentType: 'audio/mpeg', generation }),
                    controller: null,
                    time: Date.now(),
                    prefetched: false,
                });
                prune();
                return new Response(buffer.slice(0), {
                    status: 200,
                    headers: { 'Content-Type': 'audio/mpeg' },
                });
            }
        }
        if (response.ok && typeof response.clone === 'function') {
            // 存一份给重播/重复段用，不挡当前播放。
            const cloned = response.clone();
            const entry = {
                promise: cloned.arrayBuffer().then(buffer => {
                    const rawType = response.headers?.get?.('content-type') || '';
                    return {
                        buffer,
                        contentType: rawType.startsWith('audio/') ? rawType : 'audio/mpeg',
                        generation,
                    };
                }),
                controller: null,
                time: Date.now(),
                prefetched: false,
            };
            entry.promise.catch(() => {});
            cache.set(key, entry);
            prune();
        }
        return response;
    }

    function clear(reason = '') {
        generation++;
        cursor = -1;
        paragraphsSignature = null;
        for (const entry of cache.values()) {
            if (entry.prefetched && entry.controller) {
                try { entry.controller.abort(); } catch { /* 已结束 */ }
            }
        }
        cache.clear();
        if (reason) log(`清队列：${reason}`);
    }

    return { fetch: wrappedFetch, clear, cacheSize: () => cache.size };
}

// ---------- 酒馆里初始化（Node 测试时跳过） ----------
function init() {
    const context = globalThis.SillyTavern?.getContext?.();
    if (!context) return;
    if (globalThis.__ttsPrefetchInstalled) return;
    globalThis.__ttsPrefetchInstalled = true;

    let currentMessageId = null;

    const prefetcher = createPrefetcher({
        fetchImpl: globalThis.fetch.bind(globalThis),
        log: (msg) => console.info(`[TTS预备队伍] ${msg}`),
        getParagraphs: () => {
            const ctx = globalThis.SillyTavern.getContext();
            const settings = ctx.extensionSettings?.tts ?? {};
            const chat = ctx.chat ?? [];
            const message = currentMessageId != null ? chat[currentMessageId] : chat[chat.length - 1];
            if (!message?.mes) return [];
            return buildParagraphList(message.mes, settings, ctx.substituteParams);
        },
    });

    globalThis.fetch = prefetcher.fetch;
    globalThis.ttsPrefetch = prefetcher;

    const { eventSource, event_types } = context;
    if (eventSource && event_types) {
        if (event_types.TTS_JOB_STARTED) {
            eventSource.on(event_types.TTS_JOB_STARTED, (data) => {
                if (data?.messageId != null && data.messageId !== currentMessageId) {
                    currentMessageId = data.messageId;
                }
            });
        }
        // 切聊天/划消息/新生成时清掉预合成，防白合成扣费。
        for (const name of ['CHAT_CHANGED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'GENERATION_STARTED']) {
            if (event_types[name]) {
                eventSource.on(event_types[name], () => {
                    currentMessageId = null;
                    prefetcher.clear(name);
                });
            }
        }
    }
    console.info('[TTS预备队伍] 已启用：念当前段时预合成后 3 段');
}

if (typeof document !== 'undefined' && typeof globalThis.SillyTavern !== 'undefined') {
    init();
}
