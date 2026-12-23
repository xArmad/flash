/** "ok", or the code Windows answers when this process asks about that one. */
function signal(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return "ESRCH";
  try {
    process.kill(pid, 0);
    return "ok";
  } catch (error) {
    return error?.code || "ESRCH";
  }
}

/** Is it running? EPERM is a yes: it is there, started with more rights than ours. */
export function pidAlive(pid) {
  return ["ok", "EPERM"].includes(signal(pid));
}

/** Is it running, and may this process stop it? */
export function mayStop(pid) {
  return signal(pid) === "ok";
}
