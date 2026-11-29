$ErrorActionPreference = "Continue"
Set-Location $PSScriptRoot
$proofs = @(
  "_proof_s63_stale_elide.mjs", "_proof_s62_context_dedupe.mjs", "_proof_s61_keepalive.mjs",
  "_proof_s57_revert_refusal.mjs", "_proof_s60_context_edit_cache.mjs", "_proof_a20_context_management.mjs",
  "_proof_s49_cache_marker_fix.mjs", "_proof_s46_marker_census.mjs", "_proof_s41_wirelog_system_tools.mjs",
  "_proof_s32_request_id.mjs", "_proof_cache_markers.mjs", "_proof_defer_loading_cache.mjs",
  "_proof_s30_tool_order.mjs", "_proof_b1_web_search.mjs", "_proof_b2_web_fetch.mjs",
  "_proof_server_memory_promotion.mjs", "_proof_s48_tool_arg_stream.mjs", "_proof_s42_drift_detect.mjs"
)
foreach ($p in $proofs) {
  $out = & node $p 2>&1 | Out-String
  $code = $LASTEXITCODE
  $last = ($out.Trim() -split "`n" | Select-Object -Last 1).Trim()
  Write-Output ("{0,-42} exit={1} {2}" -f $p, $code, $last)
}
