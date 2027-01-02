// queries/assessmentOrder.js
//
// The order of a class's gradebook: each category followed by its work, and
// work on its own among them. Categories have never followed their sort_order
// here; a high school course's do (classwork first), since they come from the
// course and not from the teacher. For a query straight FROM assessments.
const GRADEBOOK_ORDER = `
      (SELECT cat.sort_order FROM assessments cat
        WHERE cat.assessment_id = COALESCE(assessments.parent_assessment_id, assessments.assessment_id) AND cat.course_part IS NOT NULL),
      COALESCE(assessments.parent_assessment_id, assessments.assessment_id)`;

module.exports = { GRADEBOOK_ORDER };
