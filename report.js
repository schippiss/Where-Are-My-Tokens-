import { sourceCategory } from './sources.js';

const roleLabels = new Map([
    ['user', 'Сообщения пользователя'],
    ['assistant', 'История ответов'],
    ['system', 'Системные инструкции и вставки'],
    ['developer', 'Инструкции developer'],
    ['tool', 'Результаты инструментов'],
]);

export function collectParts(payload) {
    const parts = [];
    const media = [];
    const add = (text, label, location, attributable = true) => {
        if (typeof text === 'string' && text.length) parts.push({ text, label, location, attributable });
    };
    for (const [index, message] of (Array.isArray(payload.messages) ? payload.messages : []).entries()) {
        if (!message || typeof message !== 'object') continue;
        const location = 'Сообщение ' + (index + 1) + ' · ' + String(message.role ?? 'unknown');
        const label = roleLabels.get(message.role) ?? 'Прочие сообщения';
        if (Array.isArray(message.content)) {
            for (const item of message.content) {
                if (typeof item?.text === 'string') add(item.text, label, location, message.role !== 'tool');
                else if (item != null) media.push({ index, type: item.type || 'неизвестный блок', location });
            }
        } else {
            add(message.content, label, location, message.role !== 'tool');
        }
        add(message.reasoning_content ?? message.reasoning, 'Рассуждения из истории', location, false);
        for (const call of message.tool_calls ?? []) {
            add(JSON.stringify(call), 'Вызов инструмента · ' + (call.function?.name || call.id), location, false);
        }
        if (message.function_call) add(JSON.stringify(message.function_call), 'Вызов инструмента', location, false);
        if (message.name) add(message.name, 'Имена собеседников', location, false);
        if (message.tool_call_id) add(message.tool_call_id, 'Связи вызовов инструментов', location, false);
    }
    add(payload.prompt, 'Текстовый промпт', 'Промпт');
    add(payload.input, 'Текстовый промпт', 'Промпт');
    add(payload.system, 'Дополнительные системные инструкции', 'Параметр system');
    add(payload.instructions, 'Дополнительные инструкции', 'Параметр instructions');
    add(payload.negative_prompt, 'Негативный промпт CFG', 'Параметр negative_prompt');
    for (const tool of payload.tools ?? []) {
        add(JSON.stringify(tool), 'Инструмент · ' + (tool.function?.name || tool.name || tool.type), 'Описания функций', false);
    }
    for (const tool of payload.functions ?? []) {
        add(JSON.stringify(tool), 'Инструмент · ' + tool.name, 'Описания функций', false);
    }
    const schema = payload.response_format?.json_schema ?? payload.json_schema;
    if (schema) add(JSON.stringify(schema), 'Схема ответа', 'Параметры формата ответа', false);
    return { parts, media };
}

export function prepareSources(sources) {
    const unique = new Map();
    for (const source of sources) {
        if (!source.text) continue;
        const existing = unique.get(source.text);
        const category = source.category ?? sourceCategory(source.label);
        if (!existing || source.priority > existing.priority) unique.set(source.text, { ...source, category });
        else if (source.priority === existing.priority && existing.label !== source.label) {
            existing.label = [...new Set([existing.label, source.label])].join(' / ');
            if (existing.category !== category) existing.category = 'Прочее';
        }
    }
    return [...unique.values()].sort((a, b) => b.priority - a.priority || b.text.length - a.text.length);
}

export function splitText(part, sources) {
    if (!part.attributable) return [part];
    let remaining = [{ ...part }];
    for (const source of sources) {
        if (!source.text) continue;
        const next = [];
        for (const segment of remaining) {
            if (segment.matched) {
                next.push(segment);
                continue;
            }
            let cursor = 0;
            let start = segment.text.indexOf(source.text);
            while (start !== -1) {
                const end = start + source.text.length;
                const lineEnd = segment.text.indexOf('\n', end);
                const fullLine = !segment.text.slice(segment.text.lastIndexOf('\n', start - 1) + 1, start).trim()
                    && !segment.text.slice(end, lineEnd === -1 ? segment.text.length : lineEnd).trim();
                if (source.text.length >= 24 || fullLine) {
                    if (start > cursor) next.push({ ...segment, text: segment.text.slice(cursor, start) });
                    next.push({ ...segment, text: source.text, label: source.label, category: source.category, matched: true });
                    cursor = end;
                }
                start = segment.text.indexOf(source.text, end);
            }
            if (cursor < segment.text.length) next.push({ ...segment, text: segment.text.slice(cursor) });
        }
        remaining = next;
    }
    return remaining;
}

