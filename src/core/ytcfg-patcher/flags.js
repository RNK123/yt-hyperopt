export const EMPTY_PING_URLS = Object.freeze([]);

function ytcfgSetFlags(out, val, keysStr) {
  const keys = keysStr.split(' ');
  for (let i = 0; i < keys.length; i++) out[keys[i]] = val;
  return out;
}

function ytcfgSetMapFlags(map, val, keysStr) {
  const s = String(val);
  const keys = keysStr.split(' ');
  for (let i = 0; i < keys.length; i++) map.set(keys[i], s);
}

const SHARED_AMBIENT_FLAGS = {
  kevlar_watch_cinematics: false,
  web_watch_cinematics_disabled_by_default: true,
  web_shorts_cinematics_disabled_by_default: true,
};

const SHARED_TELEMETRY_FLAGS = {
  web_logging_max_batch: 500,
  web_attention_logging_scroll_throttle: 60000,
};
ytcfgSetFlags(
  SHARED_TELEMETRY_FLAGS,
  true,
  'logging_avoid_blocking_during_navigation gel_compression_csi_killswitch nwl_csi_killswitch web_gel_sequence_info_killswitch suppress_error_204_logging web_disable_gel_stp_ecatcher_killswitch report_client_error_with_app_crash_ks html5_web_po_disable_remote_logging'
);
ytcfgSetFlags(
  SHARED_TELEMETRY_FLAGS,
  false,
  'compress_gel log_gel_compression_latency web_gel_timeout_cap qoe_send_and_write web_csi_action_sampling_enabled web_csi_debug_sample_enabled web_log_memory_total_kbytes web_log_player_watch_next_ticks web_log_reels_ticks web_attention_logging_enabled enable_client_streamz_web enable_client_sli_logging enable_attention_logging_measure_on_shown web_enable_error_204 csi_on_gel enable_gel_log_commands enable_web_tiered_gel networkless_logging embeds_web_enable_fullscreen_conversion_ve_logging web_attention_logging_export_to_gel web_enable_wiz_next_hover_logging web_tracing_export_to_csi'
);
ytcfgSetFlags(SHARED_TELEMETRY_FLAGS, 600000, 'initial_gel_batch_timeout web_gel_debounce_ms web_gel_buffering_timeout_ms');
ytcfgSetFlags(SHARED_TELEMETRY_FLAGS, 0, 'web_tracing_max_spans_per_trace web_max_tracing_events ytcsi_debug_max_size log_window_onerror_fraction');

