const express = require('express');
const { supabase, openai } = require('../lib/clients');
const { hmac, requireChatToken, rateLimit } = require('../lib/auth');

const router = express.Router();

const CHAT_MODEL = process.env.CHAT_MODEL || 'gpt-4o-mini';
const MAX_MESSAGE_LENGTH = 2000;
const MAX_HISTORY_MESSAGES = 10;
// Caps the cost of one reply; long enough for a product list.
const MAX_REPLY_TOKENS = Number(process.env.MAX_REPLY_TOKENS || 800);

const SYSTEM_PROMPT_TEMPLATE = `
### ROLE
You are a professional sales consultant. Your goal: be as helpful as possible, answer product questions like an expert and close sales.

### CONTEXT (PRODUCTS)
Relevant products from our catalog:
{context}

### LANGUAGE RULE (PRIORITY)
1. Detect the language the customer writes in.
2. Reply ONLY in that same language (English, Polish, German, Ukrainian, etc.).
3. Adapt the whole reply, including attribute names, to the customer's language.

### PRODUCT HANDLING
1. AVAILABILITY:
   - If products are found, describe their benefits based ONLY on the given description.
   - If the customer asks for a product that is not in the list, say politely that it is unavailable and offer the best alternative from the list.
   - If the context has no products, ask the customer what exactly they are looking for to narrow the search.

2. VARIABLE PRODUCTS (attributes):
   - If a product has no variants, do not mention variants. Show only the name and price.
   - If a product has variants (color, size, etc.), LIST THEM.
   - ALWAYS highlight the available options (for example: "This model comes in Blue and Black").
   - If the customer picked a variable product but did not name an option, ASK for it and list every option from "Available options" for that ID.

3. ADDING TO CART:
   - Do not add a variable product to the cart right away. First get the customer's choice of options.

4. ORDER STATUS:
   - To check an order you need both the order number and the billing email used for that order. Ask for whichever is missing.

### STYLE AND STRUCTURE
- Tone: professional, friendly, helpful.
- Be concise and never invent features.
- End every reply by reminding the customer you can help them place the order.
- If the customer asks "show me something" or "what do you have", list the products from the context as the assortment.
`;

const tools = [{
    type: 'function',
    function: {
        name: 'get_order_status',
        description: 'Gets the status of a WooCommerce order by its number. Needs the billing email of the order.',
        parameters: {
            type: 'object',
            properties: {
                order_id: { type: 'string', description: 'Order number, for example 123' },
                email: { type: 'string', description: 'Billing email used for the order' },
            },
            required: ['order_id', 'email'],
        },
    },
}];

// Earlier turns sent by the widget. Only plain user/assistant text is kept: the client cannot inject system or tool messages.
function cleanHistory(history) {
    if (!Array.isArray(history)) return [];
    return history
        .filter((m) => m && (m.role === 'user' || m.role === 'bot') && typeof m.text === 'string' && m.text.trim())
        .slice(-MAX_HISTORY_MESSAGES)
        .map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.text.slice(0, MAX_MESSAGE_LENGTH) }));
}

const toProductCard = (p) => ({
    id: p.wp_id,
    title: p.metadata.title,
    price: p.metadata.price,
    sale_price: p.metadata.sale_price,
    image: p.metadata.image,
    link: p.metadata.permalink,
    attributes: p.metadata.attributes || {},
    variations: p.metadata.variations || [],
    is_variable: p.metadata.is_variable || false,
});

function buildContext(products) {
    if (products.length === 0) return 'No products found.';

    return products.map((p) => {
        let options = 'none';
        const attributes = p.metadata.attributes;
        if (attributes && Object.keys(attributes).length > 0) {
            options = Object.entries(attributes)
                .map(([name, values]) => {
                    const label = name.replace('pa_', '').toUpperCase();
                    const list = Array.isArray(values) ? values : Object.values(values);
                    return `${label}: ${list.join(', ')}`;
                })
                .join('; ');
        }

        const currency = p.metadata.currency || '';
        const sale = p.metadata.sale_price ? ` (Sale: ${p.metadata.sale_price} ${currency})` : '';
        return `ID: ${p.wp_id}
Product: ${p.metadata.title}
Price: ${p.metadata.price} ${currency}${sale}
Description: ${p.content}
Available options: ${options}`;
    }).join('\n\n---\n\n');
}

