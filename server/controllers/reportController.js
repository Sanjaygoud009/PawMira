const Report = require('../models/Report');
const User = require('../models/User');
const Notification = require('../models/Notification');
const RescueMessage = require('../models/RescueMessage');
const HeartTransaction = require('../models/HeartTransaction');
const mongoose = require('mongoose');
const { awardHearts, revokeHearts } = require('../utils/gamification');
const { cleanupRejectedImage, validateAnimalImage, validateRescueProofImage } = require('../utils/imageValidator');
const cloudinary = require('../config/cloudinary');
const { parseReportsQuery } = require('../utils/reportQuery');
const { canManageReport, canResolveReport } = require('../utils/reportAuthorization');
const { isValidCoordinates } = require('../utils/coordinates');
const { emitReportResponderUpdate } = require('../utils/reportRealtime');

const parseCoordinate = (value) => (
  typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')
    ? Number(value)
    : NaN
);

// @desc    Create a new report
// @route   POST /api/reports
exports.createReport = async (req, res) => {
  try {
    const { reporter_name, reporter_phone, description, latitude, longitude, address, issue_type, priority } = req.body;

    if (!reporter_phone || latitude === undefined || longitude === undefined || !issue_type) {
      return res.status(400).json({ message: 'Phone, location, and issue type are required' });
    }

    const coordinates = [parseCoordinate(longitude), parseCoordinate(latitude)];
    if (!isValidCoordinates(coordinates)) {
      return res.status(400).json({ message: 'Location must use valid longitude and latitude coordinates' });
    }

    if (!req.file) {
      return res.status(400).json({ message: 'An image of the animal is required' });
    }

    // AI Image Validation
    const validation = await validateAnimalImage(req.file.path);
    if (validation.serviceError) {
      await cleanupRejectedImage(req.file, cloudinary.uploader);
      return res.status(503).json({
        message: 'AI image verification is temporarily unavailable. Please try again shortly.',
        code: 'AI_VALIDATION_UNAVAILABLE'
      });
    }

    if (!validation.isAnimal) {
      await cleanupRejectedImage(req.file, cloudinary.uploader);
      return res.status(400).json({
        message: validation.reason || 'Please upload a clearer photo where the animal is visible.',
        code: 'AI_ANIMAL_NOT_DETECTED',
      });
    }

    const PRIORITY_MAP = {
      severe_injury: 'critical',
      injured: 'high',
      stuck: 'high',
      starving: 'medium',
      abandoned: 'low',
      other: 'low',
    };
    const allowedPriorities = new Set(['low', 'medium', 'high', 'critical']);

    const calculatedPriority = allowedPriorities.has(priority) ? priority : PRIORITY_MAP[issue_type] || 'medium';

    const reportData = {
      reporter_name: reporter_name || 'Anonymous',
      reporter_phone,
      description,
      location: {
        type: 'Point',
        coordinates,
      },
      address,
      issue_type,
      priority: calculatedPriority,
      source: 'web',
      response_deadline: new Date(Date.now() + 30 * 60 * 1000), // 30 minutes deadline
      history: [{ status: 'open', updated_at: new Date() }],
      timeline: [{ event_type: 'created', description: 'Emergency reported by community.', created_at: new Date() }],
      notification_jobs: {
        initial_volunteer: { state: 'pending' },
      },
    };

    if (req.user) {
      reportData.reporter_id = req.user._id;
    }
    reportData.image_url = req.file.path;

    const report = await Report.create(reportData);

    if (req.user) {
      await awardHearts({ userId: req.user._id, actionType: 'report_created', points: 1, reportId: report._id });
    }

    // Claim and process the durable job immediately. A failed attempt retains
    // its lease until the cron worker can safely retry it.
    try {
      const { processNotificationJob } = require('../services/escalationService');
      await processNotificationJob(report._id, 'initial_volunteer');
    } catch (notifErr) {
      console.error(`[REPORT_CREATED] initial volunteer job error: ${notifErr.message}`);
    }

    console.log(`[REPORT_CREATED] id=${report._id} phone=${reporter_phone} issue=${issue_type} priority=${report.priority}`);
    res.status(201).json(report);
  } catch (error) {
    console.error(`[REPORT_ERROR] create: ${error.message}`);
    res.status(500).json({ message: 'Failed to create report' });
  }
};

