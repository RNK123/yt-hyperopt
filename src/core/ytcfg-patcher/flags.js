export const EMPTY_PING_URLS = Object.freeze([]);

const YTCFG_FLAG_DICT = '_logging|web_|enable|tion|watch_|ing_|_killswitch|shorts_|log_|player|kevlar_|cinematic|disable|anima|lay_|report|_client|transi|_on_|network|buffer|preload|error|prefetch|_request|_for_'.split('|');
function ytcfgDec(s) {
  let out = '';
  let start = 0;
  const len = s.length;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c >= 65 && c <= 90) {
      if (i > start) out += s.slice(start, i);
      out += YTCFG_FLAG_DICT[c - 65];
      start = i + 1;
    }
  }
  return start === 0 ? s : start < len ? out + s.slice(start) : out;
}

function ytcfgSetF(o, v, s, p = '') {
  const ks = ytcfgDec(s).split(' ');
  for (let i = 0; i < ks.length; i++) o[p + ks[i]] = v;
  return o;
}

function ytcfgSetM(m, v, s, p = '') {
  const sv = String(v);
  const ks = ytcfgDec(s).split(' ');
  for (let i = 0; i < ks.length; i++) m.set(p + ks[i], sv);
}

const YTCFG_AMB = {
  kevlar_watch_cinematics: false,
  web_watch_cinematics_disabled_by_default: true,
  web_shorts_cinematics_disabled_by_default: true,
};

let ytcfgTelShared = null;
function ytcfgGetTel() {
  if (!ytcfgTelShared) {
    ytcfgTelShared = { web_logging_max_batch: 25, web_attention_logging_scroll_throttle: 60000 };
    ytcfgSetF(ytcfgTelShared, true, 'loggFavoid_blockFdurFnavigaD gel_compression_csiG nwl_csiG Bgel_sequence_infoG suppress_W_204A BM_gel_stp_ecatcherG PQ_W_with_app_crash_ks html5_Bpo_M_remoteA');
    ytcfgSetF(ytcfgTelShared, false, 'compress_gel Igel_compression_latency Bgel_timeout_cap qoe_send_and_write Bcsi_acD_samplFCd Bcsi_debug_sample_Cd BImemory_total_kbytes BIJ_Enext_ticks BIreels_ticks BattenDA_Cd CQ_streamz_web CQ_sliA C_attenDA_measureSshown BC_W_204 csiSgel C_gel_Icommands C_Btiered_gel TlessA embeds_BC_fullscreen_conversion_veA BattenDA_export_to_gel BC_wiz_next_hoverA BtracFexport_to_csi');
    ytcfgSetF(ytcfgTelShared, 600000, 'initial_gel_batch_timeout Bgel_debounce_ms Bgel_UFtimeout_ms');
    ytcfgSetF(ytcfgTelShared, 0, 'BtracFmax_spans_per_trace Bmax_tracFevents ytcsi_debug_max_size Iwindow_onW_fracD');
  }
  return ytcfgTelShared;
}

