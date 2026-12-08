const express = require('express');
const { supabase, openai } = require('../lib/clients');
const { requireSignedStore } = require('../lib/auth');

const router = express.Router();

router.post('/api/v1/sync-product', requireSignedStore, async (req, res) => {
    try {
        // The store always comes from the verified signature, never from the body.
        const store_id = req.license.store_id;
        const { product_id, title, description, price, sale_price, currency, image, permalink, is_variable, attributes, variations } = req.body;

        if (!product_id || !title) {
            return res.status(400).json({ error: 'product_id and title are required' });
        }

        const embeddingResponse = await openai.embeddings.create({
            model: process.env.EMBEDDING_MODEL || 'text-embedding-3-small',
            input: `${title}. ${description || ''}`,
        });

        const { error } = await supabase.from('products').upsert({
            store_id,
            wp_id: product_id,
            content: `${title} - ${description || ''}`,
            metadata: {
                title,
                price,
                sale_price: sale_price || null,
                currency: currency || null,
                image: image || null,
                permalink,
                is_variable: is_variable || false,
                attributes: attributes || {},
                variations: variations || [],
            },
            embedding: embeddingResponse.data[0].embedding,
        }, { onConflict: 'store_id,wp_id' });

        if (error) throw error;
        res.json({ success: true });
    } catch (err) {
        console.error('Sync error:', err.message);
        res.status(500).json({ error: 'Sync failed' });
    }
});

// Called when a product is deleted, unpublished, hidden or out of stock.
router.post('/api/v1/delete-product', requireSignedStore, async (req, res) => {
    try {
        const productId = Number(req.body.product_id);
        if (!productId) return res.status(400).json({ error: 'product_id is required' });

        const { error } = await supabase.from('products')
            .delete()
            .eq('store_id', req.license.store_id)
            .eq('wp_id', productId);

        if (error) throw error;
        res.json({ success: true });
    } catch (err) {
        console.error('Delete error:', err.message);
        res.status(500).json({ error: 'Delete failed' });
    }
});

module.exports = router;