// @desc    Get all reports (with Geo sorting & Severity sorting)
// @route   GET /api/reports
exports.getReports = async (req, res) => {
  try {
    let query;
    try {
      query = parseReportsQuery(req.query);
    } catch (error) {
      return res.status(400).json({ message: error.message });
    }

    const { status, priority, lat, lng, radius, page, limit, includeSafe } = query;
    const skip = (page - 1) * limit;
    const hasGeo = lat !== undefined && lng !== undefined;

    // 1. Build Base Query
    let baseQuery = { is_deleted: false };
    if (status) {
      baseQuery.status = status;
    } else if (!includeSafe) {
      baseQuery.status = { $ne: 'safe' }; // Hide safe reports from live feed by default
    }
    if (priority) {
      baseQuery.priority = priority;
    }

    let pipeline = [];

    // 2. Initial Stage (GeoNear or Match)
    if (hasGeo) {
      pipeline.push({
        $geoNear: {
          near: { type: 'Point', coordinates: [parseFloat(lng), parseFloat(lat)] },
          // Two 2dsphere indexes include location; specify the geo field so
          // MongoDB can select the intended index rather than rejecting $geoNear.
          key: 'location',
          distanceField: 'distance',
          maxDistance: parseInt(radius),
          spherical: true,
          query: baseQuery
        }
      });
    } else {
      pipeline.push({ $match: baseQuery });
    }

    // 3. Add priority weight for sorting
    pipeline.push({
      $addFields: {
        priority_weight: {
          $switch: {
            branches: [
              { case: { $eq: ['$priority', 'critical'] }, then: 4 },
              { case: { $eq: ['$priority', 'high'] }, then: 3 },
              { case: { $eq: ['$priority', 'medium'] }, then: 2 },
              { case: { $eq: ['$priority', 'low'] }, then: 1 }
            ],
            default: 0
          }
        }
      }
    });

    // 4. Sort: Severity first, then distance (if geo), else created_at
    const sortStage = hasGeo
      ? { priority_weight: -1, distance: 1 }
      : { priority_weight: -1, created_at: -1 };

    pipeline.push({ $sort: sortStage });

    // 5. Project only fields required by the feed. Timeline stays complete because
    // RescueCard uses it for progress and the active user's cancellation window.
    // History is only a legacy fallback in the UI, so retain its most recent entries.
    pipeline.push({
      $project: {
        _id: 1,
        reporter_id: 1,
        image_url: 1,
        resolution_image_url: 1,
        description: 1,
        location: 1,
        address: 1,
        issue_type: 1,
        priority: 1,
        status: 1,
        primary_responder: 1,
        backup_responders: 1,
        monitors: 1,
        last_activity_at: 1,
        created_at: 1,
        history: { $slice: ['$history', -10] },
        timeline: 1,
        distance: 1 // populated by $geoNear when geo is used
      }
    });

    // 6. Pagination — skip then limit
    pipeline.push({ $skip: skip }, { $limit: limit });

    // 7. Populate responders (after pagination so lookup is over fewer docs)
    pipeline.push(
      {
        $lookup: {
          from: 'users',
          localField: 'primary_responder',
          foreignField: '_id',
          as: 'primary_responder_info',
          pipeline: [{ $project: { _id: 1, name: 1 } }] // only fetch needed fields
        }
      },
      {
        $unwind: { path: '$primary_responder_info', preserveNullAndEmptyArrays: true }
      },
      {
        $lookup: {
          from: 'users',
          localField: 'backup_responders',
          foreignField: '_id',
          as: 'backup_responders_info',
          pipeline: [{ $project: { _id: 1, name: 1 } }] // only fetch needed fields
        }
      }
    );

    const reports = await Report.aggregate(pipeline);

    // Format for frontend — attach flat lat/lng and resolved responder objects
    const transformed = reports.map((r) => ({
      _id: r._id,
      reporter_id: r.reporter_id,
      image_url: r.image_url,
      resolution_image_url: r.resolution_image_url,
      description: r.description,
      address: r.address,
      issue_type: r.issue_type,
      priority: r.priority,
      status: r.status,
      monitors: r.monitors || [],
      last_activity_at: r.last_activity_at,
      created_at: r.created_at,
      history: r.history || [],
      timeline: r.timeline || [],
      distance: r.distance,
      latitude: r.location?.coordinates?.[1],
      longitude: r.location?.coordinates?.[0],
      primary_responder: r.primary_responder_info
        ? { _id: r.primary_responder_info._id, name: r.primary_responder_info.name }
        : (r.primary_responder ? { _id: r.primary_responder } : null),
      backup_responders: r.backup_responders_info
        ? r.backup_responders_info.map(u => ({ _id: u._id, name: u.name }))
        : (r.backup_responders || [])
    }));

    res.json(transformed);
  } catch (error) {
    console.error(`[REPORT_ERROR] getReports: ${error.message}`);
    res.status(500).json({ message: 'Failed to fetch reports' });
  }
};

