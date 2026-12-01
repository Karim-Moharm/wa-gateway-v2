// When to retry a session whose connection closed before it ever opened.
//
// Retrying every 3s forever is what took the gateway down: a session WhatsApp
// keeps refusing with 405 looped for days, memory grew to 4GB and node died,
// taking every other client's connection with it.

const FIRST_DELAY_MS = 3000;
const MAX_DELAY_MS = 5 * 60 * 1000;
const MAX_405_IN_A_ROW = 5;   // ~1.5 min of tries, then wait for a human

/** failures: closes in a row since the session last opened (1 = first).
 *  Returns the delay before the next try, or null to stop retrying. */
function nextRetryDelay(failures, code) {
    if (code === 405 && failures >= MAX_405_IN_A_ROW) return null;
    return Math.min(FIRST_DELAY_MS * 2 ** (failures - 1), MAX_DELAY_MS);
}

module.exports = { nextRetryDelay };
