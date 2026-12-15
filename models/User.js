const mongoose = require('mongoose');

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, index: true },
    password_hash: { type: String, required: true },
    target_country: { type: String, default: '' },
    job_alerts: { type: Number, default: 1 },
    saved_jobs: { type: [String], default: [] },
    created_at: { type: String, required: true }
  },
  { versionKey: false }
);

module.exports = mongoose.model('User', userSchema);