// @desc    Respond to a report (Become primary or backup)
// @route   POST /api/reports/:id/respond
exports.respondToReport = async (req, res) => {
  try {
    const report = await Report.findById(req.params.id);
    if (!report || report.is_deleted) return res.status(404).json({ message: 'Report not found' });

    const userId = req.user._id;

    // Calculate current responders count
    const hasPrimary = !!report.primary_responder;
    const backupCount = report.backup_responders ? report.backup_responders.length : 0;
    const totalResponders = (hasPrimary ? 1 : 0) + backupCount;

    // Check if current user is already responding
    const isAlreadyPrimary = hasPrimary && report.primary_responder.toString() === userId.toString();
    const isAlreadyBackup = report.backup_responders && report.backup_responders.some(id => id.toString() === userId.toString());

    if (isAlreadyPrimary || isAlreadyBackup) {
      return res.status(400).json({ message: 'You are already responding to this rescue.' });
    }

    if (!hasPrimary) {
      report.primary_responder = userId;
      report.status = 'in_progress';
    } else {
      if (totalResponders >= 3) {
        return res.status(400).json({ message: 'This rescue already has the maximum of 3 responders.' });
      }
      report.backup_responders.push(userId);
    }
    report.last_activity_at = new Date();
    report.history.push({ status: report.status, updated_by: userId, updated_at: new Date() });

    report.timeline.push({
      event_type: 'accepted',
      description: 'A responder has accepted this rescue request.',
      user_id: userId,
      created_at: new Date()
    });

    await report.save();

    // Award +3 hearts for joining as Primary or Backup
    await awardHearts({ userId: userId, actionType: 'rescue_accepted', points: 3, reportId: report._id });

    // Populate user info before returning to match getReports format
    const populatedReport = await Report.findById(report._id)
      .populate('primary_responder', 'name')
      .populate('backup_responders', 'name')
      .lean();

    emitReportResponderUpdate(req.app.get('io'), populatedReport);
    res.json(populatedReport);
  } catch (error) {
    res.status(500).json({ message: 'Failed to respond to report' });
  }
};

// @desc    Cancel response to a report
// @route   POST /api/reports/:id/cancel-response
exports.cancelResponse = async (req, res) => {
  try {
    const report = await Report.findById(req.params.id);
    if (!report || report.is_deleted) return res.status(404).json({ message: 'Report not found' });

    const userId = req.user._id.toString();
    const isPrimary = report.primary_responder && report.primary_responder.toString() === userId;
    const isBackup = report.backup_responders && report.backup_responders.some(id => id.toString() === userId);

    if (!isPrimary && !isBackup) {
      return res.status(400).json({ message: 'You are not responding to this rescue.' });
    }

    // Find latest accepted event by this user
    const userEvents = report.timeline.filter(e =>
      e.event_type === 'accepted' &&
      e.user_id && e.user_id.toString() === userId
    ).sort((a, b) => b.created_at - a.created_at);

    if (userEvents.length === 0) {
      return res.status(400).json({ message: 'Could not find your response record.' });
    }

    const lastAcceptedEvent = userEvents[0];
    const fiveMinutesInMs = 5 * 60 * 1000;

    if (Date.now() - new Date(lastAcceptedEvent.created_at).getTime() > fiveMinutesInMs) {
      return res.status(400).json({ message: 'You can only cancel your response within 5 minutes of accepting.' });
    }

    if (isPrimary) {
      // If primary is removed, promote first backup if available
      if (report.backup_responders && report.backup_responders.length > 0) {
        report.primary_responder = report.backup_responders.shift();
      } else {
        report.primary_responder = undefined;
        report.status = 'open'; // Revert to open if no responders
        // Give a fresh 30-minute window so nearby volunteers have time to
        // pick this up again.  We deliberately do NOT reset escalation_level:
        // if the one-time escalation has already fired it must not fire again.
        report.response_deadline = new Date(Date.now() + 30 * 60 * 1000);
      }
    } else if (isBackup) {
      report.backup_responders = report.backup_responders.filter(id => id.toString() !== userId);
    }

    if (report.pending_role_transfer &&
      (report.pending_role_transfer.from_user?.toString() === userId ||
        report.pending_role_transfer.to_user?.toString() === userId)) {
      report.pending_role_transfer = undefined;
    }

    report.timeline.push({
      event_type: 'cancelled',
      description: 'A responder cancelled their response.',
      user_id: req.user._id,
      created_at: new Date()
    });

    report.history.push({ status: report.status, updated_by: req.user._id, updated_at: new Date() });
    report.last_activity_at = new Date();

    await report.save();

    // Revoke the 3 hearts awarded for accepting rescue since responder cancelled
    await revokeHearts({ userId: req.user._id, actionType: 'rescue_accepted', reportId: report._id });

    const populatedReport = await Report.findById(report._id)
      .populate('primary_responder', 'name')
      .populate('backup_responders', 'name')
      .lean();

    emitReportResponderUpdate(req.app.get('io'), populatedReport);
    res.json(populatedReport);
  } catch (error) {
    console.error(`[REPORT_ERROR] cancelResponse: ${error.message}`);
    res.status(500).json({ message: 'Failed to cancel response' });
  }
};