export function buildExperimentFlags(config) {
  if (!config.enabled || !config.patchYtcfg) return {};
  const flags = { web_concurrent_inline_playback_max_players: config.maxInlinePreviewPlayers ?? 1 };
  ytcfgSetFlags(
    flags,
    true,
    'kevlar_tuner_should_defer_detach kevlar_passive_event_listeners web_attributed_string_unmonitor_visibility_on_unmount kevlar_disable_background_prefetch web_cancel_hover_tracking_job_on_detach live_chat_fix_remove_items_by_author_leak live_chat_fix_remove_items_by_author_ticker_leak live_chat_prune_all_participants_char_map live_chat_web_use_emoji_manager_singleton'
  );

  if (config.instantWatchPaint || config.warpHydrationBoost) {
    ytcfgSetFlags(
      flags,
      0,
      'swatcheroo_provide_all_data_delay_ms web_page_transition_exit_ms web_page_transition_wait_ms web_page_transition_enter_ms web_page_transition_enter_fast_ms web_page_transition_watch_exit_ms web_page_transition_watch_wait_ms web_page_transition_watch_enter_ms web_page_transition_watch_next_delay_ms web_page_transition_watch_next_enter_ms web_page_transition_watch_next_enter_fast_ms web_page_transition_watch_next_exit_ms web_page_transition_watch_next_wait_ms web_browse_page_transition_delay_ms mweb_delay_response_received_actions web_shorts_cow_overlay_defer_max_ms web_cold_open_animation_initial_delay web_cold_open_animation_min_play_ms'
    );
    ytcfgSetFlags(
      flags,
      false,
      'web_streaming_watch_delay_400 web_thumbnail_to_watch_transition web_thumbnail_to_watch_transition_continuous web_delay_scroll_to_top_during_transition web_prefetch_preload_video defer_menus defer_overlays wil_icon_render_when_idle web_watch_stop_scheduler_on_player_response mweb_watch_stop_scheduler_on_player_response web_shorts_stop_scheduler_on_player_response mweb_shorts_stop_scheduler_on_player_response web_shorts_cow_defer_overlay_until_playback web_seeded_shorts_idle_initial_data web_shorts_show_overlay_when_rendering_finished web_shorts_fade_overlay service_worker_push_home_page_prompt service_worker_push_watch_page_prompt'
    );
    ytcfgSetFlags(
      flags,
      true,
      'web_shorts_prefetch_service_enabled kevlar_enable_shorts_prefetch_in_sequence web_shorts_early_continuation kevlar_home_skeleton kevlar_prevent_polymer_dynamic_font_load'
    );
    Object.assign(flags, {
      web_page_transition_type: 'none',
      prefetch_coordinator_max_inflight_requests: config.warpWatchPrefetch ? 3 : 2,
      web_imp_prefetch_hover_delay_ms: 30,
      web_imp_prefetch_pointer_intent_settle_delay_ms: 30,
      web_imp_prefetch_pointer_intent_scroll_cooldown_ms: 250,
      web_shorts_early_continuation_number_prior_to_last_short: 4,
      web_shorts_overlay_render_priority: 'IMMEDIATE',
    });
  }

  if (config.disableAmbientMode) {
    Object.assign(flags, SHARED_AMBIENT_FLAGS);
    ytcfgSetFlags(
      flags,
      true,
      'kevlar_watch_cinematics_invisible kevlar_watch_cinematics_invisible_in_fullscreen kevlar_watch_cinematics_invisible_in_theater web_watch_cinematics_preferred_reduced_motion_default_disabled mweb_fix_cinematic_fullscreen_leak'
    );
    ytcfgSetFlags(flags, false, 'web_watch_elevated_watch_ambient mweb_cinematic_watch web_enable_immersive_cinematic_container_update');
    ytcfgSetFlags(
      flags,
      0,
      'cinematic_watch_css_filter_blur_strength cinematic_watch_effect_opacity cinematic_watch_effect_letterbox_opacity cinematic_watch_fade_out_duration cinematic_watch_transition_frame_rate'
    );
  }

  if (config.disableLottieAnimations) {
    ytcfgSetFlags(
      flags,
      false,
      'web_animated_actions web_animated_actions_v2 mweb_animated_actions web_enable_voting_animation enable_player_resize_transition web_animated_like_lazy_load web_subscribe_button_animation web_enable_sparkle_like_animation web_animated_like enable_web_ketchup_hero_animation'
    );
    ytcfgSetFlags(flags, true, 'web_chat_loading_animated_asset_killswitch disable_ask_youtube_button_animation');
    flags.web_enable_animated_like_icon_rive_runtime_variant = 'disabled';
  }

  if (config.trimWatchPayload) {
    ytcfgSetFlags(
      flags,
      false,
      'web_enable_shopping_timely_shelf_client enable_active_view_display_ad_renderer_web_home web_player_enable_featured_product_banner_exclusives_on_desktop'
    );
    flags.web_watch_next_secondary_results_limit_results = true;
    flags.web_watch_next_secondary_results_initial_items_count = Math.max(
      6,
      Math.min(Number(config.maxInitialSidebarItems) || 12, 8)
    );
  }

  if (config.silenceTelemetry) {
    Object.assign(flags, SHARED_TELEMETRY_FLAGS);
    ytcfgSetFlags(
      flags,
      false,
      'web_csi_gel_logging_enabled kevlar_gel_error_routing enable_sli_logging web_log_connection_rtts web_enable_ab_rsp_cl web_enable_tracing c3_enable_button_impression_logging web_watch_metadata_visibility_logging webfe_reporting_telemetry_module_enabled web_scroll_event_dropped_frames_logging enable_network_request_logging_on_game_events web_enable_ad_signals_in_it_context pdg_enable_flow_logging_for_super_chat pdg_enable_flow_logging_for_super_stickers mweb_fp_enable_shorts_swipe_logging enable_logging_first_user_action_after_game_ready'
    );
    ytcfgSetFlags(
      flags,
      true,
      'embeds_tracing_ks session_replay_compute_metrics_killswitch web_csi_disable_alt_time_performance_mark web_log_browse_ticks_ks web_log_search_ticks_ks kevlar_network_sli_killswitch kevlar_multi_page_menu_sub_page_loggin_killswitch kevlar_log_offline_current_network_type_ks config_age_report_killswitch web_log_cfg_cee_ks'
    );
    ytcfgSetFlags(
      flags,
      0,
      'web_tracing_sample_rate web_tracing_session_replay web_session_replay_sample_rate kevlar_unified_player_logging_threshold prefetch_coordinator_error_logging_sampling_rate web_shorts_error_logging_threshold polymer_report_client_url_requested_rate polymer_report_missing_web_navigation_endpoint_rate web_flexible_menu_logging_rate_limit web_tracing_max_spans_per_page'
    );
    flags.gel_min_batch_size = 100;
  }

  if (config.reduceBlurFilters) {
    flags.web_frosted_glass = false;
    flags.web_frosted_glass_disable_watch = true;
  }

  return flags;
}

