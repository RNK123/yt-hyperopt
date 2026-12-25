import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  trimWatchNextPayload,
  trimAccountMenuPayload,
  trimGuidePayload,
} from '../src/core/payload-trimmer.js';
import { DEFAULT_CONFIG, sanitizeConfig } from '../src/core/config.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { createStats } from '../src/core/stats.js';
import { CORE_BOOT_FILES, CORE_DEFERRED_FILES } from '../scripts/build.mjs';

test('payload-trimmer removes ads/shopping panels and caps sidebar while preserving continuation', () => {
  const results = [];
  for (let i = 0; i < 20; i++) {
    results.push({ compactVideoRenderer: { videoId: `v${i}` } });
  }
  results.push({ adSlotRenderer: { id: 'ad1' } });
  results.push({ continuationItemRenderer: { token: 'NEXT_SIDEBAR' } });

  const payload = {
    adSlots: [{ a: 1 }],
    playerAds: [{ b: 2 }],
    engagementPanels: [
      { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-structured-description' } },
      { engagementPanelSectionListRenderer: { panelIdentifier: 'shopping_panel_v1' } },
      { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-comments-section' } },
    ],
    contents: {
      twoColumnWatchNextResults: {
        secondaryResults: {
          secondaryResults: { results },
        },
      },
    },
  };

  const { text, trimmedItems } = trimWatchNextPayload(JSON.stringify(payload), {
    ...DEFAULT_CONFIG,
    maxInitialSidebarItems: 10,
  });

  const parsed = JSON.parse(text);
  assert.equal('adSlots' in parsed, false);
  assert.equal('playerAds' in parsed, false);
  assert.equal(parsed.engagementPanels.length, 2);
  const sec = parsed.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results;
  assert.equal(sec.length, 11); // 10 videos + 1 continuationItemRenderer
  assert.ok(sec[10].continuationItemRenderer);
  assert.ok(trimmedItems >= 14);
});

test('payload-trimmer trims 2026 nested itemSectionRenderer.contents while keeping continuation', () => {
  const nestedContents = [];
  for (let i = 0; i < 18; i++) {
    nestedContents.push({ lockupViewModel: { contentId: `v${i}` } });
  }
  nestedContents.push({ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'SIDE_CONT' } } } });

  const payload = {
    contents: {
      twoColumnWatchNextResults: {
        secondaryResults: {
          secondaryResults: {
            results: [{ itemSectionRenderer: { contents: nestedContents } }],
          },
        },
      },
    },
  };

  const { text, trimmedItems } = trimWatchNextPayload(JSON.stringify(payload), {
    ...DEFAULT_CONFIG,
    maxInitialSidebarItems: 8,
  });

  const parsed = JSON.parse(text);
  const secContents = parsed.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results[0].itemSectionRenderer.contents;
  assert.equal(secContents.length, 9); // 8 lockupViewModel + 1 continuationItemRenderer
  assert.ok(secContents[8].continuationItemRenderer);
  assert.equal(trimmedItems, 10);
});