// @desc    Upload proof / update report
// @route   POST /api/reports/:id/update
exports.addReportUpdate = async (req, res) => {
  try {
    const { update_type, text } = req.body;
    const report = await Report.findById(req.params.id);
    if (!report || report.is_deleted) return res.status(404).json({ message: 'Report not found' });
    if (update_type === 'safe') {
      return res.status(400).json({
        message: 'Marking a report safe requires the resolution photo workflow.',
      });
    }

    const newUpdate = {
      update_type: update_type || 'general',
      text,
      user_id: req.user._id,
      created_at: new Date()
    };

    if (req.file) {
      newUpdate.image_url = req.file.path;
    }

    report.updates.push(newUpdate);
    report.last_activity_at = new Date();

    if (update_type === 'treatment') report.status = 'under_treatment';

    report.timeline.push({
      event_type: update_type || 'update',
      description: text,
      user_id: req.user._id,
      created_at: new Date()
    });

    await report.save();

    res.json(report);
  } catch (error) {
    res.status(500).json({ message: 'Failed to add update' });
  }
};

// @desc    Toggle monitoring a rescue
// @route   POST /api/reports/:id/monitor
exports.toggleMonitor = async (req, res) => {
  try {
    const report = await Report.findById(req.params.id);
    if (!report || report.is_deleted) return res.status(404).json({ message: 'Report not found' });

    const userId = req.user._id;
    const index = report.monitors.indexOf(userId);

    if (index === -1) {
      report.monitors.push(userId);
    } else {
      report.monitors.splice(index, 1);
    }

    await report.save();
    res.json({ monitors: report.monitors });
  } catch (error) {
    res.status(500).json({ message: 'Failed to toggle monitor' });
  }
};

// @desc    Add community flag
// @route   POST /api/reports/:id/flag
exports.addCommunityFlag = async (req, res) => {
  try {
    const { flag_type } = req.body;
    const report = await Report.findById(req.params.id);
    if (!report || report.is_deleted) return res.status(404).json({ message: 'Report not found' });

    report.community_flags.push({
      flag_type,
      user_id: req.user._id,
      created_at: new Date()
    });

    report.last_activity_at = new Date();
    await report.save();
    res.json(report);
  } catch (error) {
    res.status(500).json({ message: 'Failed to flag report' });
  }
};

// @desc    Update legacy report status directly (authorized users/admin)
// @route   PATCH /api/reports/:id
exports.updateReport = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid report ID format' });
    }

    const { status } = req.body;
    // 'safe' is intentionally excluded: it must only be reached through the
    // protected /resolve endpoint (POST /:id/resolve) which requires photo proof.
    const ALLOWED_STATUSES = new Set(['open', 'in_progress', 'under_treatment', 'inactive']);
    if (status && (typeof status !== 'string' || !ALLOWED_STATUSES.has(status))) {
      return res.status(400).json({ message: 'Invalid status value provided' });
    }

    const report = await Report.findById(id);
    if (!report || report.is_deleted) return res.status(404).json({ message: 'Report not found' });

    if (!canManageReport(report, req.user)) {
      return res.status(403).json({ message: 'Not authorized to update this report status' });
    }

    if (status) {
      report.status = status;
      report.history.push({ status, updated_by: req.user._id, updated_at: new Date() });
    }

    await report.save();
    res.json(report);
  } catch (error) {
    res.status(500).json({ message: 'Failed to update report' });
  }
};

