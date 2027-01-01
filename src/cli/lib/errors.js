"use strict";

function explainError(error, fallback, next) {
  const message = typeof error?.message === "string" ? error.message : "";
  const code = error?.code;
  if (["NOT_READY", "NOT_CONNECTED", "SESSION_NOT_READY"].includes(code)) {
    return "WhatsApp isn’t connected yet. Run wa status. If it asks you to link your phone, run wa setup login.";
  }
  if (code === "INVALID_SESSION" || code === "SESSION_NOT_FOUND") {
    return "That WhatsApp session could not be selected. Run wa sessions list and check the name.";
  }
  if (code === "UNAUTHORIZED" || code === "FORBIDDEN_SCOPE" || /Login stream failed: HTTP 40[13]/.test(message)) {
    return "This command needs permission from the WhatsApp background service. Run it on the computer that started the service, then try wa status.";
  }
  if (code === "RATE_LIMITED") return "Too many requests. Wait a minute and try again.";
  if (["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "BAD_RESPONSE"].includes(code)
      || /timed out waiting for wa daemon|request timeout|Login stream failed/.test(message)) {
    return "The WhatsApp background service didn’t respond. Run wa status. To see why it won’t start, run wa daemon start --foreground.";
  }
  if (["EACCES", "EPERM"].includes(code)) return "This computer denied access. Check that you can open the file or folder and try again.";
  if (code === "ENOENT") return "A file could not be found. Check its name and paste the complete path in quotes.";
  if (code === "NOT_FOUND") return `${fallback}. ${next}`;
  if (error instanceof TypeError || error instanceof SyntaxError || /\n\s*at\s/.test(message)) {
    return `${fallback}. ${next}`;
  }
  const clean = message.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!clean || clean.length > 300) return `${fallback}. ${next}`;
  return `${clean.endsWith(".") ? clean : clean + "."} ${next}`;
}

module.exports = { explainError };
