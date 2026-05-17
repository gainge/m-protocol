"use strict";

// Default shipped profiles.
//
// Loaded via a <script> tag rather than fetch() because the page is opened
// directly from disk (file://) — browsers block file:// → file:// fetches.
// This file is the runtime source of truth for the POC; a future split-editor
// would serialize the same JSON shape back here (or to a daemon-served
// endpoint that supersedes this file).

window.DEFAULT_PROFILES = {
  "version": "2026-05-17",
  "profiles": [
    {
      "id": "targets-only",
      "name": "Target counts only",
      "character_id": null,
      "splits": [
        { "id": "t1",  "description": "T1",  "condition": { "eq": ["stage.btargets.remaining", 9] } },
        { "id": "t2",  "description": "T2",  "condition": { "eq": ["stage.btargets.remaining", 8] } },
        { "id": "t3",  "description": "T3",  "condition": { "eq": ["stage.btargets.remaining", 7] } },
        { "id": "t4",  "description": "T4",  "condition": { "eq": ["stage.btargets.remaining", 6] } },
        { "id": "t5",  "description": "T5",  "condition": { "eq": ["stage.btargets.remaining", 5] } },
        { "id": "t6",  "description": "T6",  "condition": { "eq": ["stage.btargets.remaining", 4] } },
        { "id": "t7",  "description": "T7",  "condition": { "eq": ["stage.btargets.remaining", 3] } },
        { "id": "t8",  "description": "T8",  "condition": { "eq": ["stage.btargets.remaining", 2] } },
        { "id": "t9",  "description": "T9",  "condition": { "eq": ["stage.btargets.remaining", 1] } },
        { "id": "t10", "description": "T10", "condition": { "eq": ["stage.btargets.remaining", 0] } }
      ]
    },
    {
      "id": "roy-trick-splits",
      "name": "Roy — trick splits",
      "character_id": 23,
      "splits": [
        { "id": "t1", "description": "T1", "condition": { "eq": ["stage.btargets.remaining", 9] } },
        { "id": "t2", "description": "T2", "condition": { "eq": ["stage.btargets.remaining", 8] } },
        { "id": "t3", "description": "T3", "condition": { "eq": ["stage.btargets.remaining", 7] } },
        { "id": "t4", "description": "T4", "condition": { "eq": ["stage.btargets.remaining", 6] } },
        { "id": "t5", "description": "T5", "condition": { "eq": ["stage.btargets.remaining", 5] } },
        {
          "id": "missed-tech",
          "description": "Missed tech",
          "condition": { "eq": ["player.active.entity.action_state", 183] }
        },
        {
          "id": "slideoff-f1",
          "description": "Slideoff Frame 1",
          "condition": {
            "and": [
              { "eq": ["player.active.entity.action_state", 29] },
              { "gt": ["player.active.position_y", 80] }
            ]
          }
        },
        {
          "id": "dj-back",
          "description": "DJ Back",
          "condition": {
            "and": [
              { "eq": ["player.active.entity.action_state", 28] },
              { "gt": ["player.active.position_y", 80] }
            ]
          },
          "frame_offset_min": 1,
          "frame_offset_max": 2
        },
        {
          "id": "airdodge",
          "description": "Airdodge",
          "condition": {
            "and": [
              { "eq": ["player.active.entity.action_state", 236] },
              { "gt": ["player.active.position_y", 80] }
            ]
          },
          "frame_offset_min": 6,
          "frame_offset_max": 6
        },
        { "id": "t6",  "description": "T6",  "condition": { "eq": ["stage.btargets.remaining", 4] } },
        { "id": "t7",  "description": "T7",  "condition": { "eq": ["stage.btargets.remaining", 3] } },
        { "id": "t8",  "description": "T8",  "condition": { "eq": ["stage.btargets.remaining", 2] } },
        { "id": "t9",  "description": "T9",  "condition": { "eq": ["stage.btargets.remaining", 1] } },
        { "id": "t10", "description": "T10", "condition": { "eq": ["stage.btargets.remaining", 0] } }
      ]
    }
  ]
};
