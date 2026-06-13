"use strict";

// localStorage helpers. PB records are keyed by (profileId, characterId) —
// that way a wildcard profile (one that applies to every character) still
// tracks distinct PBs per character. Character-specific profiles get the same
// uniform key shape; the extra component is just redundant for them.
//
// Keys:
//   btt-splits:pb:<profileId>:<characterKey>      — full-run personal best
//     { total: <frames>, splits: { [splitId]: <cumulativeFrames> },
//       completedAt: <iso-string> }
//
//   btt-splits:active-profile:<characterKey>      — last-selected profile id
//     <profileId>
//
// characterKey is the integer character id, or the literal "none" when no
// character has been resolved yet.

const NS = "btt-splits";

function charKey(characterId) {
  return characterId == null ? "none" : String(characterId);
}

function safeGet(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? null : JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function safeSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (_) {
    /* quota / disabled — silently drop */
  }
}

function safeDel(key) {
  try {
    localStorage.removeItem(key);
  } catch (_) {}
}

function getPB(profileId, characterId) {
  return safeGet(`${NS}:pb:${profileId}:${charKey(characterId)}`);
}

function setPB(profileId, characterId, pb) {
  safeSet(`${NS}:pb:${profileId}:${charKey(characterId)}`, pb);
}

function clearPB(profileId, characterId) {
  safeDel(`${NS}:pb:${profileId}:${charKey(characterId)}`);
}

// Attempt counter — total runs started for a (profile, character) pair. Not
// exposed by the daemon/memory (the reference's "#NNNN" is local bookkeeping),
// so we persist and increment it ourselves on each run start.
function getAttempts(profileId, characterId) {
  const n = safeGet(`${NS}:attempts:${profileId}:${charKey(characterId)}`);
  return typeof n === "number" ? n : 0;
}

function bumpAttempts(profileId, characterId) {
  const n = getAttempts(profileId, characterId) + 1;
  safeSet(`${NS}:attempts:${profileId}:${charKey(characterId)}`, n);
  return n;
}

function getActiveProfileId(characterId) {
  return safeGet(`${NS}:active-profile:${charKey(characterId)}`);
}

function setActiveProfileId(characterId, profileId) {
  safeSet(`${NS}:active-profile:${charKey(characterId)}`, profileId);
}

window.Storage_ = {
  getPB,
  setPB,
  clearPB,
  getAttempts,
  bumpAttempts,
  getActiveProfileId,
  setActiveProfileId,
};
