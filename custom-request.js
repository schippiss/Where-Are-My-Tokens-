// Mirrors the custom API's relevant server-side order: post-process messages,
// include YAML fields, apply tool/schema fields, then exclude YAML fields.
export async function processCustomPayload(payload, { parseYaml, processMessages }, notes) {
    if (payload.chat_completion_source !== 'custom') return payload;
    let messages = payload.messages;
    if (payload.custom_prompt_post_processing) {
        messages = await processMessages(payload);
    }
    const result = { messages, model: payload.model };
    const parse = text => {
        try {
            return text ? parseYaml(text) : null;
        } catch {
            notes.push('Некорректный YAML дополнительных параметров пропущен по правилам Tavern.');
            return null;
        }
    };
    const included = parse(payload.custom_include_body);
    for (const object of Array.isArray(included) ? included : [included]) {
        if (object && typeof object === 'object' && !Array.isArray(object)) Object.assign(result, object);
    }
    if (payload.tools?.length) result.tools = payload.tools;
    if (payload.json_schema) {
        result.response_format = {
            type: 'json_schema',
            json_schema: {
                name: payload.json_schema.name,
                strict: payload.json_schema.strict ?? true,
                schema: payload.json_schema.value,
            },
        };
    }
    const excluded = parse(payload.custom_exclude_body);
    let keys = [];
    if (Array.isArray(excluded)) keys = excluded;
    else if (excluded && typeof excluded === 'object') keys = Object.keys(excluded);
    else if (typeof excluded === 'string') keys = [excluded];
    for (const key of keys) delete result[key];
    return result;
}
