/**
 * Classify one live Claude proof turn from claude-wire.log rows.
 *
 * The live proof must not count a website-fallback answer as a native API
 * success. A fallback caused by an explicit 429 is reported separately: it is
 * an account/quota exception, not a working API path.
 */
export function classifyWireRows(rows, { model, since = "" } = {}) {
  const relevant = (Array.isArray(rows) ? rows : []).filter((row) => {
    const at = String(row?.at || "");
    if (since && at < since) return false;
    const id = String(row?.model || "");
    return id === model || id.startsWith(`${model}-`);
  });
  const apiRows = relevant.filter((row) => row?.transport === "api" || row?.transport === "api-retry");
  const fallbackRows = relevant.filter((row) => row?.transport === "website-fallback");
  // A fallback is a quota exception only when the API refusal immediately
  // before it was 429. Walk once; do not rescan the prefix for each fallback.
  let quotaFallback = false;
  let priorApiStatus = 0;
  for (const row of relevant) {
    if (row?.transport === "website-fallback") {
      if (priorApiStatus === 429) quotaFallback = true;
    } else if (row?.transport === "api" || row?.transport === "api-retry") {
      priorApiStatus = Number(row?.status) || 0;
    }
  }
  let kind;
  if (fallbackRows.length) kind = quotaFallback ? "quota-429" : "website-fallback";
  else if (apiRows.some((row) => Number(row?.status) === 200)) kind = "api-200";
  else if (apiRows.some((row) => Number(row?.status) === 429)) kind = "quota-429";
  else kind = relevant.length ? "no-api-200" : "no-wire-row";
  return {
    kind,
    apiRows,
    fallbackRows,
    transports: [...new Set(relevant.map((row) => row?.transport || ""))],
  };
}