export function buildTopLevelOverrides(config) {
  const top = Object.create(null);
  if (config.enabled && config.patchYtcfg && config.elementPoolCap > 0 && config.elementPoolCap < 75) {
    top.ELEMENT_POOL_DEFAULT_CAP = config.elementPoolCap;
  }
  return top;
}

export function buildPlayerFlagOverrideMap(config) {
  const map = new Map();
  if (!config.enabled || !config.patchYtcfg) return map;
  const addStrFlags = (obj) => {
    for (const [k, v] of Object.entries(obj)) map.set(k, String(v));
  };

  ytcfgSetMapFlags(map, true, 'html5_vod_stop_request_when_buffer_to_end html5_shorts_stop_request_when_buffer_to_end html5_filter_software_decoded_av1_for_live');
  ytcfgSetMapFlags(map, false, 'html5_allow_software_decoded_sdr_av1_for_live html5_allow_multiview_tile_preload html5_allow_preloading_with_idle_only_network_for_sabr');

  if (config.instantWatchPaint || config.warpHydrationBoost) {
    ytcfgSetMapFlags(map, true, 'html5_reset_backoff_on_user_seek html5_reset_rate_limiter_on_user_seek html5_consume_all_buffered_bytes_one_poll web_player_defer_modules');
    ytcfgSetMapFlags(map, false, 'html5_sabr_fetch_on_idle_network_preloaded_players web_prefetch_preload_video html5_defer_modules_on_ads_only html5_preload_ads html5_preload_first_vod_video_ad html5_prebuffer_instream_media_vod');
    ytcfgSetMapFlags(map, 0, 'html5_slow_start_no_media_source_delay_ms html5_gapless_slow_start_delay_ms');
    addStrFlags({
      html5_min_readbehind_secs: 20,
      html5_min_readbehind_cap_secs: 30,
      html5_gapless_ended_transition_buffer_ms: 50,
      html5_preload_wait_time_secs: '0.0',
    });
  }

  if (config.instantWatchPaint || config.disableHeavyTransitions) {
    ytcfgSetMapFlags(map, 0, 'unified_seek_morph_transition_ms unified_seek_scrubber_transition_duration_s unified_seek_reveal_duration_ms unified_seek_shrink_duration_ms unified_seek_bounce_duration_ms');
    map.set('web_player_seek_overlay_linger_duration', '250');
    map.set('web_player_hide_fine_scrubbing_edu', 'true');
  }

  if (config.reduceBlurFilters) {
    map.set('delhi_modern_web_player_disable_frosted_glass', 'true');
    map.set('web_player_frosted_glass_blur_radius_float', '0.0');
  }

  if (config.trimWatchPayload) {
    ytcfgSetMapFlags(map, false, 'web_enable_shopping_timely_shelf_client web_player_nitrate_promo_tooltip');
  }

  if (config.disableAmbientMode) addStrFlags(SHARED_AMBIENT_FLAGS);

  if (config.silenceTelemetry) {
    addStrFlags(SHARED_TELEMETRY_FLAGS);
    ytcfgSetMapFlags(
      map,
      false,
      'web_player_enable_qoe_client_logging enable_key_press_seek_logging html5_log_meminfo html5_log_media_perf_info html5_high_res_seek_logging html5_enable_progress_bar_slide_seek_logging html5_enable_sabr_probe_bounce_logging html5_sabr_log_server_xtag_selection_onesie_mismatch html5_sabr_report_request_cancellation_info html5_report_slow_ads_as_error html5_sabr_csdai_seek_log html5_log_audio_abr web_player_gvi_wexit_adunit html5_log_trigger_events_with_debug_data html5_enable_sps_rebuffer_logs html5_player_autonav_logging html5_send_serialized_one_time_qoe_context_data html5_ssdai_log_missing_ad_config_reason log_heartbeat_with_lifecycles log_ssdai_decoration_failure_if_missing_ad_break_status web_player_log_click_before_generating_ve_conversion_params html5_enable_dai_context_data_vss_logging_for_lifa_ll_ul html5_enable_dai_context_data_vss_logging_for_lifa_nl'
    );
    ytcfgSetMapFlags(map, true, 'html5_qoe_relaxed_reporting disable_pacf_logging_for_memory_limited_tv');
    ytcfgSetMapFlags(map, 0, 'html5_high_res_logging_percent web_player_api_logging_fraction html5_log_rebuffer_events');
    ytcfgSetMapFlags(map, 1200, 'html5_qoe_report_cap_interval_secs html5_qoe_relaxed_playing_heartbeat_secs');
    map.set('html5_transfer_processing_logs_interval', '600000');
  }
  return map;
}