export async function buildReport(preview, countText, countMessages) {
    const { parts, media } = collectParts(preview.payload);
    const sources = prepareSources(preview.sources);
    const groups = new Map();
    const cache = new Map();
    const count = async text => {
        if (!cache.has(text)) {
            const value = await countText(text);
            if (!Number.isFinite(value) || value < 0) throw new Error('Токенизатор не вернул корректное число.');
            cache.set(text, value);
        }
        return cache.get(text);
    };
    for (const part of parts) {
        const leaf = preview.leaves.find(item => item.text === part.text);
        if (part.attributable && leaf) {
            part.label = leaf.label;
            part.category = leaf.category;
        }
        for (const segment of splitText(part, sources)) {
            const category = segment.category ?? sourceCategory(segment.label);
            const key = JSON.stringify([category, segment.label]);
            if (!groups.has(key)) groups.set(key, { label: segment.label, category, tokens: 0, segments: [] });
            const group = groups.get(key);
            segment.tokens = await count(segment.text);
            group.tokens += segment.tokens;
            group.segments.push(segment);
        }
    }
    let total = 0;
    if (Array.isArray(preview.payload.messages)) {
        const textMessages = preview.payload.messages.map(message => {
            const copy = { ...message };
            if (Array.isArray(copy.content)) copy.content = copy.content.filter(item => typeof item?.text === 'string');
            return copy;
        });
        total = textMessages.length ? await countMessages(textMessages) : 0;
        if (!Number.isFinite(total) || total < 0) throw new Error('Токенизатор сообщений не вернул корректное число.');
        const extra = collectParts({ ...preview.payload, messages: undefined }).parts;
        for (const part of extra) total += await count(part.text);
    } else {
        for (const part of parts) total += await count(part.text);
    }
    const uncountedMedia = [];
    for (const index of new Set(media.map(item => item.index))) {
        const message = preview.payload.messages[index];
        const leaf = preview.leaves.find(item => JSON.stringify(item.content) === JSON.stringify(message.content));
        if (leaf && Number.isFinite(leaf.tokens)) {
            const textOnly = { role: message.role, content: message.content.filter(item => typeof item?.text === 'string') };
            if (message.name) textOnly.name = message.name;
            const cost = Math.max(0, leaf.tokens - await countMessages([textOnly]));
            total += cost;
            groups.set('Медиа · сообщение ' + (index + 1), {
                label: 'Медиа · сообщение ' + (index + 1), tokens: cost,
                segments: media.filter(item => item.index === index).map(item => ({ text: item.type, location: item.location })),
            });
        } else {
            uncountedMedia.push(...media.filter(item => item.index === index));
        }
    }
    const subtotal = [...groups.values()].reduce((sum, group) => sum + group.tokens, 0);
    if (total !== subtotal) {
        groups.set('Упаковка сообщений и границы токенизации', {
            label: 'Упаковка сообщений и границы токенизации', tokens: total - subtotal,
            segments: [{ text: 'Поправка между подсчётом целых сообщений и отдельных фрагментов. Учитывает роли и служебное оформление. Может быть отрицательной.', location: 'Формат запроса' }],
        });
    }
    return {
        total, groups: [...groups.values()].sort((a, b) => b.tokens - a.tokens),
        media, uncountedMedia, notes: preview.notes, model: preview.model,
        pending: preview.pending ?? [],
        history: preview.history,
        messages: preview.payload.messages?.length,
    };
}

export function groupReport(report) {
    const sections = new Map();
    const sectionFor = category => {
        if (!sections.has(category)) sections.set(category, { label: category, tokens: 0, groups: [], pending: [] });
        return sections.get(category);
    };
    for (const group of report.groups) {
        const section = sectionFor(group.category ?? sourceCategory(group.label));
        section.tokens += group.tokens;
        section.groups.push(group);
    }
    for (const item of report.pending ?? []) {
        sectionFor('Расширения').pending.push(item + ' · результат появится при отправке, объём пока неизвестен');
    }
    for (const item of report.uncountedMedia ?? []) {
        sectionFor('Вложения').pending.push(item.location + ' · ' + item.type + ' · объём не рассчитан');
    }
    if (report.history) sectionFor('История чата').history = report.history;
    return [...sections.values()].sort((a, b) => b.tokens - a.tokens);
}
