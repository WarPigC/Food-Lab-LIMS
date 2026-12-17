/**
 * Report Signatory, Abbreviations Overrides & Export Role Tests (SP-3 P19 Phase 3)
 */

const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const JSZip = require('jszip');

const Job = require('../models/Job');
const TestInstance = require('../models/TestInstance');
const User = require('../models/User');
const Parameter = require('../models/Parameter');
const exportRoutes = require('../routes/exportRoutes');
const jobRoutes = require('../routes/jobRoutes');
const {
  generateReport,
  DEFAULT_ABBREVIATIONS_TEXT,
} = require('../services/reportGenerator');
const { SPECIAL_PROFILE_CONSTANTS } = require('../utils/specialProfileConstants');

const extractDocumentXmlText = async (docxBuffer) => {
  const zip = await JSZip.loadAsync(docxBuffer);
  const xml = await zip.file('word/document.xml').async('string');
  return xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
};

describe('SP-3 P19 Phase 3: Dynamic Signatories, Abbreviations & Export Permissions', () => {
  let app;
  let officerUser;
  let adminUser;
  let headUser;
  let assistantUser;
  let chemParam;
  let microParam;

  let officerToken;
  let adminToken;
  let headToken;
  let assistantToken;

  const signToken = (id) =>
    jwt.sign({ id: id.toString() }, process.env.JWT_SECRET, { expiresIn: '1h' });

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_p19_phase3';
    await mongoose.connect(process.env.MONGO_TEST_URI);

    officerUser = await User.create({
      name: 'Officer Export',
      email: `officer_exp_${Date.now()}@example.com`,
      phone: '9876543301',
      password: 'password123',
      role: 'ADMIN_OFFICER',
    });
    adminUser = await User.create({
      name: 'Admin Viewer',
      email: `admin_exp_${Date.now()}@example.com`,
      phone: '9876543302',
      password: 'password123',
      role: 'ADMIN',
    });
    headUser = await User.create({
      name: 'Dr. Ramesh Nair',
      email: `head_exp_${Date.now()}@example.com`,
      phone: '9876543303',
      password: 'password123',
      role: 'HEAD',
      department: 'CHEMICAL',
    });
    assistantUser = await User.create({
      name: 'Ms. Priya Joshi',
      email: `asst_exp_${Date.now()}@example.com`,
      phone: '9876543304',
      password: 'password123',
      role: 'ASSISTANT',
      department: 'MICROBIOLOGY',
    });

    chemParam = await Parameter.create({
      s_no: 901,
      name: 'pH Value Export',
      type: 'Chemical',
      unit: '-',
      nablScope: 'nabl',
    });
    microParam = await Parameter.create({
      s_no: 902,
      name: 'E. coli Export',
      type: 'Micro',
      unit: 'CFU/ml',
      nablScope: 'nabl',
    });

    officerToken = signToken(officerUser._id);
    adminToken = signToken(adminUser._id);
    headToken = signToken(headUser._id);
    assistantToken = signToken(assistantUser._id);

    app = express();
    app.use(express.json());
    app.use('/api/export', exportRoutes);
    app.use('/api/jobs', jobRoutes);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('injects dynamic reviewer, signatories, and custom abbreviations into standard report while keeping designations fixed', async () => {
    const baseJob = {
      _id: 'std-override-job',
      jobCode: '2612169001',
      status: 'REVIEW',
      sample: {
        sample_name: 'Packaged Juice',
        sample_quantity: '1 L',
        received_date: new Date('2026-12-16'),
        nabl_type: 'Nabl',
        ulr_no: 'TC-124342600000901',
      },
      customer: {
        customer_name: 'Review Override Co',
        customer_address: 'Indore MP',
      },
      compliance: { standard_specification: 'FSSAI' },
      completedAt: new Date('2026-12-16'),
      parameters: [
        { name: 'pH Value', type: 'Chemical', unit: '-', value: '4.1', testMethod: 'IS 3025' },
        { name: 'Total Plate Count', type: 'Micro', unit: 'CFU/ml', value: 'Absent', testMethod: 'IS 5402' },
      ],
      abbreviations: 'UOM: Unit of Measurement; CUSTOM_TOKEN: Dynamic Override Verified\nNLT: Not Less Than Custom',
      notes: '1) Custom lab approval condition.\n2) Samples stored at 4C.',
      reviewer: { name: 'Ms. Priya Joshi' },
      signatories: {
        chemical: { name: 'Dr. Ramesh Nair' },
        micro: { name: 'Mr. Vikram Verma' },
      },
    };

    const buf = await generateReport(baseJob, 'nabl');
    const text = await extractDocumentXmlText(buf);

    expect(text).toContain('Ms. Priya Joshi');
    expect(text).toContain('Dr. Ramesh Nair');
    expect(text).toContain('Mr. Vikram Verma');
    expect(text).toContain('Analyst');
    expect(text).toContain('Technical Manager');
    expect(text).toContain('Microbiology Head');
    expect(text).toContain('CUSTOM_TOKEN: Dynamic Override Verified');
    expect(text).toContain('NLT: Not Less Than Custom');
    expect(text).toContain('Custom lab approval condition.');
    expect(text).toContain('Samples stored at 4C.');
    expect(text).not.toContain('BLQ-Below limit of Quantification');
    expect(text).not.toContain('Duplicate report will be issued on chargeable basis.');
  });

  it('falls back to default abbreviations and default signatories in standard report when fields are omitted', async () => {
    const legacyJob = {
      _id: 'std-default-job',
      jobCode: '2612169002',
      status: 'COMPLETED',
      sample: { sample_name: 'Legacy Sample', nabl_type: 'Non Nabl' },
      customer: { customer_name: 'Legacy Co' },
      completedAt: new Date('2026-12-16'),
      parameters: [{ name: 'Ash', type: 'Chemical', unit: '%', value: '1.2' }],
    };

    const buf = await generateReport(legacyJob, 'non_nabl');
    const text = await extractDocumentXmlText(buf);

    expect(text).toContain('BLQ-Below limit of Quantification');
    expect(text).toContain('Ms. Diksha Dwivedi');
    expect(text).toContain('Ms. Monika Pali');
  });

  it('injects dynamic signatories and custom abbreviations into both Water ISO 10500 template variants', async () => {
    const waterParams = SPECIAL_PROFILE_CONSTANTS.find((p) => p.key === 'waterIso10500').parameters;
    const baseWaterJob = {
      _id: 'water-override-job',
      jobCode: '2612169003',
      status: 'REVIEW',
      sample: {
        sample_name: 'Drinking Water',
        nabl_type: 'Nabl',
        ulr_no: 'TC-124342600000903',
      },
      customer: { customer_name: 'Water Override Co' },
      completedAt: new Date('2026-12-16'),
      abbreviations: 'UOM: Unit of Measurement; ISO_CUSTOM_ABBR: Injected Water Note',
      notes: '1) Custom Water ISO Note Line',
      reviewer: { name: 'Ms. Priya Joshi' },
      signatories: {
        chemical: { name: 'Dr. Ramesh Nair' },
        micro: { name: 'Mr. Vikram Verma' },
      },
    };

    const fullBuf = await generateReport(
      {
        ...baseWaterJob,
        specialProfiles: { waterIso10500: true },
        parameters: waterParams.map((p) => ({
          name: p.name,
          unit: p.unit,
          value: p.isCategoryHeader ? '' : '7.1',
        })),
      },
      'nabl'
    );
    const fullText = await extractDocumentXmlText(fullBuf);
    expect(fullText).toContain('Ms. Priya Joshi');
    expect(fullText).toContain('Dr. Ramesh Nair');
    expect(fullText).toContain('Mr. Vikram Verma');
    expect(fullText).toContain('Department Head Microbiology');
    expect(fullText).toContain('ISO_CUSTOM_ABBR: Injected Water Note');
    expect(fullText).toContain('Custom Water ISO Note Line');

    const shortBuf = await generateReport(
      {
        ...baseWaterJob,
        _id: 'water-short-override',
        specialProfiles: { waterIso10500: { enabled: true, variant: 'short' } },
        parameters: [
          { name: 'Total Dissolved solid', value: '90', unit: 'mg/L' },
          { name: 'Total Coliform', value: 'Absent', unit: 'Per 100ml' },
        ],
      },
      'nabl'
    );
    const shortText = await extractDocumentXmlText(shortBuf);
    expect(shortText).toContain('Ms. Priya Joshi');
    expect(shortText).toContain('Dr. Ramesh Nair');
    expect(shortText).toContain('Mr. Vikram Verma');
    expect(shortText).toContain('ISO_CUSTOM_ABBR: Injected Water Note');
    expect(shortText).toContain('Custom Water ISO Note Line');
  });

  it('saves per-job notes and parameter display renames on review draft without changing global Parameter name', async () => {
    const renameJob = await Job.create({
      jobCode: '2612169005',
      sampleSerial: 9005,
      status: 'REVIEW',
      createdBy: officerUser._id,
      sample: {
        sample_id: 'SMP-9005',
        sample_name: 'Rename Sample',
        sample_quantity: '500 ml',
        condition_on_receipt: 'Sealed',
        received_date: new Date('2026-12-16'),
        nabl_type: 'Nabl',
        ulr_no: 'TC-124342600000905',
      },
      customer: {
        customer_name: 'Rename Client',
        customer_address: 'Indore MP',
      },
      distribution: {
        chemical: { required: true, status: 'COMPLETED', assignedHead: headUser._id },
      },
      parameters: [
        { parameterId: chemParam._id, name: chemParam.name, type: 'Chemical', unit: '-', nablScope: 'nabl' },
      ],
    });

    await TestInstance.create({
      jobId: renameJob._id,
      testCode: '2612169005-C',
      status: 'COMPLETED',
      deadline: new Date('2026-12-18'),
      createdBy: headUser._id,
      assignedTo: assistantUser._id,
      results: [
        { parameterId: chemParam._id, name: chemParam.name, unit: '-', value: '6.8', testMethod: 'IS 3025' },
      ],
    });

    const draftRes = await request(app)
      .put(`/api/jobs/${renameJob._id}/review-draft`)
      .set('Authorization', `Bearer ${officerToken}`)
      .send({
        notes: '1) Special custom note for renamed parameter.',
        paramNames: [
          {
            parameterId: chemParam._id.toString(),
            oldName: chemParam.name,
            name: 'pH Value Export *',
          },
        ],
      });

    expect(draftRes.status).toBe(200);
    expect(draftRes.body.job.notes).toBe('1) Special custom note for renamed parameter.');
    expect(draftRes.body.job.parameters[0].name).toBe('pH Value Export *');

    // Master Parameter record name stays untouched
    const masterParam = await Parameter.findById(chemParam._id);
    expect(masterParam.name).toBe('pH Value Export');

    // Exported DOCX reflects renamed parameter and custom note while still merging the result 6.8
    const docRes = await request(app)
      .get(`/api/export/report/${renameJob._id}?type=nabl`)
      .set('Authorization', `Bearer ${officerToken}`)
      .buffer(true)
      .parse((res, callback) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    expect(docRes.status).toBe(200);
    const exportedText = await extractDocumentXmlText(docRes.body);
    expect(exportedText).toContain('pH Value Export *');
    expect(exportedText).toContain('6.8');
    expect(exportedText).toContain('Special custom note for renamed parameter.');
  });

  it('allows ADMIN/ADMIN_OFFICER/HEAD to download reports in REVIEW and restricts upload/revert to ADMIN_OFFICER and HEAD', async () => {
    const job = await Job.create({
      jobCode: '2612169004',
      sampleSerial: 9004,
      status: 'REVIEW',
      createdBy: officerUser._id,
      sample: {
        sample_id: 'SMP-9004',
        sample_name: 'Export Role Sample',
        sample_quantity: '1 L',
        condition_on_receipt: 'Satisfactory',
        received_date: new Date('2026-12-16'),
        nabl_type: 'Nabl',
        ulr_no: 'TC-124342600000904',
      },
      customer: {
        customer_name: 'Export Client',
        customer_address: 'Indore MP',
      },
      parameters: [
        { parameterId: chemParam._id, name: chemParam.name, type: 'Chemical', unit: '-', nablScope: 'nabl' },
        { parameterId: microParam._id, name: microParam.name, type: 'Micro', unit: 'CFU/ml', nablScope: 'nabl' },
      ],
      reviewer: { userId: assistantUser._id, name: assistantUser.name },
      signatories: {
        chemical: { userId: headUser._id, name: headUser.name },
        micro: { userId: headUser._id, name: headUser.name },
      },
      abbreviations: DEFAULT_ABBREVIATIONS_TEXT + '\nEXTRA: Role Test',
    });

    // ADMIN can download report in REVIEW state with populated overrides applied
    const adminDownloadRes = await request(app)
      .get(`/api/export/report/${job._id}?type=nabl`)
      .set('Authorization', `Bearer ${adminToken}`)
      .buffer(true)
      .parse((res, callback) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    expect(adminDownloadRes.status).toBe(200);
    const xmlText = await extractDocumentXmlText(adminDownloadRes.body);
    expect(xmlText).toContain('Ms. Priya Joshi');
    expect(xmlText).toContain('Dr. Ramesh Nair');
    expect(xmlText).toContain('EXTRA: Role Test');

    // ADMIN and ASSISTANT cannot upload or revert custom reports
    const adminUploadRes = await request(app)
      .post(`/api/export/report/${job._id}/upload?type=nabl`)
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('reportDoc', adminDownloadRes.body, {
        filename: 'custom.docx',
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      });
    expect(adminUploadRes.status).toBe(403);

    const asstRevertRes = await request(app)
      .post(`/api/export/report/${job._id}/revert?type=nabl`)
      .set('Authorization', `Bearer ${assistantToken}`);
    expect(asstRevertRes.status).toBe(403);

    // ADMIN_OFFICER can upload custom report in REVIEW state
    const officerUploadRes = await request(app)
      .post(`/api/export/report/${job._id}/upload?type=nabl`)
      .set('Authorization', `Bearer ${officerToken}`)
      .attach('reportDoc', adminDownloadRes.body, {
        filename: 'custom.docx',
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      });
    expect(officerUploadRes.status).toBe(200);

    // Status reflects custom upload, and HEAD can revert in REVIEW state
    const statusRes = await request(app)
      .get(`/api/export/report/${job._id}/status?type=nabl`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.isCustom).toBe(true);

    const headRevertRes = await request(app)
      .post(`/api/export/report/${job._id}/revert?type=nabl`)
      .set('Authorization', `Bearer ${headToken}`);
    expect(headRevertRes.status).toBe(200);

    const statusAfterRevert = await request(app)
      .get(`/api/export/report/${job._id}/status?type=nabl`)
      .set('Authorization', `Bearer ${officerToken}`);
    expect(statusAfterRevert.body.isCustom).toBe(false);
  });
});
