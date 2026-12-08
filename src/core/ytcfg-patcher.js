const cachedOverridePlans = new WeakMap();

function compileOverridePlan(source) {
  const map = new Map();
  let minLen = Infinity;
  let maxLen = 0;

  const addEntry = (k, rawVal) => {
    map.set(k, String(rawVal));
    const kl = k.length;
    if (kl < minLen) minLen = kl;
    if (kl > maxLen) maxLen = kl;
  };

  if (source instanceof Map) {
    for (const [k, v] of source) addEntry(k, v);
  } else if (Array.isArray(source)) {
    for (let i = 0; i < source.length; i++) addEntry(source[i][0], source[i][1]);
  } else {
    const keys = Object.keys(source);
    for (let i = 0; i < keys.length; i++) addEntry(keys[i], source[keys[i]]);
  }

  // Exact-length 3-position char bitmasks (first, mid, last): bit 0..25 = 'a'..'z', bit 26 = other
  const lenMask = maxLen > 0 ? new Uint32Array(maxLen + 1) : null;
  const lenLastMask = maxLen > 0 ? new Uint32Array(maxLen + 1) : null;
  const lenMidMask = maxLen > 0 ? new Uint32Array(maxLen + 1) : null;
  if (lenMask) {
    for (const k of map.keys()) {
      const kl = k.length;
      if (kl === 0) {
        lenMask[0] |= 1 << 26;
        lenLastMask[0] |= 1 << 26;
        lenMidMask[0] |= 1 << 26;
      } else {
        const c0 = k.charCodeAt(0);
        const cL = k.charCodeAt(kl - 1);
        const cM = k.charCodeAt(kl >>> 1);
        lenMask[kl] |= c0 >= 97 && c0 <= 122 ? 1 << (c0 - 97) : 1 << 26;
        lenLastMask[kl] |= cL >= 97 && cL <= 122 ? 1 << (cL - 97) : 1 << 26;
        lenMidMask[kl] |= cM >= 97 && cM <= 122 ? 1 << (cM - 97) : 1 << 26;
      }
    }
  }

  return { map, minLen, maxLen, lenMask, lenLastMask, lenMidMask };
}

