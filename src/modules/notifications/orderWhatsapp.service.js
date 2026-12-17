'use strict';

const mongoose = require('mongoose');
const whatsapp = require('../whatsapp/whatsapp.service');

const sent = new Set();
const pending = new Set();

const clean = v => {
    if (v === null || v === undefined || v === '') return 'غير متاح';
    if (!['string', 'number', 'boolean'].includes(typeof v)) return 'غير متاح';
    return String(v).replace(/[\r\n*_`~]/g, ' ').slice(0, 180);
};

const date = v => v
    ? new Date(v).toLocaleString('ar-EG', {
        timeZone: 'Africa/Cairo'
    })
    : 'غير متاح';

async function notify(order, event) {
    if (!order?._id) return;

    const key = `${order._id}:${event}`;

    if (sent.has(key) || pending.has(key)) return;
    pending.add(key);

    try {
        const o = await mongoose.model('Order')
            .findById(order._id).lean();

        if (!o) return;

        if (event === 'COMPLETED' && o.status !== 'COMPLETED') return;

        const [u, p, tx] = await Promise.all([
            mongoose.model('User').findById(o.userId)
                .select('name email phone role status currency walletBalance creditLimit creditUsed quantityLimit quantityUsed')
                .lean(),

            mongoose.model('Product').findById(o.productId)
                .select('name category').lean(),

            mongoose.model('WalletTransaction').find({
                userId: o.userId,
                reference: o._id,
                status: 'COMPLETED',
                type: { $in: ['DEBIT', 'REFUND'] }
            }).sort({ createdAt: 1 }).lean()
        ]);


        const refunds = tx.filter(t => t.type === 'REFUND');
        const currency = clean(o.currency);
        const currentCurrency = clean(u?.currency);

        const money = (v, c) =>
            `${clean(v)} ${c}`;

        const title = event === 'CREATED'
            ? '🆕 طلب جديد'
            : o.status === 'PARTIAL'
                ? '⚠️ طلب مكتمل جزئيًا'
                : event === 'COMPLETED'
                    ? '✅ طلب مكتمل'
                    : o.status === 'CANCELED'
                        ? '❌ طلب ملغي'
                        : '❌ طلب مرفوض';

        const lines = [
            `*${title} | MS STORE*`,
            '',
            `المستخدم: ${clean(u?.name)} (${clean(u?.email)})`,
            `رقم الطلب: #${clean(o.orderNumber)}`,
            `المنتج: ${clean(p?.name)}`
        ];

        const inputs = o.customerInput?.values || o.customInputs || {};
        const allowed = /^(player_?id|user_?id|uid|target_?id|account_?id|server(_?id)?|zone(_?id)?|game_?id|character_?id|role_?id)$/i;

        if (event === 'CREATED') {
            for (const [k, v] of Object.entries(inputs)) {
                if (allowed.test(k) &&
                    ['string', 'number'].includes(typeof v)) {
                    lines.push(`${clean(k)}: ${clean(v)}`);
                }
            }
        }

        lines.push(`الكمية: ${clean(o.quantity)}`);

        if (event === 'CREATED' || event === 'COMPLETED') {
            lines.push(`المبلغ: ${money(o.chargedAmount, currency)}`);
        }

        if (event !== 'CREATED' && o.status === 'PARTIAL') {
            if (o.remains != null &&
                Number.isFinite(Number(o.remains))) {
                const delivered = Math.max(
                    0, Number(o.quantity) - Number(o.remains)
                );
                lines.push(`المنفذ: ${delivered} من ${o.quantity}`);
            }
        }

        if (event === 'FAILED' || o.status === 'PARTIAL') {
            if (refunds.length) {
                for (const r of refunds) {
                    lines.push(`المسترد: ${money(r.amount, currency)}`);
                }
            } else {
                lines.push('الاسترداد: غير مؤكد');
            }
        }

        lines.push(
            `رصيد المستخدم: ${money(u?.walletBalance, currentCurrency)}`
        );

        if (event === 'COMPLETED' &&
            o.executionType === 'automatic' &&
            o.providerCode) {

            let providerName = clean(o.providerCode);
            let balanceText = 'غير متاح';
            let timer;

            try {
                const { Provider } = require('../providers/provider.model');
                const providerService = require('../admin/admin.providers.service');

                const fetchBalance = async () => {
                    const provider = await Provider.findOne({
                        deletedAt: null,
                        $or: [
                            { slug: o.providerCode },
                            { name: o.providerCode }
                        ]
                    }).select('_id name').lean();

                    if (!provider) return;

                    providerName = clean(provider.name);

                    const result = await providerService.getProviderBalance(
                        provider._id
                    );

                    const raw = result?.balance;
                    const candidates = [
                        raw,
                        raw?.data,
                        raw?.Data,
                        raw?.profile,
                        raw?.result
                    ];

                    for (const item of candidates) {
                        if (item == null) continue;

                        const value = typeof item === 'object'
                            ? item.balance ?? item.Balance
                            : item;

                        if (value == null ||
                            !['number', 'string'].includes(typeof value) ||
                            String(value).trim() === '' ||
                            !Number.isFinite(Number(value))) continue;

                        const c = item?.currency ??
                            item?.Currency ??
                            raw?.currency ??
                            raw?.Currency;

                        balanceText = clean(value);

                        if (typeof c === 'string' &&
                            /^[A-Za-z]{3}$/.test(c)) {
                            balanceText += ` ${c.toUpperCase()}`;
                        }

                        break;
                    }
                };

                await Promise.race([
                    fetchBalance(),
                    new Promise((_, reject) => {
                        timer = setTimeout(
                            () => reject(new Error('Timeout')),
                            5000
                        );
                    })
                ]);
            } catch (_) {
                balanceText = 'غير متاح';
            } finally {
                clearTimeout(timer);
            }

            lines.push(
                `رصيد المورد (${providerName}): ${balanceText}`
            );
        }

        lines.push('', '🌐 ms-stor.com');

        if (event === 'CREATED') {
            const createdLines = [
                'طلب منتج جديد',
                `رقم الطلب: #${clean(o.orderNumber)}`,
                `العميل: ${clean(u?.name)} - ${clean(u?.email)}`,
                `المنتج: ${clean(p?.name)}`,
                `الكمية: ${clean(o.quantity)}`,
                `الإجمالي: ${money(o.chargedAmount, currency)}`,
                `القيمة بالدولار: ${clean(o.usdAmount)}`,
                `نوع التنفيذ: ${clean(o.executionType)}`,
                `الحالة: ${clean(o.status)}`,
                'بيانات الطلب:'
            ];

            const allowedInput = /^(player_?id|user_?id|uid|target_?(id|uid)|account_?id|server(_?id)?|zone(_?id)?|game_?id|character_?id|role_?id)$/i;

            const orderInputs = {
                ...(o.customInputs || {}),
                ...(o.customerInput?.values || {})
            };

            for (const [k, v] of Object.entries(orderInputs)) {
                if (allowedInput.test(k) &&
                    ['string', 'number'].includes(typeof v)) {
                    createdLines.push(`${clean(k)}: ${clean(v)}`);
                }
            }

            if (createdLines.length === 10) {
                createdLines.push('غير متاح');
            }

            lines.splice(0, lines.length, ...createdLines);
        }

        const result = await whatsapp.sendAdminNotification(
            lines.join('\n')
        );

        if (!result?.skipped && (result?.id || (result?.success && result?.messageId))) {
            sent.add(key);

            if (sent.size > 10000) {
                sent.delete(sent.values().next().value);
            }

            console.log(`[MSWhatsApp] SENT ${event} ${o._id}`);
        } else {
            console.warn(`[MSWhatsApp] UNCONFIRMED ${event}`);
        }

    } catch (err) {
        console.error(`[MSWhatsApp] FAILED ${event}: ${err.name}`);
    } finally {
        pending.delete(key);
    }
}

module.exports = { notify, notifyAdminOrder: notify };
