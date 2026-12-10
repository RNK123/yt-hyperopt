import test from 'node:test';
import assert from 'node:assert/strict';
import { installYtcfgPatcher, patchSerializedPlayerFlags } from '../src/core/ytcfg-patcher.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

test('ytcfg-patcher patches 2026 EXPERIMENT_FLAGS, top-level caps, ytcfg.d(), and WEB_PLAYER_CONTEXT_CONFIGS', () => {
  const win = {};
  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();

  installYtcfgPatcher({ win, config, stats });

  const store = {
    ELEMENT_POOL_DEFAULT_CAP: 75,
    VISIBILITY_TIME_BETWEEN_JOBS_MS: 100,
    EXPERIMENT_FLAGS: {
      kevlar_watch_cinematics: true,
      web_animated_actions_v2: true,
      kevlar_tuner_scheduler_soft_state_timer_ms: 800,
      web_page_transition_watch_next_enter_ms: 200,
      web_concurrent_inline_playback_max_players: 12,
      compress_gel: true,
      wil_icon_render_when_idle: true,
      web_streaming_watch: true,
      web_streaming_watch_delay_400: true,
      desktop_delay_player_resizing: true,
      wug_networking_gzip_request: true,
    },
    WEB_PLAYER_CONTEXT_CONFIGS: {
      WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH: {
        enableCsiLogging: true,
        cinematicSettingsAvailable: true,
        serializedExperimentFlags: 'html5_log_meminfo=true&html5_vod_stop_request_when_buffer_to_end=false',
      },
    },
  };

  win.ytcfg = {
    d: () => store,
    set(k, v) {
      if (typeof k === 'object') Object.assign(store, k);
      else store[k] = v;
    },
  };

  assert.equal(DEFAULT_CONFIG.elementPoolCap, 40);
  assert.equal(store.ELEMENT_POOL_DEFAULT_CAP, 40);
  assert.equal(store.VISIBILITY_TIME_BETWEEN_JOBS_MS, 100);
  assert.equal(store.EXPERIMENT_FLAGS.kevlar_watch_cinematics, false);
  assert.equal(store.EXPERIMENT_FLAGS.web_animated_actions_v2, false);
  assert.equal(store.EXPERIMENT_FLAGS.kevlar_tuner_scheduler_soft_state_timer_ms, 800);
  assert.equal(store.EXPERIMENT_FLAGS.web_enable_prefetch_watch_next, undefined);
  assert.equal(store.EXPERIMENT_FLAGS.web_streaming_watch_delay_400, false);
  assert.equal(store.EXPERIMENT_FLAGS.web_page_transition_watch_next_enter_ms, 0);
  assert.equal(store.EXPERIMENT_FLAGS.web_page_transition_watch_enter_ms, 0);
  assert.equal(store.EXPERIMENT_FLAGS.web_thumbnail_to_watch_transition, false);
  assert.equal(store.EXPERIMENT_FLAGS.web_thumbnail_to_watch_transition_continuous, false);
  assert.equal(store.EXPERIMENT_FLAGS.desktop_delay_player_resizing, true);
  assert.equal(store.EXPERIMENT_FLAGS.prefetch_coordinator_max_inflight_requests, 3);
  assert.equal(store.EXPERIMENT_FLAGS.web_imp_prefetch_hover_delay_ms, 30);
  assert.equal(store.EXPERIMENT_FLAGS.web_imp_prefetch_pointer_intent_settle_delay_ms, 30);
  assert.equal(store.EXPERIMENT_FLAGS.web_watch_clear_data_on_page_dispose, undefined);
  assert.equal(store.EXPERIMENT_FLAGS.web_attributed_string_unmonitor_visibility_on_unmount, true);
  assert.equal(store.EXPERIMENT_FLAGS.web_concurrent_inline_playback_max_players, 1);
  assert.equal(store.EXPERIMENT_FLAGS.compress_gel, false);
  assert.equal(store.EXPERIMENT_FLAGS.logging_avoid_blocking_during_navigation, true);
  assert.equal(store.EXPERIMENT_FLAGS.wil_icon_load_immediately, undefined);
  assert.equal(store.EXPERIMENT_FLAGS.wil_icon_render_when_idle, true);
  assert.equal(store.EXPERIMENT_FLAGS.defer_overlays, undefined);
  assert.equal(store.EXPERIMENT_FLAGS.defer_menus, undefined);
  assert.equal(store.EXPERIMENT_FLAGS.web_watch_stop_scheduler_on_player_response, undefined);
  assert.equal(store.EXPERIMENT_FLAGS.web_shorts_stop_scheduler_on_player_response, false);
  assert.equal(store.EXPERIMENT_FLAGS.mweb_shorts_stop_scheduler_on_player_response, false);
  assert.equal(store.EXPERIMENT_FLAGS.web_shorts_overlay_render_priority, 'IMMEDIATE');
  assert.equal(store.EXPERIMENT_FLAGS.web_shorts_cow_defer_overlay_until_playback, false);
  assert.equal(store.EXPERIMENT_FLAGS.web_shorts_cow_overlay_defer_max_ms, 0);
  assert.equal(store.EXPERIMENT_FLAGS.web_seeded_shorts_idle_initial_data, false);
  assert.equal(store.EXPERIMENT_FLAGS.web_shorts_show_overlay_when_rendering_finished, false);
  assert.equal(store.EXPERIMENT_FLAGS.web_shorts_fade_overlay, false);
  assert.equal(store.EXPERIMENT_FLAGS.web_streaming_watch, true);
  assert.equal(store.EXPERIMENT_FLAGS.mweb_streaming_watch, undefined);
  assert.equal(store.EXPERIMENT_FLAGS.wug_networking_gzip_request, true);

  const wp = store.WEB_PLAYER_CONTEXT_CONFIGS.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH;
  assert.equal(wp.enableCsiLogging, false);
  assert.equal(wp.cinematicSettingsAvailable, false);
  assert.ok(wp.serializedExperimentFlags.includes('html5_log_meminfo=false'));
  assert.ok(wp.serializedExperimentFlags.includes('html5_vod_stop_request_when_buffer_to_end=true'));
  assert.ok(stats.ytcfgFlagsPatched >= 20);

  win.ytcfg.set('EXPERIMENT_FLAGS', { kevlar_watch_cinematics: true });
  assert.equal(store.EXPERIMENT_FLAGS.kevlar_watch_cinematics, false);

  // Repeated unrelated ytcfg.set() must NOT re-patch WEB_PLAYER_CONTEXT_CONFIGS (WeakMap memoization)
  const patchedBefore = stats.ytcfgFlagsPatched;
  win.ytcfg.set('OTHER_KEY', 'val');
  assert.equal(stats.ytcfgFlagsPatched, patchedBefore);

  const ser = patchSerializedPlayerFlags('a=1&b=2', { b: '3', c: '4' });
  assert.equal(ser.changed, 2);
  assert.equal(ser.text, 'a=1&b=3&c=4');
});