test('trimAccountMenuPayload removes Studio, Your data, Help, Feedback and empty section while preserving all other items', () => {
  const payload = {
    actions: [
      {
        openPopupAction: {
          popup: {
            multiPageMenuRenderer: {
              style: 'MULTI_PAGE_MENU_STYLE_TYPE_SYSTEM',
              header: { activeAccountHeaderRenderer: { accountName: { simpleText: 'Eren1' } } },
              sections: [
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { title: { simpleText: 'Compte Google' }, icon: { iconType: 'GOOGLE' }, navigationEndpoint: { urlEndpoint: { url: 'https://myaccount.google.com/u/0?hl=fr' } } } },
                      { compactLinkRenderer: { title: { simpleText: 'Changer de compte' }, icon: { iconType: 'SWITCH_ACCOUNTS' }, serviceEndpoint: { signalServiceEndpoint: { actions: [{ getMultiPageMenuAction: {} }] } } } },
                      { compactLinkRenderer: { title: { simpleText: 'Centre pour la famille' }, icon: { iconType: 'SUPERVISED_USER_CIRCLE' }, navigationEndpoint: { urlEndpoint: { url: 'https://myaccount.google.com/family/details?hl=fr' } } } },
                      { compactLinkRenderer: { title: { simpleText: 'Se déconnecter' }, icon: { iconType: 'EXIT_TO_APP' }, navigationEndpoint: { commandMetadata: { webCommandMetadata: { url: '/logout' } } } } },
                    ],
                  },
                },
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { title: { simpleText: 'YouTube Studio' }, icon: { iconType: 'YOUTUBE_STUDIO' }, navigationEndpoint: { urlEndpoint: { url: 'https://studio.youtube.com/' } } } },
                      { compactLinkRenderer: { title: { simpleText: 'Achats et abonnements' }, icon: { iconType: 'MONETIZATION_ON' }, navigationEndpoint: { commandMetadata: { webCommandMetadata: { url: '/paid_memberships' } } } } },
                    ],
                  },
                },
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { title: { simpleText: 'Vos données dans YouTube' }, icon: { iconType: 'SHIELD_WITH_AVATAR' }, navigationEndpoint: { urlEndpoint: { url: 'https://myaccount.google.com/u/0/yourdata/youtube?hl=fr' } } } },
                      { toggleThemeCompactLinkRenderer: { label: { simpleText: 'Apparence' } } },
                      { compactLinkRenderer: { title: { simpleText: 'Langue' }, icon: { iconType: 'TRANSLATE' } } },
                      { compactLinkRenderer: { title: { simpleText: 'Mode restreint' }, icon: { iconType: 'ADMIN_PANEL_SETTINGS' } } },
                      { compactLinkRenderer: { title: { simpleText: 'Pays' }, icon: { iconType: 'LANGUAGE' } } },
                      { compactLinkRenderer: { title: { simpleText: 'Raccourcis clavier' }, icon: { iconType: 'KEYBOARD' }, serviceEndpoint: { signalServiceEndpoint: { actions: [{ signalAction: { signal: 'SHOW_KEYBOARD_SHORTCUT_DIALOG' } }] } } } },
                    ],
                  },
                },
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { title: { simpleText: 'Paramètres' }, icon: { iconType: 'SETTINGS_CAIRO' }, navigationEndpoint: { browseEndpoint: { browseId: 'SPaccount_overview' } } } },
                    ],
                  },
                },
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { title: { simpleText: 'Aide' }, icon: { iconType: 'HELP' }, serviceEndpoint: { signalServiceEndpoint: { actions: [{ signalAction: { signal: 'HELP' } }] } } } },
                      { compactLinkRenderer: { title: { simpleText: 'Envoyer des commentaires' }, icon: { iconType: 'FEEDBACK' }, serviceEndpoint: { signalServiceEndpoint: { actions: [{ sendFeedbackAction: { bucket: 'Kevlar' } }] } } } },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    ],
  };

  const raw = JSON.stringify(payload);
  assert.equal(trimAccountMenuPayload(raw, { ...DEFAULT_CONFIG, cleanMenus: false }).trimmedItems, 0);
  assert.equal(trimAccountMenuPayload(raw, { ...DEFAULT_CONFIG, enabled: false }).trimmedItems, 0);

  const { text, trimmedItems } = trimAccountMenuPayload(raw, DEFAULT_CONFIG);
  assert.equal(trimmedItems, 5);
  const mpm = JSON.parse(text).actions[0].openPopupAction.popup.multiPageMenuRenderer;
  assert.equal(mpm.header.activeAccountHeaderRenderer.accountName.simpleText, 'Eren1');
  assert.equal(mpm.sections.length, 4); // Empty Help/Feedback bottom section dropped
  const titles = mpm.sections.flatMap((s) =>
    s.multiPageMenuSectionRenderer.items.map(
      (i) => i.compactLinkRenderer?.title?.simpleText || i.toggleThemeCompactLinkRenderer?.label?.simpleText
    )
  );
  assert.deepEqual(titles, [
    'Compte Google',
    'Changer de compte',
    'Centre pour la famille',
    'Se déconnecter',
    'Achats et abonnements',
    'Apparence',
    'Langue',
    'Pays',
    'Raccourcis clavier',
    'Paramètres',
  ]);
});

