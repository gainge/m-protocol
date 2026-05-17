"use strict";

// Profile loader + active-profile resolution.
//
// A "profile" is a named collection of splits, optionally keyed to a single
// external character id (player.active.character). character_id === null is a
// wildcard fallback. Multiple profiles may exist per character; the user
// chooses which is active for each character (persisted in localStorage).

// Profiles ship inline via `profiles/default.js` (a <script>-loaded global)
// rather than fetch(), because file:// → file:// fetches are blocked by
// browsers. The function stays async to keep the call sites future-proof in
// case profiles later move to a daemon-served endpoint.
async function loadProfiles() {
  const doc = window.DEFAULT_PROFILES;
  if (!doc || !Array.isArray(doc.profiles)) {
    throw new Error("profiles: window.DEFAULT_PROFILES missing or malformed");
  }
  return doc.profiles;
}

// Profiles that apply to a given character id: those whose character_id
// matches, plus the wildcard fallbacks (character_id === null).
function profilesForCharacter(profiles, characterId) {
  return profiles.filter(
    (p) => p.character_id === characterId || p.character_id == null,
  );
}

// Resolve which profile should be active for the given character. Order:
//   1. The user's last-selected profile for this character (if still valid).
//   2. First profile whose character_id matches.
//   3. First wildcard (character_id === null) profile.
//   4. The literal first profile in the list, as a last resort.
function resolveActiveProfile(profiles, characterId) {
  const stored = Storage_.getActiveProfileId(characterId);
  if (stored) {
    const hit = profiles.find(
      (p) => p.id === stored
        && (p.character_id === characterId || p.character_id == null),
    );
    if (hit) return hit;
  }
  const byChar = profiles.find((p) => p.character_id === characterId);
  if (byChar) return byChar;
  const wild = profiles.find((p) => p.character_id == null);
  if (wild) return wild;
  return profiles[0] || null;
}

window.Profiles = { loadProfiles, profilesForCharacter, resolveActiveProfile };
