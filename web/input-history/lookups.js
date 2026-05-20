"use strict";

const Lookups = (function () {
  let data = null;

  async function load() {
    try {
      const res = await fetch(LOOKUPS_ENDPOINT, { cache: "no-cache" });
      if (res.ok) data = await res.json();
    } catch (_) {
      /* daemon may not be up; fall back to ids */
    }
  }

  function _row(table, id) {
    if (id == null) return null;
    if (!data || !data.tables || !data.tables[table]) return null;
    return data.tables[table][String(id)] || null;
  }

  function characterName(id) {
    const row = _row("characters_external", id);
    if (row && row.name) return row.name;
    return id == null ? "—" : `id ${id}`;
  }

  function stageName(id) {
    const row = _row("stages", id);
    if (row && row.name) return row.name;
    return id == null ? "—" : `id ${id}`;
  }

  function actionStateName(id) {
    const row = _row("action_states", id);
    if (row && row.name) return row.name;
    if (id == null) return "?";
    return "0x" + Number(id).toString(16).toUpperCase().padStart(3, "0");
  }

  function version() {
    return data && data.version ? data.version : null;
  }

  return { load, characterName, stageName, actionStateName, version };
})();