export function patchSerializedPlayerFlags(serialized, overrides, precomputedOverrides = null) {
  if (!serialized || typeof serialized !== 'string' || (!overrides && !precomputedOverrides)) {
    return { text: serialized, changed: 0 };
  }

  const planSrc =
    precomputedOverrides && typeof precomputedOverrides === 'object'
      ? precomputedOverrides
      : overrides && typeof overrides === 'object'
        ? overrides
        : null;
  let plan;
  if (planSrc) {
    plan = cachedOverridePlans.get(planSrc);
    if (!plan) {
      plan = compileOverridePlan(planSrc);
      cachedOverridePlans.set(planSrc, plan);
    }
  } else {
    plan = compileOverridePlan(overrides);
  }

  const { map: overrideMap, minLen, maxLen, lenMask, lenLastMask, lenMidMask } = plan;
  if (overrideMap.size === 0) {
    return { text: serialized, changed: 0 };
  }

  const len = serialized.length;
  const matched = new Set();
  const changedKeys = new Set();
  const replacements = [];
  let pos = 0;

  while (pos < len) {
    let segEnd = serialized.indexOf('&', pos);
    if (segEnd === -1) segEnd = len;

    if (segEnd > pos) {
      const eq = serialized.indexOf('=', pos);
      const isValued = eq !== -1 && eq < segEnd;
      const keyEnd = isValued ? eq : segEnd;
      const kLen = keyEnd - pos;

      if (kLen >= minLen && kLen <= maxLen) {
        const mask = lenMask[kLen];
        if (mask !== 0) {
          const c0 = serialized.charCodeAt(pos);
          const b0 = c0 >= 97 && c0 <= 122 ? 1 << (c0 - 97) : 1 << 26;
          if ((mask & b0) !== 0) {
            const cL = serialized.charCodeAt(keyEnd - 1);
            const bL = cL >= 97 && cL <= 122 ? 1 << (cL - 97) : 1 << 26;
            if ((lenLastMask[kLen] & bL) !== 0) {
              const cM = serialized.charCodeAt(pos + (kLen >>> 1));
              const bM = cM >= 97 && cM <= 122 ? 1 << (cM - 97) : 1 << 26;
              if ((lenMidMask[kLen] & bM) !== 0) {
                const k = serialized.slice(pos, keyEnd);
                const targetVal = overrideMap.get(k);
                if (targetVal !== undefined) {
                  matched.add(k);
                  if (isValued) {
                    const valStart = eq + 1;
                    if (
                      segEnd - valStart !== targetVal.length ||
                      !serialized.startsWith(targetVal, valStart)
                    ) {
                      replacements.push({ start: valStart, end: segEnd, val: targetVal });
                      changedKeys.add(k);
                    }
                  } else if (targetVal !== '') {
                    replacements.push({ start: pos, end: segEnd, val: `${k}=${targetVal}` });
                    changedKeys.add(k);
                  }
                }
              }
            }
          }
        }
      }
    }

    pos = segEnd + 1;
  }

  const appends = [];
  if (matched.size < overrideMap.size) {
    for (const [k, v] of overrideMap) {
      if (!matched.has(k)) {
        appends.push(`${k}=${v}`);
        changedKeys.add(k);
      }
    }
  }

  const changed = changedKeys.size;
  if (changed === 0) {
    return { text: serialized, changed: 0 };
  }

  let out;
  if (replacements.length > 0) {
    let built = '';
    let cursor = 0;
    for (let i = 0; i < replacements.length; i++) {
      const r = replacements[i];
      built += serialized.slice(cursor, r.start) + r.val;
      cursor = r.end;
    }
    out = built + serialized.slice(cursor);
  } else {
    out = serialized;
  }

  if (appends.length > 0) {
    const joined = appends.join('&');
    if (out.length === 0) {
      out = joined;
    } else if (out.charCodeAt(out.length - 1) === 38) {
      out += joined;
    } else {
      out += `&${joined}`;
    }
  }

  return { text: out, changed };
}

const EMPTY_PING_URLS = Object.freeze([]);

