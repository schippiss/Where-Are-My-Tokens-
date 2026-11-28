function messageText(message) {
    if (typeof message.content === 'string') return message.content.replace(/\r/g, '');
    return (Array.isArray(message.content) ? message.content : [])
        .filter(part => typeof part?.text === 'string').map(part => part.text).join('\n').replace(/\r/g, '');
}

export function historyStats(messages, payload, { canUseTools = false, isIgnored = () => false, type = 'normal', draftMessage } = {}) {
    const counts = { total: messages.length, hidden: 0, visible: 0, hiddenTools: 0, included: 0, unresolved: 0, omittedByMode: 0 };
    const outgoing = Array.isArray(payload.messages) ? payload.messages : [];
    const text = outgoing.length ? outgoing.map(messageText) : [String(payload.prompt ?? payload.input ?? '')];
    const toolIds = new Set(outgoing.flatMap(message => [
        message.tool_call_id, ...(message.tool_calls ?? []).map(call => call.id),
    ]).filter(Boolean));

    // Consume each occurrence once, from the newest end of the request.
    // Reserve the unsent draft first, so it cannot match an identical old turn.
    const consume = message => {
        const needle = String(message.mes ?? '').replace(/\r/g, '').trim();
        if (!needle) return false;
        for (let index = text.length - 1; index >= 0; index--) {
            let searchFrom = text[index].length;
            while (searchFrom >= 0) {
                const position = text[index].lastIndexOf(needle, searchFrom);
                if (position === -1) break;
                const end = position + needle.length;
                const prefix = text[index].slice(0, position);
                const suffix = text[index].slice(end);
                const whole = !prefix.trim() && !suffix.trim();
                const boundary = (!prefix || /[\s:]$/.test(prefix)) && (!suffix || /^\s/.test(suffix));
                if (whole || (boundary && (needle.length >= 24 || prefix.endsWith('\n') || prefix.endsWith(': ') || !prefix))) {
                    text[index] = prefix + '\u0000'.repeat(needle.length) + suffix;
                    return true;
                }
                searchFrom = position - 1;
            }
        }
        return false;
    };
    if (draftMessage) consume(draftMessage);
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        const ignored = isIgnored(message);
        const hiddenTool = !ignored && message.is_system && canUseTools && Array.isArray(message.extra?.tool_invocations);
        if (ignored || (message.is_system && !hiddenTool)) {
            counts.hidden++;
            continue;
        }
        if (hiddenTool) counts.hiddenTools++;
        else counts.visible++;
        if (type === 'regenerate' && index === messages.length - 1 && !message.is_user) {
            counts.omittedByMode++;
            continue;
        }
        const hasToolResult = hiddenTool && message.extra.tool_invocations.some(invocation => toolIds.has(invocation.id));
        if (hasToolResult || consume(message)) counts.included++;
        else counts.unresolved++;
    }
    return counts;
}