test('ytcfg-patcher patches Ultra-Fast Seek flags in WEB_PLAYER_CONTEXT_CONFIGS', () => {
  const win = {
    ytcfg: {
      data_: {
        EXPERIMENT_FLAGS: {},
        WEB_PLAYER_CONTEXT_CONFIGS: {
          WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH: {
            serializedExperimentFlags: 'html5_min_startup_buffered_media_duration_secs=1.2',
          },
        },
      },
      d() {
        return this.data_;
      },
    },
  };
  const config = {
    enabled: true,
    patchYtcfg: true,
    instantWatchPaint: true,
    warpHydrationBoost: true,
    disableHeavyTransitions: true,
    silenceTelemetry: true,
  };
  const stats = { ytcfgFlagsPatched: 0 };
  installYtcfgPatcher({ win, config, stats });

  const serialized =
    win.ytcfg.data_.WEB_PLAYER_CONTEXT_CONFIGS.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH
      .serializedExperimentFlags;
  // Must preserve YouTube's native startup buffer threshold (1.2s) to prevent premature playback + double-start on refresh
  assert.ok(serialized.includes('html5_min_startup_buffered_media_duration_secs=1.2'));
  assert.ok(!serialized.includes('html5_onesie_defer_content_loader_ms='));
  assert.ok(serialized.includes('html5_reset_backoff_on_user_seek=true'));
  assert.ok(serialized.includes('html5_reset_rate_limiter_on_user_seek=true'));
  assert.ok(serialized.includes('html5_min_readbehind_secs=20'));
  assert.ok(serialized.includes('html5_min_readbehind_cap_secs=30'));
  assert.ok(serialized.includes('unified_seek_reveal_duration_ms=0'));
  assert.ok(serialized.includes('unified_seek_shrink_duration_ms=0'));
  assert.ok(serialized.includes('unified_seek_bounce_duration_ms=0'));
  assert.ok(serialized.includes('web_player_seek_overlay_linger_duration=250'));
  assert.ok(serialized.includes('web_player_hide_fine_scrubbing_edu=true'));
  assert.ok(serialized.includes('html5_sabr_csdai_seek_log=false'));
});

