import mongoose from 'mongoose';

const AuditLogSchema = new mongoose.Schema(
  {
    category: {
      type: String,
      enum: ['inventory', 'order', 'admin_product', 'admin_order', 'auth', 'mcp'],
      required: true,
    },
    action: {
      type: String,
      required: true,
      index: true,
    },
    actorId: {
      type: String,
      default: 'system',
      index: true,
    },
    actorRole: {
      type: String,
      default: 'system',
    },
    targetType: {
      type: String,
      required: true,
    },
    targetId: {
      type: String,
      required: true,
      index: true,
    },
    previousValue: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    newValue: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    reason: {
      type: String,
      default: '',
    },
    source: {
      type: String,
      default: 'mcp',
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined,
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

AuditLogSchema.index({ createdAt: -1 });
AuditLogSchema.index({ category: 1, targetId: 1, createdAt: -1 });

export default mongoose.models.AuditLog || mongoose.model('AuditLog', AuditLogSchema);
