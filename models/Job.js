const mongoose = require('mongoose');

const jobSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true, index: true },
    title: { type: String, default: '' },
    company: { type: String, default: '' },
    location: { type: String, default: '' },
    countryCode: { type: String, default: '' },
    countryName: { type: String, default: '' },
    category: { type: String, default: '' },
    salaryMin: { type: Number, default: 0 },
    salaryMax: { type: String, default: '' },
    currency: { type: String, default: '' },
    description: { type: String, default: '' },
    url: { type: String, default: '' },
    createdAt: { type: String, default: '' }
  },
  { strict: false, versionKey: false }
);

module.exports = mongoose.model('Job', jobSchema);