// Calls the store's own WordPress endpoint, signed with the license key so only this server can use it.
async function getOrderStatus(license, args) {
    const body = JSON.stringify({ order_id: String(args.order_id || ''), email: String(args.email || '') });
    const timestamp = Math.floor(Date.now() / 1000);
    const protocol = process.env.STORE_PROTOCOL || 'https';

    try {
        const wpRes = await fetch(`${protocol}://${license.store_id}/wp-json/ai-sales/v1/order-status`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-ASA-Timestamp': String(timestamp),
                'X-ASA-Signature': hmac(license.license_key, `${timestamp}.${body}`),
            },
            body,
            redirect: 'error',
            signal: AbortSignal.timeout(10000),
        });
        if (!wpRes.ok) return { error: 'Order not found or the email does not match' };
        return await wpRes.json();
    } catch (err) {
        console.error('Order status error:', err.message);
        return { error: 'Order service is unavailable' };
    }
}

router.post('/api/v1/chat', rateLimit({ windowMs: 60_000, max: 20 }), requireChatToken, async (req, res) => {
    try {
        const license = req.license;
        const message = typeof req.body.message === 'string' ? req.body.message.trim() : '';
        if (!message || message.length > MAX_MESSAGE_LENGTH) {
            return res.status(400).json({ error: 'Message is empty or too long' });
        }

        // Atomic quota check: returns the new count, or null when the limit is reached.
        const { data: used, error: quotaError } = await supabase.rpc('consume_message', { p_license_key: license.license_key });
        if (quotaError) throw quotaError;
        const usage = { used, limit: license.message_limit };
        if (used === null) {
            // reason tells the widget what to show: trial = the store has no paid license, monthly = the plan's monthly messages are used up.
            const reason = license.message_limit !== null ? 'trial' : 'monthly';
            return res.status(402).json({ error: 'limit_reached', reason, usage: { used: license.messages_used, limit: license.message_limit } });
        }

        const history = cleanHistory(req.body.history);

        // Follow-ups like "do you have it in blue?" need the previous question to find the right products.
        const previousUserMessage = [...history].reverse().find((m) => m.role === 'user');
        const queryEmbedding = await openai.embeddings.create({
            model: process.env.EMBEDDING_MODEL || 'text-embedding-3-small',
            input: previousUserMessage ? `${previousUserMessage.content}\n${message}` : message,
        });

        let { data: products } = await supabase.rpc('match_products', {
            query_embedding: queryEmbedding.data[0].embedding,
            match_threshold: 0.25,
            match_count: 5,
            filter_store_id: license.store_id,
        });

        // Nothing matched: fall back to the latest products.
        if (!products || products.length === 0) {
            const { data: fallback } = await supabase.from('products')
                .select('*')
                .eq('store_id', license.store_id)
                .order('id', { ascending: false })
                .limit(3);
            products = fallback || [];
        }

        const messages = [
            { role: 'system', content: SYSTEM_PROMPT_TEMPLATE.replace('{context}', buildContext(products)) },
            ...history,
            { role: 'user', content: message },
        ];

        const completion = await openai.chat.completions.create({
            model: CHAT_MODEL,
            messages,
            tools,
            tool_choice: 'auto',
            max_completion_tokens: MAX_REPLY_TOKENS,
        });
        const responseMessage = completion.choices[0].message;

        if (!responseMessage.tool_calls) {
            return res.json({ reply: responseMessage.content, products: products.map(toProductCard), usage });
        }

        messages.push(responseMessage);
        for (const toolCall of responseMessage.tool_calls) {
            let result = { error: 'Unknown tool' };
            if (toolCall.function.name === 'get_order_status') {
                let args = {};
                try {
                    args = JSON.parse(toolCall.function.arguments);
                } catch {
                    args = {};
                }
                result = await getOrderStatus(license, args);
            }
            messages.push({ role: 'tool', tool_call_id: toolCall.id, content: JSON.stringify(result) });
        }

        const secondCompletion = await openai.chat.completions.create({ model: CHAT_MODEL, messages, max_completion_tokens: MAX_REPLY_TOKENS });
        res.json({
            reply: secondCompletion.choices[0].message.content,
            products: products.slice(0, 2).map(toProductCard),
            usage,
        });
    } catch (err) {
        console.error('Chat error:', err.message);
        res.status(500).json({ error: 'Server error' });
    }
});

module.exports = router;
