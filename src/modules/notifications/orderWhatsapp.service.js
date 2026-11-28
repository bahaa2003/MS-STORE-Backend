'use strict';

const { Order } = require('../orders/order.model');
const { User } = require('../users/user.model');
const mongoose = require('mongoose');
const { sendAdminNotification } = require('../whatsapp/whatsapp.service');

const v = (x) => {
    if (x === null || x === undefined || x === '') return 'غير متوفر';
    if (!['string', 'number', 'boolean'].includes(typeof x)) return 'غير متوفر';
    return String(x).replace(/[\r\n*`_~]/g, ' ').slice(0, 200);
};

const date = (x) => x
    ? new Date(x).toLocaleString('ar-EG', { timeZone: 'Africa/Cairo' })
    : 'غير متوفر';

const statuses = {
    PENDING: 'قيد الانتظار',
    PROCESSING: 'قيد التنفيذ',
    COMPLETED: 'تم التنفيذ بنجاح',
    FAILED: 'فشل التنفيذ',
    CANCELED: 'تم الإلغاء',
    PARTIAL: 'تنفيذ جزئي',
    MANUAL_REVIEW: 'مراجعة يدوية'
};

const titles = {
    CREATED: '🆕 طلب جديد',
    COMPLETED: '✅ تم تنفيذ الطلب',
    FAILED: '❌ فشل تنفيذ الطلب',
    CANCELED: '🚫 تم إلغاء الطلب',
    PARTIAL: '⚠️ تنفيذ جزئي',
    MANUAL_REVIEW: '⚠️ يحتاج مراجعة'
};

const active = new Set();
const sent = new Set();

async function notifyAdminOrder(order, event) {
    if (!order?._id) return;

    const key = `${order._id}:${event}`;
    if (active.has(key) || sent.has(key)) return;
    active.add(key);

    try {
        const o = await Order.findById(order._id).lean();
        if (!o) return;

        if (event === 'COMPLETED' && o.status !== 'COMPLETED') return;

        if (event === 'FAILED' &&
            !['FAILED', 'CANCELED', 'PARTIAL'].includes(o.status)) return;

        const user = await User.findById(o.userId)
            .select('name email walletBalance currency').lean();

        const product = await mongoose.model('Product')
            .findById(o.productId).select('name nameAr').lean();

        const currency = v(o.currency);
        const values = o.customerInput?.values || o.customInputs || {};

        const safeFields = Object.entries(values)
            .filter(([k, x]) =>
                /^(player_?id|user_?id|target_?id|target_?uid|uid|game_?id|server|region|zone_?id|account_?id)$/i.test(k)
                && ['string', 'number'].includes(typeof x))
            .map(([k, x]) => `${v(k)}: ${v(x)}`);

        const title = event === 'CREATED'
            ? titles.CREATED
            : titles[o.status] || titles[event];

        const message = [
            `*MS STORE | ${title}*`,
            '━━━━━━━━━━━━━━━━',
            '📋 *بيانات العملية*',
            `رقم الطلب: #${v(o.orderNumber)}`,
            `معرف العملية: ${o._id}`,
            `الحالة: ${statuses[o.status] || v(o.status)}`,
            `تاريخ الإنشاء: ${date(o.createdAt)}`,
            `آخر تحديث: ${date(o.updatedAt)}`,
            '',
            '👤 *بيانات العميل*',
            `الاسم: ${v(user?.name)}`,
            `رقم العميل: ${o.userId}`,
            `البريد: ${v(user?.email)}`,
            '',
            '📦 *تفاصيل المنتج*',
            `المنتج: ${v(product?.nameAr || product?.name)}`,
            `الكمية: ${v(o.quantity)}`,
            `التنفيذ: ${o.executionType === 'automatic' ? 'تلقائي' : 'يدوي'}`,
            ...safeFields,
            '',
            '💰 *التفاصيل المالية*',
            `قيمة الطلب: ${v(o.chargedAmount)} ${currency}`,
            `القيمة بالدولار: ${v(o.usdAmount)} USD`,
            `سعر الوحدة الأساسي المسجل: ${v(o.basePriceSnapshot)} USD`,
            `سعر بيع الوحدة: ${v(o.finalPriceCharged)} USD`,
            `المخصوم من المحفظة: ${v(o.walletDeducted)} ${currency}`,
            `الائتمان المستخدم: ${v(o.creditUsedAmount)}`,
            `الرصيد الحالي: ${v(user?.walletBalance)} ${v(user?.currency)}`,
            `هامش الربح المسجل عند الإنشاء: ${v(o.profitUsd)} USD`,
            '',
            '🌐 *بيانات المورد*',
            `المورد: ${v(o.providerCode)}`,
            `رقم طلب المورد: ${v(o.providerOrderId)}`,
            `حالة المورد: ${v(o.providerStatus)}`,
            `عدد المحاولات: ${v(o.retryCount)}`,
        ];

        if (['FAILED', 'CANCELED', 'PARTIAL'].includes(o.status)) {
            message.push(
                '',
                '⚠️ *تفاصيل الفشل والاسترداد*',
                `كود الخطأ: ${v(o.providerErrorCode)}`,
                `الكمية المتبقية: ${v(o.remains)}`,
                `تاريخ الفشل: ${date(o.failedAt)}`,
                `تاريخ الاسترداد المسجل: ${date(o.refundedAt)}`,
                'يرجى مراجعة سجل المحفظة لتأكيد مبلغ الاسترداد.'
            );
        }

        message.push(
            '━━━━━━━━━━━━━━━━',
            '🔗 https://ms-stor.com/admin/orders'
        );

        const result = await sendAdminNotification(
            message.join('\n'),
            { event, orderId: String(o._id) }
        );

        if (result?.success && result?.messageId && !result.skipped) {
            sent.add(key);
            if (sent.size > 10000) sent.delete(sent.values().next().value);
            console.log(`[WhatsApp Order] SENT ${event} #${o.orderNumber}`);
        } else {
            console.warn(`[WhatsApp Order] NOT SENT ${event} #${o.orderNumber}`);
        }
    } catch (err) {
        console.error('[WhatsApp Order] Error:', err.name);
    } finally {
        active.delete(key);
    }
}

module.exports = { notifyAdminOrder };