export function installYtcfgPatcher(ctx) {
  const { win, config, stats } = ctx;

  let cachedFlags = null;
  let cachedFlagEntries = null;
  let cachedTop = null;
  let cachedTopEntries = null;
  let cachedPlayer = null;
  let cachedPlayerMap = null;
  const serializedMemo = new Map();
  let patchedSerialized = new WeakMap();
  const origExternalFullscreen = new WeakMap();

  function getFlagOverrides() {
    if (cachedFlags) return cachedFlags;
    if (!config.enabled || !config.patchYtcfg) return (cachedFlags = {});
    const flags = {
      kevlar_tuner_should_defer_detach: true,
      kevlar_passive_event_listeners: true,
      web_concurrent_inline_playback_max_players: config.maxInlinePreviewPlayers ?? 1,
      web_attributed_string_unmonitor_visibility_on_unmount: true,
    };

    if (config.instantWatchPaint || config.warpHydrationBoost) {
      Object.assign(flags, {
        web_streaming_watch_delay_400: false,
        swatcheroo_provide_all_data_delay_ms: 0,
        web_page_transition_exit_ms: 0,
        web_page_transition_wait_ms: 0,
        web_page_transition_enter_ms: 0,
        web_page_transition_enter_fast_ms: 0,
        web_page_transition_watch_exit_ms: 0,
        web_page_transition_watch_wait_ms: 0,
        web_page_transition_watch_enter_ms: 0,
        web_page_transition_watch_next_delay_ms: 0,
        web_page_transition_watch_next_enter_ms: 0,
        web_page_transition_watch_next_enter_fast_ms: 0,
        web_page_transition_watch_next_exit_ms: 0,
        web_page_transition_watch_next_wait_ms: 0,
        web_browse_page_transition_delay_ms: 0,
        web_page_transition_type: 'none',
        web_thumbnail_to_watch_transition: false,
        web_thumbnail_to_watch_transition_continuous: false,
        web_delay_scroll_to_top_during_transition: false,
        // Avoid inline-preview / PrefetchCoordinator storms that fight watch-turbo & contend with Firefox MSE decoders
        prefetch_coordinator_max_inflight_requests: config.warpWatchPrefetch ? 3 : 2,
        web_imp_prefetch_hover_delay_ms: config.warpWatchPrefetch ? 800 : 30,
        web_imp_prefetch_pointer_intent_settle_delay_ms: config.warpWatchPrefetch ? 600 : 30,
        web_imp_prefetch_pointer_intent_scroll_cooldown_ms: 250,
        web_prefetch_preload_video: true,
        web_shorts_prefetch_service_enabled: true,
        kevlar_enable_shorts_prefetch_in_sequence: true,
        web_shorts_early_continuation: true,
        web_shorts_early_continuation_number_prior_to_last_short: 4,
        mweb_delay_response_received_actions: 0,
        defer_menus: true,
        defer_overlays: true,
        wil_icon_render_when_idle: true,
        web_watch_stop_scheduler_on_player_response: true,
        kevlar_home_skeleton: true,
        kevlar_prevent_polymer_dynamic_font_load: true,
        web_cold_open_animation_initial_delay: 0,
        web_cold_open_animation_min_play_ms: 0,
        service_worker_push_home_page_prompt: false,
        service_worker_push_watch_page_prompt: false,
      });
    }

    if (config.disableAmbientMode) {
      Object.assign(flags, {
        kevlar_watch_cinematics: false,
        kevlar_watch_cinematics_invisible: true,
        kevlar_watch_cinematics_invisible_in_fullscreen: true,
        kevlar_watch_cinematics_invisible_in_theater: true,
        web_watch_elevated_watch_ambient: false,
        web_watch_cinematics_disabled_by_default: true,
        web_shorts_cinematics_disabled_by_default: true,
        mweb_cinematic_watch: false,
        web_enable_immersive_cinematic_container_update: false,
        cinematic_watch_css_filter_blur_strength: 0,
        cinematic_watch_effect_opacity: 0,
        cinematic_watch_effect_letterbox_opacity: 0,
        cinematic_watch_fade_out_duration: 0,
        cinematic_watch_transition_frame_rate: 0,
      });
    }

    if (config.disableLottieAnimations) {
      Object.assign(flags, {
        web_animated_actions: false,
        web_animated_actions_v2: false,
        mweb_animated_actions: false,
        web_enable_voting_animation: false,
        enable_player_resize_transition: false,
        web_chat_loading_animated_asset_killswitch: true,
        web_animated_like_lazy_load: false,
        web_subscribe_button_animation: false,
        web_enable_sparkle_like_animation: false,
      });
    }

    if (config.trimWatchPayload) {
      flags.web_enable_shopping_timely_shelf_client = false;
      flags.enable_active_view_display_ad_renderer_web_home = false;
      flags.web_watch_next_secondary_results_limit_results = true;
      flags.web_watch_next_secondary_results_initial_items_count = Math.max(
        6,
        Math.min(Number(config.maxInitialSidebarItems) || 12, 12)
      );
    }

    if (config.silenceTelemetry) {
      Object.assign(flags, {
        logging_avoid_blocking_during_navigation: true,
        compress_gel: false,
        log_gel_compression_latency: false,
        gel_compression_csi_killswitch: true,
        nwl_csi_killswitch: true,
        web_gel_sequence_info_killswitch: true,
        web_gel_timeout_cap: false,
        initial_gel_batch_timeout: 600000,
        web_gel_debounce_ms: 600000,
        web_gel_buffering_timeout_ms: 600000,
        web_logging_max_batch: 500,
        web_csi_gel_logging_enabled: false,
        kevlar_gel_error_routing: false,
        enable_sli_logging: false,
        web_log_connection_rtts: false,
        web_enable_ab_rsp_cl: false,
        web_enable_tracing: false,
        embeds_tracing_ks: true,
        web_tracing_sample_rate: 0,
        web_tracing_export_to_csi: false,
        web_tracing_session_replay: 0,
        web_session_replay_sample_rate: 0,
        session_replay_compute_metrics_killswitch: true,
        web_csi_action_sampling_enabled: false,
        web_csi_debug_sample_enabled: false,
        web_csi_disable_alt_time_performance_mark: true,
        web_log_memory_total_kbytes: false,
        web_log_player_watch_next_ticks: false,
        web_log_reels_ticks: false,
        web_log_browse_ticks_ks: true,
        web_log_search_ticks_ks: true,
        web_enable_wiz_next_hover_logging: false,
        web_attention_logging_enabled: false,
        web_attention_logging_scroll_throttle: 60000,
        gel_min_batch_size: 100,
        embeds_web_enable_fullscreen_conversion_ve_logging: false,
        web_attention_logging_export_to_gel: false,
        enable_client_streamz_web: false,
        enable_client_sli_logging: false,
        kevlar_network_sli_killswitch: true,
        kevlar_multi_page_menu_sub_page_loggin_killswitch: true,
        kevlar_log_offline_current_network_type_ks: true,
        config_age_report_killswitch: true,
        web_log_cfg_cee_ks: true,
        web_disable_gel_stp_ecatcher_killswitch: true,
        report_client_error_with_app_crash_ks: true,
        kevlar_unified_player_logging_threshold: 0,
        web_enable_error_204: false,
        suppress_error_204_logging: true,
        html5_web_po_disable_remote_logging: true,
        prefetch_coordinator_error_logging_sampling_rate: 0,
        web_shorts_error_logging_threshold: 0,
        c3_enable_button_impression_logging: false,
        web_watch_metadata_visibility_logging: false,
        webfe_reporting_telemetry_module_enabled: false,
        log_window_onerror_fraction: 0,
        polymer_report_client_url_requested_rate: 0,
        polymer_report_missing_web_navigation_endpoint_rate: 0,
        web_scroll_event_dropped_frames_logging: false,
        web_flexible_menu_logging_rate_limit: 0,
        web_tracing_max_spans_per_trace: 0,
        web_tracing_max_spans_per_page: 0,
        ytcsi_debug_max_size: 0,
        enable_network_request_logging_on_game_events: false,
        enable_attention_logging_measure_on_shown: false,
        qoe_send_and_write: false,
        web_enable_ad_signals_in_it_context: false,
      });
    }

    if (config.disableLottieAnimations) {
      flags.web_animated_like = false;
    }

    if (config.trimWatchPayload) {
      flags.web_player_enable_featured_product_banner_exclusives_on_desktop = false;
    }

    if (config.reduceBlurFilters) {
      flags.web_frosted_glass = false;
    }

    cachedFlags = flags;
    cachedFlagEntries = Object.entries(flags);
    return cachedFlags;
  }

  function getFlagOverrideEntries() {
    if (!cachedFlagEntries) {
      cachedFlagEntries = Object.entries(getFlagOverrides());
    }
    return cachedFlagEntries;
  }

  function getTopLevelOverrides() {
    if (cachedTop) return cachedTop;
    const top = Object.create(null);
    if (!config.enabled || !config.patchYtcfg) {
      cachedTop = top;
      cachedTopEntries = [];
      return cachedTop;
    }
    if (config.elementPoolCap > 0 && config.elementPoolCap < 75) {
      top.ELEMENT_POOL_DEFAULT_CAP = config.elementPoolCap;
    }
    cachedTop = top;
    cachedTopEntries = Object.entries(top);
    return cachedTop;
  }

  function getTopLevelOverrideEntries() {
    if (!cachedTopEntries) {
      cachedTopEntries = Object.entries(getTopLevelOverrides());
    }
    return cachedTopEntries;
  }

  function getPlayerFlagOverrides() {
    if (cachedPlayer) return cachedPlayer;
    if (!config.enabled || !config.patchYtcfg) return (cachedPlayer = {});
    const p = {
      html5_vod_stop_request_when_buffer_to_end: 'true',
      html5_shorts_stop_request_when_buffer_to_end: 'true',
    };
    if (config.instantWatchPaint || config.warpHydrationBoost) {
      Object.assign(p, {
        html5_reset_backoff_on_user_seek: 'true',
        html5_reset_rate_limiter_on_user_seek: 'true',
        html5_min_readbehind_secs: '20',
        html5_min_readbehind_cap_secs: '30',
        html5_gapless_ended_transition_buffer_ms: '50',
        html5_preload_wait_time_secs: '0.0',
        html5_slow_start_no_media_source_delay_ms: '0',
        html5_gapless_slow_start_delay_ms: '0',
        html5_consume_all_buffered_bytes_one_poll: 'true',
        html5_sabr_fetch_on_idle_network_preloaded_players: 'true',
        web_prefetch_preload_video: 'true',
        web_player_defer_modules: 'true',
        html5_defer_modules_on_ads_only: 'false',
        html5_preload_ads: 'false',
        html5_preload_first_vod_video_ad: 'false',
        html5_prebuffer_instream_media_vod: 'false',
      });
    }
    if (config.instantWatchPaint || config.disableHeavyTransitions) {
      Object.assign(p, {
        unified_seek_morph_transition_ms: '0',
        unified_seek_scrubber_transition_duration_s: '0',
        unified_seek_reveal_duration_ms: '0',
        unified_seek_shrink_duration_ms: '0',
        unified_seek_bounce_duration_ms: '0',
        web_player_seek_overlay_linger_duration: '250',
        web_player_hide_fine_scrubbing_edu: 'true',
      });
    }
    if (config.reduceBlurFilters) {
      Object.assign(p, {
        delhi_modern_web_player_disable_frosted_glass: 'true',
        web_player_frosted_glass_blur_radius_float: '0.0',
      });
    }
    if (config.trimWatchPayload) {
      Object.assign(p, {
        web_enable_shopping_timely_shelf_client: 'false',
        web_player_nitrate_promo_tooltip: 'false',
      });
    }
    if (config.disableAmbientMode) {
      Object.assign(p, {
        web_watch_cinematics_disabled_by_default: 'true',
        web_shorts_cinematics_disabled_by_default: 'true',
        kevlar_watch_cinematics: 'false',
      });
    }
    if (config.silenceTelemetry) {
      Object.assign(p, {
        logging_avoid_blocking_during_navigation: 'true',
        compress_gel: 'false',
        log_gel_compression_latency: 'false',
        gel_compression_csi_killswitch: 'true',
        nwl_csi_killswitch: 'true',
        web_gel_sequence_info_killswitch: 'true',
        web_gel_timeout_cap: 'false',
        initial_gel_batch_timeout: '600000',
        web_gel_debounce_ms: '600000',
        web_gel_buffering_timeout_ms: '600000',
        web_player_enable_qoe_client_logging: 'false',
        html5_qoe_report_cap_interval_secs: '1200',
        qoe_send_and_write: 'false',
        web_csi_action_sampling_enabled: 'false',
        web_csi_debug_sample_enabled: 'false',
        web_log_memory_total_kbytes: 'false',
        web_log_player_watch_next_ticks: 'false',
        web_log_reels_ticks: 'false',
        web_attention_logging_enabled: 'false',
        enable_client_streamz_web: 'false',
        enable_client_sli_logging: 'false',
        enable_attention_logging_measure_on_shown: 'false',
        enable_key_press_seek_logging: 'false',
        web_enable_error_204: 'false',
        suppress_error_204_logging: 'true',
        web_disable_gel_stp_ecatcher_killswitch: 'true',
        report_client_error_with_app_crash_ks: 'true',
        html5_log_meminfo: 'false',
        html5_log_media_perf_info: 'false',
        html5_high_res_logging_percent: '0',
        html5_high_res_seek_logging: 'false',
        html5_enable_progress_bar_slide_seek_logging: 'false',
        html5_enable_sabr_probe_bounce_logging: 'false',
        html5_sabr_log_server_xtag_selection_onesie_mismatch: 'false',
        html5_sabr_report_request_cancellation_info: 'false',
        html5_report_slow_ads_as_error: 'false',
        web_player_api_logging_fraction: '0',
        html5_web_po_disable_remote_logging: 'true',
        html5_qoe_relaxed_reporting: 'true',
        html5_qoe_relaxed_playing_heartbeat_secs: '1200',
        html5_sabr_csdai_seek_log: 'false',
        html5_log_rebuffer_events: '0',
        html5_log_audio_abr: 'false',
        web_player_gvi_wexit_adunit: 'false',
      });
    }
    cachedPlayer = p;
    const map = new Map();
    const keys = Object.keys(p);
    for (let i = 0; i < keys.length; i++) {
      map.set(keys[i], String(p[keys[i]]));
    }
    cachedPlayerMap = map;
    return cachedPlayer;
  }

  function getPlayerFlagOverrideMap() {
    if (!cachedPlayerMap) {
      getPlayerFlagOverrides();
      if (!cachedPlayerMap) cachedPlayerMap = new Map();
    }
    return cachedPlayerMap;
  }

  function trySetFlag(target, key, val, delta = 1) {
    try {
      target[key] = val;
      stats.ytcfgFlagsPatched += delta;
      return true;
    } catch {
      return false;
    }
  }

  function applyOverrideEntriesToObject(target, entries) {
    if (!target || typeof target !== 'object' || !entries || entries.length === 0) return;
    for (let i = 0; i < entries.length; i++) {
      const k = entries[i][0];
      const v = entries[i][1];
      if (target[k] !== v) {
        trySetFlag(target, k, v);
      }
    }
  }

  function restoreExternalFullscreen(cfg) {
    if (origExternalFullscreen.get(cfg) === true && cfg.externalFullscreen === false) {
      try {
        cfg.externalFullscreen = true;
        origExternalFullscreen.delete(cfg);
      } catch {
        // Ignore
      }
    }
  }

  function applyPlayerContextOverrides(wpcc) {
    if (!wpcc || typeof wpcc !== 'object') return;
    if (!config.enabled || !config.patchYtcfg) {
      for (const cfg of Object.values(wpcc)) {
        if (cfg && typeof cfg === 'object') restoreExternalFullscreen(cfg);
      }
      return;
    }
    const playerOverrides = getPlayerFlagOverrides();
    const playerMap = getPlayerFlagOverrideMap();
    let lastRaw = null;
    let lastRes = null;
    for (const key in wpcc) {
      const cfg = wpcc[key];
      if (!cfg || typeof cfg !== 'object') continue;
      if (config.silenceTelemetry && cfg.enableCsiLogging !== false) {
        trySetFlag(cfg, 'enableCsiLogging', false);
      }
      if (config.disableAmbientMode && cfg.cinematicSettingsAvailable) {
        trySetFlag(cfg, 'cinematicSettingsAvailable', false);
      }
      if (config.fastFullscreen && cfg.externalFullscreen === true) {
        if (trySetFlag(cfg, 'externalFullscreen', false)) {
          origExternalFullscreen.set(cfg, true);
        }
      } else if (!config.fastFullscreen) {
        restoreExternalFullscreen(cfg);
      }
      const raw = cfg.serializedExperimentFlags;
      if (typeof raw === 'string' && patchedSerialized.get(cfg) !== raw) {
        let res = raw === lastRaw ? lastRes : serializedMemo.get(raw);
        if (!res) {
          res = patchSerializedPlayerFlags(raw, playerOverrides, playerMap);
          if (serializedMemo.size >= 8) {
            serializedMemo.delete(serializedMemo.keys().next().value);
          }
          serializedMemo.set(raw, res);
        }
        lastRaw = raw;
        lastRes = res;
        if (res.changed > 0) {
          trySetFlag(cfg, 'serializedExperimentFlags', res.text, res.changed);
        }
        patchedSerialized.set(cfg, cfg.serializedExperimentFlags);
      }
    }
  }

  function clearZwiebackPings(obj) {
    if (!config.enabled || !config.patchYtcfg || !config.silenceTelemetry) return;
    if (!obj || typeof obj !== 'object') return;
    const urls = obj.ZWIEBACK_PING_URLS;
    if (Array.isArray(urls) && urls.length > 0) {
      trySetFlag(obj, 'ZWIEBACK_PING_URLS', EMPTY_PING_URLS);
    }
  }

  function notifyPlayerAssets(jsUrl, cssUrl) {
    if (!ctx.onPlayerAssetsDiscovered || (!jsUrl && !cssUrl)) return;
    try {
      ctx.onPlayerAssetsDiscovered(jsUrl || null, cssUrl || null);
    } catch {
      // Never break ytcfg.set on preload callback error
    }
  }

  function extractPlayerAssetsFromWpcc(wpcc) {
    if (!wpcc || typeof wpcc !== 'object') return { jsUrl: null, cssUrl: null };
    const watchCfg =
      wpcc.WEB_PLAYER_CONTEXT_CONFIGS_KEVLAR_WATCH ||
      wpcc.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH;
    if (watchCfg && typeof watchCfg === 'object') {
      return {
        jsUrl: typeof watchCfg.jsUrl === 'string' ? watchCfg.jsUrl : null,
        cssUrl: typeof watchCfg.cssUrl === 'string' ? watchCfg.cssUrl : null,
      };
    }
    let jsUrl = null;
    let cssUrl = null;
    for (const cfg of Object.values(wpcc)) {
      if (!cfg || typeof cfg !== 'object') continue;
      if (!jsUrl && typeof cfg.jsUrl === 'string' && cfg.jsUrl) jsUrl = cfg.jsUrl;
      if (!cssUrl && typeof cfg.cssUrl === 'string' && cfg.cssUrl) cssUrl = cfg.cssUrl;
      if (jsUrl && cssUrl) break;
    }
    return { jsUrl, cssUrl };
  }

  function applyAllOverrides(store) {
    if (!store || typeof store !== 'object') return;
    applyOverrideEntriesToObject(store, getTopLevelOverrideEntries());
    clearZwiebackPings(store);
    applyOverrideEntriesToObject(store.EXPERIMENT_FLAGS, getFlagOverrideEntries());
    applyPlayerContextOverrides(store.WEB_PLAYER_CONTEXT_CONFIGS);
    const wpccAssets = extractPlayerAssetsFromWpcc(store.WEB_PLAYER_CONTEXT_CONFIGS);
    const jsUrl = wpccAssets.jsUrl || (typeof store.PLAYER_JS_URL === 'string' ? store.PLAYER_JS_URL : null);
    const cssUrl = wpccAssets.cssUrl || (typeof store.PLAYER_CSS_URL === 'string' ? store.PLAYER_CSS_URL : null);
    if (jsUrl || cssUrl) notifyPlayerAssets(jsUrl, cssUrl);
  }

  function getStore(ytcfg) {
    if (!ytcfg || typeof ytcfg !== 'object') return null;
    if (typeof ytcfg.d === 'function') {
      try {
        return ytcfg.d();
      } catch {
        return ytcfg.data_;
      }
    }
    return ytcfg.data_;
  }

  function wrapYtcfg(ytcfg) {
    if (!ytcfg || typeof ytcfg !== 'object' || ytcfg.__ytHyperOptWrapped) {
      return ytcfg;
    }

    applyAllOverrides(getStore(ytcfg));

    if (typeof ytcfg.set === 'function') {
      try {
        Object.defineProperty(ytcfg, '__ytHyperOptWrapped', {
          value: true,
          configurable: true,
        });
      } catch {
        // Ignore if non-extensible
      }
      const origSet = ytcfg.set;
      ytcfg.set = function patchedSet(arg1, arg2) {
        if (arg1 && typeof arg1 === 'object') {
          const topEntries = getTopLevelOverrideEntries();
          for (let i = 0; i < topEntries.length; i++) {
            const k = topEntries[i][0];
            const v = topEntries[i][1];
            if (k in arg1 && arg1[k] !== v) {
              trySetFlag(arg1, k, v);
            }
          }
          if ('ZWIEBACK_PING_URLS' in arg1) {
            clearZwiebackPings(arg1);
          }
          if (arg1.EXPERIMENT_FLAGS) {
            applyOverrideEntriesToObject(arg1.EXPERIMENT_FLAGS, getFlagOverrideEntries());
          }
          if (arg1.WEB_PLAYER_CONTEXT_CONFIGS) {
            applyPlayerContextOverrides(arg1.WEB_PLAYER_CONTEXT_CONFIGS);
          }
          const wpccAssets = arg1.WEB_PLAYER_CONTEXT_CONFIGS
            ? extractPlayerAssetsFromWpcc(arg1.WEB_PLAYER_CONTEXT_CONFIGS)
            : null;
          const jsUrl =
            wpccAssets?.jsUrl || (typeof arg1.PLAYER_JS_URL === 'string' ? arg1.PLAYER_JS_URL : null);
          const cssUrl =
            wpccAssets?.cssUrl || (typeof arg1.PLAYER_CSS_URL === 'string' ? arg1.PLAYER_CSS_URL : null);
          if (jsUrl || cssUrl) notifyPlayerAssets(jsUrl, cssUrl);
          return origSet.apply(this, arguments);
        }

        if (typeof arg1 === 'string') {
          if (arg1 === 'EXPERIMENT_FLAGS' && arg2 && typeof arg2 === 'object') {
            const flagEntries = getFlagOverrideEntries();
            applyOverrideEntriesToObject(arg2, flagEntries);
            const res = origSet.apply(this, arguments);
            const storeFlags = getStore(this)?.EXPERIMENT_FLAGS;
            if (storeFlags && storeFlags !== arg2) {
              applyOverrideEntriesToObject(storeFlags, flagEntries);
            }
            return res;
          }
          if (arg1 === 'WEB_PLAYER_CONTEXT_CONFIGS' && arg2 && typeof arg2 === 'object') {
            applyPlayerContextOverrides(arg2);
            const wpccAssets = extractPlayerAssetsFromWpcc(arg2);
            if (wpccAssets.jsUrl || wpccAssets.cssUrl) {
              notifyPlayerAssets(wpccAssets.jsUrl, wpccAssets.cssUrl);
            }
            return origSet.apply(this, arguments);
          }
          if (arg1 === 'PLAYER_JS_URL' && typeof arg2 === 'string' && arg2) {
            notifyPlayerAssets(arg2, null);
          } else if (arg1 === 'PLAYER_CSS_URL' && typeof arg2 === 'string' && arg2) {
            notifyPlayerAssets(null, arg2);
          }
          if (
            arg1 === 'ZWIEBACK_PING_URLS' &&
            config.enabled &&
            config.patchYtcfg &&
            config.silenceTelemetry &&
            Array.isArray(arg2) &&
            arg2.length > 0
          ) {
            arguments[1] = EMPTY_PING_URLS;
            stats.ytcfgFlagsPatched += 1;
          }
          const top = getTopLevelOverrides();
          if (arg1 in top && arg2 !== top[arg1]) {
            arguments[1] = top[arg1];
            stats.ytcfgFlagsPatched += 1;
          }
        }
        return origSet.apply(this, arguments);
      };
    } else {
      try {
        const setDesc = Object.getOwnPropertyDescriptor(ytcfg, 'set');
        if (!setDesc || setDesc.configurable) {
          let pendingSet = undefined;
          Object.defineProperty(ytcfg, 'set', {
            configurable: true,
            enumerable: true,
            get() {
              return pendingSet;
            },
            set(fn) {
              Object.defineProperty(ytcfg, 'set', {
                value: fn,
                writable: true,
                configurable: true,
                enumerable: true,
              });
              if (typeof fn === 'function') {
                wrapYtcfg(ytcfg);
              }
            },
          });
        }
      } catch {
        // Ignore non-configurable stub
      }
    }

    return ytcfg;
  }

  if (win.ytcfg) {
    wrapYtcfg(win.ytcfg);
  } else {
    let currentYtcfg = undefined;
    try {
      Object.defineProperty(win, 'ytcfg', {
        configurable: true,
        enumerable: true,
        get() {
          return currentYtcfg;
        },
        set(val) {
          currentYtcfg = wrapYtcfg(val);
        },
      });
    } catch {
      // Fallback if window.ytcfg is non-configurable
    }
  }

  return {
    updateConfig() {
      cachedFlags = null;
      cachedFlagEntries = null;
      cachedTop = null;
      cachedTopEntries = null;
      cachedPlayer = null;
      cachedPlayerMap = null;
      serializedMemo.clear();
      patchedSerialized = new WeakMap();
      if (win.ytcfg) {
        wrapYtcfg(win.ytcfg);
        applyAllOverrides(getStore(win.ytcfg));
      }
    },
  };
}
