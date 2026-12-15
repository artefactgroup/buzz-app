// TEMPORARY: remove after 2027-06-15. Clears the device-only community display
// names that earlier builds saved; nothing reads them any more.
const prefix = "buzz-community-name.v1:";

/** Removes every saved device-only community name, for every account. Safe to
 * run on each launch: once the keys are gone it only scans. */
export function forgetLocalCommunityNames() {
  try {
    for (const key of Object.keys(localStorage))
      if (key.startsWith(prefix)) localStorage.removeItem(key);
  } catch {
    // Unavailable storage keeps the unused names; the next launch retries.
  }
}
