'use strict';

// Append-only evidence, not an endpoint and not a currency conversion engine.
// Database privileges must independently forbid update/delete for the runtime
// identity; Mongoose middleware cannot protect native-driver/admin access.
const mongoose = require('mongoose');
const Decimal = require('decimal.js');
const { BusinessRuleError, ConflictError } = require('../errors/AppError');
const decimalString = value => typeof value === 'string' && value.length <= 80 && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && new Decimal(value).isFinite();
const amountFields = ['walletBalance', 'creditLimit', 'creditUsed'];
const monetarySchema = new mongoose.Schema(Object.fromEntries(amountFields.map(field => [field, { type: String, required: true, validate: decimalString, immutable: true }])), { _id: false, strict: 'throw' });
const schema = new mongoose.Schema({
  accountId: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
  actorId: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
  operationId: { type: String, required: true, immutable: true, minlength: 1, maxlength: 128, match: /^[A-Za-z0-9._:-]+$/ },
  sequence: { type: Number, required: true, immutable: true, min: 1, validate: Number.isSafeInteger },
  fromCurrency: { type: String, required: true, immutable: true, match: /^[A-Z]{3}$/ },
  toCurrency: { type: String, required: true, immutable: true, match: /^[A-Z]{3}$/ },
  fromRate: { type: String, required: true, immutable: true, validate: value => decimalString(value) && new Decimal(value).gt(0) },
  toRate: { type: String, required: true, immutable: true, validate: value => decimalString(value) && new Decimal(value).gt(0) },
  before: { type: monetarySchema, required: true, immutable: true },
  after: { type: monetarySchema, required: true, immutable: true },
  recordedAt: { type: Date, required: true, immutable: true },
}, { versionKey: false, strict: 'throw' });
schema.index({ accountId: 1, sequence: 1 }, { unique: true, name: 'conversion_account_sequence_unique' });
schema.index({ accountId: 1, operationId: 1 }, { unique: true, name: 'conversion_account_operation_unique' });
schema.pre('validate', function validateEvidence(next) {
  if (this.fromCurrency === this.toCurrency || !Number.isFinite(this.recordedAt?.getTime())) return next(new BusinessRuleError('Conversion evidence is incomplete.', 'CONVERSION_EVIDENCE_INVALID'));
  next();
});
schema.pre('save', function appendOnly(next) { if (!this.isNew) return next(new Error('Currency conversion journal is append-only.')); next(); });
for (const operation of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace', 'deleteOne', 'deleteMany', 'findOneAndDelete', 'findOneAndRemove']) {
  schema.pre(operation, function rejectMutation(next) { next(new Error('Currency conversion journal is append-only.')); });
}
schema.pre('bulkWrite', function rejectBulk(next) { next(new Error('Currency conversion journal bulk writes are prohibited.')); });
const Journal = mongoose.models.CurrencyConversionJournal || mongoose.model('CurrencyConversionJournal', schema);
const invalid = () => new BusinessRuleError('Conversion history evidence is incomplete or inconsistent.', 'CONVERSION_EVIDENCE_INVALID');
const validId = value => mongoose.isValidObjectId(value);

// The caller owns the transaction and is responsible for reading/writing the
// corresponding account in that same transaction. No mutation is performed here.
const append = async (evidence, { session } = {}) => {
  if (!session?.inTransaction() || !evidence || !validId(evidence.accountId) || !validId(evidence.actorId) || !Number.isSafeInteger(evidence.sequence) || evidence.sequence < 1) throw invalid();
  if (await Journal.exists({ accountId: evidence.accountId, operationId: evidence.operationId }).session(session)) throw new ConflictError('Conversion operation or sequence already exists.');
  const previous = await Journal.findOne({ accountId: evidence.accountId }).sort({ sequence: -1 }).session(session).lean();
  if (evidence.sequence !== (previous?.sequence || 0) + 1 || (previous && previous.toCurrency !== evidence.fromCurrency)) throw invalid();
  try {
    const [record] = await Journal.create([{ ...evidence, recordedAt: new Date() }], { session });
    return record;
  } catch (error) {
    if (error.code === 11000) throw new ConflictError('Conversion operation or sequence already exists.');
    throw error;
  }
};

// Explicit sequence anchors must come from trustworthy persisted evidence.
// Never infer a legacy account's prior denomination from a missing journal.
const history = async ({ accountId, fromSequence, toSequence, fromCurrency, toCurrency }, { session } = {}) => {
  if (!validId(accountId) || !Number.isSafeInteger(fromSequence) || !Number.isSafeInteger(toSequence) || fromSequence < 1 || toSequence < fromSequence || toSequence - fromSequence >= 1000 || !/^[A-Z]{3}$/.test(fromCurrency || '') || !/^[A-Z]{3}$/.test(toCurrency || '')) throw invalid();
  const query = Journal.find({ accountId, sequence: { $gte: fromSequence, $lte: toSequence } }).sort({ sequence: 1 }).lean();
  if (session) query.session(session);
  const records = await query; let currency = fromCurrency;
  if (records.length !== toSequence - fromSequence + 1) throw invalid();
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.sequence !== fromSequence + i || record.fromCurrency !== currency || !/^[A-Z]{3}$/.test(record.toCurrency || '') || record.fromCurrency === record.toCurrency || !validId(record.actorId) || typeof record.operationId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(record.operationId) || !(record.recordedAt instanceof Date) || !Number.isFinite(record.recordedAt.getTime()) || !amountFields.every(field => decimalString(record.before?.[field]) && decimalString(record.after?.[field])) || !decimalString(record.fromRate) || !decimalString(record.toRate) || new Decimal(record.fromRate).lte(0) || new Decimal(record.toRate).lte(0)) throw invalid();
    currency = record.toCurrency;
  }
  if (currency !== toCurrency) throw invalid();
  return records;
};
module.exports = { Journal, append, history };