export function buildExperimentFlags(c) {
  if (!c.enabled || !c.patchYtcfg) return {};
  const f = {
    web_concurrent_inline_playback_max_players: c.maxInlinePreviewPlayers ?? 0,
    web_shorts_hide_fullscreen_and_captions_for_ask: false,
    web_shorts_stop_player_on_early_deactivate: true,
  };
  ytcfgSetF(f, true, 'tuner_should_defer_detach passive_event_listeners M_background_X', 'kevlar_');
  ytcfgSetF(f, true, 'fix_remove_items_by_author_leak fix_remove_items_by_author_ticker_leak prune_all_participants_char_map Buse_emoji_manager_singleton', 'live_chat_');
  ytcfgSetF(f, true, 'attributed_strFunmonitor_visibilitySunmount cancel_hover_trackFjobSdetach', 'web_');

  if (c.instantWatchPaint || c.warpHydrationBoost) {
    ytcfgSetF(f, 0, 'exit_ms wait_ms enter_ms enter_fast_ms Eexit_ms Ewait_ms Eenter_ms Enext_deOms Enext_enter_ms Enext_enter_fast_ms Enext_exit_ms Enext_wait_ms', 'web_page_transition_');
    ytcfgSetF(f, 0, 'swatcheroo_provide_all_data_deOms Bbrowse_page_RD_deOms mBdeOresponse_received_acDs BHcow_overOdefer_max_ms Bcold_open_ND_initial_delay Bcold_open_ND_min_pOms');
    ytcfgSetF(f, false, 'streamFEdeO400 thumbnail_to_ERD thumbnail_to_ERD_continuous deOscroll_to_top_durFRD Hstop_schedulerSJ_response Hcow_defer_overOuntil_playback seeded_Hidle_initial_data Hshow_overOwhen_renderFfinished Hfade_overlay', 'web_');
    ytcfgSetF(f, false, 'mBHstop_schedulerSJ_response service_worker_push_home_page_prompt service_worker_push_Epage_prompt');
    ytcfgSetF(f, true, 'BHX_service_Cd KC_HX_in_sequence BHearly_continuaD Khome_skeleton Kprevent_polymer_dynamic_font_load');
    Object.assign(f, {
      web_page_transition_type: 'none',
      prefetch_coordinator_max_inflight_requests: 2,
      web_shorts_early_continuation_number_prior_to_last_short: 2,
      web_shorts_overlay_render_priority: 'IMMEDIATE',
    });
  }

  if (c.instantWatchPaint || c.disableHeavyTransitions) f.web_watch_dom_mutation_optimization = true;

  if (c.disableAmbientMode) {
    Object.assign(f, YTCFG_AMB);
    ytcfgSetF(f, true, 'invisible invisible_in_fullscreen invisible_in_theater', 'kevlar_watch_cinematics_');
    ytcfgSetF(f, true, 'BELs_preferred_reduced_moD_default_Md mBfix_L_fullscreen_leak');
    ytcfgSetF(f, false, 'BEelevated_Eambient mBL_watch BC_immersive_L_container_update');
    ytcfgSetF(f, 0, 'css_filter_blur_strength effect_opacity effect_letterbox_opacity fade_out_duraD RD_frame_rate', 'cinematic_watch_');
  }

  if (c.disableLottieAnimations) {
    ytcfgSetF(f, false, 'BNted_acDs BNted_acDs_v2 mBNted_acDs BC_votFND C_J_resize_RD BNted_like_lazy_load Bsubscribe_button_ND BC_sparkle_like_ND BNted_like C_Bketchup_hero_ND');
    ytcfgSetF(f, true, 'Bchat_loadFNted_assetG M_ask_youtube_button_ND');
    f.web_enable_animated_like_icon_rive_runtime_variant = 'disabled';
    f.web_enable_rive_animated_like_icon = false;
    f.web_shorts_disable_like_icon_animation = true;
  }

  if (c.trimWatchPayload) {
    ytcfgSetF(f, false, 'BC_shoppFtimely_shelfQ C_active_view_dispOad_renderer_Bhome BJ_C_featured_product_banner_exclusivesSdesktop');
    f.web_watch_next_secondary_results_limit_results = false;
    f.web_watch_next_secondary_results_initial_items_count = Math.max(6, Number(c.maxInitialSidebarItems) || 12) + 2;
  }

  if (c.silenceTelemetry) {
    Object.assign(f, ytcfgGetTel());
    ytcfgSetF(f, false, 'Bcsi_gelA_Cd Kgel_W_routing C_sliA BIconnecD_rtts BC_ab_rsp_cl BC_tracing c3_C_button_impressionA BEmetadata_visibilityA webfe_PFtelemetry_module_Cd Bscroll_event_dropped_framesA C_TYASgame_events BC_ad_signals_in_it_context pdg_C_flowAZsuper_chat pdg_C_flowAZsuper_stickers mBfp_C_HswipeA CA_first_user_acD_after_game_ready');
    ytcfgSetF(f, true, 'embeds_tracFks session_repOcompute_metricsG Bcsi_M_alt_time_performance_mark BIbrowse_ticks_ks BIsearch_ticks_ks KT_sliG Kmulti_page_menu_sub_page_logginG KIoffline_current_T_type_ks config_age_PG BIcfg_cee_ks');
    ytcfgSetF(f, 0, 'BtracFsample_rate BtracFsession_replay Bsession_repOsample_rate Kunified_JA_threshold X_coordinator_WA_samplFrate BHWA_threshold polymer_PQ_urlYed_rate polymer_P_missFBnavigaD_endpoint_rate Bflexible_menuA_rate_limit BtracFmax_spans_per_page');
    f.gel_min_batch_size = 100;
    f.web_image_load_telemetry = false;
    f.desktop_keyboard_shortcut_usage_log = false;
    f.web_shorts_keyboard_shortcut_usage_log = false;
    f.player_controls_log_creation_enabled = false;
  }

  if (c.reduceBlurFilters) {
    f.web_frosted_glass = false;
    f.web_frosted_glass_disable_watch = true;
    f.web_disable_backdrop_filter = true;
    f.delhi_modern_web_player_disable_frosted_glass = true;
  }

  return f;
}