test('trimAccountMenuPayload matches by endpoint/action fallback, _CAIRO suffix, and listItemViewModel', () => {
  const payload = {
    actions: [
      {
        openPopupAction: {
          popup: {
            multiPageMenuRenderer: {
              sections: [
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { icon: { iconType: 'RENAMED_1' }, navigationEndpoint: { urlEndpoint: { url: 'https://studio.youtube.com/channel/UC123' } } } },
                      { compactLinkRenderer: { icon: { iconType: 'RENAMED_2' }, navigationEndpoint: { urlEndpoint: { url: 'https://www.youtube.com/create_channel?upsell=studio' } } } },
                      { compactLinkRenderer: { icon: { iconType: 'RENAMED_3' }, navigationEndpoint: { urlEndpoint: { url: 'https://myaccount.google.com/u/1/yourdata/youtube?hl=en' } } } },
                      { compactLinkRenderer: { icon: { iconType: 'RENAMED_4' }, serviceEndpoint: { signalServiceEndpoint: { actions: [{ signalAction: { signal: 'HELP' } }] } } } },
                      { compactLinkRenderer: { icon: { iconType: 'RENAMED_5' }, navigationEndpoint: { userFeedbackEndpoint: {} } } },
                      { compactLinkRenderer: { icon: { iconType: 'HELP_CAIRO' } } },
                      { listItemViewModel: { leadingImage: { sources: [{ clientResource: { imageName: 'YOUTUBE_STUDIO_CAIRO' } }] } } },
                      { listItemViewModel: { rendererContext: { commandContext: { onTap: { innertubeCommand: { urlEndpoint: { url: 'https://myaccount.google.com/yourdata/youtube' } } } } } } },
                      { compactLinkRenderer: { title: { simpleText: 'Keep me' }, icon: { iconType: 'SETTINGS_CAIRO' } } },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    ],
  };
  const res = trimAccountMenuPayload(JSON.stringify(payload), DEFAULT_CONFIG);
  assert.equal(res.trimmedItems, 8);
  const kept = JSON.parse(res.text).actions[0].openPopupAction.popup.multiPageMenuRenderer.sections[0].multiPageMenuSectionRenderer.items;
  assert.equal(kept.length, 1);
  assert.equal(kept[0].compactLinkRenderer.title.simpleText, 'Keep me');
  assert.equal(trimAccountMenuPayload('{bad json multiPageMenuRenderer', DEFAULT_CONFIG).trimmedItems, 0);
});

test('trimGuidePayload removes Explore, More from YouTube, and Report history while protecting core, subscriptions, and You sections', () => {
  const payload = {
    items: [
      {
        guideSectionRenderer: {
          items: [
            { guideEntryRenderer: { formattedTitle: { simpleText: 'Accueil' }, icon: { iconType: 'TAB_HOME_CAIRO' }, navigationEndpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch' } } } },
            { guideEntryRenderer: { formattedTitle: { simpleText: 'Shorts' }, icon: { iconType: 'TAB_SHORTS_CAIRO' } } },
          ],
        },
      },
      {
        guideSubscriptionsSectionRenderer: {
          formattedTitle: { simpleText: 'Abonnements' },
          items: [
            { guideEntryRenderer: { formattedTitle: { simpleText: 'Music' }, thumbnail: { thumbnails: [{ url: 'https://yt3.ggpht.com/a' }] }, navigationEndpoint: { browseEndpoint: { browseId: 'UC-9-kyTW8ZkZNDHQJ6FgpwQ' } } } },
          ],
        },
      },
      {
        // Even a plain guideSectionRenderer with avatar subscriptions must be protected
        guideSectionRenderer: {
          formattedTitle: { simpleText: 'Abonnements' },
          items: [
            { guideEntryRenderer: { formattedTitle: { simpleText: 'Music' }, thumbnail: { thumbnails: [{ url: 'x' }] }, navigationEndpoint: { browseEndpoint: { browseId: 'UC-9-kyTW8ZkZNDHQJ6FgpwQ' } } } },
            { guideEntryRenderer: { formattedTitle: { simpleText: 'Gaming' }, thumbnail: { thumbnails: [{ url: 'y' }] }, navigationEndpoint: { browseEndpoint: { browseId: 'UCOpNcN46UbXVtpKMrmU4Abg' } } } },
          ],
        },
      },
      {
        // Signed-in "Vous" section keeps core items while removing Vos vidéos and Films et séries TV
        guideSectionRenderer: {
          formattedTitle: { simpleText: 'Vous' },
          items: [
            { guideEntryRenderer: { formattedTitle: { simpleText: 'Historique' }, navigationEndpoint: { browseEndpoint: { browseId: 'FEhistory' } } } },
            { guideEntryRenderer: { formattedTitle: { simpleText: 'Vos vidéos' }, icon: { iconType: 'MY_VIDEOS_CAIRO' }, navigationEndpoint: { urlEndpoint: { url: 'https://studio.youtube.com/channel/UC1/videos' } } } },
            { guideEntryRenderer: { formattedTitle: { simpleText: 'Vos films' }, icon: { iconType: 'CLAPPERBOARD_CAIRO' }, navigationEndpoint: { browseEndpoint: { browseId: 'FEstorefront' } } } },
            {
              guideCollapsibleSectionEntryRenderer: {
                sectionItems: [
                  { guideEntryRenderer: { formattedTitle: { simpleText: 'Téléchargements' }, navigationEndpoint: { browseEndpoint: { browseId: 'FEdownloads' } } } },
                  { guideEntryRenderer: { formattedTitle: { simpleText: 'Vos vidéos' }, navigationEndpoint: { browseEndpoint: { browseId: 'FEmy_videos' } } } },
                  { guideEntryRenderer: { formattedTitle: { simpleText: 'Films et séries TV' }, navigationEndpoint: { commandMetadata: { webCommandMetadata: { url: '/feed/storefront?bp=ogUCKAE%3D' } } } } },
                ],
              },
            },
          ],
        },
      },
      {
        guideSectionRenderer: {
          formattedTitle: { simpleText: 'Explorer' },
          items: [
            { guideEntryRenderer: { formattedTitle: { simpleText: 'Musique' }, icon: { iconType: 'MUSIC_CAIRO' }, navigationEndpoint: { browseEndpoint: { browseId: 'UC-9-kyTW8ZkZNDHQJ6FgpwQ' } } } },
            { guideEntryRenderer: { formattedTitle: { simpleText: 'Films et séries TV' }, icon: { iconType: 'CLAPPERBOARD_CAIRO' }, navigationEndpoint: { browseEndpoint: { browseId: 'FEstorefront' } } } },
            { guideEntryRenderer: { formattedTitle: { simpleText: 'Direct' }, icon: { iconType: 'LIVE_CAIRO' }, navigationEndpoint: { browseEndpoint: { browseId: 'UC4R8DWoMoI7CAwX8_LjQHig' } } } },
            {
              guideCollapsibleEntryRenderer: {
                expandableItems: [
                  { guideEntryRenderer: { formattedTitle: { simpleText: 'Jeux vidéo' }, icon: { iconType: 'GAMING_LOGO_CAIRO' }, navigationEndpoint: { browseEndpoint: { browseId: 'UCOpNcN46UbXVtpKMrmU4Abg' } } } },
                  { guideEntryRenderer: { formattedTitle: { simpleText: 'Podcasts' }, icon: { iconType: 'BROADCAST_CAIRO' }, navigationEndpoint: { browseEndpoint: { browseId: 'FEpodcasts_destination' } } } },
                  { guideEntryRenderer: { formattedTitle: { simpleText: 'Jeux intégrés' }, icon: { iconType: 'PLAYABLES_LOGO_CAIRO' }, navigationEndpoint: { browseEndpoint: { browseId: 'FEmini_app_destination' } } } },
                  { guideEntryRenderer: { formattedTitle: { simpleText: 'Souscriptions' }, icon: { iconType: 'SPONSORSHIP_STAR' }, navigationEndpoint: { browseEndpoint: { browseId: 'FEchannel_memberships' } } } },
                ],
              },
            },
          ],
        },
      },
      {
        guideSectionRenderer: {
          formattedTitle: { simpleText: 'Autres contenus YouTube' },
          items: [
            { guideEntryRenderer: { formattedTitle: { simpleText: 'YouTube Premium' }, icon: { iconType: 'YOUTUBE_ROUND' }, navigationEndpoint: { browseEndpoint: { browseId: 'SPunlimited' } } } },
            { guideEntryRenderer: { formattedTitle: { simpleText: 'YouTube Music' }, icon: { iconType: 'YOUTUBE_MUSIC' }, navigationEndpoint: { urlEndpoint: { url: 'https://music.youtube.com/' } } } },
            { guideEntryRenderer: { formattedTitle: { simpleText: 'YouTube Kids' }, icon: { iconType: 'YOUTUBE_KIDS_ROUND' }, navigationEndpoint: { urlEndpoint: { url: 'https://www.youtubekids.com/?source=youtube_web' } } } },
            { guideEntryRenderer: { formattedTitle: { simpleText: 'YouTube Labs' }, icon: { iconType: 'YOUTUBE_LABS_RED_LOGO' }, navigationEndpoint: { browseEndpoint: { browseId: 'SPyoutube_labs' } } } },
          ],
        },
      },
      {
        guideSectionRenderer: {
          items: [
            { guideEntryRenderer: { formattedTitle: { simpleText: 'Signalements' }, icon: { iconType: 'FLAG_CAIRO' }, navigationEndpoint: { browseEndpoint: { browseId: 'SPreport_history' }, commandMetadata: { webCommandMetadata: { url: '/reporthistory' } } } } },
          ],
        },
      },
      {
        // Mixed utility section keeps Paramètres while removing Signalements
        guideSectionRenderer: {
          items: [
            { guideEntryRenderer: { formattedTitle: { simpleText: 'Paramètres' }, icon: { iconType: 'SETTINGS_CAIRO' }, navigationEndpoint: { browseEndpoint: { browseId: 'SPaccount_overview' } } } },
            { guideEntryRenderer: { formattedTitle: { simpleText: 'Signalements' }, navigationEndpoint: { commandMetadata: { webCommandMetadata: { url: '/reporthistory' } } } } },
          ],
        },
      },
    ],
  };

  const raw = JSON.stringify({
    ...payload,
    footer: { guideFooterRenderer: { copyright: { simpleText: '© 2026 Google LLC' } } },
  });
  assert.equal(trimGuidePayload(raw, { ...DEFAULT_CONFIG, cleanMenus: false }).trimmedItems, 0);

  const { text, trimmedItems } = trimGuidePayload(raw, DEFAULT_CONFIG);
  assert.equal(trimmedItems, 15); // 4 Vous (2 direct + 2 collapsible) + 4 Explore + 4 More from YT + 1 standalone Report + 1 mixed Report + 1 footer
  const parsed = JSON.parse(text);
  assert.equal(parsed.footer, undefined);
  const items = parsed.items;
  assert.equal(items.length, 5);
  assert.ok(items[0].guideSectionRenderer);
  assert.ok(items[1].guideSubscriptionsSectionRenderer);
  assert.equal(items[2].guideSectionRenderer.formattedTitle.simpleText, 'Abonnements');
  assert.equal(items[3].guideSectionRenderer.formattedTitle.simpleText, 'Vous');
  assert.equal(items[3].guideSectionRenderer.items.length, 2);
  assert.equal(items[3].guideSectionRenderer.items[0].guideEntryRenderer.formattedTitle.simpleText, 'Historique');
  assert.equal(items[3].guideSectionRenderer.items[1].guideCollapsibleSectionEntryRenderer.sectionItems.length, 1);
  assert.equal(
    items[3].guideSectionRenderer.items[1].guideCollapsibleSectionEntryRenderer.sectionItems[0].guideEntryRenderer.formattedTitle.simpleText,
    'Téléchargements'
  );
  assert.equal(items[4].guideSectionRenderer.items.length, 1);
  assert.equal(items[4].guideSectionRenderer.items[0].guideEntryRenderer.formattedTitle.simpleText, 'Paramètres');
});

test('guide/menu trimming is bundled in core-deferred.js and content.css hides ytd-guide-renderer #footer', () => {
  assert.equal(CORE_BOOT_FILES.includes('src/core/payload-trimmer/menus.js'), false);
  assert.equal(CORE_BOOT_FILES.includes('src/core/page-load-accelerator/menu-height.js'), false);
  assert.equal(CORE_DEFERRED_FILES.includes('src/core/payload-trimmer/menus.js'), true);
  assert.equal(CORE_DEFERRED_FILES.includes('src/core/page-load-accelerator/menu-height.js'), true);
  const css = fs.readFileSync(new URL('../extension/content.css', import.meta.url), 'utf8');
  assert.match(css, /html\[data-ytho-cleanmenus="1"\]\s+ytd-guide-renderer\s+#footer\s*\{\s*display:\s*none\s*!important;/);
});

test('page-load-accelerator trims menu JSON live, toggles cleanMenus cleanly, handles binary request bodies, and skips protobuf', async () => {
  assert.equal(sanitizeConfig({ configVersion: 10 }).cleanMenus, true);

  const menuRaw = JSON.stringify({
    actions: [
      {
        openPopupAction: {
          popup: {
            multiPageMenuRenderer: {
              sections: [
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { title: { simpleText: 'Studio' }, icon: { iconType: 'YOUTUBE_STUDIO' } } },
                      { compactLinkRenderer: { title: { simpleText: 'Paramètres' }, icon: { iconType: 'SETTINGS_CAIRO' } } },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    ],
  });

  let fetchCalls = 0;
  let nextContentType = 'application/json; charset=UTF-8';
  let nextBody = menuRaw;
  class MockResp {
    constructor(body, init = {}) {
      this._body = body;
      this.status = init.status ?? 200;
      this.statusText = init.statusText ?? 'OK';
      this._ct = init.headers?.['Content-Type'] || nextContentType;
      this.headers = { get: (k) => (String(k).toLowerCase() === 'content-type' ? this._ct : null) };
    }
    clone() { return new MockResp(this._body, { status: this.status, headers: { 'Content-Type': this._ct } }); }
    async text() { return this._body; }
  }

  const cfg = { ...DEFAULT_CONFIG, cdnPreconnect: false, cleanMenus: true };
  const stats = createStats();
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/' },
    Response: MockResp,
    fetch: async () => {
      fetchCalls += 1;
      return new MockResp(nextBody);
    },
  };
  const doc = { head: { appendChild: () => {} }, createElement: () => ({}), addEventListener: () => {} };
  const handle = installPageLoadAccelerator({
    win,
    doc,
    config: cfg,
    stats,
    natives: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
  });

  // 1. Trims JSON menu response when cleanMenus is enabled
  const r1 = JSON.parse(await (await win.fetch('https://www.youtube.com/youtubei/v1/account/account_menu', { method: 'POST', body: '{}' })).text());
  assert.equal(r1.actions[0].openPopupAction.popup.multiPageMenuRenderer.sections[0].multiPageMenuSectionRenderer.items.length, 1);
  assert.equal(fetchCalls, 1);

  // 2. Toggle cleanMenus off -> returns original unfiltered items
  cfg.cleanMenus = false;
  handle.updateConfig(new Set(['cleanMenus']));
  const r2 = JSON.parse(await (await win.fetch('https://www.youtube.com/youtubei/v1/account/account_menu', { method: 'POST', body: '{}' })).text());
  assert.equal(r2.actions[0].openPopupAction.popup.multiPageMenuRenderer.sections[0].multiPageMenuSectionRenderer.items.length, 2);
  assert.equal(fetchCalls, 2);

  // 3. Re-enable cleanMenus and send Uint8Array body -> still trims
  cfg.cleanMenus = true;
  handle.updateConfig(new Set(['cleanMenus']));
  const r3 = JSON.parse(await (await win.fetch('https://www.youtube.com/youtubei/v1/account/account_menu', { method: 'POST', body: new Uint8Array([1, 2]) })).text());
  assert.equal(r3.actions[0].openPopupAction.popup.multiPageMenuRenderer.sections[0].multiPageMenuSectionRenderer.items.length, 1);
  assert.equal(fetchCalls, 3);

  // 4. Non-JSON protobuf response passes through untouched
  nextContentType = 'application/x-protobuf';
  nextBody = 'RAW_PROTO_BYTES';
  const r4 = await (await win.fetch('https://www.youtube.com/youtubei/v1/account/account_menu', { method: 'POST', body: '{}' })).text();
  assert.equal(r4, 'RAW_PROTO_BYTES');
});

test('account menu spinner sizing estimates trimmed height, refines from rendered DOM without touching submenus, persists across reloads, and clears when disabled', async () => {
  const accountPayload = {
    actions: [
      {
        openPopupAction: {
          popup: {
            multiPageMenuRenderer: {
              style: 'MULTI_PAGE_MENU_STYLE_TYPE_ACCOUNT',
              header: {
                activeAccountHeaderRenderer: {
                  accountName: { simpleText: 'Eren1' },
                  channelHandle: { simpleText: '@eren1' },
                  manageAccountTitle: { runs: [{ text: 'Afficher votre chaîne' }] },
                },
              },
              sections: [
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { icon: { iconType: 'GOOGLE' } } },
                      { compactLinkRenderer: { icon: { iconType: 'SWITCH_ACCOUNTS' } } },
                      { compactLinkRenderer: { icon: { iconType: 'SUPERVISED_USER_CIRCLE' } } },
                      { compactLinkRenderer: { icon: { iconType: 'EXIT_TO_APP' } } },
                    ],
                  },
                },
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { icon: { iconType: 'YOUTUBE_STUDIO' } } },
                      { compactLinkRenderer: { icon: { iconType: 'MONETIZATION_ON' } } },
                    ],
                  },
                },
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { icon: { iconType: 'SHIELD_WITH_AVATAR' } } },
                      { toggleThemeCompactLinkRenderer: {} },
                      { compactLinkRenderer: { icon: { iconType: 'TRANSLATE' } } },
                      { compactLinkRenderer: { icon: { iconType: 'ADMIN_PANEL_SETTINGS' } } },
                      { compactLinkRenderer: { icon: { iconType: 'LANGUAGE' } } },
                      { compactLinkRenderer: { icon: { iconType: 'KEYBOARD' } } },
                    ],
                  },
                },
                {
                  multiPageMenuSectionRenderer: {
                    items: [{ compactLinkRenderer: { icon: { iconType: 'SETTINGS_CAIRO' } } }],
                  },
                },
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { icon: { iconType: 'HELP' } } },
                      { compactLinkRenderer: { icon: { iconType: 'FEEDBACK' } } },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    ],
  };

  const trimmedAccount = trimAccountMenuPayload(JSON.stringify(accountPayload), DEFAULT_CONFIG);
  assert.equal(trimmedAccount.trimmedItems, 5);
  assert.equal(trimmedAccount.menuStyle, 'account');
  assert.equal(trimmedAccount.estimatedHeight, 572);

  const systemPayload = {
    actions: [
      {
        openPopupAction: {
          popup: {
            multiPageMenuRenderer: {
              style: 'MULTI_PAGE_MENU_STYLE_TYPE_SYSTEM',
              sections: [
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { icon: { iconType: 'SHIELD_WITH_AVATAR' } } },
                      { toggleThemeCompactLinkRenderer: {} },
                      { compactLinkRenderer: { icon: { iconType: 'TRANSLATE' } } },
                      { compactLinkRenderer: { icon: { iconType: 'ADMIN_PANEL_SETTINGS' } } },
                      { compactLinkRenderer: { icon: { iconType: 'LANGUAGE' } } },
                      { compactLinkRenderer: { icon: { iconType: 'KEYBOARD' } } },
                    ],
                  },
                },
                {
                  multiPageMenuSectionRenderer: {
                    items: [{ compactLinkRenderer: { icon: { iconType: 'SETTINGS_CAIRO' } } }],
                  },
                },
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { icon: { iconType: 'HELP' } } },
                      { compactLinkRenderer: { icon: { iconType: 'FEEDBACK' } } },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    ],
  };
  const trimmedSystem = trimAccountMenuPayload(JSON.stringify(systemPayload), DEFAULT_CONFIG);
  assert.equal(trimmedSystem.trimmedItems, 4);
  assert.equal(trimmedSystem.menuStyle, 'system');
  assert.equal(trimmedSystem.estimatedHeight, 233);

  function makeStorage() {
    const store = new Map();
    return {
      get length() { return store.size; },
      key: (i) => [...store.keys()][i] ?? null,
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
  }

  const localStorage = makeStorage();
  const sessionStorage = makeStorage();
  const cssVars = new Map();
  const scheduledCbs = [];
  const mockMenu = {
    covered: false,
    offsetHeight: 604,
    data: { showLoadingSpinner: false },
    querySelector(sel) {
      if (sel === '#spinner') return { hidden: true };
      if (sel === '#submenu') return { hidden: true };
      if (sel === '#container') return { hidden: false, scrollHeight: 500, clientHeight: 500 };
      if (sel === '#header') return { hidden: false, offsetHeight: 104 };
      return null;
    },
  };

  class MockResp {
    constructor(body) {
      this._body = body;
      this.status = 200;
      this.statusText = 'OK';
      this.headers = { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) };
    }
    clone() { return new MockResp(this._body); }
    async text() { return this._body; }
  }

  const cfg = { ...DEFAULT_CONFIG, cdnPreconnect: false, apiResponseCache: true, cleanMenus: true };
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/' },
    ytcfg: { data_: { LOGGED_IN: true, SESSION_INDEX: '0', DELEGATED_SESSION_ID: '', HL: 'fr', GL: 'FR' } },
    localStorage,
    sessionStorage,
    Response: MockResp,
    addEventListener: () => {},
    fetch: async () => new MockResp(JSON.stringify(accountPayload)),
  };
  const doc = {
    readyState: 'complete',
    head: { appendChild: () => {} },
    documentElement: {
      style: {
        setProperty: (k, v) => cssVars.set(k, v),
        removeProperty: (k) => cssVars.delete(k),
      },
    },
    querySelector: (sel) =>
      sel === 'ytd-multi-page-menu-renderer[menu-style="multi-page-menu-style-type-account"]' ? mockMenu : null,
    createElement: () => ({}),
    addEventListener: () => {},
  };

  const handle = installPageLoadAccelerator({
    win,
    doc,
    config: cfg,
    stats: createStats(),
    natives: {
      setTimeout: (fn) => { scheduledCbs.push(fn); return scheduledCbs.length; },
      clearTimeout: () => {},
    },
  });

  // 1. Account menu fetch immediately sets estimated height, then DOM measurement refines to exact rendered offsetHeight (604px)
  await win.fetch('https://www.youtube.com/youtubei/v1/account/account_menu', { method: 'POST', body: '{}' });
  assert.equal(cssVars.get('--ytho-account-menu-h'), '572px');
  while (scheduledCbs.length) scheduledCbs.shift()();
  assert.equal(cssVars.get('--ytho-account-menu-h'), '604px');

  // 2. Covered submenu must NOT overwrite account menu height
  mockMenu.covered = true;
  mockMenu.offsetHeight = 260;
  await win.fetch('https://www.youtube.com/youtubei/v1/account/account_menu', { method: 'POST', body: '{}' });
  while (scheduledCbs.length) scheduledCbs.shift()();
  assert.equal(cssVars.get('--ytho-account-menu-h'), '604px');

  // 3. New page boot restores persisted exact height (604px) immediately at document_start before any click
  const cssVars2 = new Map();
  installPageLoadAccelerator({
    win: { ...win, fetch: async () => new MockResp('{}') },
    doc: {
      ...doc,
      documentElement: {
        style: {
          setProperty: (k, v) => cssVars2.set(k, v),
          removeProperty: (k) => cssVars2.delete(k),
        },
      },
    },
    config: { ...cfg },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout: () => {} },
  });
  assert.equal(cssVars2.get('--ytho-account-menu-h'), '604px');

  // 4. Disabling cleanMenus clears the CSS custom properties cleanly
  cfg.cleanMenus = false;
  handle.updateConfig(new Set(['cleanMenus']));
  assert.equal(cssVars.has('--ytho-account-menu-h'), false);
});