exports.getDeletedReports = async (req, res) => {
  res.json(await Report.find({ is_deleted: true }).sort({ deleted_at: -1 }).lean());
};

// @desc    Resolve an emergency (Mark as safe with photo confirmation)
// @route   POST /api/reports/:id/resolve
exports.resolveReport = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid report ID format' });
    }

    const { resolved_by_name, resolved_by_role } = req.body;
    const report = await Report.findById(id);
    if (!report || report.is_deleted) return res.status(404).json({ message: 'Report not found' });
    if (report.status === 'safe') {
      return res.status(400).json({ message: 'This rescue has already been marked as safe' });
    }

    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    if (!canResolveReport(report, req.user)) {
      return res.status(403).json({ message: 'Not authorized to resolve this report' });
    }

    if (!req.file) {
      return res.status(400).json({ message: 'Resolution photo is required.' });
    }

    const proofValidation = await validateRescueProofImage(req.file.path, report);
    if (!proofValidation.isRescueProof) {
      await cleanupRejectedImage(req.file, cloudinary.uploader);
      if (proofValidation.serviceError) {
        return res.status(503).json({
          message: 'AI image verification is temporarily unavailable. Please try again shortly.',
          code: 'AI_VALIDATION_UNAVAILABLE',
        });
      }
      return res.status(400).json({
        message: 'Please upload a photo showing the rescued animal. A selfie alone cannot be used as rescue proof.',
        code: 'RESCUE_PROOF_ANIMAL_REQUIRED',
      });
    }

    report.status = 'safe';
    report.is_archived = true;
    report.resolution_image_url = req.file.path;
    report.resolved_by_name = resolved_by_name || req.user.name || 'Community Hero';
    report.resolved_by_role = resolved_by_role || 'Community Member';

    // Add to timeline
    report.history.push({
      status: 'safe',
      updated_by: req.user._id,
      updated_at: new Date()
    });

    report.timeline.push({
      event_type: 'safe',
      description: 'Animal marked as safe and rescued!',
      user_id: req.user._id,
      created_at: new Date()
    });

    report.last_activity_at = new Date();

    await report.save();

    // Award completion hearts to all crew members
    const crew = [];
    if (report.primary_responder) crew.push(report.primary_responder);
    if (report.backup_responders) report.backup_responders.forEach(b => crew.push(b));
    for (const memberId of crew) {
      await awardHearts({ userId: memberId, actionType: 'safe_marked', points: 10, reportId: report._id });
    }

    const resolvedReport = await Report.findById(report._id)
      .populate('primary_responder', 'name')
      .populate('backup_responders', 'name')
      .lean();
    emitReportResponderUpdate(req.app.get('io'), resolvedReport);
    res.json(resolvedReport);
  } catch (error) {
    console.error(`[REPORT_ERROR] resolveReport: ${error.message}`);
    res.status(500).json({ message: 'Failed to resolve report' });
  }
};

exports.deleteReport = async (req, res) => {
  const report = await Report.findById(req.params.id);
  if (!report) return res.status(404).json({ message: 'Report not found' });
  report.is_deleted = true;
  report.deleted_at = new Date();
  await report.save();
  res.json({ message: 'Deleted' });
};

