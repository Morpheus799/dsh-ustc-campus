import { z } from 'zod';
import { CampusInputError } from './faults.mjs';

const identityChanges = z.strictObject({
  autoEnabled: z.boolean().optional(), youthGapBoostEnabled: z.boolean().optional(), resetManual: z.boolean().optional(),
  manual: z.strictObject({
    focusStages: z.array(z.enum(['course_credits', 'youth_credits', 'research_competition', 'grad_admission', 'abroad', 'career'])).max(6).optional()
  }).optional()
});

export function createFeedProfile({ campus, school, personal, transit, trainingPlan, account, sourceLabels }) {
  let profileSnapshot, profileOwner;
  function reconcileIdentity() {
    const accountKey = school.feedAccountKey();
    const snapshot = personal.recommendationSnapshot();
    if (profileSnapshot !== snapshot || profileOwner !== accountKey) {
      profileSnapshot = snapshot;
      profileOwner = accountKey;
      if (accountKey) campus.recommender.setAccountProfile({ accountKey, fields: snapshot.fields, sources: snapshot.sources });
    }
    const behavioral = campus.recommender.identityAutoEnabled()
      ? new Set([...campus.recommendationCampusZones(snapshot), ...(!accountKey ? transit.campusZones() : [])]) : [];
    campus.recommender.setBehaviorCampusZones([...behavioral]);
    return snapshot;
  }

  function refreshIdentity(readTrainingPlan = trainingPlan.read) {
    if (school.status().state !== 'connected' || !school.feedAccountKey() || !campus.recommender.identityAutoEnabled()) return;
    const epoch = account.currentEpoch();
    void personal.refreshRecommendationProfile({ readTrainingPlan })
      .then(() => { if (epoch === account.currentEpoch()) reconcileIdentity(); }).catch(() => {});
  }

  function readFeedProfile() {
    reconcileIdentity();
    refreshIdentity();
    return { ...campus.feedProfile(), sourceLabels: { ...campus.sourceLabels(), ...sourceLabels() } };
  }

  function recordFeedFeedback(data) {
    if (data.action === 'reset' && data.confirm !== true) throw new CampusInputError('请先确认清空本地兴趣画像。');
    const result = campus.recordFeedFeedback(data);
    return result?.profile ? { ...result, profile: readFeedProfile() } : result;
  }
  const queryFeed = (data = {}) => {
    const recommended = data.sort === 'recommended' || data.sort === 'recommend';
    const trusted = recommended ? reconcileIdentity() : undefined;
    return campus.queryFeed({ ...data, ...(recommended && { courseTitles: personal.courseTitles() }), ...personal.feed() }, trusted);
  };
  async function refreshFeed(options = {}) {
    refreshIdentity();
    const [result] = await Promise.all([
      campus.refresh(options), personal.refreshFeed(options.force === true)
    ]);
    return result;
  }
  function changeIdentity(data) {
    const patch = identityChanges.safeParse(data);
    if (!patch.success) throw new CampusInputError('校园身份设置无效。');
    campus.recommender.setIdentityPreferences(patch.data);
    if (patch.data.autoEnabled === true) profileSnapshot = undefined;
    return { status: 'saved', profile: readFeedProfile() };
  }

  return { reconcileIdentity, refreshIdentity, readFeedProfile, recordFeedFeedback, queryFeed, refreshFeed, changeIdentity,
    clear() {
      profileSnapshot = profileOwner = undefined;
      campus.recommender.setBehaviorCampusZones([]);
    }
  };
}