function buildTopLevelOverrides(c) {
  const t = Object.create(null);
  if (c.enabled && c.patchYtcfg && c.elementPoolCap > 0 && c.elementPoolCap < 75) {
    t.ELEMENT_POOL_DEFAULT_CAP = c.elementPoolCap;
  }
  return t;
}

export function buildPlayerFlagOverrideMap(c) {
  const m = new Map();
  if (!c.enabled || !c.patchYtcfg) return m;
  const addObj = (o) => {
    for (const k in o) m.set(k, String(o[k]));
  };

  ytcfgSetM(m, true, 'vod_stopY_when_U_to_end HstopY_when_U_to_end filter_software_decoded_av1Zlive', 'html5_');
  ytcfgSetM(m, false, 'allow_software_decoded_sdr_av1Zlive allow_multiview_tile_V allow_VFwith_idle_only_TZsabr', 'html5_');

  if (c.instantWatchPaint || c.warpHydrationBoost) {
    ytcfgSetM(m, true, 'reset_backoffSuser_seek reset_rate_limiterSuser_seek consume_all_Ued_bytes_one_poll', 'html5_');
    ytcfgSetM(m, false, 'sabr_fetchSidle_T_Ved_Js V_ads V_first_vod_video_ad preU_instream_media_vod', 'html5_');
    ytcfgSetM(m, 0, 'slow_start_no_media_source_deOms gapless_slow_start_deOms', 'html5_');
    addObj({
      html5_min_readbehind_secs: 10,
      html5_min_readbehind_cap_secs: 15,
      html5_gapless_ended_transition_buffer_ms: 50,
      html5_preload_wait_time_secs: '0.0',
    });
  }

  if (c.instantWatchPaint || c.disableHeavyTransitions) {
    ytcfgSetM(m, 0, 'morph_RD_ms scrubber_RD_duraD_s reveal_duraD_ms shrink_duraD_ms bounce_duraD_ms', 'unified_seek_');
    m.set('web_player_seek_overlay_linger_duration', '250');
    m.set('web_player_hide_fine_scrubbing_edu', 'true');
  }

  if (c.reduceBlurFilters) {
    m.set('delhi_modern_web_player_disable_frosted_glass', 'true');
    m.set('web_player_frosted_glass_blur_radius_float', '0.0');
  }

  if (c.trimWatchPayload) {
    ytcfgSetM(m, false, 'BC_shoppFtimely_shelfQ BJ_nitrate_promo_tooltip');
  }

  if (c.disableAmbientMode) addObj(YTCFG_AMB);

  if (c.silenceTelemetry) {
    addObj(ytcfgGetTel());
    ytcfgSetM(m, false, 'Imeminfo Imedia_perf_info high_res_seekA C_progress_bar_slide_seekA C_sabr_probe_bounceA sabr_Iserver_xtag_selecD_onesie_mismatch sabr_PY_cancellaD_info P_slow_ads_as_W sabr_csdai_seek_log Iaudio_abr Itrigger_events_with_debug_data C_sps_reU_logs J_autonavA send_serialized_one_time_qoe_context_data ssdai_ImissFad_config_reason C_dai_context_data_vssAZlifa_ll_ul C_dai_context_data_vssAZlifa_nl', 'html5_');
    ytcfgSetM(m, false, 'BJ_C_qoeQA C_key_press_seekA BJ_gvi_wexit_adunit Iheartbeat_with_lifecycles Issdai_decoraD_failure_if_missFad_break_status BJ_Iclick_before_generatFve_conversion_params');
    ytcfgSetM(m, true, 'html5_qoe_relaxed_Ping M_pacfAZmemory_limited_tv');
    ytcfgSetM(m, 0, 'html5_high_resA_percent BJ_apiA_fracD html5_IreU_events');
    ytcfgSetM(m, 1200, 'qoe_P_cap_interval_secs qoe_relaxed_playFheartbeat_secs', 'html5_');
    m.set('html5_transfer_processing_logs_interval', '600000');
  }
  return m;
}