exports.requestRoleTransfer = async (req, res) => {
  try {
    const { id } = req.params;
    const { targetUserId } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(targetUserId)) {
      return res.status(400).json({ message: 'Invalid ID format' });
    }

    const report = await Report.findById(id);
    if (!report || report.is_deleted) return res.status(404).json({ message: 'Report not found' });

    if (report.status === 'safe' || report.status === 'inactive') {
      return res.status(400).json({ message: 'Role transfer not allowed on resolved or inactive rescues' });
    }

    const userId = req.user._id.toString();
    if (userId === targetUserId) {
      return res.status(400).json({ message: 'Cannot transfer role to yourself' });
    }

    const isPrimary = report.primary_responder?.toString() === userId;
    const isBackup = report.backup_responders?.some(uid => uid.toString() === userId);

    const isTargetPrimary = report.primary_responder?.toString() === targetUserId;
    const isTargetBackup = report.backup_responders?.some(uid => uid.toString() === targetUserId);

    if (!isPrimary && !isBackup) {
      return res.status(403).json({ message: 'You are not a responder on this rescue' });
    }
    if (!isTargetPrimary && !isTargetBackup) {
      return res.status(400).json({ message: 'Target user is not a responder on this rescue' });
    }

    let direction;
    if (isPrimary && isTargetBackup) {
      direction = 'primary_to_backup';
    } else if (isBackup && isTargetPrimary) {
      direction = 'backup_to_primary';
    } else {
      return res.status(400).json({ message: 'Invalid transfer direction' });
    }

    if (report.pending_role_transfer && report.pending_role_transfer.from_user) {
      return res.status(409).json({ message: 'A role transfer request is already pending for this rescue' });
    }

    report.pending_role_transfer = {
      from_user: req.user._id,
      to_user: targetUserId,
      direction,
      requested_at: new Date()
    };

    await report.save();

    // Create in-app notification
    await Notification.create({
      user_id: targetUserId,
      type: 'system',
      title: 'Role Transfer Request',
      message: direction === 'primary_to_backup'
        ? 'You have been requested to take the Primary Responder role for a rescue.'
        : 'A Backup responder has requested to take the Primary Responder role for your rescue.',
      reference_id: report._id,
      reference_model: 'Report'
    });

    const populatedReport = await Report.findById(report._id)
      .populate('primary_responder', 'name')
      .populate('backup_responders', 'name')
      .lean();

    emitReportResponderUpdate(req.app.get('io'), populatedReport);
    res.json(populatedReport);
  } catch (error) {
    console.error(`[REPORT_ERROR] requestRoleTransfer: ${error.message}`);
    res.status(500).json({ message: 'Failed to request role transfer' });
  }
};

