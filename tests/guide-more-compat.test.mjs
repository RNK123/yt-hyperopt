import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { trimGuideObject, trimGuidePayload } from '../src/core/payload-trimmer.js';

const entry = (icon, browseId, extra = {}) => ({ guideEntryRenderer: {
  icon: { iconType: icon },
  ...(browseId ? { navigationEndpoint: { browseEndpoint: { browseId } } } : {}),
  ...extra,
} });
const group = (sectionItems, icon = 'MORE_HORIZ') => ({ guideCollapsibleSectionEntryRenderer: {
  headerEntry: entry(icon), sectionItems, isCollapsed: true,
} });
const response = (more) => ({ items: [{ guideSectionRenderer: { items: [
  entry('TAB_HOME_CAIRO', 'FEwhat_to_watch'), entry('TAB_SHORTS_CAIRO'),
  entry('TAB_SUBSCRIPTIONS_CAIRO', 'FEsubscriptions'), more,
] } }] });
const section = (data) => data.items[0].guideSectionRenderer.items;
const moreItems = () => [
  entry('YOUTUBE_ROUND', 'SPunlimited'), entry('YOUTUBE_MUSIC'), entry('YOUTUBE_KIDS_ROUND'),
  entry('YOUTUBE_LABS_RED_LOGO', 'SPyoutube_labs'), entry('CLAPPERBOARD_CAIRO', 'FEstorefront'),
  entry('MUSIC_CAIRO'), entry('LIVE_CAIRO'), entry('TRENDING_UP', 'FEhype_leaderboard'),
  entry('GAMING_LOGO_CAIRO'), entry('BROADCAST_CAIRO', 'FEpodcasts_destination'),
  entry('PLAYABLES_LOGO_CAIRO', 'FEmini_app_destination'), entry('SPONSORSHIP_STAR', 'FEchannel_memberships'),
];

test('current merged More group is removed from a guide response while core links remain', () => {
  const data = response(group(moreItems()));
  const result = trimGuidePayload(JSON.stringify(data), DEFAULT_CONFIG);
  assert.equal(result.trimmedItems, 1);
  assert.deepEqual(section(JSON.parse(result.text)), section(data).slice(0, 3));
  assert.deepEqual(JSON.parse(trimGuidePayload(JSON.stringify(data), { ...DEFAULT_CONFIG, cleanMenus: false }).text), data);
});

test('guide object trimming protects personal and unrecognized collapsible groups', () => {
  for (const protectedGroup of [
    group([...moreItems(), entry('TAB_SHORTS_CAIRO')]),
    group([...moreItems(), entry('SUBSCRIPTION', 'UC-channel', { thumbnail: {} })]),
    group([entry('YOUTUBE_ROUND', 'SPunlimited'), entry('MUSIC_CAIRO')], 'EXPAND_MORE'),
    group([entry('UNKNOWN'), entry('UNKNOWN_2'), entry('MUSIC_CAIRO')]),
  ]) {
    const data = response(protectedGroup);
    trimGuideObject(data, DEFAULT_CONFIG);
    assert.ok(section(data).some((item) => item.guideCollapsibleSectionEntryRenderer));
  }
});
