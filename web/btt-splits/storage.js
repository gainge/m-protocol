"use strict";

// localStorage helpers. PB and gold records are keyed by (profileId,
// characterId) — that way a wildcard profile (one that applies to every
// character) still tracks distinct PBs per character. Character-specific
// profiles get the same uniform key shape; the extra component is just
// redundant for them.
//
// Keys:
//   btt-splits:pb:<profileId>:<characterKey>      — full-run personal best
//     { total: <frames>, splits: { [splitId]: <cumulativeFrames> },
//       completedAt: <iso-string> }
//
//   btt-splits:gold:<profileId>:<characterKey>    — best segment per split
//     { [splitId]: <segmentFrames> }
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
  safeDel(`${NS}:gold:${profileId}:${charKey(characterId)}`);
}

function getGolds(profileId, characterId) {
  return safeGet(`${NS}:gold:${profileId}:${charKey(characterId)}`) || {};
}

function setGolds(profileId, characterId, golds) {
  safeSet(`${NS}:gold:${profileId}:${charKey(characterId)}`, golds);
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
  getGolds,
  setGolds,
  getActiveProfileId,
  setActiveProfileId,
};