const ytcfgExpEntriesCache = new Map();
const ytcfgPlayerMapCache = new Map();

function ytcfgFlagsSignature(c) {
  if (!c || !c.enabled || !c.patchYtcfg) return 'off';
  const b =
    (c.instantWatchPaint ? 1 : 0) |
    (c.warpHydrationBoost ? 2 : 0) |
    (c.warpWatchPrefetch ? 4 : 0) |
    (c.disableAmbientMode ? 8 : 0) |
    (c.disableLottieAnimations ? 16 : 0) |
    (c.trimWatchPayload ? 32 : 0) |
    (c.silenceTelemetry ? 64 : 0) |
    (c.reduceBlurFilters ? 128 : 0) |
    (c.disableHeavyTransitions ? 256 : 0);
  return `${b}|${c.maxInlinePreviewPlayers ?? 0}|${Math.max(6, Number(c.maxInitialSidebarItems) || 12)}`;
}

export function getCachedExperimentFlagEntries(c) {
  const sig = ytcfgFlagsSignature(c);
  let e = ytcfgExpEntriesCache.get(sig);
  if (!e) {
    e = Object.entries(buildExperimentFlags(c));
    if (ytcfgExpEntriesCache.size >= 4) ytcfgExpEntriesCache.clear();
    ytcfgExpEntriesCache.set(sig, e);
  }
  return e;
}

export function getCachedPlayerFlagOverrideMap(c) {
  const sig = ytcfgFlagsSignature(c);
  let m = ytcfgPlayerMapCache.get(sig);
  if (!m) {
    m = buildPlayerFlagOverrideMap(c);
    if (ytcfgPlayerMapCache.size >= 4) ytcfgPlayerMapCache.clear();
    ytcfgPlayerMapCache.set(sig, m);
  }
  return m;
}

const ytcfgTopCache = new Map();
export function getCachedTopLevelPlan(c) {
  const cap = c && c.enabled && c.patchYtcfg && c.elementPoolCap > 0 && c.elementPoolCap < 75 ? c.elementPoolCap : 0;
  let p = ytcfgTopCache.get(cap);
  if (!p) {
    const top = buildTopLevelOverrides(c);
    p = { top, entries: Object.entries(top) };
    if (ytcfgTopCache.size >= 4) ytcfgTopCache.clear();
    ytcfgTopCache.set(cap, p);
  }
  return p;
}