test('ytcfg-patcher patches web_frosted_glass=false and web_player_frosted_glass_blur_radius_float=0.0 under reduceBlurFilters', () => {
  const win = {
    ytcfg: {
      data_: {
        EXPERIMENT_FLAGS: { web_frosted_glass: true },
        WEB_PLAYER_CONTEXT_CONFIGS: {
          WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH: {
            serializedExperimentFlags: 'web_player_frosted_glass_blur_radius_float=16',
          },
        },
      },
      d() {
        return this.data_;
      },
    },
  };
  const config = {
    enabled: true,
    patchYtcfg: true,
    reduceBlurFilters: true,
  };
  const stats = { ytcfgFlagsPatched: 0 };
  installYtcfgPatcher({ win, config, stats });

  assert.equal(win.ytcfg.data_.EXPERIMENT_FLAGS.web_frosted_glass, false);
  const serialized =
    win.ytcfg.data_.WEB_PLAYER_CONTEXT_CONFIGS.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH
      .serializedExperimentFlags;
  assert.ok(serialized.includes('web_player_frosted_glass_blur_radius_float=0.0'));
});

test('ytcfg-patcher disables externalFullscreen on WEB_PLAYER_CONTEXT_CONFIGS when fastFullscreen is enabled', () => {
  const makeWin = () => ({
    ytcfg: {
      data_: {
        WEB_PLAYER_CONTEXT_CONFIGS: {
          WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH: {
            externalFullscreen: true,
            serializedExperimentFlags: '',
          },
        },
      },
      d() {
        return this.data_;
      },
    },
  });

  const winOn = makeWin();
  installYtcfgPatcher({
    win: winOn,
    config: { enabled: true, patchYtcfg: true, fastFullscreen: true },
    stats: { ytcfgFlagsPatched: 0 },
  });
  assert.equal(
    winOn.ytcfg.data_.WEB_PLAYER_CONTEXT_CONFIGS.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH.externalFullscreen,
    false
  );

  const winOff = makeWin();
  installYtcfgPatcher({
    win: winOff,
    config: { enabled: true, patchYtcfg: true, fastFullscreen: false },
    stats: { ytcfgFlagsPatched: 0 },
  });
  assert.equal(
    winOff.ytcfg.data_.WEB_PLAYER_CONTEXT_CONFIGS.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH.externalFullscreen,
    true
  );
});

test('ytcfg-patcher applies v9.8 telemetry and cinematic ambient flags without forbidden flags', () => {
  const ytcfg = {
    data_: {
      EXPERIMENT_FLAGS: {},
      WEB_PLAYER_CONTEXT_CONFIGS: {},
    },
    get(k) { return this.data_[k]; },
    set(k, v) { this.data_[k] = v; },
  };
  const win = { ytcfg };
  installYtcfgPatcher({ win, config: { ...DEFAULT_CONFIG }, stats: createStats() });

  const flags = ytcfg.data_.EXPERIMENT_FLAGS;
  assert.equal(flags.web_attention_logging_scroll_throttle, 60000);
  assert.equal(flags.gel_min_batch_size, 100);
  assert.equal(flags.embeds_web_enable_fullscreen_conversion_ve_logging, false);
  assert.equal(flags.web_enable_immersive_cinematic_container_update, false);
  assert.equal(flags.cinematic_watch_css_filter_blur_strength, 0);
  assert.equal(flags.cinematic_watch_effect_opacity, 0);
  assert.equal(flags.cinematic_watch_effect_letterbox_opacity, 0);
  assert.equal(flags.cinematic_watch_fade_out_duration, 0);
  assert.equal(flags.cinematic_watch_transition_frame_rate, 0);
});