exports.respondToRoleTransfer = async (req, res) => {
  try {
    const { id } = req.params;
    const { action } = req.body; // 'accept' or 'decline'

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid ID format' });
    }
    if (action !== 'accept' && action !== 'decline') {
      return res.status(400).json({ message: 'Invalid action' });
    }

    const report = await Report.findById(id);
    if (!report || report.is_deleted) return res.status(404).json({ message: 'Report not found' });

    if (report.status === 'safe' || report.status === 'inactive') {
      return res.status(400).json({ message: 'Role transfer not allowed on resolved or inactive rescues' });
    }

    const userId = req.user._id.toString();
    const pendingTransfer = report.pending_role_transfer;

    if (!pendingTransfer || !pendingTransfer.to_user || pendingTransfer.to_user.toString() !== userId) {
      return res.status(409).json({ message: 'No pending role transfer request found for you' });
    }

    if (action === 'decline') {
      report.pending_role_transfer = undefined;
      await report.save();

      // Notify the requester that it was declined
      await Notification.create({
        user_id: pendingTransfer.from_user,
        type: 'system',
        title: 'Role Transfer Declined',
        message: 'Your request for a role transfer was declined.',
        reference_id: report._id,
        reference_model: 'Report'
      });

      const populatedReport = await Report.findById(report._id)
        .populate('primary_responder', 'name')
        .populate('backup_responders', 'name')
        .lean();

      emitReportResponderUpdate(req.app.get('io'), populatedReport);
      return res.json(populatedReport);
    }

    // Action is accept. Validate current state carefully (stale prevention)
    const fromUserId = pendingTransfer.from_user.toString();
    const currentPrimary = report.primary_responder?.toString();
    const currentBackups = report.backup_responders?.map(uid => uid.toString()) || [];

    if (pendingTransfer.direction === 'primary_to_backup') {
      if (currentPrimary !== fromUserId || !currentBackups.includes(userId)) {
        report.pending_role_transfer = undefined;
        await report.save();
        return res.status(409).json({ message: 'Transfer request is stale or invalid (roles have changed)' });
      }
    } else if (pendingTransfer.direction === 'backup_to_primary') {
      if (!currentBackups.includes(fromUserId) || currentPrimary !== userId) {
        report.pending_role_transfer = undefined;
        await report.save();
        return res.status(409).json({ message: 'Transfer request is stale or invalid (roles have changed)' });
      }
    }

    // Perform the role swap
    if (pendingTransfer.direction === 'primary_to_backup') {
      report.primary_responder = userId;
      report.backup_responders = report.backup_responders.filter(uid => uid.toString() !== userId);
      if (!report.backup_responders.some(uid => uid.toString() === fromUserId)) {
        report.backup_responders.push(fromUserId);
      }
    } else {
      report.primary_responder = fromUserId;
      report.backup_responders = report.backup_responders.filter(uid => uid.toString() !== fromUserId);
      if (!report.backup_responders.some(uid => uid.toString() === userId)) {
        report.backup_responders.push(userId);
      }
    }

    report.pending_role_transfer = undefined;

    report.timeline.push({
      event_type: 'general',
      description: `Primary responder role was transferred.`,
      user_id: req.user._id,
      created_at: new Date()
    });

    report.last_activity_at = new Date();
    await report.save();

    const populatedReport = await Report.findById(report._id)
      .populate('primary_responder', 'name')
      .populate('backup_responders', 'name')
      .lean();

    // Create system message in chat
    const fromUserName = pendingTransfer.direction === 'primary_to_backup'
      ? populatedReport.backup_responders.find(b => b._id.toString() === fromUserId)?.name
      : populatedReport.backup_responders.find(b => b._id.toString() === userId)?.name;

    const toUserName = pendingTransfer.direction === 'primary_to_backup'
      ? populatedReport.primary_responder?.name
      : populatedReport.primary_responder?.name;

    const sysMessage = await RescueMessage.create({
      report_id: report._id,
      content: `Primary responsibility was transferred from ${fromUserName || 'Responder'} to ${toUserName || 'Responder'}.`,
      is_system: true
    });

    req.app.get('io').to(`rescue_${report._id}`).emit('receive_rescue_message', sysMessage);

    // Notify the requester that it was accepted
    await Notification.create({
      user_id: pendingTransfer.from_user,
      type: 'system',
      title: 'Role Transfer Accepted',
      message: 'Your request for a role transfer was accepted and completed.',
      reference_id: report._id,
      reference_model: 'Report'
    });

    emitReportResponderUpdate(req.app.get('io'), populatedReport);
    res.json(populatedReport);
  } catch (error) {
    console.error(`[REPORT_ERROR] respondToRoleTransfer: ${error.message}`);
    res.status(500).json({ message: 'Failed to respond to role transfer' });
  }
};

// @desc    Get public stats for homepage
// @route   GET /api/reports/stats
exports.getPublicStats = async (req, res) => {
  try {
    const dogsRescued = await Report.countDocuments({ status: 'safe', is_deleted: false });
    const activeCases = await Report.countDocuments({ status: { $ne: 'safe' }, is_deleted: false });
    const volunteers = await User.countDocuments({});

    res.json({
      dogsRescued: dogsRescued,
      volunteers: volunteers,
      activeCases: activeCases,
    });
  } catch (error) {
    console.error('Stats error:', error);
    res.status(500).json({ message: 'Error fetching stats' });
  }
};

// @desc    Get hearts earned by a user for a specific rescue (Rescue Hero feature)
// @route   GET /api/reports/:id/hearts-earned
exports.getRescueHearts = async (req, res) => {
  try {
    const report = await Report.findById(req.params.id);
    if (!report) {
      return res.status(404).json({ message: 'Report not found' });
    }

    // Must be safely resolved
    if (report.status !== 'safe') {
      return res.status(400).json({ message: 'Rescue is not marked safe yet' });
    }

    const userId = req.user._id.toString();
    const primaryId = report.primary_responder?.toString();
    const backupIds = report.backup_responders?.map(id => id.toString()) || [];

    // Verify user is in the crew (Primary or Backup)
    const isCrew = (primaryId === userId) || backupIds.includes(userId);
    
    if (!isCrew) {
      return res.status(403).json({ message: 'Only rescue crew members can access this' });
    }

    // Query HeartTransactions for this report and user
    const transactions = await HeartTransaction.find({
      user_id: req.user._id,
      report_id: report._id
    });

    // Sum the points
    const totalEarned = transactions.reduce((sum, t) => sum + t.points, 0);

    res.json({ hearts: totalEarned });
  } catch (error) {
    console.error('Error fetching rescue hearts:', error);
    res.status(500).json({ message: 'Error fetching rescue hearts' });
  }
};