test('account menu in-memory cache hits, varies context, handles Request-like objects, invalidates, and bypasses binary bodies', async () => {
  const menuRaw = JSON.stringify({
    actions: [
      {
        openPopupAction: {
          popup: {
            multiPageMenuRenderer: {
              sections: [
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { title: { simpleText: 'Studio' }, icon: { iconType: 'YOUTUBE_STUDIO' } } },
                      { compactLinkRenderer: { title: { simpleText: 'Paramètres' }, icon: { iconType: 'SETTINGS_CAIRO' } } },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    ],
  });

  let fetchCalls = 0;
  let nextBody = menuRaw;
  class MockResp {
    constructor(body, init = {}) {
      this._body = body;
      this.status = init.status ?? 200;
      this.statusText = init.statusText ?? 'OK';
      this._ct = init.headers?.['Content-Type'] || 'application/json; charset=UTF-8';
      this.headers = { get: (k) => (String(k).toLowerCase() === 'content-type' ? this._ct : null) };
    }
    async text() { return this._body; }
  }

  const cfg = { ...DEFAULT_CONFIG, cdnPreconnect: false, cleanMenus: true };
  const stats = createStats();
  const winListeners = new Map();
  const docListeners = new Map();
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/' },
    ytcfg: { data_: { LOGGED_IN: true, SESSION_INDEX: '0', DELEGATED_SESSION_ID: '', HL: 'fr', GL: 'FR' } },
    Response: MockResp,
    documentElement: undefined,
    addEventListener: (type, cb) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(cb);
    },
    fetch: async () => {
      fetchCalls += 1;
      return new MockResp(nextBody);
    },
  };
  const doc = {
    readyState: 'complete',
    head: { appendChild: () => {} },
    documentElement: {
      hasAttribute: (n) => n === 'dark' ? false : false,
      style: { setProperty: () => {}, removeProperty: () => {} },
    },
    createElement: () => ({}),
    querySelector: () => null,
    addEventListener: (type, cb) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(cb);
    },
  };
  const handle = installPageLoadAccelerator({
    win,
    doc,
    config: cfg,
    stats,
    natives: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
  });

  const url = 'https://www.youtube.com/youtubei/v1/account/account_menu';

  // First POST fetches and trims
  await win.fetch(url, { method: 'POST', body: JSON.stringify({ context: { clickTracking: 'a' }, foo: 1 }) });
  assert.equal(fetchCalls, 1);

  // Repeat POST with varying context.clickTracking hits cache (no fetch)
  await win.fetch(url, { method: 'POST', body: JSON.stringify({ context: { clickTracking: 'b' }, foo: 1 }) });
  assert.equal(fetchCalls, 1);

  // Request-like object with no init.body (gzipped) caches by headers
  const reqLike = {
    url: 'https://www.youtube.com/youtubei/v1/account/account_menu',
    method: 'POST',
    headers: {
      get: (k) => {
        const l = String(k).toLowerCase();
        if (l === 'content-type') return 'application/json';
        if (l === 'content-encoding') return 'gzip';
        return '';
      },
    },
  };
  await win.fetch(reqLike);
  assert.equal(fetchCalls, 2);
  await win.fetch({ ...reqLike, headers: reqLike.headers });
  assert.equal(fetchCalls, 2);

  // Binary body bypasses cache (fetch occurs, not cached)
  await win.fetch(url, { method: 'POST', body: new Uint8Array([1, 2]) });
  assert.equal(fetchCalls, 3);

  // Invalidate via click inside menu
  const menuTarget = { closest: (sel) => (sel === 'ytd-multi-page-menu-renderer' ? {} : null) };
  for (const cb of docListeners.get('click') || []) cb({ type: 'click', target: menuTarget });
  await win.fetch(url, { method: 'POST', body: JSON.stringify({ context: { clickTracking: 'c' }, foo: 1 }) });
  assert.equal(fetchCalls, 4);

  // Invalidate via yt-navigate-finish
  // Re-cache
  await win.fetch(url, { method: 'POST', body: JSON.stringify({ context: { clickTracking: 'd' }, foo: 1 }) });
  const beforeNav = fetchCalls;
  for (const cb of winListeners.get('yt-navigate-finish') || []) cb();
  await win.fetch(url, { method: 'POST', body: JSON.stringify({ context: { clickTracking: 'e' }, foo: 1 }) });
  assert.equal(fetchCalls, beforeNav + 1);

  // Invalidate via pagehide
  const beforePh = fetchCalls;
  for (const cb of winListeners.get('pagehide') || []) cb();
  await win.fetch(url, { method: 'POST', body: JSON.stringify({ context: { clickTracking: 'f' }, foo: 1 }) });
  assert.equal(fetchCalls, beforePh + 1);

  // Invalidate via cleanMenus toggle
  const beforeToggle = fetchCalls;
  cfg.cleanMenus = false;
  handle.updateConfig(new Set(['cleanMenus']));
  cfg.cleanMenus = true;
  handle.updateConfig(new Set(['cleanMenus']));
  await win.fetch(url, { method: 'POST', body: JSON.stringify({ context: { clickTracking: 'g' }, foo: 1 }) });
  assert.equal(fetchCalls, beforeToggle + 1);
});
